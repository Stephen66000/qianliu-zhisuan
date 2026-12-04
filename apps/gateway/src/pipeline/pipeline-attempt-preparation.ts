import {
  reserveAttemptQuota,
  releaseAttemptReservations,
  frozenMonthlyAuthorization,
  type MonthlyAttemptQuota,
} from "./attempt-quota-reservation.js";
import { EmployeeQuotaRepository, OperatingBillClosedError, type UpstreamAttempt } from "@qianliu/database";
import { parseQuotaBlockState, ROUTING_POLICY, SpaceDomainError, type RoutingCandidateInput } from "@qianliu/domain";
import {
  reservePersonalAttemptBudget,
  sendSpaceGuardError,
  spaceErrorClassification,
  verifyPersonalDispatchOnly,
} from "../space/space-unified-guard.js";
import {
  getCurrentInvocationAuthorization,
  type CurrentInvocationAuthorization,
} from "../auth/current-model-authorization.js";
import {
  finalizeRejectedAttemptBeforeUpstream,
  persistRejectedAttemptBeforeUpstreamEvidence,
} from "./attempt-usage-settlement.js";
import {
  hasCurrentKeyModelAuthorization,
  settleRevokedAttempt,
} from "./revoked-attempt-settlement.js";
import { publishFailedRequest } from "./pipeline-failure-settlement.js";
import { attemptDispatchGuard } from "./attempt-dispatch-guard.js";
import { finalizeDispatchCheckFailure } from "./dispatch-check-failure.js";
import {
  buildQuotaWindowPresentation,
  canonicalCodingPlanProvider,
  presentationFromStoredBlock,
} from "./quota-window-presentation.js";
import {
  runBestEffort,
} from "./runtime-controls.js";
import {
  invocationCandidateKey,
  type AttemptStepResult,
  type PipelineContext,
  type PipelineExecutionState,
  type RouteCandidateRow,
} from "./real-pipeline-types.js";

export interface PreparedAttempt {
  candidate: RoutingCandidateInput;
  probeLease: Awaited<ReturnType<PipelineContext["deps"]["poolRepo"]["acquireHalfOpenProbeLease"]>>;
  resourceConfig: RouteCandidateRow | undefined;
  invocationAuthorization: CurrentInvocationAuthorization;
  attempt: UpstreamAttempt;
  monthlyQuota?: MonthlyAttemptQuota;
  leaseId: string | null;
  grantId: string | null;
  reservedEstimate: bigint;
  reservedProjectedRemaining: bigint;
  /** CPQW（F4）：Attempt 实际调用时的资源/凭证代次快照。 */
  resourceVersion: number | null;
  credentialVersion: number | null;
  /** F2：PERSONAL 严格预算规划结果。 */
  inputUpperBound?: bigint;
  effectiveMaxTokens?: bigint;
  /** F1：PERSONAL 原子总预算预占行 ID。 */
  spaceBudgetReservationId?: string | null;
}

export type AttemptPreparationResult =
  | { kind: "READY"; value: PreparedAttempt }
  | { kind: "STOP"; result: AttemptStepResult };

async function rejectPersonalAttemptBeforeUpstream(
  context: PipelineContext,
  state: PipelineExecutionState,
  prepared: Pick<PreparedAttempt, "candidate" | "attempt" | "grantId" | "reservedEstimate" | "leaseId" | "probeLease" | "monthlyQuota">,
  error: unknown,
  dispatchNow: Date,
): Promise<void> {
  const { deps, principal, request, reply, requestId, traceId } = context;
  const { candidate, attempt, grantId, reservedEstimate, leaseId, probeLease, monthlyQuota } = prepared;
  if (error instanceof SpaceDomainError) {
    const classification = spaceErrorClassification(error);
    const personalQuotaSettlements = grantId
      ? [{
          grant_id: grantId,
          reserved_estimate: reservedEstimate,
          actual_deducted: 0n,
          ...(monthlyQuota ? {
            period_id: monthlyQuota.periodId,
            usage_id: monthlyQuota.usageId,
            usage_status: "RELEASED" as const,
          } : {}),
        }]
      : [];
    await finalizeRejectedAttemptBeforeUpstream({
      ledgerRepo: deps.ledgerRepo,
      requestId,
      enterpriseId: principal.enterpriseId,
      principalId: context.principalId,
      attemptId: attempt.id,
      attemptNo: state.attemptNo,
      resourceId: candidate.resourceId,
      resourceMode: candidate.mode,
      errorCode: error.code,
      attemptResult: {
        http_status: error.httpStatus,
        response_committed: false,
        finished_at: dispatchNow,
        error_classification: classification,
        error_code: error.code,
        switch_reason: null,
      },
      quotaSettlements: [...state.pendingQuotaSettlements, ...personalQuotaSettlements],
      releaseLeaseIds: [...state.pendingLeaseIds, ...(leaseId ? [leaseId] : [])],
      overage: state.requestOverage,
    });
    const probes = [...state.deferredResourceEffects.map((effect) => effect.probeLease), probeLease];
    for (const probe of probes) {
      if (probe) {
        await runBestEffort(request.log, "release personal dispatch rejected probe", () =>
          deps.poolRepo.releaseHalfOpenProbe(probe.resourceId, probe.acquiredAt));
      }
    }
    sendSpaceGuardError(reply, traceId, requestId, error);
    return;
  }
  await finalizeDispatchCheckFailure(context, state, prepared);
}

async function enforcePersonalAttemptDispatchGuard(
  context: PipelineContext,
  state: PipelineExecutionState,
  prepared: Pick<PreparedAttempt, "candidate" | "attempt" | "grantId" | "reservedEstimate" | "leaseId" | "probeLease" | "monthlyQuota">,
): Promise<boolean> {
  const { deps, principal } = context;
  if (principal.principalType !== "PERSONAL") return true;
  const dispatchNow = new Date(deps.now?.() ?? Date.now());
  try {
    await verifyPersonalDispatchOnly(principal, dispatchNow);
    return true;
  } catch (error) {
    await rejectPersonalAttemptBeforeUpstream(context, state, prepared, error, dispatchNow);
    return false;
  }
}

async function acquirePersonalBudgetReservation(
  context: PipelineContext,
  state: PipelineExecutionState,
  prepared: Pick<PreparedAttempt, "candidate" | "attempt" | "grantId" | "reservedEstimate" | "leaseId" | "probeLease" | "monthlyQuota" | "invocationAuthorization" | "inputUpperBound" | "effectiveMaxTokens">,
): Promise<{ ok: true; reservationId: string | null } | { ok: false }> {
  const { deps, principal, body, requestId } = context;
  if (principal.principalType !== "PERSONAL") return { ok: true, reservationId: null };
  const dispatchNow = new Date(deps.now?.() ?? Date.now());
  try {
    const reservationId = await reservePersonalAttemptBudget({
      db: deps.db,
      principal,
      body,
      candidate: prepared.candidate,
      billingRule: prepared.invocationAuthorization.billingRule,
      inputUpperBound: prepared.inputUpperBound ?? 0n,
      effectiveMaxTokens: prepared.effectiveMaxTokens ?? 8192n,
      requestId,
      attemptNo: state.attemptNo,
      upstreamAttemptId: prepared.attempt.id,
      now: dispatchNow,
    });
    return { ok: true, reservationId };
  } catch (error) {
    await rejectPersonalAttemptBeforeUpstream(context, state, prepared, error, dispatchNow);
    return { ok: false };
  }
}

async function createAndBindAttempt(input: {
  context: PipelineContext;
  state: PipelineExecutionState;
  candidate: RoutingCandidateInput;
  probeLease: PreparedAttempt["probeLease"];
  grantId: string | null;
  reservedEstimate: bigint;
  leaseId: string | null;
  monthlyQuota?: MonthlyAttemptQuota;
}): Promise<UpstreamAttempt | null> {
  const { context, state, candidate, probeLease, grantId, reservedEstimate, leaseId, monthlyQuota } = input;
  const { deps, principal, reply, requestId, traceId } = context;
  try {
    const attempt = await deps.ledgerRepo.createAttempt({
      ai_request_id: requestId,
      enterprise_id: principal.enterpriseId,
      attempt_no: state.attemptNo,
      provider_resource_id: candidate.resourceId,
      upstream_model: candidate.upstreamModel,
    });
    if (monthlyQuota) {
      await new EmployeeQuotaRepository(deps.db).bindEmployeeQuotaAttempt({
        enterpriseId: principal.enterpriseId,
        usageId: monthlyQuota.usageId,
        upstreamAttemptId: attempt.id,
      });
    }
    return attempt;
  } catch (error) {
    await releaseAttemptReservations(context, candidate.resourceId, probeLease, grantId, reservedEstimate, leaseId, monthlyQuota);
    if (!(error instanceof OperatingBillClosedError)) throw error;
    await publishFailedRequest(context, state, "OPERATING_BILL_CLOSED", "operating_bill_closed");
    reply.code(409).header("x-request-id", traceId).send({
      error: {
        message: "当前账期已结账，本次请求未访问上游",
        type: "invalid_request_error",
        code: "operating_bill_closed",
        param: null,
        retryable: false,
        request_id: requestId,
      },
    });
    return null;
  }
}

async function handleKeyRevokedBeforeUpstream(
  context: PipelineContext,
  state: PipelineExecutionState,
  input: {
    candidate: NonNullable<PipelineExecutionState["winner"]>["input"];
    attempt: { id: string };
    currentQuotaSettlements: NonNullable<Parameters<typeof finalizeRejectedAttemptBeforeUpstream>[0]["quotaSettlements"]>;
    leaseId: string | null;
    probeLease: { acquiredAt: Date } | null;
  },
): Promise<AttemptPreparationResult> {
  const { deps, principal, request, reply, requestId, traceId } = context;
  await finalizeRejectedAttemptBeforeUpstream({
    ledgerRepo: deps.ledgerRepo,
    requestId,
    enterpriseId: principal.enterpriseId,
    principalId: context.principalId,
    attemptId: input.attempt.id,
    attemptNo: state.attemptNo,
    resourceId: input.candidate.resourceId,
    resourceMode: input.candidate.mode,
    errorCode: "key_or_model_authorization_revoked",
    attemptResult: {
      http_status: 403,
      response_committed: false,
      finished_at: new Date(),
      error_classification: "DOWNSTREAM_AUTH_OR_QUOTA",
      error_code: "key_or_model_authorization_revoked",
      switch_reason: null,
    },
    quotaSettlements: [...state.pendingQuotaSettlements, ...input.currentQuotaSettlements],
    releaseLeaseIds: [...state.pendingLeaseIds, ...(input.leaseId ? [input.leaseId] : [])],
    overage: state.requestOverage,
  });
  if (input.probeLease) {
    await runBestEffort(request.log, "release revoked half-open probe", () =>
      deps.poolRepo.releaseHalfOpenProbe(input.candidate.resourceId, input.probeLease!.acquiredAt));
  }
  reply.code(403).header("x-request-id", traceId).send({
    error: {
      message: "Key 或模型授权在访问上游前已失效",
      type: "authentication_error",
      code: "key_or_model_authorization_revoked",
      param: "model",
      retryable: false,
      request_id: requestId,
    },
  });
  return { kind: "STOP", result: "RETURNED" };
}

async function handleAttemptDispatchBlock(
  context: PipelineContext,
  state: PipelineExecutionState,
  input: {
    dispatchBlock: NonNullable<Awaited<ReturnType<typeof attemptDispatchGuard>>>;
    candidate: NonNullable<PipelineExecutionState["winner"]>["input"];
    attempt: { id: string };
    currentQuotaSettlements: NonNullable<Parameters<typeof finalizeRejectedAttemptBeforeUpstream>[0]["quotaSettlements"]>;
    leaseId: string | null;
    probeLease: { acquiredAt: Date } | null;
  },
): Promise<AttemptPreparationResult> {
  const { deps, principal, request, reply, requestId, traceId } = context;
  const { dispatchBlock, candidate, attempt, currentQuotaSettlements, leaseId, probeLease } = input;
  if (dispatchBlock.finalAction === "SWITCH" && dispatchBlock.switchTargetResourceId && state.attemptNo < context.maxAttempts) {
    await persistRejectedAttemptBeforeUpstreamEvidence({
      ledgerRepo: deps.ledgerRepo,
      requestId,
      enterpriseId: principal.enterpriseId,
      principalId: context.principalId,
      attemptId: attempt.id,
      attemptNo: state.attemptNo,
      resourceId: candidate.resourceId,
      resourceMode: candidate.mode,
      attemptResult: {
        http_status: 409,
        response_committed: false,
        finished_at: new Date(),
        error_classification: "DOWNSTREAM_AUTH_OR_QUOTA",
        error_code: "dispatch_reselected_before_upstream",
        switch_reason: dispatchBlock.reasonCode,
      },
      quotaSettlements: currentQuotaSettlements,
      releaseLeaseIds: leaseId ? [leaseId] : [],
    });
    if (probeLease) {
      await runBestEffort(request.log, "release reselected probe", () =>
        deps.poolRepo.releaseHalfOpenProbe(candidate.resourceId, probeLease.acquiredAt));
    }
    state.triedResourceIds.add(candidate.resourceId);
    state.dispatchRecheckTarget = dispatchBlock.switchTargetResourceId;
    state.dispatchSatisfiedSwitch = {
      policyId: dispatchBlock.matchedPolicy!.id,
      policyVersion: dispatchBlock.matchedPolicy!.policyVersion,
      targetId: dispatchBlock.switchTargetResourceId,
    };
    return { kind: "STOP", result: "CONTINUE" };
  }
  const statusCode = dispatchBlock.finalAction === "REJECT" ? 403 : 429;
  await finalizeRejectedAttemptBeforeUpstream({
    ledgerRepo: deps.ledgerRepo,
    requestId,
    enterpriseId: principal.enterpriseId,
    principalId: context.principalId,
    attemptId: attempt.id,
    attemptNo: state.attemptNo,
    resourceId: candidate.resourceId,
    resourceMode: candidate.mode,
    errorCode: "dispatch_changed_before_upstream",
    attemptResult: {
      http_status: statusCode,
      response_committed: false,
      finished_at: new Date(),
      error_classification: "DOWNSTREAM_AUTH_OR_QUOTA",
      error_code: "dispatch_changed_before_upstream",
      switch_reason: null,
    },
    quotaSettlements: [...state.pendingQuotaSettlements, ...currentQuotaSettlements],
    releaseLeaseIds: [...state.pendingLeaseIds, ...(leaseId ? [leaseId] : [])],
    overage: state.requestOverage,
  });
  if (probeLease) {
    await runBestEffort(request.log, "release dispatch rejected probe", () =>
      deps.poolRepo.releaseHalfOpenProbe(candidate.resourceId, probeLease.acquiredAt));
  }
  reply.code(statusCode).header("x-request-id", traceId).send({
    error: {
      message: "当前时段调度策略禁止此调用，请稍后重试",
      type: "rate_limit_error",
      code: "dispatch_changed_before_upstream",
      retryable: true,
      request_id: requestId,
    },
  });
  return { kind: "STOP", result: "RETURNED" };
}

export async function prepareSelectedAttempt(
  context: PipelineContext,
  state: PipelineExecutionState,
): Promise<AttemptPreparationResult> {
  const { deps, principal, body, request, reply, requestId, traceId } = context;
  const candidate = state.winner!.input;
  const preflight = await prepareAttemptPreflight(context, state, candidate);
  if (preflight.kind === "STOP") return preflight;
  const { resourceVersion, credentialVersion } = preflight;
  const probeLease = candidate.probe
    ? await deps.poolRepo.acquireHalfOpenProbeLease(
      candidate.resourceId, new Date(), context.halfOpenProbeLeaseMs,
    )
    : null;
  if (candidate.probe && probeLease === null) {
    state.halfOpenProbeBusy = true;
    state.triedResourceIds.add(candidate.resourceId);
    return { kind: "STOP", result: "CONTINUE" };
  }
  await freezeRouteCandidates(context, state);

  const reserved = await reserveAttemptQuota(context, state, probeLease);
  if (reserved.kind === "STOP") return reserved;
  const {
    leaseId,
    grantId,
    reservedEstimate,
    reservedProjectedRemaining,
    monthlyQuota,
    inputUpperBound,
    effectiveMaxTokens,
  } = reserved;

  const currentQuotaSettlements = grantId ? [{ grant_id: grantId, reserved_estimate: reservedEstimate,
    actual_deducted: 0n, ...(monthlyQuota ? { period_id: monthlyQuota.periodId, usage_id: monthlyQuota.usageId } : {}) }] : [];
  const attempt = await createAndBindAttempt({
    context, state, candidate, probeLease, grantId, reservedEstimate, leaseId, monthlyQuota,
  });
  if (!attempt) return { kind: "STOP", result: "RETURNED" };

  if (!(await enforcePersonalAttemptDispatchGuard(context, state, {
    candidate, attempt, grantId, reservedEstimate, leaseId, probeLease, monthlyQuota,
  }))) {
    return { kind: "STOP", result: "RETURNED" };
  }

  const keyStillAuthorized = await hasCurrentKeyModelAuthorization(
    deps.db, principal.enterpriseId, context.principalId, principal.keyId, body.model,
  );
  if (!keyStillAuthorized) {
    return handleKeyRevokedBeforeUpstream(context, state, {
      candidate, attempt, currentQuotaSettlements, leaseId, probeLease,
    });
  }

  const resourceConfig = context.candidateByInvocationKey.get(invocationCandidateKey(candidate));
  const invocationAuthorization = await getCurrentInvocationAuthorization(deps.db, {
    enterpriseId: principal.enterpriseId,
    principalId: context.principalId,
    keyId: principal.keyId,
    modelAlias: body.model,
    routeId: candidate.routeId ?? resourceConfig?.routeId,
    providerCode: candidate.providerCode,
    resourceId: candidate.resourceId,
    upstreamModel: candidate.upstreamModel,
    allowHalfOpenProbe: probeLease !== null,
    now: new Date(),
  });
  if (!invocationAuthorization) {
    const rejection = await settleRevokedAttempt({
      db: deps.db,
      ledgerRepo: deps.ledgerRepo,
      quotaRepo: deps.quotaRepo,
      poolRepo: deps.poolRepo,
      log: request.log,
      enterpriseId: principal.enterpriseId,
      principalId: context.principalId,
      keyId: principal.keyId,
      modelAlias: body.model,
      requestId,
      attemptId: attempt.id,
      attemptNo: state.attemptNo,
      candidate,
      candidates: state.routeEligibleCandidates,
      triedResourceIds: state.triedResourceIds,
      affinityResourceId: context.affinityResourceId,
      maxAttempts: context.maxAttempts,
      grantId,
      monthlyQuota,
      reservedEstimate,
      leaseId,
      pendingQuotaSettlements: state.pendingQuotaSettlements,
      pendingLeaseIds: state.pendingLeaseIds,
      requestOverage: state.requestOverage,
      probeLease,
    });
    if (rejection.kind === "FAILOVER") {
      state.routeEligibleCandidates = rejection.remainingCandidates;
      return { kind: "STOP", result: "CONTINUE" };
    }
    reply.code(rejection.statusCode).header("x-request-id", traceId).send({
      error: {
        message: rejection.message,
        type: rejection.type,
        code: rejection.errorCode,
        param: "model",
        retryable: rejection.retryable,
        request_id: requestId,
      },
    });
    return { kind: "STOP", result: "RETURNED" };
  }
  let dispatchBlock: Awaited<ReturnType<typeof attemptDispatchGuard>>;
  try {
    dispatchBlock = await attemptDispatchGuard(context, state, candidate,
      invocationAuthorization.billingRule, invocationAuthorization.pricingAt, attempt.id);
  } catch {
    await finalizeDispatchCheckFailure(context, state, { candidate, attempt, grantId, reservedEstimate, leaseId, probeLease, monthlyQuota });
    return { kind: "STOP", result: "RETURNED" };
  }
  if (dispatchBlock) {
    return handleAttemptDispatchBlock(context, state, {
      dispatchBlock, candidate, attempt, currentQuotaSettlements, leaseId, probeLease,
    });
  }
  const frozenAuthorization = frozenMonthlyAuthorization(invocationAuthorization, monthlyQuota);
  const budgetReservation = await acquirePersonalBudgetReservation(context, state, {
    candidate,
    attempt,
    grantId,
    reservedEstimate,
    leaseId,
    probeLease,
    monthlyQuota,
    invocationAuthorization: frozenAuthorization,
    inputUpperBound,
    effectiveMaxTokens,
  });
  if (!budgetReservation.ok) {
    return { kind: "STOP", result: "RETURNED" };
  }

  return {
    kind: "READY",
    value: {
      candidate,
      probeLease,
      resourceConfig,
      invocationAuthorization: frozenAuthorization,
      attempt,
      leaseId,
      grantId,
      monthlyQuota,
      reservedEstimate,
      reservedProjectedRemaining,
      resourceVersion,
      credentialVersion,
      ...(inputUpperBound !== undefined ? { inputUpperBound } : {}),
      ...(effectiveMaxTokens !== undefined ? { effectiveMaxTokens } : {}),
      ...(budgetReservation.reservationId !== null
        ? { spaceBudgetReservationId: budgetReservation.reservationId }
        : {}),
    },
  };
}

async function freezeRouteCandidates(
  context: PipelineContext,
  state: PipelineExecutionState,
): Promise<void> {
  for (const scored of state.lastScored) {
    if (state.triedResourceIds.has(scored.input.resourceId) && !scored.selected) continue;
    await context.deps.ledgerRepo.createRouteCandidate({
      ai_request_id: context.requestId,
      enterprise_id: context.principal.enterpriseId,
      provider_resource_id: scored.input.resourceId,
      upstream_model: scored.input.upstreamModel,
      priority: scored.input.priority,
      weight: scored.input.weight,
      selected: scored.selected,
      score_factors: {
        factors: scored.factors,
        policy_version: ROUTING_POLICY.version,
        affinity_resource_id: context.affinityResourceId,
      },
      total_score: scored.totalScore.toFixed(6),
      reason_code: scored.reasonCode,
    });
  }
}

/**
 * Attempt 前置检查：PLAN_ONLY 最后防线、授权仍有效、资源/凭证代次快照
 * 与活跃 block 硬门禁（计划§5/§6/§7）。
 */
async function prepareAttemptPreflight(
  context: PipelineContext,
  state: PipelineExecutionState,
  candidate: RoutingCandidateInput,
): Promise<{ kind: "STOP"; result: AttemptStepResult } | { kind: "READY"; resourceVersion: number | null; credentialVersion: number | null }> {
  const { deps, principal, body } = context;
  // CPQW（F3）：PLAN_ONLY 在 Attempt 前的最后防线——任何路径都不向付费 API 生成 Attempt。
  if (context.planOnly && candidate.mode === "API") {
    state.triedResourceIds.add(candidate.resourceId);
    return { kind: "STOP", result: "BREAK" };
  }
  const grantStillActive = await deps.quotaRepo.hasActiveGrant({
    enterpriseId: principal.enterpriseId,
    principalId: context.principalId,
    provider: candidate.providerCode,
    modelAlias: body.model,
  });
  if (!grantStillActive) {
    state.grantRevokedDuringDispatch = true;
    state.triedResourceIds.add(candidate.resourceId);
    return { kind: "STOP", result: "CONTINUE" };
  }
  // CPQW（F4）：捕获实际调用时的资源/凭证代次，供耗尽故障条件提交核验。
  const resourceSnapshot = await deps.poolRepo.getResource(candidate.resourceId);
  // CPQW（F2 硬门禁）：Attempt 前检查活跃 block，不能只看 status；
  // 人工把 status 改回 DEGRADED 也不能穿透额度事实。
  if (candidate.mode === "CODING_PLAN"
    && resourceSnapshot !== null && resourceSnapshot !== undefined
    && resourceSnapshot.quota_block_state !== null) {
    applyQuotaBlockAdmissionStop(state, candidate, resourceSnapshot.quota_block_state);
    return { kind: "STOP", result: "BREAK" };
  }
  return {
    kind: "READY",
    resourceVersion: resourceSnapshot?.version ?? null,
    credentialVersion: resourceSnapshot?.credential_version ?? null,
  };
}

/**
 * CPQW：Attempt 前命中活跃 block 的终止态——沿用额度耗尽的状态位与
 * provider_quota_exhausted code，但呈现来自存储记录（EXHAUSTION_RECORD）。
 */
function applyQuotaBlockAdmissionStop(
  state: PipelineExecutionState,
  candidate: RoutingCandidateInput,
  rawBlock: Record<string, unknown>,
): void {
  state.quotaExhaustedDuringDispatch = true;
  state.quotaBlockAdmissionRejection = true;
  state.quotaExhaustedProviderCode = candidate.providerCode;
  const providerCode = canonicalCodingPlanProvider(candidate.providerCode);
  const stored = parseQuotaBlockState(rawBlock);
  state.quotaWindowPresentation = stored
    ? presentationFromStoredBlock({ block: stored, providerCode, now: new Date() })
    : buildQuotaWindowPresentation({ providerCode, windows: [], unknownWindow: true, now: new Date() });
  state.triedResourceIds.add(candidate.resourceId);
}
