import { sql, type Kysely } from "kysely";
import {
  SpaceDomainError,
  canonicalJsonHash,
  computeSpaceBrandLedgerMetrics,
  matchApplicableBillingRule,
  resolveSpaceMonth,
  type BillingResourceMode,
  type BillingRule,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import type { Database } from "../kysely.js";
import { listEnabledBillingRulesAt } from "../repositories/billing-rule-applicability.js";
import { applyDefaultSpaceAccessTemplate } from "../repositories/space-managed-key.js";
import { mapBreakerRow, toBigInt } from "./postgres-accounting-mappers.js";
import {
  BRAND_MODELS,
  SPACE_CAMPAIGN_ID,
  SPACE_IDEMPOTENCY_REGEX,
  buildPendingSyncSnapshots,
  buildSpaceBrandSnapshot,
  computeServiceStatus,
} from "./snapshot-builder.js";
import type {
  SpaceBreakerRecord,
  SpacePeriodRecord,
  SpacePrincipalRecord,
  SpaceStoreBrandSnapshot,
  SpaceStoreEntitlementStatus,
  SpaceStoreOpenClaimConfig,
  SpaceStorePeriodQuality,
  SpaceUsageQueryResult,
} from "./types.js";

const SPACE_MODEL_BRAND_FALLBACK: Record<string, SpaceLedgerBrandId> = {
  "qianliu-deepseek": "deepseek",
  "ql-glm-5.2": "zhipu",
  "qianliu-zhipu": "zhipu",
};

type UsageItem = SpaceUsageQueryResult["items"][number];

export function isSpaceUnifiedPrincipalMode(
  override?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (override !== undefined) return override;
  return env.SPACE_UNIFIED_PRINCIPAL_MODE !== "false";
}

export function canonicalBrandFromProviderCode(providerCode: string): string {
  const normalized = providerCode.trim().toLowerCase();
  if (normalized === "deepseek") return "deepseek";
  if (normalized === "glm" || normalized === "zhipu") return "zhipu";
  return normalized;
}

function brandMatchesProviderCode(brandId: string, providerCode: string): boolean {
  return canonicalBrandFromProviderCode(providerCode) === canonicalBrandFromProviderCode(brandId);
}

function resolveUsageBrand(
  providerCode: string | null | undefined,
  modelAlias: string,
): SpaceLedgerBrandId {
  if (providerCode && providerCode.trim().length > 0) {
    return canonicalBrandFromProviderCode(providerCode) as SpaceLedgerBrandId;
  }
  const fallback = SPACE_MODEL_BRAND_FALLBACK[modelAlias];
  if (fallback) return fallback;
  const lower = modelAlias.toLowerCase();
  return lower.includes("glm") || lower.includes("zhipu") ? "zhipu" : "deepseek";
}

function maxDate(dates: Array<Date | null | undefined>, fallback: Date): Date {
  let latest: Date | null = null;
  for (const d of dates) {
    if (d && (!latest || d.getTime() > latest.getTime())) latest = d;
  }
  return latest ?? fallback;
}

async function findUnifiedPrincipalByAccountPg(
  db: Kysely<Database>,
  issuer: string,
  accountId: string,
): Promise<SpacePrincipalRecord | null> {
  const row = await db
    .selectFrom("space_principal_binding as b")
    .innerJoin("principal as p", (join) =>
      join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
    )
    .select([
      "p.id",
      "p.enterprise_id",
      "p.type",
      "p.name",
      "p.status",
      "p.archived_at",
      "b.issuer",
      "b.account_id",
      "b.display_label",
      "b.account_status",
      "p.created_at",
      "p.updated_at",
    ])
    .where("b.issuer", "=", issuer)
    .where("b.account_id", "=", accountId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    name: row.name,
    status: row.status,
    archivedAt: row.archived_at,
    issuer: row.issuer,
    accountId: row.account_id,
    displayLabel: row.display_label,
    accountStatus: row.account_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function collectBrandOrder(
  poolGrants: Array<{ status: string; provider: string }>,
  perModelGrants: Array<{ provider: string }>,
  quotaPeriods: Array<{ provider: string }>,
  histPeriods: Array<{ brand_id: string }>,
): string[] {
  const extra = new Set<string>();
  const addProvider = (code: string) => {
    const b = canonicalBrandFromProviderCode(code);
    if (b !== "deepseek" && b !== "zhipu") extra.add(b);
  };
  for (const g of poolGrants) if (g.status === "ACTIVE") addProvider(g.provider);
  for (const g of perModelGrants) addProvider(g.provider);
  for (const p of quotaPeriods) addProvider(p.provider);
  for (const h of histPeriods) addProvider(h.brand_id);
  return ["deepseek", "zhipu", ...[...extra].sort()];
}

function findBlockingBreaker(
  breakers: Array<Parameters<typeof mapBreakerRow>[0]>,
  principalId: string,
  brandId: string,
): SpaceBreakerRecord | null {
  const row =
    breakers.find((b) => b.scope === "PERSONAL_GLOBAL_POOL_BREAKER") ??
    breakers.find(
      (b) =>
        b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
        b.principal_id === principalId &&
        b.brand_id === brandId,
    ) ??
    breakers.find(
      (b) => b.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && b.brand_id === brandId,
    ) ??
    null;
  return row ? mapBreakerRow(row) : null;
}

function resolveBrandEntitlementStatus(params: {
  principal: SpacePrincipalRecord;
  blockingBreaker: SpaceBreakerRecord | null;
  poolHealthy: boolean;
  hasNative: boolean;
  hasHist: boolean;
  hasAnyPool: boolean;
  isPastMonth: boolean;
  poolClosedForCurrentMonth: boolean;
  availableTokens: bigint;
}): SpaceStoreEntitlementStatus {
  const { principal, blockingBreaker } = params;
  if (
    principal.status === "DISABLED" ||
    principal.archivedAt !== null ||
    principal.accountStatus === "disabled"
  ) {
    return "principal_disabled";
  }
  if (
    blockingBreaker &&
    (blockingBreaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" ||
      blockingBreaker.scope === "CHANNEL_OR_BRAND_POOL_BREAKER")
  ) {
    return "breaker_blocked";
  }
  if (!params.poolHealthy || blockingBreaker?.scope === "PERSONAL_GLOBAL_POOL_BREAKER") {
    return "pool_paused";
  }
  if (!params.hasNative && !params.hasHist && !params.hasAnyPool) {
    return params.isPastMonth ? "expired" : "claimable";
  }
  if (params.isPastMonth) return "expired";
  if (params.poolClosedForCurrentMonth || params.availableTokens <= 0n) return "exhausted";
  return "active";
}

function resolveAllowedModelsForBrand(params: {
  brandId: string;
  hasActivePool: boolean;
  hasNative: boolean;
  hasHist: boolean;
  activePerModelAliases: string[];
  catalogRoutes: Array<{
    unified_model_id: string;
    alias: string;
    model_status: string;
    route_enabled: boolean;
    upstream_model: string;
    provider_resource_id: string;
    resource_mode: string;
    resource_status: string;
    provider_code: string;
    provider_status: string;
  }>;
  billingRules: BillingRule[];
  disabledSet: Set<string>;
  nowMs: number;
}): string[] {
  const allowed = new Set<string>();
  if (params.hasActivePool) {
    for (const r of params.catalogRoutes) {
      if (!brandMatchesProviderCode(params.brandId, r.provider_code)) continue;
      if (r.model_status !== "ACTIVE" || !r.route_enabled || r.provider_status !== "ACTIVE") continue;
      if (r.resource_status !== "ACTIVE" && r.resource_status !== "DEGRADED") continue;
      if (params.disabledSet.has(`${params.brandId}:${r.unified_model_id}`)) continue;
      if (
        matchApplicableBillingRule(
          params.billingRules,
          r.provider_resource_id,
          r.upstream_model,
          r.resource_mode as BillingResourceMode,
          params.nowMs,
        )
      ) {
        allowed.add(r.alias);
      }
    }
  }
  for (const alias of params.activePerModelAliases) {
    if (alias && alias !== "*") allowed.add(alias);
  }
  if (!params.hasNative && params.hasHist) {
    for (const m of BRAND_MODELS[params.brandId as SpaceLedgerBrandId] ?? []) allowed.add(m);
  }
  return [...allowed].sort();
}

function aggregateUnifiedBrandUsage(
  periodsForBrand: Array<{
    id: string;
    used_value: string | bigint;
    reserved_value: string | bigint;
    limit_value: string | bigint;
    legacy_imported_tokens?: string | bigint | null;
    quality: string;
  }>,
  quotaUsages: Array<{
    period_id: string;
    estimate: string | bigint;
    actual: string | bigint | null;
    status: string;
  }>,
) {
  let periodUsed = 0n;
  let periodReserved = 0n;
  let usageUsed = 0n;
  let usageReserved = 0n;
  let periodLimitSum = 0n;
  let legacyImportedTokens = 0n;
  let hasUnknownPeriod = false;
  let hasPeriodUsages = false;

  for (const p of periodsForBrand) {
    periodUsed += toBigInt(p.used_value);
    periodReserved += toBigInt(p.reserved_value);
    periodLimitSum += toBigInt(p.limit_value);
    legacyImportedTokens += toBigInt(p.legacy_imported_tokens);
    if (p.quality === "UNKNOWN") hasUnknownPeriod = true;
    for (const u of quotaUsages) {
      if (u.period_id !== p.id) continue;
      hasPeriodUsages = true;
      if (u.status === "SETTLED") usageUsed += toBigInt(u.actual);
      else if (u.status === "RESERVED" || u.status === "UNKNOWN") {
        usageReserved += toBigInt(u.estimate);
        if (u.status === "UNKNOWN") hasUnknownPeriod = true;
      }
    }
  }
  const usagePlusImported = usageUsed + legacyImportedTokens;
  return {
    unifiedUsed: hasPeriodUsages && usagePlusImported > periodUsed ? usagePlusImported : periodUsed,
    unifiedReserved: hasPeriodUsages && usageReserved > periodReserved ? usageReserved : periodReserved,
    periodLimitSum,
    legacyImportedTokens,
    hasUnknownPeriod,
  };
}

function resolveGrantedTokensForBrand(params: {
  isPastMonth: boolean;
  activePoolForBrand: Array<{ quota_value: string | bigint }>;
  periodsForBrandCount: number;
  periodLimitSum: bigint;
  activePerModelForBrand: Array<{ quota_value: string | bigint }>;
  histGrantedTokens: bigint | null;
}): bigint {
  if (!params.isPastMonth && params.activePoolForBrand.length > 0) {
    return params.activePoolForBrand.reduce((sum, g) => sum + toBigInt(g.quota_value), 0n);
  }
  if (params.periodsForBrandCount > 0) return params.periodLimitSum;
  if (!params.isPastMonth && params.activePerModelForBrand.length > 0) {
    return params.activePerModelForBrand.reduce((sum, g) => sum + toBigInt(g.quota_value), 0n);
  }
  return params.histGrantedTokens ?? 0n;
}

function buildLegacySnapshotFromHistRow(params: {
  brandId: string;
  histRow: {
    id: string;
    enterprise_id: string;
    principal_id: string;
    issuer: string;
    account_id: string;
    campaign_id: string;
    brand_id: SpaceLedgerBrandId;
    period_month: string;
    period_start: Date;
    period_end: Date;
    policy_version: string;
    granted_tokens: string | bigint;
    confirmed_actual_tokens: string | bigint;
    actual_deducted_tokens: string | bigint;
    estimated_writeoff_deducted_tokens: string | bigint;
    adjustments_tokens: string | bigint;
    active_reserved_tokens: string | bigint;
    period_quality: SpaceStorePeriodQuality;
    claimed_at: Date;
    snapshot_watermark_at: Date;
  };
  currentMonth: string;
  principal: SpacePrincipalRecord;
  blockingBreaker: SpaceBreakerRecord | null;
  poolHealthy: boolean;
  estimatedWriteoffEnabled: boolean;
  now: Date;
}): SpaceStoreBrandSnapshot {
  const h = params.histRow;
  const legacyPeriod: SpacePeriodRecord = {
    id: h.id,
    enterpriseId: h.enterprise_id,
    principalId: h.principal_id,
    issuer: h.issuer,
    accountId: h.account_id,
    campaignId: h.campaign_id,
    brandId: h.brand_id,
    periodMonth: h.period_month,
    periodStart: h.period_start,
    periodEnd: h.period_end,
    timezone: "Asia/Shanghai",
    quotaBasis: "RAW_TOKEN",
    policyVersion: h.policy_version,
    grantedTokens: toBigInt(h.granted_tokens),
    confirmedActualTokens: toBigInt(h.confirmed_actual_tokens),
    actualDeductedTokens: toBigInt(h.actual_deducted_tokens),
    estimatedWriteoffDeductedTokens: toBigInt(h.estimated_writeoff_deducted_tokens),
    adjustmentsTokens: toBigInt(h.adjustments_tokens),
    activeReservedTokens: toBigInt(h.active_reserved_tokens),
    periodQuality: h.period_quality,
    claimedAt: h.claimed_at,
    snapshotWatermarkAt: h.snapshot_watermark_at,
  };
  return buildSpaceBrandSnapshot({
    brandId: params.brandId as SpaceLedgerBrandId,
    periodMonth: h.period_month,
    currentMonth: params.currentMonth,
    period: legacyPeriod,
    principal: params.principal,
    blockingBreaker: params.blockingBreaker,
    poolHealthy: params.poolHealthy,
    estimatedWriteoffEnabled: params.estimatedWriteoffEnabled,
    now: params.now,
  });
}

function buildSnapshotTimestamps(params: {
  histRow: { claimed_at: Date; snapshot_watermark_at: Date; period_start: Date; period_end: Date } | null;
  periodsForBrand: Array<{ created_at: Date; updated_at: Date; period_start: Date; period_end: Date }>;
  activePoolForBrand: Array<{ created_at: Date }>;
  activePerModelForBrand: Array<{ created_at: Date }>;
  anyPoolForBrand: Array<{ updated_at: Date }>;
  bounds: { periodStart: Date; periodEnd: Date };
  now: Date;
}) {
  const firstPeriod = params.periodsForBrand[0] ?? null;
  const firstActiveGrant = params.activePoolForBrand[0] ?? params.activePerModelForBrand[0] ?? null;
  const claimedAtDate =
    params.histRow?.claimed_at ?? firstPeriod?.created_at ?? firstActiveGrant?.created_at ?? null;
  const watermarkDate = maxDate(
    [
      params.histRow?.snapshot_watermark_at,
      ...params.periodsForBrand.map((p) => p.updated_at),
      ...params.anyPoolForBrand.map((g) => g.updated_at),
    ],
    params.now,
  );
  return {
    periodStart: (firstPeriod?.period_start ?? params.histRow?.period_start ?? params.bounds.periodStart).toISOString(),
    periodEnd: (firstPeriod?.period_end ?? params.histRow?.period_end ?? params.bounds.periodEnd).toISOString(),
    claimedAt: claimedAtDate ? claimedAtDate.toISOString() : null,
    watermark: watermarkDate.toISOString(),
  };
}

function resolvePeriodQualityFromHistory(
  hasUnknownPeriod: boolean,
  histQuality: SpaceStorePeriodQuality | null,
): SpaceStorePeriodQuality {
  if (hasUnknownPeriod || histQuality === "UNKNOWN") return "UNKNOWN";
  if (histQuality === "PARTIAL_WRITTEN_OFF") return "PARTIAL_WRITTEN_OFF";
  return "COMPLETE";
}

function computeUnifiedBrandCounters(params: {
  grantedTokens: bigint;
  unifiedUsed: bigint;
  unifiedReserved: bigint;
  legacyImportedTokens: bigint;
  histRow: {
    confirmed_actual_tokens: string | bigint;
    actual_deducted_tokens: string | bigint;
    estimated_writeoff_deducted_tokens: string | bigint;
    adjustments_tokens: string | bigint;
    active_reserved_tokens: string | bigint;
  } | null;
  estimatedWriteoffEnabled: boolean;
}) {
  const { histRow, legacyImportedTokens, unifiedUsed, unifiedReserved } = params;
  if (!histRow) {
    return {
      grantedTokens: params.grantedTokens,
      confirmedActualTokens: unifiedUsed,
      actualDeductedTokens: unifiedUsed,
      estimatedWriteoffDeductedTokens: 0n,
      adjustmentsTokens: 0n,
      activeReservedTokens: unifiedReserved,
      estimatedWriteoffEnabled: params.estimatedWriteoffEnabled,
    };
  }
  const histConfirmed = toBigInt(histRow.confirmed_actual_tokens);
  const histActual = toBigInt(histRow.actual_deducted_tokens);
  const histEstWriteoff = toBigInt(histRow.estimated_writeoff_deducted_tokens);
  const histAdjustments = toBigInt(histRow.adjustments_tokens);
  const rawHistReserved = toBigInt(histRow.active_reserved_tokens);
  const histReserved = rawHistReserved > 0n ? rawHistReserved : 0n;

  // 剔除已导入的旧账净扣减，再按原证据分类叠加旧账，避免双算和将估算冒充实测。
  const newUnifiedUsed =
    unifiedUsed >= legacyImportedTokens ? unifiedUsed - legacyImportedTokens : 0n;

  return {
    grantedTokens: params.grantedTokens,
    confirmedActualTokens: newUnifiedUsed + histConfirmed,
    actualDeductedTokens: newUnifiedUsed + histActual,
    estimatedWriteoffDeductedTokens: histEstWriteoff,
    adjustmentsTokens: histAdjustments,
    activeReservedTokens: unifiedReserved + histReserved,
    estimatedWriteoffEnabled: params.estimatedWriteoffEnabled,
  };
}

function buildUnifiedBrandSnapshot(params: {
  brandId: string;
  bounds: { periodMonth: string; periodStart: Date; periodEnd: Date };
  isPastMonth: boolean;
  currentMonth: string;
  principal: SpacePrincipalRecord;
  poolHealthy: boolean;
  estimatedWriteoffEnabled: boolean;
  policyVersionFallback: string;
  now: Date;
  activePoolForBrand: Array<{ quota_value: string | bigint; created_at: Date }>;
  anyPoolForBrand: Array<{ updated_at: Date }>;
  activePerModelForBrand: Array<{ quota_value: string | bigint; model_alias: string; created_at: Date }>;
  periodsForBrand: Array<{
    id: string;
    used_value: string | bigint;
    reserved_value: string | bigint;
    limit_value: string | bigint;
    legacy_imported_tokens?: string | bigint | null;
    quality: string;
    created_at: Date;
    updated_at: Date;
    period_start: Date;
    period_end: Date;
  }>;
  quotaUsages: Array<{
    period_id: string;
    estimate: string | bigint;
    actual: string | bigint | null;
    status: string;
  }>;
  histRow: Parameters<typeof buildLegacySnapshotFromHistRow>[0]["histRow"] | null;
  blockingBreaker: SpaceBreakerRecord | null;
  catalogRoutes: Parameters<typeof resolveAllowedModelsForBrand>[0]["catalogRoutes"];
  billingRules: BillingRule[];
  disabledSet: Set<string>;
}): SpaceStoreBrandSnapshot {
  const {
    brandId,
    bounds,
    isPastMonth,
    activePoolForBrand,
    anyPoolForBrand,
    activePerModelForBrand,
    periodsForBrand,
    histRow,
    blockingBreaker,
  } = params;
  const hasNative =
    activePoolForBrand.length > 0 ||
    periodsForBrand.length > 0 ||
    activePerModelForBrand.length > 0;

  if (!hasNative && anyPoolForBrand.length === 0 && histRow) {
    return buildLegacySnapshotFromHistRow({
      brandId,
      histRow,
      currentMonth: params.currentMonth,
      principal: params.principal,
      blockingBreaker,
      poolHealthy: params.poolHealthy,
      estimatedWriteoffEnabled: params.estimatedWriteoffEnabled,
      now: params.now,
    });
  }

  const agg = aggregateUnifiedBrandUsage(periodsForBrand, params.quotaUsages);
  const grantedTokens = resolveGrantedTokensForBrand({
    isPastMonth,
    activePoolForBrand,
    periodsForBrandCount: periodsForBrand.length,
    periodLimitSum: agg.periodLimitSum,
    activePerModelForBrand,
    histGrantedTokens: histRow ? toBigInt(histRow.granted_tokens) : null,
  });

  const counters = computeUnifiedBrandCounters({
    grantedTokens,
    unifiedUsed: agg.unifiedUsed,
    unifiedReserved: agg.unifiedReserved,
    legacyImportedTokens: agg.legacyImportedTokens,
    histRow,
    estimatedWriteoffEnabled: params.estimatedWriteoffEnabled,
  });
  const metrics = computeSpaceBrandLedgerMetrics(counters);
  const poolClosedForCurrentMonth =
    !isPastMonth &&
    activePoolForBrand.length === 0 &&
    activePerModelForBrand.length === 0 &&
    (periodsForBrand.length > 0 || anyPoolForBrand.length > 0);
  const availableTokens = isPastMonth || poolClosedForCurrentMonth ? 0n : metrics.availableTokens;
  const status = resolveBrandEntitlementStatus({
    principal: params.principal,
    blockingBreaker,
    poolHealthy: params.poolHealthy,
    hasNative,
    hasHist: Boolean(histRow),
    hasAnyPool: anyPoolForBrand.length > 0,
    isPastMonth,
    poolClosedForCurrentMonth,
    availableTokens,
  });

  const allowedModels = resolveAllowedModelsForBrand({
    brandId,
    hasActivePool: activePoolForBrand.length > 0,
    hasNative,
    hasHist: Boolean(histRow),
    activePerModelAliases: activePerModelForBrand.map((g) => g.model_alias),
    catalogRoutes: params.catalogRoutes,
    billingRules: params.billingRules,
    disabledSet: params.disabledSet,
    nowMs: params.now.getTime(),
  });
  const ts = buildSnapshotTimestamps({
    histRow,
    periodsForBrand,
    activePoolForBrand,
    activePerModelForBrand,
    anyPoolForBrand,
    bounds,
    now: params.now,
  });

  return {
    brand_id: brandId as SpaceLedgerBrandId,
    period_month: bounds.periodMonth,
    period_start: ts.periodStart,
    period_end: ts.periodEnd,
    timezone: "Asia/Shanghai",
    quota_basis: "RAW_TOKEN",
    status,
    claimed_at: ts.claimedAt,
    policy_version: histRow?.policy_version ?? (hasNative ? params.policyVersionFallback : null),
    granted_tokens: String(counters.grantedTokens),
    confirmed_actual_tokens: String(counters.confirmedActualTokens),
    actual_deducted_tokens: String(counters.actualDeductedTokens),
    estimated_writeoff_deducted_tokens: String(counters.estimatedWriteoffDeductedTokens),
    adjustments_tokens: String(counters.adjustmentsTokens),
    active_reserved_tokens: String(counters.activeReservedTokens),
    net_deducted_tokens: String(metrics.netDeductedTokens),
    net_balance_tokens: String(metrics.netBalanceTokens),
    available_tokens: String(availableTokens),
    actual_overage_tokens: String(metrics.actualOverageTokens),
    budget_overcommit_tokens: String(metrics.budgetOvercommitTokens),
    period_quality: resolvePeriodQualityFromHistory(
      agg.hasUnknownPeriod,
      histRow?.period_quality ?? null,
    ),
    active_breaker_id: blockingBreaker?.id ?? null,
    active_breaker_scope: blockingBreaker?.scope ?? null,
    allowed_models: allowedModels,
    snapshot_watermark_at: ts.watermark,
  };
}

export async function loadUnifiedSnapshotsForPrincipalPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principal: SpacePrincipalRecord;
    targetMonth: string;
    currentMonth: string;
    poolHealthy: boolean;
    estimatedWriteoffEnabled: boolean;
    policyVersion?: string;
    now: Date;
  },
): Promise<SpaceStoreBrandSnapshot[]> {
  const bounds = resolveSpaceMonth(input.targetMonth);
  const isPastMonth = bounds.periodMonth < input.currentMonth;
  const policyVersionFallback = input.policyVersion ?? "2026-12-v1";

  const [
    poolGrants,
    perModelGrants,
    quotaPeriods,
    histPeriods,
    breakers,
    disabledRows,
    catalogRoutes,
    billingRules,
  ] = await Promise.all([
    db
      .selectFrom("principal_grant")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principal.id)
      .where("pool_model_alias", "=", "*")
      .execute(),
    db
      .selectFrom("principal_grant")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principal.id)
      .where("pool_model_alias", "is", null)
      .where("status", "=", "ACTIVE")
      .where("valid_from", "<=", input.now)
      .where((eb) =>
        eb.or([eb("valid_until", "is", null), eb("valid_until", ">", input.now)]),
      )
      .execute(),
    db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principal.id)
      .where("period_key", "=", bounds.periodMonth)
      .execute(),
    db
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("principal_id", "=", input.principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", bounds.periodMonth)
      .execute(),
    db
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("status", "=", "OPEN")
      .execute(),
    db
      .selectFrom("principal_provider_disabled_model")
      .select(["provider", "unified_model_id"])
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principal.id)
      .execute(),
    db
      .selectFrom("model_route")
      .innerJoin("unified_model", "unified_model.id", "model_route.unified_model_id")
      .innerJoin("provider_resource", "provider_resource.id", "model_route.provider_resource_id")
      .innerJoin("provider", "provider.id", "provider_resource.provider_id")
      .select([
        "unified_model.id as unified_model_id",
        "unified_model.alias as alias",
        "unified_model.status as model_status",
        "model_route.enabled as route_enabled",
        "model_route.upstream_model as upstream_model",
        "provider_resource.id as provider_resource_id",
        "provider_resource.mode as resource_mode",
        "provider_resource.status as resource_status",
        "provider.code as provider_code",
        "provider.status as provider_status",
      ])
      .where("model_route.enterprise_id", "=", input.enterpriseId)
      .where("unified_model.archived_at", "is", null)
      .where("model_route.archived_at", "is", null)
      .execute(),
    listEnabledBillingRulesAt(db, input.enterpriseId, input.now),
  ]);

  const periodIds = quotaPeriods.map((p) => p.id);
  const quotaUsages =
    periodIds.length > 0
      ? await db
          .selectFrom("principal_quota_usage")
          .select(["period_id", "estimate", "actual", "status"])
          .where("enterprise_id", "=", input.enterpriseId)
          .where("period_id", "in", periodIds)
          .execute()
      : [];

  const disabledSet = new Set(
    disabledRows.map((r) => `${canonicalBrandFromProviderCode(r.provider)}:${r.unified_model_id}`),
  );
  const brandOrder = collectBrandOrder(poolGrants, perModelGrants, quotaPeriods, histPeriods);
  const nowMs = input.now.getTime();

  return brandOrder.map((brandId) =>
    buildUnifiedBrandSnapshot({
      brandId,
      bounds,
      isPastMonth,
      currentMonth: input.currentMonth,
      principal: input.principal,
      poolHealthy: input.poolHealthy,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      policyVersionFallback,
      now: input.now,
      activePoolForBrand: poolGrants.filter(
        (g) =>
          brandMatchesProviderCode(brandId, g.provider) &&
          g.status === "ACTIVE" &&
          g.valid_from.getTime() <= nowMs &&
          (g.valid_until === null || g.valid_until.getTime() > nowMs),
      ),
      anyPoolForBrand: poolGrants.filter((g) => brandMatchesProviderCode(brandId, g.provider)),
      activePerModelForBrand: perModelGrants.filter((g) =>
        brandMatchesProviderCode(brandId, g.provider),
      ),
      periodsForBrand: quotaPeriods.filter((p) => brandMatchesProviderCode(brandId, p.provider)),
      quotaUsages,
      histRow: histPeriods.find((h) => h.brand_id === brandId) ?? null,
      blockingBreaker: findBlockingBreaker(breakers, input.principal.id, brandId),
      catalogRoutes,
      billingRules,
      disabledSet,
    }),
  );
}

export async function getEntitlementsSnapshotUnifiedPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const principal = await findUnifiedPrincipalByAccountPg(db, input.issuer, input.accountId);
  const [allowRow, capRow, globalBreaker] = await Promise.all([
    db
      .selectFrom("space_rollout_allowlist")
      .select("enabled")
      .where("issuer", "=", input.issuer)
      .where("account_id", "=", input.accountId)
      .executeTakeFirst(),
    db
      .selectFrom("space_campaign_period_cap")
      .select(["cap_accounts", "claimed_accounts"])
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", currentMonth)
      .executeTakeFirst(),
    db
      .selectFrom("space_circuit_breaker")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("scope", "=", "PERSONAL_GLOBAL_POOL_BREAKER")
      .where("status", "=", "OPEN")
      .executeTakeFirst(),
  ]);
  const capReached =
    capRow !== undefined &&
    capRow.claimed_accounts >= (input.openConfig.capAccounts ?? capRow.cap_accounts);
  const serviceStatus = computeServiceStatus({
    principal,
    openConfig: input.openConfig,
    poolBudgetReady: input.poolBudgetReady,
    inRollout: allowRow?.enabled === true,
    capReached,
    hasGlobalPoolBreaker: Boolean(globalBreaker),
  });
  if (!principal) {
    return {
      account_sync_status: "pending" as const,
      service_status: serviceStatus,
      period_month: targetMonth,
      has_prior_claims: false,
      is_first_claim: true,
      brands: buildPendingSyncSnapshots(targetMonth, now),
      snapshot_watermark_at: now.toISOString(),
    };
  }
  const [priorLegacy, priorQuotaPeriod, priorGrant] = await Promise.all([
    db
      .selectFrom("space_entitlement_period")
      .select("id")
      .where("principal_id", "=", principal.id)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("principal_quota_period")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", principal.id)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("principal_grant")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", principal.id)
      .where("status", "=", "ACTIVE")
      .limit(1)
      .executeTakeFirst(),
  ]);
  const hasPrior = Boolean(priorLegacy || priorQuotaPeriod || priorGrant);
  const brands = await loadUnifiedSnapshotsForPrincipalPg(db, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady && !globalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    policyVersion: input.openConfig.policyVersion,
    now,
  });
  return {
    account_sync_status: "ready" as const,
    service_status: serviceStatus,
    period_month: targetMonth,
    has_prior_claims: hasPrior,
    is_first_claim: !hasPrior,
    brands,
    snapshot_watermark_at: now.toISOString(),
  };
}

export type SpaceDefaultAccessCompensator = (
  db: Kysely<Database>,
  input: { enterpriseId: string; principalId: string; now?: Date },
) => Promise<{
  status: "PENDING" | "APPLIED" | "SKIPPED_ADMIN_CONFIGURED";
  applied: boolean;
  reason?: string;
  error: string | null;
}>;

async function defaultCompensateSpaceAccess(
  db: Kysely<Database>,
  input: { enterpriseId: string; principalId: string; now?: Date },
) {
  return applyDefaultSpaceAccessTemplate(db, {
    enterpriseId: input.enterpriseId,
    principalId: input.principalId,
  });
}

function replayClaimSnapshot(idem: {
  accepted_period_month: string;
  response_snapshot: Record<string, unknown>;
}) {
  const snap = idem.response_snapshot as {
    service_status: "open";
    brands: SpaceStoreBrandSnapshot[];
    snapshot_watermark_at: string;
  };
  return {
    httpStatus: 200 as const,
    body: {
      replayed: true,
      service_status: snap.service_status,
      period_month: idem.accepted_period_month,
      brands: snap.brands,
      snapshot_watermark_at: snap.snapshot_watermark_at,
    },
  };
}

async function assertNewClaimRolloutAndCapGates(
  db: Kysely<Database>,
  input: {
    issuer: string;
    accountId: string;
    periodMonth: string;
    openConfig: SpaceStoreOpenClaimConfig;
  },
): Promise<void> {
  if (
    !input.openConfig.spaceEntitlementOpen ||
    !input.openConfig.capAccounts ||
    input.openConfig.capAccounts <= 0
  ) {
    throw new SpaceDomainError(403, "ENTITLEMENT_NOT_OPEN", "月度权益领取尚未开放");
  }
  if (input.openConfig.grayscaleMode === "allowlist") {
    const allow = await db
      .selectFrom("space_rollout_allowlist")
      .select("enabled")
      .where("issuer", "=", input.issuer)
      .where("account_id", "=", input.accountId)
      .executeTakeFirst();
    if (allow?.enabled !== true) {
      throw new SpaceDomainError(403, "ENTITLEMENT_NOT_IN_ROLLOUT", "当前账号未在灰度开放名单内");
    }
  }
  const existingCap = await db
    .selectFrom("space_campaign_period_cap")
    .select(["cap_accounts", "claimed_accounts"])
    .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
    .where("period_month", "=", input.periodMonth)
    .executeTakeFirst();
  if (existingCap && existingCap.claimed_accounts >= input.openConfig.capAccounts) {
    throw new SpaceDomainError(409, "ENTITLEMENT_OPEN_CAP_REACHED", "本月个人权益开放名额暂满", {
      details: { period_month: input.periodMonth, cap_accounts: input.openConfig.capAccounts },
    });
  }
}

export async function claimMonthlyEntitlementsUnifiedPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    idempotencyKey: string;
    expectedPeriodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    compensateAccess?: SpaceDefaultAccessCompensator;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  if (!SPACE_IDEMPOTENCY_REGEX.test(input.idempotencyKey)) {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "缺少或格式非法的 idempotency_key");
  }
  const requestHash = canonicalJsonHash({
    issuer: input.issuer,
    account_id: input.accountId,
    expected_period_month: input.expectedPeriodMonth ?? null,
  });

  const principal = await findUnifiedPrincipalByAccountPg(db, input.issuer, input.accountId);
  if (!principal) {
    throw new SpaceDomainError(409, "PRINCIPAL_SYNC_PENDING", "个人主体尚未完成同步准备");
  }

  const existingIdem = await db
    .selectFrom("space_entitlement_claim_idempotency")
    .selectAll()
    .where("principal_id", "=", principal.id)
    .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
    .where("idempotency_key", "=", input.idempotencyKey)
    .executeTakeFirst();
  if (existingIdem) {
    if (existingIdem.request_hash !== requestHash) {
      throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 idempotency_key 不允许提交不同载荷");
    }
    return replayClaimSnapshot(existingIdem);
  }

  if (principal.accountStatus === "disabled") {
    throw new SpaceDomainError(403, "ACCOUNT_DISABLED", "Space 账号已停用，禁止领取月度权益");
  }
  if (principal.status === "DISABLED" || principal.archivedAt !== null) {
    throw new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用或归档，禁止领取月度权益");
  }
  if (!input.openConfig.spaceConsumptionEnabled) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人权益消费服务已暂停");
  }

  const month = resolveSpaceMonth(now);
  if (input.expectedPeriodMonth && input.expectedPeriodMonth !== month.periodMonth) {
    throw new SpaceDomainError(409, "ENTITLEMENT_PERIOD_MISMATCH", "当前月度权益周期已切换", {
      details: { expected_period_month: input.expectedPeriodMonth, current_period_month: month.periodMonth },
    });
  }

  const [existingNativeGrant, existingConfigState] = await Promise.all([
    db
      .selectFrom("principal_grant")
      .select("id")
      .where("enterprise_id", "=", principal.enterpriseId)
      .where("principal_id", "=", principal.id)
      .where("pool_model_alias", "=", "*")
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("principal_access_config_state")
      .select("config_version")
      .where("enterprise_id", "=", principal.enterpriseId)
      .where("principal_id", "=", principal.id)
      .executeTakeFirst(),
  ]);
  const hasNativeConfig = Boolean(
    existingNativeGrant || (existingConfigState && existingConfigState.config_version > 1),
  );

  if (!hasNativeConfig) {
    await assertNewClaimRolloutAndCapGates(db, {
      issuer: input.issuer,
      accountId: input.accountId,
      periodMonth: month.periodMonth,
      openConfig: input.openConfig,
    });
  }

  const compensate = input.compensateAccess ?? defaultCompensateSpaceAccess;
  const compResult = await compensate(db, {
    enterpriseId: principal.enterpriseId,
    principalId: principal.id,
    now,
  });
  const anyGrantAfterComp =
    hasNativeConfig ||
    compResult.applied ||
    Boolean(
      await db
        .selectFrom("principal_grant")
        .select("id")
        .where("enterprise_id", "=", principal.enterpriseId)
        .where("principal_id", "=", principal.id)
        .where("pool_model_alias", "=", "*")
        .limit(1)
        .executeTakeFirst(),
    );
  if (!anyGrantAfterComp && compResult.status === "PENDING") {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人默认额度模板初始化暂未就绪，请稍后重试",
      { retryAfter: 10, details: { reason: compResult.reason ?? "init_pending", error: compResult.error } },
    );
  }

  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-claim:${input.issuer}:${input.accountId}`}, 0))`.execute(trx);

    const idemInTrx = await trx
      .selectFrom("space_entitlement_claim_idempotency")
      .selectAll()
      .where("principal_id", "=", principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("idempotency_key", "=", input.idempotencyKey)
      .executeTakeFirst();
    if (idemInTrx) {
      if (idemInTrx.request_hash !== requestHash) {
        throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 idempotency_key 不允许提交不同载荷");
      }
      return replayClaimSnapshot(idemInTrx);
    }

    const priorMonthClaim = await trx
      .selectFrom("space_entitlement_claim_idempotency")
      .select("id")
      .where("principal_id", "=", principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("accepted_period_month", "=", month.periodMonth)
      .limit(1)
      .executeTakeFirst();

    if (!hasNativeConfig && !priorMonthClaim && input.openConfig.capAccounts && input.openConfig.capAccounts > 0) {
      await sql`
        INSERT INTO space_campaign_period_cap (campaign_id, period_month, cap_accounts, claimed_accounts)
        VALUES (${SPACE_CAMPAIGN_ID}, ${month.periodMonth}, ${input.openConfig.capAccounts}, 0)
        ON CONFLICT (campaign_id, period_month) DO NOTHING
      `.execute(trx);
      const cap = await trx
        .selectFrom("space_campaign_period_cap")
        .selectAll()
        .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
        .where("period_month", "=", month.periodMonth)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (cap.claimed_accounts >= input.openConfig.capAccounts) {
        throw new SpaceDomainError(409, "ENTITLEMENT_OPEN_CAP_REACHED", "本月个人权益开放名额暂满", {
          details: { period_month: month.periodMonth, cap_accounts: input.openConfig.capAccounts },
        });
      }
      await trx
        .updateTable("space_campaign_period_cap")
        .set({ cap_accounts: input.openConfig.capAccounts, claimed_accounts: cap.claimed_accounts + 1, updated_at: now })
        .where("id", "=", cap.id)
        .execute();
    }

    const globalBreaker = await trx
      .selectFrom("space_circuit_breaker")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("scope", "=", "PERSONAL_GLOBAL_POOL_BREAKER")
      .where("status", "=", "OPEN")
      .executeTakeFirst();

    const snapshots = await loadUnifiedSnapshotsForPrincipalPg(trx, {
      enterpriseId: principal.enterpriseId,
      principal,
      targetMonth: month.periodMonth,
      currentMonth: month.periodMonth,
      poolHealthy: input.poolBudgetReady && !globalBreaker,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
      policyVersion: input.openConfig.policyVersion,
      now,
    });

    const snapshotBody = {
      service_status: "open" as const,
      period_month: month.periodMonth,
      brands: snapshots,
      snapshot_watermark_at: now.toISOString(),
    };
    await trx
      .insertInto("space_entitlement_claim_idempotency")
      .values({
        enterprise_id: principal.enterpriseId,
        principal_id: principal.id,
        campaign_id: SPACE_CAMPAIGN_ID,
        idempotency_key: input.idempotencyKey,
        request_hash: requestHash,
        accepted_period_month: month.periodMonth,
        response_snapshot: snapshotBody as unknown as Record<string, unknown>,
        created_at: now,
      })
      .execute();

    return {
      httpStatus: priorMonthClaim ? (200 as const) : (201 as const),
      body: { replayed: false, ...snapshotBody },
    };
  });
}

function resolveUsageStates(flags: {
  isPreDispatchRejected: boolean;
  isUnknown: boolean;
  isPending: boolean;
}): {
  evidenceStatus: UsageItem["usage_evidence_status"];
  disposition: UsageItem["reservation_disposition"];
} {
  if (flags.isPreDispatchRejected) {
    return { evidenceStatus: "proven_not_dispatched", disposition: "released_unreached" };
  }
  if (flags.isUnknown) {
    return { evidenceStatus: "unverifiable_unknown", disposition: "held" };
  }
  if (flags.isPending) {
    return { evidenceStatus: "pending", disposition: "held" };
  }
  return { evidenceStatus: "confirmed_actual", disposition: "settled_actual" };
}

function mapLegacyUsageAttemptRow(r: {
  id: string;
  request_id: string;
  brand_id: SpaceLedgerBrandId;
  model_alias: string;
  period_month: string;
  usage_evidence_status: UsageItem["usage_evidence_status"];
  reservation_disposition: UsageItem["reservation_disposition"];
  actual_input_tokens: string | bigint | null;
  actual_output_tokens: string | bigint | null;
  reserved_tokens: string | bigint;
  estimated_writeoff_tokens: string | bigint;
  actual_raw_tokens: string | bigint | null;
  created_at: Date;
  settled_at: Date | null;
}): UsageItem {
  const deducted =
    r.reservation_disposition === "written_off_estimated"
      ? r.estimated_writeoff_tokens
      : r.reservation_disposition === "written_off_operator_absorbed" ||
          r.reservation_disposition === "released_unreached"
        ? 0n
        : (r.actual_raw_tokens ?? 0n);
  return {
    attempt_id: r.id,
    request_id: r.request_id,
    brand_id: r.brand_id,
    model_alias: r.model_alias,
    period_month: r.period_month,
    usage_evidence_status: r.usage_evidence_status,
    reservation_disposition: r.reservation_disposition,
    input_tokens: r.actual_input_tokens !== null ? String(r.actual_input_tokens) : null,
    output_tokens: r.actual_output_tokens !== null ? String(r.actual_output_tokens) : null,
    reserved_tokens: String(r.reserved_tokens),
    deducted_tokens: String(deducted),
    is_estimated_writeoff: r.reservation_disposition === "written_off_estimated",
    created_at: r.created_at.toISOString(),
    settled_at: r.settled_at ? r.settled_at.toISOString() : null,
  };
}

function deriveUnifiedAttemptStates(params: {
  quotaStatus: string | undefined;
  uaErrorClass: string | null;
  ledgerUsageQuality: string | null;
  ledgerSettledAt: Date | null;
  finishedAt: Date | null;
}) {
  const isPreDispatchRejected =
    params.quotaStatus === "RELEASED" || params.uaErrorClass === "PRE_DISPATCH_REJECTED";
  if (isPreDispatchRejected) {
    return { isPreDispatchRejected: true, ...resolveUsageStates({ isPreDispatchRejected: true, isUnknown: false, isPending: false }) };
  }
  const isUnknown =
    params.quotaStatus === "UNKNOWN" ||
    params.uaErrorClass === "UPSTREAM_UNKNOWN" ||
    (params.ledgerUsageQuality === "UNKNOWN" && params.finishedAt !== null);
  if (isUnknown) {
    return { isPreDispatchRejected: false, ...resolveUsageStates({ isPreDispatchRejected: false, isUnknown: true, isPending: false }) };
  }
  const isPending =
    params.quotaStatus === "RESERVED" ||
    (params.quotaStatus === undefined && params.ledgerSettledAt === null && params.finishedAt === null);
  return { isPreDispatchRejected: false, ...resolveUsageStates({ isPreDispatchRejected: false, isUnknown: false, isPending }) };
}

function mapUnifiedAttemptRow(
  ua: {
    attempt_id: string;
    request_id: string;
    started_at: Date;
    finished_at: Date | null;
    ua_error_classification: string | null;
    model_alias: string;
    request_started_at: Date;
    provider_code: string | null;
    raw_input_tokens: string | bigint | null;
    raw_output_tokens: string | bigint | null;
    ledger_usage_quality: string | null;
    ledger_settled_at: Date | null;
  },
  q: {
    estimate: string | bigint;
    actual: string | bigint | null;
    quota_status: string;
    quota_settled_at: Date | null;
    provider_code: string;
    period_key: string;
  } | undefined,
  targetMonth: string,
  targetBrandCanonical: string | null,
): UsageItem | null {
  const periodMonth = q?.period_key ?? resolveSpaceMonth(ua.started_at ?? ua.request_started_at).periodMonth;
  if (periodMonth !== targetMonth) return null;
  const brandId = resolveUsageBrand(q?.provider_code ?? ua.provider_code, ua.model_alias);
  if (targetBrandCanonical && canonicalBrandFromProviderCode(brandId) !== targetBrandCanonical) {
    return null;
  }

  const { isPreDispatchRejected, evidenceStatus, disposition } = deriveUnifiedAttemptStates({
    quotaStatus: q?.quota_status,
    uaErrorClass: ua.ua_error_classification,
    ledgerUsageQuality: ua.ledger_usage_quality,
    ledgerSettledAt: ua.ledger_settled_at,
    finishedAt: ua.finished_at,
  });
  const hasLedgerTokens = ua.raw_input_tokens !== null && ua.raw_output_tokens !== null;
  const rawTotal = hasLedgerTokens
    ? toBigInt(ua.raw_input_tokens) + toBigInt(ua.raw_output_tokens)
    : 0n;
  const deducted = isPreDispatchRejected
    ? 0n
    : q?.actual !== null && q?.actual !== undefined
      ? toBigInt(q.actual)
      : rawTotal;
  const settledDate = q?.quota_settled_at ?? ua.ledger_settled_at ?? ua.finished_at ?? null;

  return {
    attempt_id: ua.attempt_id,
    request_id: ua.request_id,
    brand_id: brandId,
    model_alias: ua.model_alias,
    period_month: periodMonth,
    usage_evidence_status: evidenceStatus,
    reservation_disposition: disposition,
    input_tokens: hasLedgerTokens ? String(ua.raw_input_tokens) : null,
    output_tokens: hasLedgerTokens ? String(ua.raw_output_tokens) : null,
    reserved_tokens: q ? String(q.estimate) : "0",
    deducted_tokens: String(deducted),
    is_estimated_writeoff: false,
    created_at: ua.started_at.toISOString(),
    settled_at: settledDate ? settledDate.toISOString() : null,
  };
}

function mapQuotaOnlyUsageRow(
  q: {
    usage_id: string;
    request_id: string;
    upstream_attempt_id: string | null;
    estimate: string | bigint;
    actual: string | bigint | null;
    quota_status: string;
    quota_created_at: Date;
    quota_settled_at: Date | null;
    provider_code: string;
    period_key: string;
    model_alias: string;
    request_error_classification: string | null;
  },
  targetMonth: string,
  targetBrandCanonical: string | null,
): UsageItem | null {
  if (q.period_key !== targetMonth) return null;
  const brandId = resolveUsageBrand(q.provider_code, q.model_alias);
  if (targetBrandCanonical && canonicalBrandFromProviderCode(brandId) !== targetBrandCanonical) {
    return null;
  }
  const isPreDispatchRejected =
    q.quota_status === "RELEASED" || q.request_error_classification === "PRE_DISPATCH_REJECTED";
  const isUnknown = !isPreDispatchRejected && q.quota_status === "UNKNOWN";
  const isPending = !isPreDispatchRejected && !isUnknown && q.quota_status === "RESERVED";
  const { evidenceStatus, disposition } = resolveUsageStates({
    isPreDispatchRejected,
    isUnknown,
    isPending,
  });
  return {
    attempt_id: q.upstream_attempt_id ?? q.usage_id,
    request_id: q.request_id,
    brand_id: brandId,
    model_alias: q.model_alias,
    period_month: q.period_key,
    usage_evidence_status: evidenceStatus,
    reservation_disposition: disposition,
    input_tokens: null,
    output_tokens: null,
    reserved_tokens: String(q.estimate),
    deducted_tokens: isPreDispatchRejected ? "0" : String(q.actual !== null ? toBigInt(q.actual) : 0n),
    is_estimated_writeoff: false,
    created_at: q.quota_created_at.toISOString(),
    settled_at: q.quota_settled_at ? q.quota_settled_at.toISOString() : null,
  };
}

export async function listUsageHistoryPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    brandId?: SpaceLedgerBrandId;
    limit?: number;
    offset?: number;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  },
): Promise<SpaceUsageQueryResult> {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const offset = Math.max(0, input.offset ?? 0);
  const principal = await findUnifiedPrincipalByAccountPg(db, input.issuer, input.accountId);
  if (!principal) {
    return {
      period_month: targetMonth,
      brands: buildPendingSyncSnapshots(targetMonth, now),
      items: [],
      pagination: { limit, offset, total: 0 },
      snapshot_watermark_at: now.toISOString(),
    };
  }

  const globalBreaker = await db
    .selectFrom("space_circuit_breaker")
    .select("id")
    .where("enterprise_id", "=", input.enterpriseId)
    .where("scope", "=", "PERSONAL_GLOBAL_POOL_BREAKER")
    .where("status", "=", "OPEN")
    .executeTakeFirst();

  const brands = await loadUnifiedSnapshotsForPrincipalPg(db, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady && !globalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    policyVersion: input.openConfig.policyVersion,
    now,
  });

  const [legacyRows, attemptRows, quotaUsageRows] = await Promise.all([
    db
      .selectFrom("space_usage_attempt")
      .selectAll()
      .where("principal_id", "=", principal.id)
      .where("period_month", "=", targetMonth)
      .execute(),
    db
      .selectFrom("upstream_attempt as ua")
      .innerJoin("ai_request as ar", (join) =>
        join.onRef("ar.id", "=", "ua.ai_request_id").onRef("ar.enterprise_id", "=", "ua.enterprise_id"),
      )
      .leftJoin("provider_resource as pr", (join) =>
        join.onRef("pr.id", "=", "ua.provider_resource_id").onRef("pr.enterprise_id", "=", "ua.enterprise_id"),
      )
      .leftJoin("provider as pv", (join) =>
        join.onRef("pv.id", "=", "pr.provider_id").onRef("pv.enterprise_id", "=", "pr.enterprise_id"),
      )
      .leftJoin("ledger_line as ll", (join) =>
        join.onRef("ll.upstream_attempt_id", "=", "ua.id").onRef("ll.enterprise_id", "=", "ua.enterprise_id"),
      )
      .select([
        "ua.id as attempt_id",
        "ua.ai_request_id as request_id",
        "ua.attempt_no as attempt_no",
        "ua.started_at as started_at",
        "ua.finished_at as finished_at",
        "ua.error_classification as ua_error_classification",
        "ar.unified_model as model_alias",
        "ar.started_at as request_started_at",
        "pv.code as provider_code",
        "ll.raw_input_tokens as raw_input_tokens",
        "ll.raw_output_tokens as raw_output_tokens",
        "ll.usage_quality as ledger_usage_quality",
        "ll.settled_at as ledger_settled_at",
      ])
      .where("ar.enterprise_id", "=", input.enterpriseId)
      .where("ar.principal_id", "=", principal.id)
      .execute(),
    db
      .selectFrom("principal_quota_usage as pqu")
      .innerJoin("principal_quota_period as pqp", (join) =>
        join.onRef("pqp.id", "=", "pqu.period_id").onRef("pqp.enterprise_id", "=", "pqu.enterprise_id"),
      )
      .innerJoin("ai_request as ar", (join) =>
        join.onRef("ar.id", "=", "pqu.request_id").onRef("ar.enterprise_id", "=", "pqu.enterprise_id"),
      )
      .select([
        "pqu.id as usage_id",
        "pqu.request_id as request_id",
        "pqu.attempt_no as attempt_no",
        "pqu.upstream_attempt_id as upstream_attempt_id",
        "pqu.estimate as estimate",
        "pqu.actual as actual",
        "pqu.status as quota_status",
        "pqu.created_at as quota_created_at",
        "pqu.settled_at as quota_settled_at",
        "pqp.provider as provider_code",
        "pqp.period_key as period_key",
        "ar.unified_model as model_alias",
        "ar.error_classification as request_error_classification",
      ])
      .where("pqp.enterprise_id", "=", input.enterpriseId)
      .where("pqp.principal_id", "=", principal.id)
      .execute(),
  ]);

  const legacyAttemptIds = new Set<string>();
  const legacyAttemptKeys = new Set<string>();
  for (const r of legacyRows) {
    legacyAttemptIds.add(r.id);
    if (r.upstream_attempt_id) legacyAttemptIds.add(r.upstream_attempt_id);
    legacyAttemptKeys.add(`${r.request_id}:${r.attempt_no}`);
  }

  const quotaByAttemptId = new Map<string, (typeof quotaUsageRows)[number]>();
  const quotaByRequestAttempt = new Map<string, (typeof quotaUsageRows)[number]>();
  for (const q of quotaUsageRows) {
    if (q.upstream_attempt_id) quotaByAttemptId.set(q.upstream_attempt_id, q);
    quotaByRequestAttempt.set(`${q.request_id}:${q.attempt_no}`, q);
  }
  const consumedQuotaIds = new Set<string>();
  const targetBrandCanonical = input.brandId ? canonicalBrandFromProviderCode(input.brandId) : null;
  const merged: UsageItem[] = [];

  for (const r of legacyRows) {
    if (targetBrandCanonical && canonicalBrandFromProviderCode(r.brand_id) !== targetBrandCanonical) {
      continue;
    }
    merged.push(mapLegacyUsageAttemptRow(r));
  }

  for (const ua of attemptRows) {
    const key = `${ua.request_id}:${ua.attempt_no}`;
    const q = quotaByAttemptId.get(ua.attempt_id) ?? quotaByRequestAttempt.get(key);
    if (q) consumedQuotaIds.add(q.usage_id);
    if (legacyAttemptIds.has(ua.attempt_id) || legacyAttemptKeys.has(key)) continue;
    const item = mapUnifiedAttemptRow(ua, q, targetMonth, targetBrandCanonical);
    if (item) merged.push(item);
  }

  for (const q of quotaUsageRows) {
    if (consumedQuotaIds.has(q.usage_id)) continue;
    if (legacyAttemptKeys.has(`${q.request_id}:${q.attempt_no}`)) continue;
    const item = mapQuotaOnlyUsageRow(q, targetMonth, targetBrandCanonical);
    if (item) merged.push(item);
  }

  merged.sort((a, b) => {
    const cmp = b.created_at.localeCompare(a.created_at);
    return cmp !== 0 ? cmp : b.attempt_id.localeCompare(a.attempt_id);
  });

  return {
    period_month: targetMonth,
    brands,
    items: merged.slice(offset, offset + limit),
    pagination: { limit, offset, total: merged.length },
    snapshot_watermark_at: now.toISOString(),
  };
}

export async function getAdminPrincipalEntitlementsUnifiedPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principalId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const row = await db
    .selectFrom("principal as p")
    .leftJoin("space_principal_binding as b", (join) =>
      join.onRef("b.principal_id", "=", "p.id").onRef("b.enterprise_id", "=", "p.enterprise_id"),
    )
    .select([
      "p.id",
      "p.enterprise_id",
      "p.type",
      "p.name",
      "p.status",
      "p.archived_at",
      "b.issuer",
      "b.account_id",
      "b.display_label",
      "b.account_status",
      "p.created_at",
      "p.updated_at",
    ])
    .where("p.enterprise_id", "=", input.enterpriseId)
    .where("p.id", "=", input.principalId)
    .executeTakeFirst();
  if (!row) return null;
  const principal: SpacePrincipalRecord = {
    id: row.id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    name: row.name,
    status: row.status,
    archivedAt: row.archived_at,
    issuer: row.issuer ?? "",
    accountId: row.account_id ?? "",
    displayLabel: row.display_label ?? row.name,
    accountStatus: row.account_status ?? "active",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const [breakers, globalBreaker] = await Promise.all([
    db
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where((eb) => eb.or([eb("principal_id", "=", principal.id), eb("principal_id", "is", null)]))
      .orderBy("opened_at", "desc")
      .execute(),
    db
      .selectFrom("space_circuit_breaker")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("scope", "=", "PERSONAL_GLOBAL_POOL_BREAKER")
      .where("status", "=", "OPEN")
      .executeTakeFirst(),
  ]);
  const periods = await loadUnifiedSnapshotsForPrincipalPg(db, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady && !globalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    policyVersion: input.openConfig.policyVersion,
    now,
  });
  return {
    principal: {
      id: principal.id,
      name: principal.name,
      type: principal.type,
      status: principal.status,
      archived_at: principal.archivedAt ? principal.archivedAt.toISOString() : null,
      issuer: row.issuer ?? null,
      account_id: row.account_id ?? null,
      display_label: row.display_label ?? null,
    },
    current_period_month: currentMonth,
    periods,
    breakers: breakers.map(mapBreakerRow),
  };
}
