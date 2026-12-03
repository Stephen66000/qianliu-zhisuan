import { randomUUID } from "node:crypto";
import {
  computeActualPoolCost,
  computeActualPoolCostFromRule,
  computeSpaceBrandLedgerMetrics,
  normalizeSpaceUsage,
  rehydrateFrozenBillingRule,
} from "@qianliu/domain";
import { recomputePeriodQualityInMemory, type InMemorySpaceState } from "./in-memory-state.js";
import { reserveAttemptInMemory, updateIdempotencyByRequestId } from "./in-memory-accounting-reserve.js";
import {
  openBreakerInMemory,
  resolveBreakerInMemory,
  resolveUnknownAttemptInMemoryImpl,
  runUnknownInvestigationTickInMemory,
  syncNotDispatchedInMemoryCore,
  syncUnknownInMemoryCore,
  upsertInMemoryCoreLedger,
} from "./in-memory-resolution.js";
import type { SpaceStoreDisposition, SpaceUsageAttemptRecord } from "./types.js";

export {
  openBreakerInMemory,
  reserveAttemptInMemory,
  resolveBreakerInMemory,
  runUnknownInvestigationTickInMemory,
  syncNotDispatchedInMemoryCore,
  syncUnknownInMemoryCore,
  updateIdempotencyByRequestId,
};

function resolveActualPoolCostForInMemory(
  state: InMemorySpaceState,
  attempt: SpaceUsageAttemptRecord,
  normalized: ReturnType<typeof normalizeSpaceUsage>,
): {
  actualCostCnyMicro: bigint | null;
  actualPlanQuota: bigint | null;
  actualApiCost: string | null;
  actualCurrency: string | null;
} {
  const frozenRule = rehydrateFrozenBillingRule(attempt.billingRuleSnapshot);
  if (frozenRule) {
    return computeActualPoolCostFromRule({
      resourceMode: attempt.resourceMode,
      usage: normalized,
      rule: frozenRule,
    });
  }
  if (state.requireBillingRules || state.billingRulesByEnterprise.has(attempt.enterpriseId)) {
    const isZero = normalized.rawTokens === 0n && normalized.cacheTokens === 0n;
    return isZero
      ? {
          actualCostCnyMicro: 0n,
          actualPlanQuota: 0n,
          actualApiCost: attempt.resourceMode === "API" ? "0.00000000" : null,
          actualCurrency: null,
        }
      : { actualCostCnyMicro: null, actualPlanQuota: null, actualApiCost: null, actualCurrency: null };
  }
  const legacy = computeActualPoolCost({
    brandId: attempt.brandId,
    resourceMode: attempt.resourceMode,
    usage: normalized,
  });
  return {
    actualCostCnyMicro: legacy.actualCostCnyMicro,
    actualPlanQuota: legacy.actualPlanQuota,
    actualApiCost: null,
    actualCurrency: null,
  };
}

function recordLedgerAnomalyBreakerIfNeeded(
  state: InMemorySpaceState,
  params: {
    attempt: SpaceUsageAttemptRecord;
    rawTokens: bigint;
    grantedTokens: bigint;
    actualOverageTokens: bigint;
    netBalanceTokens: bigint;
    reservedUnderflow: boolean;
    now: Date;
  },
): void {
  const { attempt, rawTokens, grantedTokens, actualOverageTokens, netBalanceTokens, reservedUnderflow, now } = params;
  const anomalyReasons: string[] = [];
  if (reservedUnderflow) anomalyReasons.push("reserved_underflow");
  if (rawTokens > attempt.reservedTokens) anomalyReasons.push("actual_exceeded_reserved");
  if (actualOverageTokens > 0n) anomalyReasons.push("actual_overage");
  if (netBalanceTokens < 0n) anomalyReasons.push("negative_net_balance");
  if (anomalyReasons.length === 0) return;

  const hasOpen = [...state.breakersById.values()].some(
    (b) =>
      b.enterpriseId === attempt.enterpriseId &&
      b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
      b.principalId === attempt.principalId &&
      b.brandId === attempt.brandId &&
      b.status === "OPEN",
  );
  if (hasOpen) return;

  openBreakerInMemory(state, {
    enterpriseId: attempt.enterpriseId,
    scope: "ACCOUNT_BRAND_LEDGER_ANOMALY",
    principalId: attempt.principalId,
    brandId: attempt.brandId,
    providerResourceId: attempt.providerResourceId,
    periodMonth: attempt.periodMonth,
    reason: anomalyReasons.join(","),
    evidenceJson: {
      attempt_id: attempt.id,
      request_id: attempt.requestId,
      reserved_tokens: String(attempt.reservedTokens),
      actual_raw_tokens: String(rawTokens),
      granted_tokens: String(grantedTokens),
      actual_overage_tokens: String(actualOverageTokens),
      net_balance_tokens: String(netBalanceTokens),
      reserved_underflow: reservedUnderflow,
    },
    openedBy: "system:ledger-guard",
    now,
  });
}

export function settleAttemptActualInMemory(
  state: InMemorySpaceState,
  input: {
    attemptId: string;
    inputTokens: number;
    outputTokens: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    responseHttpStatus: number;
    responseBody: Record<string, unknown>;
    evidenceSource: string;
    evidenceDigest: string;
    estimatedWriteoffEnabled: boolean;
    now?: Date;
  },
): { applied: boolean; adjustmentCreated: boolean } {
  const now = input.now ?? new Date();
  const attempt = state.attemptsById.get(input.attemptId);
  if (!attempt) throw new Error(`attempt_not_found:${input.attemptId}`);
  const period = state.periodsById.get(attempt.periodId)!;
  const normalized = normalizeSpaceUsage({
    input: input.inputTokens,
    output: input.outputTokens,
    cache: input.cacheTokens,
    reasoning: input.reasoningTokens,
  });

  if (attempt.usageEvidenceStatus === "confirmed_actual") {
    return { applied: false, adjustmentCreated: false };
  }

  const poolCost = resolveActualPoolCostForInMemory(state, attempt, normalized);

  let adjustmentCreated = false;
  let reservedUnderflow = false;
  if (attempt.reservationDisposition === "held") {
    if (period.activeReservedTokens < attempt.reservedTokens) {
      reservedUnderflow = true;
      period.activeReservedTokens = 0n;
    } else {
      period.activeReservedTokens -= attempt.reservedTokens;
    }
    period.confirmedActualTokens += normalized.rawTokens;
    period.actualDeductedTokens += normalized.rawTokens;
    attempt.usageEvidenceStatus = "confirmed_actual";
    attempt.reservationDisposition = "settled_actual";
  } else if (
    attempt.reservationDisposition === "written_off_operator_absorbed" ||
    attempt.reservationDisposition === "written_off_estimated"
  ) {
    const dedupeKey = `${attempt.id}::${input.evidenceSource}::${input.evidenceDigest}`;
    if (state.adjustmentsByDedupeKey.has(dedupeKey)) {
      return { applied: false, adjustmentCreated: false };
    }
    const adjTokens =
      attempt.reservationDisposition === "written_off_operator_absorbed"
        ? normalized.rawTokens
        : attempt.estimatedWriteoffTokens;
    state.adjustmentsByDedupeKey.set(dedupeKey, {
      id: randomUUID(),
      enterpriseId: attempt.enterpriseId,
      principalId: attempt.principalId,
      periodId: period.id,
      originalAttemptId: attempt.id,
      evidenceSource: input.evidenceSource,
      evidenceDigest: input.evidenceDigest,
      adjustmentTokens: adjTokens,
      reason:
        attempt.reservationDisposition === "written_off_operator_absorbed"
          ? "operator_absorbed_late_evidence_waiver"
          : "estimated_writeoff_late_evidence_reversal",
      evidenceRef: input.evidenceDigest,
      actorOrRuleVersion: input.evidenceSource,
      createdAt: now,
    });
    adjustmentCreated = true;
    period.confirmedActualTokens += normalized.rawTokens;
    period.actualDeductedTokens += normalized.rawTokens;
    period.adjustmentsTokens += adjTokens;
    attempt.usageEvidenceStatus = "confirmed_actual";
    if (attempt.reservationDisposition === "written_off_estimated") {
      attempt.reservationDisposition = "settled_actual";
    }
  } else {
    return { applied: false, adjustmentCreated: false };
  }

  attempt.actualInputTokens = normalized.inputTokens;
  attempt.actualOutputTokens = normalized.outputTokens;
  attempt.actualCacheTokens = normalized.cacheTokens;
  attempt.actualReasoningTokens = normalized.reasoningTokens;
  attempt.actualRawTokens = normalized.rawTokens;
  attempt.actualCostCnyMicro = poolCost.actualCostCnyMicro;
  attempt.actualPlanQuota = poolCost.actualPlanQuota;
  attempt.actualApiCost = poolCost.actualApiCost;
  attempt.actualApiCostCurrency = poolCost.actualCurrency;
  attempt.settledAt = now;
  period.snapshotWatermarkAt = now;
  recomputePeriodQualityInMemory(state, period);
  updateIdempotencyByRequestId(state, attempt.requestId, "SUCCEEDED", input.responseHttpStatus, input.responseBody, now);

  const isErrorZero =
    input.responseHttpStatus >= 400 &&
    normalized.inputTokens === 0n &&
    normalized.outputTokens === 0n &&
    normalized.cacheTokens === 0n;
  const apiCostStatus =
    attempt.resourceMode === "CODING_PLAN"
      ? "NOT_APPLICABLE"
      : isErrorZero
        ? "CONFIRMED_ZERO_NO_UPSTREAM"
        : poolCost.actualApiCost !== null && poolCost.actualCurrency !== null
          ? "PRICED_USAGE"
          : "UNKNOWN_COST";
  upsertInMemoryCoreLedger(state, {
    attempt,
    inputTokens: normalized.inputTokens,
    outputTokens: normalized.outputTokens,
    cacheTokens: normalized.cacheTokens,
    reasoningTokens: normalized.reasoningTokens,
    deductedQuota: attempt.resourceMode === "CODING_PLAN" ? poolCost.actualPlanQuota : null,
    totalDeductedQuota: attempt.resourceMode === "CODING_PLAN" ? (poolCost.actualPlanQuota ?? 0n) : 0n,
    apiCost: isErrorZero ? "0.00000000" : poolCost.actualApiCost,
    apiCostCurrency: isErrorZero ? null : poolCost.actualCurrency,
    apiCostStatus,
    usageQuality: isErrorZero ? "UNKNOWN" : "PROVIDER_REPORTED",
    httpStatus: input.responseHttpStatus,
    requestStatus: isErrorZero ? "FAILED" : "SUCCEEDED",
    errorCode: input.responseHttpStatus >= 400 ? `HTTP_${input.responseHttpStatus}` : null,
    accountingAt: attempt.createdAt,
    reconciledAt: now,
    now,
  });

  const postMetrics = computeSpaceBrandLedgerMetrics({
    ...period,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
  });
  recordLedgerAnomalyBreakerIfNeeded(state, {
    attempt,
    rawTokens: normalized.rawTokens,
    grantedTokens: period.grantedTokens,
    actualOverageTokens: postMetrics.actualOverageTokens,
    netBalanceTokens: postMetrics.netBalanceTokens,
    reservedUnderflow,
    now,
  });

  return { applied: true, adjustmentCreated };
}

export function resolveUnknownAttemptInMemory(
  state: InMemorySpaceState,
  input: {
    attemptId: string;
    disposition: Exclude<SpaceStoreDisposition, "held">;
    inputTokens?: number;
    outputTokens?: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    actor: string;
    reason: string;
    evidenceRef: string;
    estimatedWriteoffEnabled: boolean;
    adminUserId?: string;
    now?: Date;
  },
): SpaceUsageAttemptRecord {
  return resolveUnknownAttemptInMemoryImpl(state, settleAttemptActualInMemory, input);
}
