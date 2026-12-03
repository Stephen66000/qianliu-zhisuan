import {
  SpaceDomainError,
  computeSpaceBrandLedgerMetrics,
  resolveSpaceMonth,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import type {
  SpaceBreakerRecord,
  SpaceIsolationPolicyRecord,
  SpacePeriodRecord,
  SpacePrincipalRecord,
  SpaceStoreBrandSnapshot,
  SpaceStoreEntitlementStatus,
  SpaceStoreOpenClaimConfig,
  SpaceStorePeriodQuality,
  SpaceStorePoolBudget,
  SpaceStoreServiceStatus,
} from "./types.js";

export const BRAND_MODELS: Record<SpaceLedgerBrandId, string[]> = {
  deepseek: ["qianliu-deepseek"],
  zhipu: ["ql-glm-5.2", "qianliu-zhipu"],
};

export const SPACE_MODEL_UPSTREAM: Record<string, string> = {
  "qianliu-deepseek": "deepseek-chat",
  "ql-glm-5.2": "glm-5.2",
  "qianliu-zhipu": "glm-5.2",
};

export const SPACE_CAMPAIGN_ID = "space_monthly_free_v1" as const;
export const SPACE_IDEMPOTENCY_REGEX = /^[A-Za-z0-9._:-]{16,128}$/;

export function computeServiceStatus(input: {
  principal: SpacePrincipalRecord | null;
  openConfig: SpaceStoreOpenClaimConfig;
  poolBudgetReady: boolean;
  inRollout: boolean;
  capReached: boolean;
  hasGlobalPoolBreaker: boolean;
}): SpaceStoreServiceStatus {
  if (
    input.principal &&
    (input.principal.status === "DISABLED" ||
      input.principal.archivedAt !== null ||
      input.principal.accountStatus === "disabled")
  ) {
    return "disabled";
  }
  if (!input.openConfig.spaceConsumptionEnabled) return "disabled";
  if (!input.poolBudgetReady || input.hasGlobalPoolBreaker) return "pool_paused";
  if (!input.openConfig.spaceEntitlementOpen || !input.openConfig.capAccounts || input.openConfig.capAccounts <= 0) {
    return "not_open";
  }
  if (input.openConfig.grayscaleMode === "allowlist" && !input.inRollout) {
    return "rollout_excluded";
  }
  if (input.capReached) return "cap_reached";
  return "open";
}

export function buildPendingSyncSnapshots(
  periodMonth: string,
  now: Date,
): SpaceStoreBrandSnapshot[] {
  const bounds = resolveSpaceMonth(periodMonth);
  const watermark = now.toISOString();
  return (["deepseek", "zhipu"] as const).map((brandId) => ({
    brand_id: brandId,
    period_month: bounds.periodMonth,
    period_start: bounds.periodStart.toISOString(),
    period_end: bounds.periodEnd.toISOString(),
    timezone: "Asia/Shanghai",
    quota_basis: "RAW_TOKEN",
    status: "sync_pending",
    claimed_at: null,
    policy_version: null,
    granted_tokens: "0",
    confirmed_actual_tokens: "0",
    actual_deducted_tokens: "0",
    estimated_writeoff_deducted_tokens: "0",
    adjustments_tokens: "0",
    active_reserved_tokens: "0",
    net_deducted_tokens: "0",
    net_balance_tokens: "0",
    available_tokens: "0",
    actual_overage_tokens: "0",
    budget_overcommit_tokens: "0",
    period_quality: "COMPLETE",
    active_breaker_id: null,
    active_breaker_scope: null,
    allowed_models: [...BRAND_MODELS[brandId]],
    snapshot_watermark_at: watermark,
  }));
}

export function buildSpaceBrandSnapshot(input: {
  brandId: SpaceLedgerBrandId;
  periodMonth: string;
  currentMonth: string;
  period: SpacePeriodRecord | null;
  principal: SpacePrincipalRecord;
  blockingBreaker: SpaceBreakerRecord | null;
  poolHealthy: boolean;
  estimatedWriteoffEnabled: boolean;
  now: Date;
}): SpaceStoreBrandSnapshot {
  const bounds = resolveSpaceMonth(input.periodMonth);
  const isPastMonth = bounds.periodMonth < input.currentMonth;
  const period = input.period;
  const counters = period
    ? {
        grantedTokens: period.grantedTokens,
        confirmedActualTokens: period.confirmedActualTokens,
        actualDeductedTokens: period.actualDeductedTokens,
        estimatedWriteoffDeductedTokens: period.estimatedWriteoffDeductedTokens,
        adjustmentsTokens: period.adjustmentsTokens,
        activeReservedTokens: period.activeReservedTokens,
        estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      }
    : {
        grantedTokens: 0n,
        confirmedActualTokens: 0n,
        actualDeductedTokens: 0n,
        estimatedWriteoffDeductedTokens: 0n,
        adjustmentsTokens: 0n,
        activeReservedTokens: 0n,
        estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      };
  const metrics = computeSpaceBrandLedgerMetrics(counters);
  const availableTokens = isPastMonth ? 0n : metrics.availableTokens;

  let status: SpaceStoreEntitlementStatus;
  if (
    input.principal.status === "DISABLED" ||
    input.principal.archivedAt !== null ||
    input.principal.accountStatus === "disabled"
  ) {
    status = "principal_disabled";
  } else if (
    input.blockingBreaker &&
    (input.blockingBreaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" ||
      input.blockingBreaker.scope === "CHANNEL_OR_BRAND_POOL_BREAKER")
  ) {
    status = "breaker_blocked";
  } else if (!input.poolHealthy || input.blockingBreaker?.scope === "PERSONAL_GLOBAL_POOL_BREAKER") {
    status = "pool_paused";
  } else if (!period) {
    status = isPastMonth ? "expired" : "claimable";
  } else if (isPastMonth) {
    status = "expired";
  } else if (availableTokens <= 0n) {
    status = "exhausted";
  } else {
    status = "active";
  }

  const periodQuality: SpaceStorePeriodQuality = period?.periodQuality ?? "COMPLETE";
  const watermark = (period?.snapshotWatermarkAt ?? input.now).toISOString();

  return {
    brand_id: input.brandId,
    period_month: bounds.periodMonth,
    period_start: bounds.periodStart.toISOString(),
    period_end: bounds.periodEnd.toISOString(),
    timezone: "Asia/Shanghai",
    quota_basis: "RAW_TOKEN",
    status,
    claimed_at: period ? period.claimedAt.toISOString() : null,
    policy_version: period ? period.policyVersion : null,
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
    period_quality: periodQuality,
    active_breaker_id: input.blockingBreaker?.id ?? null,
    active_breaker_scope: input.blockingBreaker?.scope ?? null,
    allowed_models: [...BRAND_MODELS[input.brandId]],
    snapshot_watermark_at: watermark,
  };
}

export const DEFAULT_SHARED_SNAPSHOT_MAX_AGE_MS = 15 * 60_000;

function isSharedCandidateEligible(
  candidate: SpaceIsolationPolicyRecord,
  poolBudget: SpaceStorePoolBudget,
  personalInflightCount: number,
  personalRpmCount: number,
  nowMs: number,
): boolean {
  if (candidate.isolationTier === "DEDICATED_UPSTREAM_ACCOUNT") {
    return true;
  }
  if (candidate.snapshotExpired || candidate.sharedPoolBalanceUncertain) {
    return false;
  }
  if (candidate.snapshotCollectedAt) {
    const maxAgeMs = candidate.snapshotMaxAgeMs ?? DEFAULT_SHARED_SNAPSHOT_MAX_AGE_MS;
    const ageMs = nowMs - candidate.snapshotCollectedAt.getTime();
    if (ageMs > maxAgeMs || ageMs < -60_000) {
      return false;
    }
  }
  if (
    (candidate.resourceMode === "API" || candidate.enterpriseReservedBalanceFloor > 0n) &&
    candidate.currentBalance === undefined
  ) {
    return false;
  }
  if (candidate.resourceMode === "CODING_PLAN" && candidate.currentPlanQuotaRemaining === undefined) {
    return false;
  }
  if (
    (candidate.resourceMode === "API" || candidate.enterpriseReservedBalanceFloor > 0n) &&
    candidate.currentBalance !== undefined
  ) {
    const reqCost = candidate.currentRequestCostCnyMicro ?? 0n;
    const remaining = candidate.currentBalance - (candidate.inFlightRiskCostCnyMicro ?? 0n) - reqCost;
    const ok =
      reqCost > 0n
        ? remaining >= candidate.enterpriseReservedBalanceFloor
        : remaining > candidate.enterpriseReservedBalanceFloor;
    if (!ok) return false;
  }
  if (candidate.resourceMode === "CODING_PLAN") {
    const reqPlan = candidate.currentRequestPlanQuota ?? 0n;
    const remainingPlan = candidate.currentPlanQuotaRemaining! - (candidate.inFlightRiskPlanQuota ?? 0n) - reqPlan;
    const ok =
      reqPlan > 0n
        ? remainingPlan >= candidate.enterpriseReservedPlanQuota
        : remainingPlan > candidate.enterpriseReservedPlanQuota;
    if (!ok) return false;
  }
  const concCeiling = Math.max(
    0,
    (candidate.sharedMaxConcurrency ?? poolBudget.maxConcurrency) - candidate.enterpriseReservedConcurrency,
  );
  const rpmCeiling = Math.max(
    0,
    (candidate.sharedRpmLimit ?? poolBudget.rpmLimit) - candidate.enterpriseReservedRpm,
  );
  const concurrencyUsed = candidate.currentSharedConcurrencyUsed ?? personalInflightCount;
  const rpmUsed = candidate.currentSharedRpmUsed ?? personalRpmCount;
  return concurrencyUsed + 1 <= concCeiling && rpmUsed < rpmCeiling;
}

export function selectPersonalIsolationCandidate(params: {
  candidates: SpaceIsolationPolicyRecord[];
  brandId: SpaceLedgerBrandId;
  poolBudget: SpaceStorePoolBudget;
  personalInflightCount: number;
  personalRpmCount: number;
  now?: Date;
}): SpaceIsolationPolicyRecord {
  const nowMs = (params.now ?? new Date()).getTime();
  const verified = params.candidates.filter((p) => p.upstreamIsolationVerified && p.publicOpen);
  if (verified.length === 0) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人服务通道未完成上游隔离核验或暂未开放",
      { retryAfter: 30, details: { brand_id: params.brandId } },
    );
  }
  const matched = verified.find((candidate) =>
    isSharedCandidateEligible(
      candidate,
      params.poolBudget,
      params.personalInflightCount,
      params.personalRpmCount,
      nowMs,
    ),
  );
  if (matched) {
    return matched;
  }
  throw new SpaceDomainError(
    503,
    "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
    "个人可用上游容量触及企业保留底线或快照缺失过期，已暂停个人调用",
    { retryAfter: 10, details: { brand_id: params.brandId, reason: "enterprise_reserve_floor" } },
  );
}
