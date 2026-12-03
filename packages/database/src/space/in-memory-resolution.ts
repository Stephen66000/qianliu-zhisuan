import { randomUUID } from "node:crypto";
import { SpaceDomainError, type SpaceLedgerBrandId } from "@qianliu/domain";
import { recomputePeriodQualityInMemory, type InMemorySpaceState } from "./in-memory-state.js";
import type {
  SpaceBreakerRecord,
  SpaceStoreBreakerScope,
  SpaceStoreDisposition,
  SpaceUsageAttemptRecord,
} from "./types.js";

const MAX_AUTO_INVESTIGATION_ATTEMPTS = 3;

function resolveInMemorySubscriptionPeriodId(
  state: InMemorySpaceState,
  attempt: SpaceUsageAttemptRecord,
  accountingAt: Date,
): string | null {
  if (attempt.resourceMode !== "CODING_PLAN" || !attempt.providerResourceId) return null;
  const atMs = accountingAt.getTime();
  const candidates = [...state.corePipeline.subscriptionPeriods.values()]
    .filter(
      (p) =>
        p.enterpriseId === attempt.enterpriseId &&
        p.providerResourceId === attempt.providerResourceId &&
        p.reversedByEventId === null &&
        p.periodStart.getTime() <= atMs &&
        p.periodEndExclusive.getTime() > atMs,
    )
    .sort((a, b) => {
      const startDiff = b.periodStart.getTime() - a.periodStart.getTime();
      if (startDiff !== 0) return startDiff;
      const createdDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (createdDiff !== 0) return createdDiff;
      return b.id.localeCompare(a.id);
    });
  return candidates[0]?.id ?? null;
}

export function upsertInMemoryCoreLedger(
  state: InMemorySpaceState,
  input: {
    attempt: SpaceUsageAttemptRecord;
    inputTokens: bigint;
    outputTokens: bigint;
    cacheTokens: bigint;
    reasoningTokens: bigint;
    deductedQuota: bigint | null;
    totalDeductedQuota: bigint;
    apiCost: string | null;
    apiCostCurrency: string | null;
    apiCostStatus: string;
    usageQuality: string;
    httpStatus: number;
    requestStatus: string;
    errorCode: string | null;
    accountingAt?: Date;
    reconciledAt?: Date;
    now: Date;
  },
): void {
  const { attempt } = input;
  const accountingAt = input.accountingAt ?? attempt.createdAt;
  const reconciledAt = input.reconciledAt ?? input.now;
  const lease = state.corePipeline.concurrencyLeases.get(attempt.requestId);
  if (lease && lease.releasedAt === null) {
    lease.releasedAt = reconciledAt;
  }
  const upstreamAttemptId = attempt.upstreamAttemptId ?? attempt.id;
  const ua = state.corePipeline.upstreamAttempts.get(upstreamAttemptId);
  if (ua) {
    ua.httpStatus = input.httpStatus;
    ua.finishedAt = reconciledAt;
  }
  const req = state.corePipeline.aiRequests.get(attempt.requestId);
  if (req) {
    req.status = input.requestStatus;
    req.errorCode = input.errorCode;
  }
  const dedupKey = `${attempt.requestId}:attempt1`;
  const existingUe = state.corePipeline.usageEvents.get(dedupKey);
  const ueId = existingUe?.id ?? randomUUID();
  const usageCreatedAt = existingUe?.createdAt ?? accountingAt;
  state.corePipeline.usageEvents.set(dedupKey, {
    id: ueId,
    dedupKey,
    aiRequestId: attempt.requestId,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    cacheTokens: input.cacheTokens,
    reasoningTokens: input.reasoningTokens,
    usageQuality: input.usageQuality,
    createdAt: usageCreatedAt,
  });
  const existingLine = state.corePipeline.ledgerLines.get(ueId);
  const subscriptionPeriodId =
    existingLine?.subscriptionPeriodId ??
    resolveInMemorySubscriptionPeriodId(state, attempt, accountingAt);
  state.corePipeline.ledgerLines.set(ueId, {
    id: existingLine?.id ?? randomUUID(),
    aiRequestId: attempt.requestId,
    usageEventId: ueId,
    providerResourceId: attempt.providerResourceId ?? "",
    resourceMode: attempt.resourceMode,
    apiCost: input.apiCost,
    apiCostCurrency: input.apiCostCurrency,
    apiCostStatus: input.apiCostStatus,
    deductedQuota: input.deductedQuota,
    usageQuality: input.usageQuality,
    billingRuleId: attempt.billingRuleId ?? null,
    ruleVersion: attempt.billingRuleVersion ?? null,
    enterpriseId: attempt.enterpriseId,
    principalId: attempt.principalId,
    principalType: "PERSONAL",
    subscriptionPeriodId,
    settledAt: existingLine?.settledAt ?? accountingAt,
    createdAt: existingLine?.createdAt ?? usageCreatedAt,
  });
  const existingTx = state.corePipeline.ledgerTransactions.get(attempt.requestId);
  state.corePipeline.ledgerTransactions.set(attempt.requestId, {
    id: existingTx?.id ?? randomUUID(),
    aiRequestId: attempt.requestId,
    totalInputTokens: input.inputTokens,
    totalOutputTokens: input.outputTokens,
    totalApiCost: input.apiCost,
    totalDeductedQuota: input.totalDeductedQuota,
    apiCostStatus: input.apiCostStatus,
    usageQuality: input.usageQuality,
    status: "SETTLED",
    createdAt: existingTx?.createdAt ?? accountingAt,
  });
}

export function syncNotDispatchedInMemoryCore(
  state: InMemorySpaceState,
  attempt: SpaceUsageAttemptRecord,
  httpStatus: number,
  errorCode: string,
  now: Date,
): void {
  upsertInMemoryCoreLedger(state, {
    attempt,
    inputTokens: 0n,
    outputTokens: 0n,
    cacheTokens: 0n,
    reasoningTokens: 0n,
    deductedQuota: null,
    totalDeductedQuota: 0n,
    apiCost: attempt.resourceMode === "API" ? "0.00000000" : null,
    apiCostCurrency: null,
    apiCostStatus: attempt.resourceMode === "API" ? "CONFIRMED_ZERO_NO_UPSTREAM" : "NOT_APPLICABLE",
    usageQuality: "UNKNOWN",
    httpStatus,
    requestStatus: "FAILED",
    errorCode,
    accountingAt: attempt.createdAt,
    reconciledAt: now,
    now,
  });
}

export function syncUnknownInMemoryCore(
  state: InMemorySpaceState,
  attempt: SpaceUsageAttemptRecord,
  httpStatus: number,
  errorCode: string,
  now: Date,
): void {
  upsertInMemoryCoreLedger(state, {
    attempt,
    inputTokens: 0n,
    outputTokens: 0n,
    cacheTokens: 0n,
    reasoningTokens: 0n,
    deductedQuota: null,
    totalDeductedQuota: 0n,
    apiCost: null,
    apiCostCurrency: null,
    apiCostStatus: attempt.resourceMode === "API" ? "UNKNOWN_COST" : "NOT_APPLICABLE",
    usageQuality: "UNKNOWN",
    httpStatus,
    requestStatus: "FAILED",
    errorCode,
    accountingAt: attempt.createdAt,
    reconciledAt: now,
    now,
  });
}

export function openBreakerInMemory(
  state: InMemorySpaceState,
  input: {
    enterpriseId: string;
    scope: SpaceStoreBreakerScope;
    principalId?: string | null;
    brandId?: SpaceLedgerBrandId | null;
    providerResourceId?: string | null;
    periodMonth?: string | null;
    reason: string;
    evidenceJson?: Record<string, unknown> | null;
    openedBy: string;
    now?: Date;
  },
): SpaceBreakerRecord {
  const breaker: SpaceBreakerRecord = {
    id: randomUUID(),
    enterpriseId: input.enterpriseId,
    scope: input.scope,
    principalId: input.principalId ?? null,
    brandId: input.brandId ?? null,
    providerResourceId: input.providerResourceId ?? null,
    periodMonth: input.periodMonth ?? null,
    status: "OPEN",
    reason: input.reason,
    evidenceJson: input.evidenceJson ?? null,
    openedBy: input.openedBy,
    openedAt: input.now ?? new Date(),
    resolvedByAdminId: null,
    resolveReason: null,
    resolvedAt: null,
  };
  state.breakersById.set(breaker.id, breaker);
  return breaker;
}

export function resolveBreakerInMemory(
  state: InMemorySpaceState,
  input: { enterpriseId: string; breakerId: string; adminUserId: string; reason: string; now?: Date },
): SpaceBreakerRecord {
  const now = input.now ?? new Date();
  const breaker = state.breakersById.get(input.breakerId);
  if (!breaker || breaker.enterpriseId !== input.enterpriseId) {
    throw new SpaceDomainError(404, "NOT_FOUND", "熔断记录不存在");
  }
  if (breaker.status === "RESOLVED") return breaker;
  if (breaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" && breaker.principalId && breaker.brandId) {
    for (const attempt of state.attemptsById.values()) {
      if (
        attempt.principalId === breaker.principalId &&
        attempt.brandId === breaker.brandId &&
        attempt.reservationDisposition === "held"
      ) {
        throw new SpaceDomainError(409, "BREAKER_CONSERVATION_UNMET", "仍存在未处置的 held/UNKNOWN 占用，不能解除账务熔断");
      }
    }
    for (const period of state.periodsById.values()) {
      if (period.principalId !== breaker.principalId || period.brandId !== breaker.brandId) continue;
      if (period.activeReservedTokens !== 0n) {
        throw new SpaceDomainError(409, "BREAKER_CONSERVATION_UNMET", "账期存在残留 active_reserved_tokens，未通过预算守恒校验");
      }
    }
  }
  breaker.status = "RESOLVED";
  breaker.resolvedByAdminId = input.adminUserId;
  breaker.resolveReason = input.reason;
  breaker.resolvedAt = now;
  state.auditLogs.push({
    id: randomUUID(),
    enterpriseId: input.enterpriseId,
    adminUserId: input.adminUserId,
    action: "space_breaker.resolve",
    targetType: "space_circuit_breaker",
    targetId: breaker.id,
    changeSummary: { scope: breaker.scope, principal_id: breaker.principalId, brand_id: breaker.brandId, reason: input.reason },
    result: "SUCCESS",
    createdAt: now,
  });
  return breaker;
}

export function runUnknownInvestigationTickInMemory(
  state: InMemorySpaceState,
  now: Date,
): { investigatedCount: number; markedUnverifiableCount: number } {
  let investigatedCount = 0;
  let markedUnverifiableCount = 0;
  for (const attempt of state.attemptsById.values()) {
    if (attempt.usageEvidenceStatus !== "pending" || attempt.reservationDisposition !== "held") continue;
    investigatedCount += 1;
    attempt.investigationAttempts += 1;
    if (
      attempt.investigationAttempts >= MAX_AUTO_INVESTIGATION_ATTEMPTS ||
      now.getTime() >= attempt.autoInvestigationDeadlineAt.getTime()
    ) {
      attempt.usageEvidenceStatus = "unverifiable_unknown";
      markedUnverifiableCount += 1;
    }
  }
  return { investigatedCount, markedUnverifiableCount };
}

export function resolveUnknownAttemptInMemoryImpl(
  state: InMemorySpaceState,
  settleActual: (
    s: InMemorySpaceState,
    inp: {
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
  ) => { applied: boolean; adjustmentCreated: boolean },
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
  const now = input.now ?? new Date();
  const attempt = state.attemptsById.get(input.attemptId);
  if (!attempt) throw new SpaceDomainError(404, "NOT_FOUND", "attempt 不存在");
  if (attempt.reservationDisposition !== "held") {
    return attempt;
  }
  const period = state.periodsById.get(attempt.periodId)!;
  if (input.disposition === "written_off_estimated" && !input.estimatedWriteoffEnabled) {
    throw new SpaceDomainError(403, "INVALID_STATE", "当前政策未批准估算核销，禁止使用 written_off_estimated");
  }
  if (input.disposition === "settled_actual") {
    if (input.inputTokens === undefined || input.outputTokens === undefined) {
      throw new SpaceDomainError(400, "INVALID_REQUEST", "settled_actual 必须提供精确输入/输出 Token");
    }
    settleActual(state, {
      attemptId: attempt.id,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheTokens: input.cacheTokens,
      reasoningTokens: input.reasoningTokens,
      responseHttpStatus: 200,
      responseBody: { resolved: true },
      evidenceSource: input.actor,
      evidenceDigest: input.evidenceRef,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      now,
    });
  } else {
    period.activeReservedTokens =
      period.activeReservedTokens >= attempt.reservedTokens
        ? period.activeReservedTokens - attempt.reservedTokens
        : 0n;
    if (input.disposition === "released_unreached") {
      attempt.usageEvidenceStatus = "proven_not_dispatched";
      attempt.reservationDisposition = "released_unreached";
      attempt.actualRawTokens = 0n;
      syncNotDispatchedInMemoryCore(state, attempt, 499, "RELEASED_UNREACHED", now);
    } else if (input.disposition === "written_off_operator_absorbed") {
      attempt.usageEvidenceStatus = "unverifiable_unknown";
      attempt.reservationDisposition = "written_off_operator_absorbed";
      attempt.estimatedWriteoffTokens = 0n;
    } else {
      attempt.usageEvidenceStatus = "unverifiable_unknown";
      attempt.reservationDisposition = "written_off_estimated";
      attempt.estimatedWriteoffTokens = attempt.reservedTokens;
      period.estimatedWriteoffDeductedTokens += attempt.reservedTokens;
    }
    attempt.resolvedBy = input.actor;
    attempt.resolutionReason = input.reason;
    attempt.evidenceRef = input.evidenceRef;
    attempt.resolvedAt = now;
    period.snapshotWatermarkAt = now;
    recomputePeriodQualityInMemory(state, period);
  }
  if (input.adminUserId) {
    state.auditLogs.push({
      id: randomUUID(),
      enterpriseId: attempt.enterpriseId,
      adminUserId: input.adminUserId,
      action: "space_unknown.resolve",
      targetType: "space_usage_attempt",
      targetId: attempt.id,
      changeSummary: { disposition: input.disposition, reason: input.reason, evidence_ref: input.evidenceRef },
      result: "SUCCESS",
      createdAt: now,
    });
  }
  return attempt;
}
