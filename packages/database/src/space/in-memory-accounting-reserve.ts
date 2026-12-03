import { randomUUID } from "node:crypto";
import {
  SpaceDomainError,
  computeSpaceBrandLedgerMetrics,
  planStrictSpaceTokenBudget,
  resolveSpaceMonth,
} from "@qianliu/domain";
import { SPACE_CAMPAIGN_ID, SPACE_IDEMPOTENCY_REGEX, SPACE_MODEL_UPSTREAM } from "./snapshot-builder.js";
import { findOpenBreakerInMemory, type InMemorySpaceState } from "./in-memory-state.js";
import { checkPoolBudgetAndLimitsInMemory, selectPersonalResourceInMemory } from "./in-memory-pool-guard.js";
import type { SpaceReserveInput, SpaceReserveResult, SpaceUsageAttemptRecord } from "./types.js";

const AUTO_INVESTIGATION_DEADLINE_MS = 300_000;
const MANUAL_RESOLUTION_DEADLINE_MS = 72 * 3600_000;
const GATEWAY_IDEMPOTENCY_TTL_MS = 86_400 * 1000;

export function reserveAttemptInMemory(
  state: InMemorySpaceState,
  input: SpaceReserveInput,
): SpaceReserveResult {
  const now = input.now ?? new Date();
  if (!SPACE_IDEMPOTENCY_REGEX.test(input.idempotencyKey)) {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "缺少或格式非法的 Idempotency-Key");
  }
  const pid = state.principalIdByAccount.get(`${input.issuer}::${input.accountId}`);
  const principal = pid ? state.principalsById.get(pid) ?? null : null;
  if (!principal) {
    throw new SpaceDomainError(409, "PRINCIPAL_SYNC_PENDING", "个人主体尚未同步准备就绪");
  }

  const idemKey = `${principal.id}::${input.idempotencyKey}`;
  const existingIdem = state.gatewayIdempotency.get(idemKey);
  if (existingIdem) {
    if (existingIdem.expiresAt.getTime() <= now.getTime()) {
      throw new SpaceDomainError(409, "IDEMPOTENCY_KEY_EXPIRED", "幂等键已超过 24 小时有效期，请生成新键重试", {
        details: { idempotency_key: input.idempotencyKey, expired_at: existingIdem.expiresAt.toISOString() },
      });
    }
    if (existingIdem.requestHash !== input.requestHash) {
      throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 Idempotency-Key 不允许提交不同请求载荷");
    }
    if (existingIdem.status === "IN_PROGRESS") {
      throw new SpaceDomainError(409, "IDEMPOTENCY_IN_PROGRESS", "同幂等键请求正在执行中，请稍后查询恢复", {
        retryAfter: 2,
        details: { request_id: existingIdem.requestId },
      });
    }
    return {
      kind: "replayed",
      httpStatus: existingIdem.httpStatus ?? 200,
      body: existingIdem.responseSnapshot ?? {},
    };
  }

  if (!input.openConfig.spaceConsumptionEnabled) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人模型服务当前已暂停");
  }
  if (principal.status === "DISABLED" || principal.archivedAt !== null || principal.accountStatus === "disabled") {
    throw new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用或归档");
  }
  const breaker = findOpenBreakerInMemory(state, input.enterpriseId, principal.id, input.brandId);
  if (breaker) {
    if (breaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY") {
      throw new SpaceDomainError(503, "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN", "该账号品牌存在未解除的账务异常熔断", {
        details: { breaker_id: breaker.id, scope: breaker.scope, brand_id: input.brandId },
      });
    }
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人服务总盘或品牌通道已熔断暂停", {
      retryAfter: 30,
      details: { breaker_id: breaker.id, scope: breaker.scope, brand_id: input.brandId },
    });
  }
  if (!input.poolBudget) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人运营总盘预算未配置，拒绝新请求");
  }

  const month = resolveSpaceMonth(now);
  const periodId = state.periodIdByUnique.get(`${principal.id}::${SPACE_CAMPAIGN_ID}::${input.brandId}::${month.periodMonth}`);
  const period = periodId ? state.periodsById.get(periodId) ?? null : null;
  if (!period) {
    throw new SpaceDomainError(403, "ENTITLEMENT_NOT_CLAIMED", `尚未领取 ${month.periodMonth} 月度的 ${input.brandId} 个人权益`, {
      details: { brand_id: input.brandId, period_month: month.periodMonth, entitlement_status: "claimable" },
    });
  }

  const metrics = computeSpaceBrandLedgerMetrics({ ...period, estimatedWriteoffEnabled: input.estimatedWriteoffEnabled });
  const plan = planStrictSpaceTokenBudget(
    {
      model: input.modelAlias,
      brandId: input.brandId,
      messages: input.messages,
      tools: input.tools,
      tool_choice: input.toolChoice,
      max_tokens: input.maxTokens,
      min_tokens: input.minTokens,
      reasoning_effort: input.reasoningEffort,
      thinking: input.thinking,
    },
    metrics.availableTokens,
    month.periodMonth,
  );

  const upstreamModel =
    input.upstreamModel?.trim() ||
    SPACE_MODEL_UPSTREAM[input.modelAlias] ||
    (input.brandId === "deepseek" ? "deepseek-chat" : "glm-5.2");
  const resource = selectPersonalResourceInMemory(state, {
    enterpriseId: input.enterpriseId,
    brandId: input.brandId,
    upstreamModel,
    inputUpperBound: plan.inputUpperBound,
    effectiveMaxTokens: plan.effectiveMaxTokens,
    poolBudget: input.poolBudget,
    now,
  });

  const reserveCostCnyMicro = resource.currentRequestCostCnyMicro ?? 0n;
  const reservePlanQuota = resource.currentRequestPlanQuota ?? 0n;
  checkPoolBudgetAndLimitsInMemory(
    state,
    input.enterpriseId,
    input.brandId,
    reserveCostCnyMicro,
    reservePlanQuota,
    input.poolBudget,
    now,
  );

  const requestId = randomUUID();
  const attemptId = randomUUID();
  const attempt: SpaceUsageAttemptRecord = {
    id: attemptId,
    enterpriseId: input.enterpriseId,
    principalId: principal.id,
    periodId: period.id,
    periodMonth: period.periodMonth,
    brandId: input.brandId,
    modelAlias: input.modelAlias,
    providerResourceId: resource.providerResourceId,
    resourceMode: resource.resourceMode,
    requestId,
    attemptNo: 1,
    reservedTokens: plan.attemptReserveTokens,
    inputUpperBound: plan.inputUpperBound,
    effectiveMaxTokens: plan.effectiveMaxTokens,
    reservedCostCnyMicro: reserveCostCnyMicro,
    reservedPlanQuota: reservePlanQuota,
    billingRuleId: resource.billingRuleId ?? null,
    billingRuleVersion: resource.billingRuleVersion ?? null,
    billingRuleSnapshot: resource.billingRuleSnapshot ?? null,
    actualApiCost: null,
    actualApiCostCurrency: null,
    upstreamAttemptId: attemptId,
    usageEvidenceStatus: "pending",
    reservationDisposition: "held",
    actualInputTokens: null,
    actualOutputTokens: null,
    actualCacheTokens: null,
    actualReasoningTokens: null,
    actualRawTokens: null,
    actualCostCnyMicro: null,
    actualPlanQuota: null,
    estimatedWriteoffTokens: 0n,
    investigationAttempts: 0,
    autoInvestigationDeadlineAt: new Date(now.getTime() + AUTO_INVESTIGATION_DEADLINE_MS),
    manualResolutionDeadlineAt: new Date(now.getTime() + MANUAL_RESOLUTION_DEADLINE_MS),
    resolvedBy: null,
    resolutionReason: null,
    evidenceRef: null,
    createdAt: now,
    settledAt: null,
    resolvedAt: null,
  };

  state.attemptsById.set(attempt.id, attempt);
  period.activeReservedTokens += plan.attemptReserveTokens;
  period.snapshotWatermarkAt = now;
  state.rpmTimestamps.push(now.getTime());
  state.gatewayIdempotency.set(idemKey, {
    enterpriseId: input.enterpriseId,
    principalId: principal.id,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    requestId,
    brandId: input.brandId,
    modelAlias: input.modelAlias,
    status: "IN_PROGRESS",
    httpStatus: null,
    responseSnapshot: null,
    expiresAt: new Date(now.getTime() + GATEWAY_IDEMPOTENCY_TTL_MS),
    createdAt: now,
    updatedAt: now,
  });

  state.corePipeline.aiRequests.set(requestId, {
    id: requestId,
    enterpriseId: input.enterpriseId,
    principalId: principal.id,
    status: "IN_PROGRESS",
    errorCode: null,
  });
  state.corePipeline.upstreamAttempts.set(attemptId, {
    id: attemptId,
    aiRequestId: requestId,
    providerResourceId: resource.providerResourceId,
    upstreamModel: resource.upstreamModel,
    httpStatus: null,
    finishedAt: null,
  });
  state.corePipeline.concurrencyLeases.set(requestId, {
    id: randomUUID(),
    providerResourceId: resource.providerResourceId,
    aiRequestId: requestId,
    releasedAt: null,
  });

  return { kind: "reserved", requestId, attempt, resource, effectiveMaxTokens: plan.effectiveMaxTokens };
}

export function updateIdempotencyByRequestId(
  state: InMemorySpaceState,
  requestId: string,
  status: "SUCCEEDED" | "FAILED" | "UNKNOWN",
  httpStatus: number,
  responseSnapshot: Record<string, unknown>,
  now: Date,
): void {
  for (const record of state.gatewayIdempotency.values()) {
    if (record.requestId === requestId) {
      record.status = status;
      record.httpStatus = httpStatus;
      record.responseSnapshot = responseSnapshot;
      record.updatedAt = now;
      return;
    }
  }
}
