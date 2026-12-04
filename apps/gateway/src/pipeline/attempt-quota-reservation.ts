import {
  EmployeeQuotaRepository,
  getPersonalQuotaAvailabilityPg,
  type HalfOpenProbeLease,
} from "@qianliu/database";
import { QUOTA_DECISION, SpaceDomainError, type BillingRule } from "@qianliu/domain";
import {
  getCurrentInvocationAuthorization,
  type CurrentInvocationAuthorization,
} from "../auth/current-model-authorization.js";
import {
  planPersonalTokenBudget,
  sendSpaceGuardError,
} from "../space/space-unified-guard.js";
import { computeBillingFromRule } from "./billing.js";
import {
  acquireConcurrencyLeaseWithWait,
  estimateRawTokens,
  latestProviderQuotaResetAt,
} from "./runtime-controls.js";
import type {
  AttemptStepResult,
  PipelineContext,
  PipelineExecutionState,
} from "./real-pipeline-types.js";

export interface MonthlyAttemptQuota {
  periodId: string;
  usageId: string;
  billingRule?: BillingRule;
  pricingAt?: number;
}

type QuotaReservationResult =
  | { kind: "STOP"; result: AttemptStepResult }
  | {
      kind: "READY_QUOTA";
      leaseId: string | null;
      monthlyQuota?: MonthlyAttemptQuota;
      grantId: string | null;
      reservedEstimate: bigint;
      reservedProjectedRemaining: bigint;
      inputUpperBound?: bigint;
      effectiveMaxTokens?: bigint;
    };

function computeReservePlan(
  isPersonal: boolean,
  mode: "API" | "CODING_PLAN",
  rawEstimate: bigint,
  auth: CurrentInvocationAuthorization | null,
  nowMs: number,
): { basis: "RAW_TOKEN" | "PLAN_QUOTA"; estimatedCost: bigint } {
  // R5：PERSONAL 个人权益始终按 RAW_TOKEN 计量与预占，绝不因首个/当前资源为 CODING_PLAN 而按倍率折算。
  if (isPersonal || mode === "API") {
    return { basis: "RAW_TOKEN", estimatedCost: rawEstimate };
  }
  const deducted = computeBillingFromRule(
    auth?.billingRule ?? null,
    mode,
    nowMs,
    { input: Number(rawEstimate), output: 0, cache: 0 },
  ).deductedQuota;
  return { basis: "PLAN_QUOTA", estimatedCost: BigInt(deducted ?? rawEstimate) };
}

async function releaseAndStopReservation(
  context: PipelineContext,
  state: PipelineExecutionState,
  resourceId: string,
  leaseId: string | null,
  probeLease: HalfOpenProbeLease | null,
  result: AttemptStepResult,
): Promise<QuotaReservationResult> {
  if (leaseId) await context.deps.quotaRepo.releaseLease(leaseId);
  if (probeLease) await context.deps.poolRepo.releaseHalfOpenProbe(resourceId, probeLease.acquiredAt);
  state.triedResourceIds.add(resourceId);
  return { kind: "STOP", result };
}

async function planPersonalAttemptReservation(input: {
  context: PipelineContext;
  state: PipelineExecutionState;
  candidate: PipelineExecutionState["winner"] extends infer W
    ? W extends { input: infer C } ? C : never
    : never;
  leaseId: string | null;
  probeLease: HalfOpenProbeLease | null;
  now: Date;
}): Promise<{ ok: true; estimatedCost: bigint; inputUpperBound: bigint; effectiveMaxTokens: bigint } | { ok: false; result: AttemptStepResult }> {
  const { context, state, candidate, leaseId, probeLease, now } = input;
  const { deps, principal, body, reply, requestId, traceId } = context;
  const availability = await getPersonalQuotaAvailabilityPg(deps.db, {
    enterpriseId: principal.enterpriseId,
    principalId: context.principalId,
    provider: candidate.providerCode,
    now,
  });
  if (!availability || !availability.hasGrant || !availability.period) {
    state.grantRevokedDuringDispatch = true;
    await releaseAndStopReservation(context, state, candidate.resourceId, leaseId, probeLease, "BREAK");
    return { ok: false, result: "BREAK" };
  }

  try {
    const plan = planPersonalTokenBudget({
      body,
      modelAlias: body.model,
      providerCode: candidate.providerCode,
      availableTokens: availability.availableTokens,
      allowOverage: availability.allowOverage,
      periodMonth: availability.period.period_key,
    });
    return {
      ok: true,
      estimatedCost: plan.attemptReserveTokens,
      inputUpperBound: plan.inputUpperBound,
      effectiveMaxTokens: plan.effectiveMaxTokens,
    };
  } catch (error) {
    if (error instanceof SpaceDomainError) {
      if (error.code === "QUOTA_EXHAUSTED") {
        state.quotaExhaustedDuringDispatch = true;
        state.quotaExhaustedProviderCode = candidate.providerCode;
        state.quotaExhaustedResetAt = availability.periodEnd?.toISOString() ?? null;
        await releaseAndStopReservation(context, state, candidate.resourceId, leaseId, probeLease, "BREAK");
        return { ok: false, result: "BREAK" };
      }
      await releaseAndStopReservation(context, state, candidate.resourceId, leaseId, probeLease, "RETURNED");
      await deps.ledgerRepo.updateRequestStatus(requestId, "FAILED", "CLIENT_INVALID", error.code);
      sendSpaceGuardError(reply, traceId, requestId, error);
      return { ok: false, result: "RETURNED" };
    }
    throw error;
  }
}

export async function reserveAttemptQuota(
  context: PipelineContext,
  state: PipelineExecutionState,
  probeLease: HalfOpenProbeLease | null,
): Promise<QuotaReservationResult> {
  const { deps, principal, body } = context;
  const candidate = state.winner!.input;
  const leaseId = candidate.mode === "CODING_PLAN" ? await acquireConcurrencyLeaseWithWait({
    quotaRepo: deps.quotaRepo,
    enterpriseId: principal.enterpriseId,
    providerResourceId: candidate.resourceId,
    aiRequestId: context.requestId,
    waitMs: context.capacityWaitMs,
    pollMs: context.capacityPollMs,
    leaseTtlMs: context.concurrencyLeaseTtlMs,
    cancelled: () => context.downstreamAbort.signal.aborted,
  }) : null;
  if (candidate.mode === "CODING_PLAN" && leaseId === null) {
    state.capacityWaitTimedOut = true;
    state.capacityRetryAfterMs = context.capacityPollMs;
    return releaseAndStopReservation(context, state, candidate.resourceId, null, probeLease, "CONTINUE");
  }
  const now = new Date(deps.now?.() ?? Date.now());
  const auth = await getCurrentInvocationAuthorization(deps.db, {
    enterpriseId: principal.enterpriseId, principalId: context.principalId, keyId: principal.keyId,
    modelAlias: body.model, routeId: candidate.routeId,
    providerCode: candidate.providerCode, resourceId: candidate.resourceId,
    upstreamModel: candidate.upstreamModel, allowHalfOpenProbe: probeLease !== null, now,
  });
  const isPersonal = principal.principalType === "PERSONAL";
  let basis: "RAW_TOKEN" | "PLAN_QUOTA";
  let estimatedCost: bigint;
  let inputUpperBound: bigint | undefined;
  let effectiveMaxTokens: bigint | undefined;
  const rawEstimate = estimateRawTokens(context.effectiveBody);
  if (isPersonal) {
    const personalPlan = await planPersonalAttemptReservation({
      context,
      state,
      candidate,
      leaseId,
      probeLease,
      now,
    });
    if (!personalPlan.ok) return { kind: "STOP", result: personalPlan.result };
    basis = "RAW_TOKEN";
    estimatedCost = personalPlan.estimatedCost;
    inputUpperBound = personalPlan.inputUpperBound;
    effectiveMaxTokens = personalPlan.effectiveMaxTokens;
  } else {
    ({ basis, estimatedCost } = computeReservePlan(false, candidate.mode, rawEstimate, auth, now.getTime()));
  }
  const monthly = await new EmployeeQuotaRepository(deps.db).reserveEmployeeQuota({
    enterpriseId: principal.enterpriseId, principalId: context.principalId,
    provider: candidate.providerCode, modelAlias: body.model, requestId: context.requestId,
    attemptNo: state.attemptNo, basis, estimatedCost, now,
  });
  // R2 防御：PERSONAL 绝不允许走企业 LEGACY + API 无额度放行分支或旧 quota_counter 兼容路径。
  if (isPersonal && monthly.mode !== "MONTHLY") {
    state.grantRevokedDuringDispatch = true;
    return releaseAndStopReservation(context, state, candidate.resourceId, leaseId, probeLease, "BREAK");
  }
  if (!isPersonal && monthly.mode === "LEGACY" && candidate.mode === "API") {
    return { kind: "READY_QUOTA", leaseId: null, grantId: null,
      reservedEstimate: 0n, reservedProjectedRemaining: 0n };
  }
  const reserve = monthly.mode === "MONTHLY" ? monthly : await deps.quotaRepo.reserveQuota({
    enterpriseId: principal.enterpriseId, principalId: context.principalId,
    provider: candidate.providerCode, modelAlias: body.model, estimatedCost: rawEstimate,
  });
  if (reserve.decision !== QUOTA_DECISION.ALLOW && reserve.decision !== QUOTA_DECISION.ALLOW_OVERAGE) {
    if (reserve.decision === QUOTA_DECISION.REJECT_EXHAUSTED) {
      state.quotaExhaustedDuringDispatch = true;
      state.quotaExhaustedProviderCode = candidate.providerCode;
      state.quotaExhaustedResetAt = monthly.periodEnd?.toISOString() ?? await latestProviderQuotaResetAt(
        deps.db, principal.enterpriseId, candidate.resourceId, new Date(context.requestStartedAt),
      );
    } else if (isPersonal) {
      state.grantRevokedDuringDispatch = true;
    }
    return releaseAndStopReservation(
      context, state, candidate.resourceId, leaseId, probeLease,
      reserve.decision === QUOTA_DECISION.REJECT_EXHAUSTED ? "BREAK" : "CONTINUE",
    );
  }
  const monthlyQuota = monthly.mode === "MONTHLY" && monthly.periodId && monthly.usageId
    ? {
        periodId: monthly.periodId,
        usageId: monthly.usageId,
        ...(auth && candidate.mode === "CODING_PLAN" ? { billingRule: auth.billingRule, pricingAt: auth.pricingAt } : {}),
      }
    : undefined;
  return {
    kind: "READY_QUOTA",
    leaseId,
    ...(monthlyQuota ? { monthlyQuota } : {}),
    grantId: reserve.grantId,
    reservedEstimate: reserve.reservedEstimate,
    reservedProjectedRemaining: reserve.gate.projectedRemaining,
    ...(inputUpperBound !== undefined ? { inputUpperBound } : {}),
    ...(effectiveMaxTokens !== undefined ? { effectiveMaxTokens } : {}),
  };
}

export async function releaseAttemptReservations(
  context: PipelineContext,
  resourceId: string,
  probeLease: HalfOpenProbeLease | null,
  grantId: string | null,
  reservedEstimate: bigint,
  leaseId: string | null,
  monthlyQuota?: MonthlyAttemptQuota | undefined,
): Promise<void> {
  if (monthlyQuota) await new EmployeeQuotaRepository(context.deps.db).settleEmployeeQuota({
    enterpriseId: context.principal.enterpriseId, usageId: monthlyQuota.usageId,
    periodId: monthlyQuota.periodId, actual: 0n, release: true,
  });
  else if (grantId) await context.deps.quotaRepo.releaseQuota(grantId, reservedEstimate);
  if (leaseId) await context.deps.quotaRepo.releaseLease(leaseId);
  if (probeLease) await context.deps.poolRepo.releaseHalfOpenProbe(resourceId, probeLease.acquiredAt);
}

export function frozenMonthlyAuthorization(
  authorization: CurrentInvocationAuthorization, monthlyQuota: MonthlyAttemptQuota | undefined,
): CurrentInvocationAuthorization {
  return monthlyQuota?.billingRule ? { ...authorization, billingRule: monthlyQuota.billingRule, pricingAt: monthlyQuota.pricingAt ?? authorization.pricingAt } : authorization;
}
