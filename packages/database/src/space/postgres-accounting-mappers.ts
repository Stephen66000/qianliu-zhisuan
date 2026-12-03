import { sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "../kysely.js";
import { SPACE_CAMPAIGN_ID, buildSpaceBrandSnapshot } from "./snapshot-builder.js";
import type {
  SpaceBreakerRecord,
  SpacePeriodRecord,
  SpacePrincipalRecord,
  SpaceStoreBrandSnapshot,
  SpaceStoreBreakerScope,
  SpaceUsageAttemptRecord,
} from "./types.js";

export const AUTO_INVESTIGATION_DEADLINE_MS = 300_000;
export const MAX_AUTO_INVESTIGATION_ATTEMPTS = 3;
export const MANUAL_RESOLUTION_DEADLINE_MS = 72 * 3600_000;
export const GATEWAY_IDEMPOTENCY_TTL_MS = 86_400 * 1000;

export function toBigInt(v: string | bigint | number | null | undefined): bigint {
  if (v === null || v === undefined) return 0n;
  return typeof v === "bigint" ? v : BigInt(v);
}

export function mapAttemptRow(row: {
  id: string;
  enterprise_id: string;
  principal_id: string;
  period_id: string;
  period_month: string;
  brand_id: "deepseek" | "zhipu";
  model_alias: string;
  provider_resource_id: string | null;
  resource_mode: "API" | "CODING_PLAN";
  request_id: string;
  attempt_no: number;
  reserved_tokens: string | bigint;
  input_upper_bound: string | bigint;
  effective_max_tokens: string | bigint;
  reserved_cost_cny_micro: string | bigint;
  reserved_plan_quota: string | bigint;
  usage_evidence_status: "pending" | "confirmed_actual" | "proven_not_dispatched" | "unverifiable_unknown";
  reservation_disposition: "held" | "settled_actual" | "released_unreached" | "written_off_operator_absorbed" | "written_off_estimated";
  actual_input_tokens: string | bigint | null;
  actual_output_tokens: string | bigint | null;
  actual_cache_tokens: string | bigint | null;
  actual_reasoning_tokens: string | bigint | null;
  actual_raw_tokens: string | bigint | null;
  actual_cost_cny_micro: string | bigint | null;
  actual_plan_quota: string | bigint | null;
  billing_rule_id?: string | null;
  billing_rule_version?: string | null;
  billing_rule_snapshot?: Record<string, unknown> | null;
  actual_api_cost?: string | null;
  actual_api_cost_currency?: string | null;
  upstream_attempt_id?: string | null;
  estimated_writeoff_tokens: string | bigint;
  investigation_attempts: number;
  auto_investigation_deadline_at: Date;
  manual_resolution_deadline_at: Date;
  resolved_by: string | null;
  resolution_reason: string | null;
  evidence_ref: string | null;
  created_at: Date;
  settled_at: Date | null;
  resolved_at: Date | null;
}): SpaceUsageAttemptRecord {
  return {
    id: row.id,
    enterpriseId: row.enterprise_id,
    principalId: row.principal_id,
    periodId: row.period_id,
    periodMonth: row.period_month,
    brandId: row.brand_id,
    modelAlias: row.model_alias,
    providerResourceId: row.provider_resource_id,
    resourceMode: row.resource_mode,
    requestId: row.request_id,
    attemptNo: row.attempt_no,
    reservedTokens: toBigInt(row.reserved_tokens),
    inputUpperBound: toBigInt(row.input_upper_bound),
    effectiveMaxTokens: toBigInt(row.effective_max_tokens),
    reservedCostCnyMicro: toBigInt(row.reserved_cost_cny_micro),
    reservedPlanQuota: toBigInt(row.reserved_plan_quota),
    usageEvidenceStatus: row.usage_evidence_status,
    reservationDisposition: row.reservation_disposition,
    actualInputTokens: row.actual_input_tokens !== null ? toBigInt(row.actual_input_tokens) : null,
    actualOutputTokens: row.actual_output_tokens !== null ? toBigInt(row.actual_output_tokens) : null,
    actualCacheTokens: row.actual_cache_tokens !== null ? toBigInt(row.actual_cache_tokens) : null,
    actualReasoningTokens: row.actual_reasoning_tokens !== null ? toBigInt(row.actual_reasoning_tokens) : null,
    actualRawTokens: row.actual_raw_tokens !== null ? toBigInt(row.actual_raw_tokens) : null,
    actualCostCnyMicro: row.actual_cost_cny_micro !== null ? toBigInt(row.actual_cost_cny_micro) : null,
    actualPlanQuota: row.actual_plan_quota !== null ? toBigInt(row.actual_plan_quota) : null,
    billingRuleId: row.billing_rule_id ?? null,
    billingRuleVersion: row.billing_rule_version ?? null,
    billingRuleSnapshot: row.billing_rule_snapshot ?? null,
    actualApiCost: row.actual_api_cost ?? null,
    actualApiCostCurrency: row.actual_api_cost_currency ?? null,
    upstreamAttemptId: row.upstream_attempt_id ?? null,
    estimatedWriteoffTokens: toBigInt(row.estimated_writeoff_tokens),
    investigationAttempts: row.investigation_attempts,
    autoInvestigationDeadlineAt: row.auto_investigation_deadline_at,
    manualResolutionDeadlineAt: row.manual_resolution_deadline_at,
    resolvedBy: row.resolved_by,
    resolutionReason: row.resolution_reason,
    evidenceRef: row.evidence_ref,
    createdAt: row.created_at,
    settledAt: row.settled_at,
    resolvedAt: row.resolved_at,
  };
}

export function mapBreakerRow(row: {
  id: string;
  enterprise_id: string;
  scope: SpaceStoreBreakerScope;
  principal_id: string | null;
  brand_id: "deepseek" | "zhipu" | null;
  provider_resource_id: string | null;
  period_month: string | null;
  status: "OPEN" | "RESOLVED";
  reason: string;
  evidence_json: Record<string, unknown> | null;
  opened_by: string;
  opened_at: Date;
  resolved_by_admin_id: string | null;
  resolve_reason: string | null;
  resolved_at: Date | null;
}): SpaceBreakerRecord {
  return {
    id: row.id,
    enterpriseId: row.enterprise_id,
    scope: row.scope,
    principalId: row.principal_id,
    brandId: row.brand_id,
    providerResourceId: row.provider_resource_id,
    periodMonth: row.period_month,
    status: row.status,
    reason: row.reason,
    evidenceJson: row.evidence_json,
    openedBy: row.opened_by,
    openedAt: row.opened_at,
    resolvedByAdminId: row.resolved_by_admin_id,
    resolveReason: row.resolve_reason,
    resolvedAt: row.resolved_at,
  };
}

export async function recomputePeriodQualityPg(
  trx: Transaction<Database>,
  periodId: string,
): Promise<void> {
  const counts = await sql<{ held_cnt: string; writeoff_cnt: string }>`
    SELECT
      COUNT(*) FILTER (WHERE reservation_disposition = 'held')::text AS held_cnt,
      COUNT(*) FILTER (WHERE reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))::text AS writeoff_cnt
    FROM space_usage_attempt
    WHERE period_id = ${periodId}::uuid
  `.execute(trx);
  const row = counts.rows[0];
  const quality = Number(row?.held_cnt ?? 0) > 0
    ? "UNKNOWN"
    : Number(row?.writeoff_cnt ?? 0) > 0
      ? "PARTIAL_WRITTEN_OFF"
      : "COMPLETE";
  await trx
    .updateTable("space_entitlement_period")
    .set({ period_quality: quality, updated_at: new Date() })
    .where("id", "=", periodId)
    .execute();
}

export async function loadSnapshotsForPrincipalPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principal: SpacePrincipalRecord;
    targetMonth: string;
    currentMonth: string;
    poolHealthy: boolean;
    estimatedWriteoffEnabled: boolean;
    now: Date;
  },
): Promise<SpaceStoreBrandSnapshot[]> {
  const [periodRows, breakerRows] = await Promise.all([
    db
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("principal_id", "=", input.principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", input.targetMonth)
      .execute(),
    db
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("status", "=", "OPEN")
      .execute(),
  ]);

  return (["deepseek", "zhipu"] as const).map((brandId) => {
    const row = periodRows.find((r) => r.brand_id === brandId);
    const period: SpacePeriodRecord | null = row
      ? {
          id: row.id,
          enterpriseId: row.enterprise_id,
          principalId: row.principal_id,
          issuer: row.issuer,
          accountId: row.account_id,
          campaignId: row.campaign_id,
          brandId: row.brand_id,
          periodMonth: row.period_month,
          periodStart: row.period_start,
          periodEnd: row.period_end,
          timezone: "Asia/Shanghai",
          quotaBasis: "RAW_TOKEN",
          policyVersion: row.policy_version,
          grantedTokens: toBigInt(row.granted_tokens),
          confirmedActualTokens: toBigInt(row.confirmed_actual_tokens),
          actualDeductedTokens: toBigInt(row.actual_deducted_tokens),
          estimatedWriteoffDeductedTokens: toBigInt(row.estimated_writeoff_deducted_tokens),
          adjustmentsTokens: toBigInt(row.adjustments_tokens),
          activeReservedTokens: toBigInt(row.active_reserved_tokens),
          periodQuality: row.period_quality,
          claimedAt: row.claimed_at,
          snapshotWatermarkAt: row.snapshot_watermark_at,
        }
      : null;
    const breakerRow =
      breakerRows.find((b) => b.scope === "PERSONAL_GLOBAL_POOL_BREAKER") ??
      breakerRows.find(
        (b) =>
          b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
          b.principal_id === input.principal.id &&
          b.brand_id === brandId,
      ) ??
      breakerRows.find((b) => b.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && b.brand_id === brandId) ??
      null;

    return buildSpaceBrandSnapshot({
      brandId,
      periodMonth: input.targetMonth,
      currentMonth: input.currentMonth,
      period,
      principal: input.principal,
      blockingBreaker: breakerRow ? mapBreakerRow(breakerRow) : null,
      poolHealthy: input.poolHealthy,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      now: input.now,
    });
  });
}
