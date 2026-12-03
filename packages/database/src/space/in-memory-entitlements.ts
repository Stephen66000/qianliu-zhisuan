import { randomUUID } from "node:crypto";
import {
  SPACE_DEFAULT_MONTHLY_GRANT,
  SpaceDomainError,
  canonicalJsonHash,
  resolveSpaceMonth,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import {
  SPACE_CAMPAIGN_ID,
  SPACE_IDEMPOTENCY_REGEX,
  buildPendingSyncSnapshots,
  buildSpaceBrandSnapshot,
  computeServiceStatus,
} from "./snapshot-builder.js";
import {
  findOpenBreakerInMemory,
  hasOpenScopeBreakerInMemory,
  type InMemorySpaceState,
} from "./in-memory-state.js";
import type {
  SpacePeriodRecord,
  SpacePrincipalRecord,
  SpaceStoreBrandSnapshot,
  SpaceStoreOpenClaimConfig,
  SpaceUsageQueryResult,
} from "./types.js";

export function buildBrandsForPrincipalInMemory(
  state: InMemorySpaceState,
  input: {
    enterpriseId: string;
    principal: SpacePrincipalRecord;
    targetMonth: string;
    currentMonth: string;
    poolHealthy: boolean;
    estimatedWriteoffEnabled: boolean;
    now: Date;
  },
): SpaceStoreBrandSnapshot[] {
  return (["deepseek", "zhipu"] as const).map((brandId) => {
    const pid = state.periodIdByUnique.get(
      `${input.principal.id}::${SPACE_CAMPAIGN_ID}::${brandId}::${input.targetMonth}`,
    );
    const period = pid ? state.periodsById.get(pid) ?? null : null;
    const breaker = findOpenBreakerInMemory(state, input.enterpriseId, input.principal.id, brandId);
    return buildSpaceBrandSnapshot({
      brandId,
      periodMonth: input.targetMonth,
      currentMonth: input.currentMonth,
      period,
      principal: input.principal,
      blockingBreaker: breaker,
      poolHealthy: input.poolHealthy,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      now: input.now,
    });
  });
}

export function getEntitlementsSnapshotInMemory(
  state: InMemorySpaceState,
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
  const principalId = state.principalIdByAccount.get(`${input.issuer}::${input.accountId}`);
  const principal = principalId ? state.principalsById.get(principalId) ?? null : null;
  const hasGlobalBreaker = hasOpenScopeBreakerInMemory(state, input.enterpriseId, "PERSONAL_GLOBAL_POOL_BREAKER");
  const inRollout = state.allowlist.get(`${input.issuer}::${input.accountId}`) === true;
  const cap = state.campaignCaps.get(`${SPACE_CAMPAIGN_ID}::${currentMonth}`);
  const capReached =
    cap !== undefined
      ? cap.claimedAccounts >= (input.openConfig.capAccounts ?? cap.capAccounts)
      : false;
  const serviceStatus = computeServiceStatus({
    principal,
    openConfig: input.openConfig,
    poolBudgetReady: input.poolBudgetReady,
    inRollout,
    capReached,
    hasGlobalPoolBreaker: hasGlobalBreaker,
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

  let hasPrior = false;
  for (const period of state.periodsById.values()) {
    if (period.principalId === principal.id) {
      hasPrior = true;
      break;
    }
  }
  const poolHealthy = input.poolBudgetReady && !hasGlobalBreaker;
  const brands = buildBrandsForPrincipalInMemory(state, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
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

export function claimMonthlyEntitlementsInMemory(
  state: InMemorySpaceState,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    idempotencyKey: string;
    expectedPeriodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  if (!SPACE_IDEMPOTENCY_REGEX.test(input.idempotencyKey)) {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "缺少或格式非法的 idempotency_key");
  }
  const principalId = state.principalIdByAccount.get(`${input.issuer}::${input.accountId}`);
  const principal = principalId ? state.principalsById.get(principalId) ?? null : null;
  if (!principal) {
    throw new SpaceDomainError(409, "PRINCIPAL_SYNC_PENDING", "个人主体尚未完成同步准备");
  }

  const requestHash = canonicalJsonHash({
    issuer: input.issuer,
    account_id: input.accountId,
    expected_period_month: input.expectedPeriodMonth ?? null,
  });
  const claimIdemKey = `${principal.id}::${SPACE_CAMPAIGN_ID}::${input.idempotencyKey}`;
  const priorIdem = state.claimIdempotency.get(claimIdemKey);
  if (priorIdem) {
    if (priorIdem.requestHash !== requestHash) {
      throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 idempotency_key 不允许提交不同载荷");
    }
    return {
      httpStatus: 200 as const,
      body: {
        replayed: true,
        service_status: priorIdem.responseSnapshot.service_status,
        period_month: priorIdem.acceptedPeriodMonth,
        brands: priorIdem.responseSnapshot.brands as SpaceStoreBrandSnapshot[],
        snapshot_watermark_at: priorIdem.responseSnapshot.snapshot_watermark_at,
      },
    };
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
  if (!input.openConfig.spaceEntitlementOpen || !input.openConfig.capAccounts || input.openConfig.capAccounts <= 0) {
    throw new SpaceDomainError(403, "ENTITLEMENT_NOT_OPEN", "月度权益领取尚未开放");
  }
  if (
    input.openConfig.grayscaleMode === "allowlist" &&
    state.allowlist.get(`${input.issuer}::${input.accountId}`) !== true
  ) {
    throw new SpaceDomainError(403, "ENTITLEMENT_NOT_IN_ROLLOUT", "当前账号未在灰度开放名单内");
  }

  const month = resolveSpaceMonth(now);
  if (input.expectedPeriodMonth && input.expectedPeriodMonth !== month.periodMonth) {
    throw new SpaceDomainError(409, "ENTITLEMENT_PERIOD_MISMATCH", "当前月度权益周期已切换，请刷新后领取新月权益", {
      details: { expected_period_month: input.expectedPeriodMonth, current_period_month: month.periodMonth },
    });
  }

  const dsKey = `${principal.id}::${SPACE_CAMPAIGN_ID}::deepseek::${month.periodMonth}`;
  const zpKey = `${principal.id}::${SPACE_CAMPAIGN_ID}::zhipu::${month.periodMonth}`;
  if (state.periodIdByUnique.has(dsKey) || state.periodIdByUnique.has(zpKey)) {
    throw new SpaceDomainError(409, "ENTITLEMENT_ALREADY_CLAIMED", "本月个人权益已领取，不可重复领取", {
      details: { period_month: month.periodMonth },
    });
  }

  const capKey = `${SPACE_CAMPAIGN_ID}::${month.periodMonth}`;
  const cap = state.campaignCaps.get(capKey) ?? { capAccounts: input.openConfig.capAccounts, claimedAccounts: 0 };
  cap.capAccounts = input.openConfig.capAccounts;
  if (cap.claimedAccounts >= cap.capAccounts) {
    state.campaignCaps.set(capKey, cap);
    throw new SpaceDomainError(409, "ENTITLEMENT_OPEN_CAP_REACHED", "本月个人权益开放名额暂满", {
      details: { period_month: month.periodMonth, cap_accounts: cap.capAccounts },
    });
  }
  cap.claimedAccounts += 1;
  state.campaignCaps.set(capKey, cap);

  for (const brandId of ["deepseek", "zhipu"] as const) {
    const period: SpacePeriodRecord = {
      id: randomUUID(),
      enterpriseId: input.enterpriseId,
      principalId: principal.id,
      issuer: input.issuer,
      accountId: input.accountId,
      campaignId: SPACE_CAMPAIGN_ID,
      brandId,
      periodMonth: month.periodMonth,
      periodStart: month.periodStart,
      periodEnd: month.periodEnd,
      timezone: "Asia/Shanghai",
      quotaBasis: "RAW_TOKEN",
      policyVersion: input.openConfig.policyVersion,
      grantedTokens: SPACE_DEFAULT_MONTHLY_GRANT,
      confirmedActualTokens: 0n,
      actualDeductedTokens: 0n,
      estimatedWriteoffDeductedTokens: 0n,
      adjustmentsTokens: 0n,
      activeReservedTokens: 0n,
      periodQuality: "COMPLETE",
      claimedAt: now,
      snapshotWatermarkAt: now,
    };
    state.periodsById.set(period.id, period);
    state.periodIdByUnique.set(`${principal.id}::${SPACE_CAMPAIGN_ID}::${brandId}::${month.periodMonth}`, period.id);
  }

  const hasGlobalBreaker = hasOpenScopeBreakerInMemory(state, input.enterpriseId, "PERSONAL_GLOBAL_POOL_BREAKER");
  const brands = buildBrandsForPrincipalInMemory(state, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth: month.periodMonth,
    currentMonth: month.periodMonth,
    poolHealthy: input.poolBudgetReady && !hasGlobalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    now,
  });

  const snapshot = {
    service_status: "open" as const,
    period_month: month.periodMonth,
    brands,
    snapshot_watermark_at: now.toISOString(),
  };
  state.claimIdempotency.set(claimIdemKey, {
    enterpriseId: input.enterpriseId,
    principalId: principal.id,
    campaignId: SPACE_CAMPAIGN_ID,
    idempotencyKey: input.idempotencyKey,
    requestHash,
    acceptedPeriodMonth: month.periodMonth,
    responseSnapshot: snapshot,
    createdAt: now,
  });

  return { httpStatus: 201 as const, body: { replayed: false, ...snapshot } };
}

export function getPersonalUsageInMemory(
  state: InMemorySpaceState,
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
): SpaceUsageQueryResult {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const principalId = state.principalIdByAccount.get(`${input.issuer}::${input.accountId}`);
  const principal = principalId ? state.principalsById.get(principalId) ?? null : null;
  if (!principal) {
    return {
      period_month: targetMonth,
      brands: buildPendingSyncSnapshots(targetMonth, now),
      items: [],
      pagination: { limit: input.limit ?? 20, offset: input.offset ?? 0, total: 0 },
      snapshot_watermark_at: now.toISOString(),
    };
  }
  const hasGlobalBreaker = hasOpenScopeBreakerInMemory(state, input.enterpriseId, "PERSONAL_GLOBAL_POOL_BREAKER");
  const brands = buildBrandsForPrincipalInMemory(state, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady && !hasGlobalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    now,
  });
  const matching = [...state.attemptsById.values()]
    .filter(
      (a) =>
        a.principalId === principal.id &&
        a.periodMonth === targetMonth &&
        (!input.brandId || a.brandId === input.brandId),
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const offset = Math.max(0, input.offset ?? 0);
  const items = matching.slice(offset, offset + limit).map((a) => ({
    attempt_id: a.id,
    request_id: a.requestId,
    brand_id: a.brandId,
    model_alias: a.modelAlias,
    period_month: a.periodMonth,
    usage_evidence_status: a.usageEvidenceStatus,
    reservation_disposition: a.reservationDisposition,
    input_tokens: a.actualInputTokens !== null ? String(a.actualInputTokens) : null,
    output_tokens: a.actualOutputTokens !== null ? String(a.actualOutputTokens) : null,
    reserved_tokens: String(a.reservedTokens),
    deducted_tokens: String(
      a.reservationDisposition === "written_off_estimated"
        ? a.estimatedWriteoffTokens
        : a.reservationDisposition === "written_off_operator_absorbed" ||
            a.reservationDisposition === "released_unreached"
          ? 0n
          : (a.actualRawTokens ?? 0n),
    ),
    is_estimated_writeoff: a.reservationDisposition === "written_off_estimated",
    created_at: a.createdAt.toISOString(),
    settled_at: a.settledAt ? a.settledAt.toISOString() : null,
  }));
  return {
    period_month: targetMonth,
    brands,
    items,
    pagination: { limit, offset, total: matching.length },
    snapshot_watermark_at: now.toISOString(),
  };
}
