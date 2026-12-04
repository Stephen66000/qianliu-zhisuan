import type { FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import {
  SPACE_DEFAULT_MAX_OUTPUT_TOKENS,
  SPACE_MAX_ALLOWED_OUTPUT_TOKENS,
  SPACE_MODEL_CONTEXT_WINDOWS,
  SPACE_MODEL_TO_BRAND,
} from "@qianliu/contracts";
import {
  checkPersonalPoolGuardPg,
  filterIsolatedResourcesForPersonalPg,
  reservePersonalPoolBudgetPg,
  resolveSpaceBrandFromProvider,
  settlePersonalPoolBudgetPg,
  type Database,
} from "@qianliu/database";
import type { SpacePoolBudgetConfig } from "@qianliu/config";
import {
  SpaceDomainError,
  computeConservativePoolReserve,
  computeConservativePoolReserveFromRule,
  computeStrictInputTokenUpperBound,
  planStrictSpaceTokenBudget,
  type BillingRule,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import { hasImageInput } from "@qianliu/provider-adapters";
import type { PrincipalAuthResult } from "../auth/principal-auth.js";
import type { GatewayPipelineBody } from "../routes/chat.js";
import type { RouteCandidateRow } from "../pipeline/real-pipeline-types.js";
import { estimateRawTokens } from "../pipeline/runtime-controls.js";

export interface PersonalTokenBudgetPlan {
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  attemptReserveTokens: bigint;
}

function readOptionalPositiveIntField(value: unknown, fieldName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new SpaceDomainError(400, "INVALID_REQUEST", `${fieldName} 必须是正整数`);
  }
  return Math.min(value, SPACE_MAX_ALLOWED_OUTPUT_TOKENS);
}

function resolveExplicitMaxOutputTokens(body: GatewayPipelineBody): number | undefined {
  const bodyRecord = body as GatewayPipelineBody & { max_completion_tokens?: unknown };
  const maxTokens = readOptionalPositiveIntField(body.max_tokens, "max_tokens");
  const maxCompletionTokens = readOptionalPositiveIntField(
    bodyRecord.max_completion_tokens,
    "max_completion_tokens",
  );
  if (maxTokens !== undefined && maxCompletionTokens !== undefined) {
    return Math.min(maxTokens, maxCompletionTokens);
  }
  return maxTokens ?? maxCompletionTokens;
}

function computeDynamicFallbackInputUpperBound(body: GatewayPipelineBody): bigint {
  let bytes = 16;
  const bodyRecord = body as GatewayPipelineBody & { system?: unknown };
  if (typeof bodyRecord.system === "string") {
    bytes += Buffer.byteLength(bodyRecord.system, "utf8") + 16;
  }
  for (const msg of body.messages ?? []) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(msg), "utf8") + 14;
    } catch {
      bytes += 64;
    }
  }
  if (body.tools !== undefined) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(body.tools), "utf8") + 16;
    } catch {
      bytes += 64;
    }
  }
  if (hasImageInput(body)) bytes += 1024;
  return BigInt(bytes + Math.max(8, Math.ceil(bytes * 0.1)));
}

/**
 * F2：为 `PERSONAL` 主体执行严格输入上界 + 可执行输出上限规划。
 * - 使用 `computeStrictInputTokenUpperBound` / `planStrictSpaceTokenBudget`；
 * - 余额不足（含未填 max_tokens 时无足够剩余、或显式 max_tokens/max_completion_tokens 超余额）时发出前拒绝；
 * - 省略 max_tokens 时按 `availableTokens - inputUpperBound` 裁减输出上限并强制注入请求体。
 */
export function planPersonalTokenBudget(input: {
  body: GatewayPipelineBody;
  modelAlias: string;
  providerCode: string;
  availableTokens: bigint;
  allowOverage: boolean;
  periodMonth: string;
}): PersonalTokenBudgetPlan {
  const { body, modelAlias, providerCode, availableTokens, allowOverage, periodMonth } = input;
  const modelHint = SPACE_MODEL_TO_BRAND[modelAlias] ?? null;
  const brandId = resolveSpaceBrandFromProvider(providerCode, modelHint) ?? "deepseek";
  const explicitMaxTokens = resolveExplicitMaxOutputTokens(body);
  const bodyRecord = body as GatewayPipelineBody & { min_tokens?: unknown; system?: unknown };

  let minRequiredOutput = 1n;
  if (bodyRecord.min_tokens !== undefined && bodyRecord.min_tokens !== null) {
    if (
      typeof bodyRecord.min_tokens !== "number" ||
      !Number.isSafeInteger(bodyRecord.min_tokens) ||
      bodyRecord.min_tokens < 1
    ) {
      throw new SpaceDomainError(400, "INVALID_REQUEST", "min_tokens 必须是 >= 1 的整数");
    }
    minRequiredOutput = BigInt(bodyRecord.min_tokens);
  }

  let inputUpperBound: bigint;
  let strictInputsValid = true;
  try {
    inputUpperBound = computeStrictInputTokenUpperBound({
      messages: body.messages,
      tools: body.tools,
      tool_choice: body.tool_choice,
      reasoning_effort: body.reasoning_effort,
      thinking: body.thinking,
    });
    if (typeof bodyRecord.system === "string") {
      const sysBytes = Buffer.byteLength(bodyRecord.system, "utf8") + 16;
      inputUpperBound += BigInt(sysBytes + Math.ceil(sysBytes * 0.1));
    }
  } catch (error) {
    if (
      error instanceof SpaceDomainError &&
      error.code === "UNSUPPORTED_INPUT_TYPE" &&
      hasImageInput(body)
    ) {
      strictInputsValid = false;
      inputUpperBound = computeDynamicFallbackInputUpperBound(body);
    } else {
      throw error;
    }
  }

  if (
    !allowOverage &&
    strictInputsValid &&
    typeof bodyRecord.system !== "string" &&
    SPACE_MODEL_CONTEXT_WINDOWS[modelAlias] !== undefined
  ) {
    const plan = planStrictSpaceTokenBudget(
      {
        model: modelAlias,
        brandId,
        messages: body.messages,
        tools: body.tools,
        tool_choice: body.tool_choice,
        max_tokens: explicitMaxTokens,
        min_tokens: bodyRecord.min_tokens,
        reasoning_effort: body.reasoning_effort,
        thinking: body.thinking,
      },
      availableTokens,
      periodMonth,
    );
    return {
      inputUpperBound: plan.inputUpperBound,
      effectiveMaxTokens: plan.effectiveMaxTokens,
      attemptReserveTokens: plan.attemptReserveTokens,
    };
  }

  const contextWindow = SPACE_MODEL_CONTEXT_WINDOWS[modelAlias] ?? 131_072;
  if (inputUpperBound > BigInt(contextWindow)) {
    throw new SpaceDomainError(
      400,
      "CONTEXT_LENGTH_EXCEEDED",
      `输入保守计数上界（${inputUpperBound}）超过模型上下文上限（${contextWindow}）`,
    );
  }

  const defaultOutput = BigInt(SPACE_DEFAULT_MAX_OUTPUT_TOKENS[brandId]);
  if (allowOverage) {
    const effectiveMaxTokens = explicitMaxTokens !== undefined ? BigInt(explicitMaxTokens) : defaultOutput;
    return {
      inputUpperBound,
      effectiveMaxTokens,
      attemptReserveTokens: inputUpperBound + effectiveMaxTokens,
    };
  }

  if (availableTokens < inputUpperBound + minRequiredOutput) {
    throw new SpaceDomainError(
      429,
      "QUOTA_EXHAUSTED",
      `${brandId} 本月可用个人 Token 余额不足`,
      {
        details: {
          brand_id: brandId,
          period_month: periodMonth,
          available_tokens: String(availableTokens),
          required_tokens: String(inputUpperBound + minRequiredOutput),
        },
      },
    );
  }

  const remainingOutputBudget = availableTokens - inputUpperBound;
  if (explicitMaxTokens !== undefined && BigInt(explicitMaxTokens) > remainingOutputBudget) {
    throw new SpaceDomainError(
      429,
      "QUOTA_EXHAUSTED",
      `${brandId} 剩余余额不足以覆盖显式指定的 max_tokens（${explicitMaxTokens}）`,
      {
        details: {
          brand_id: brandId,
          period_month: periodMonth,
          available_tokens: String(availableTokens),
          required_tokens: String(inputUpperBound + BigInt(explicitMaxTokens)),
        },
      },
    );
  }

  const effectiveMaxTokens = explicitMaxTokens !== undefined
    ? BigInt(explicitMaxTokens)
    : remainingOutputBudget < defaultOutput
      ? remainingOutputBudget
      : defaultOutput;

  return {
    inputUpperBound,
    effectiveMaxTokens,
    attemptReserveTokens: inputUpperBound + effectiveMaxTokens,
  };
}

export function estimatePersonalPoolReserve(
  body: GatewayPipelineBody,
  brandId: SpaceLedgerBrandId | null,
  mode: "API" | "CODING_PLAN",
): {
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  estimatedCostCnyMicro: bigint;
  estimatedPlanQuota: bigint;
} {
  let inputUpperBound: bigint;
  try {
    inputUpperBound = Array.isArray(body.messages) && body.messages.length > 0
      ? computeStrictInputTokenUpperBound({
          messages: body.messages,
          tools: body.tools,
          tool_choice: body.tool_choice,
          reasoning_effort: body.reasoning_effort,
          thinking: body.thinking,
        })
      : estimateRawTokens(body);
  } catch {
    inputUpperBound = estimateRawTokens(body);
  }

  const rawMax = body.max_tokens;
  const effectiveMaxTokens = typeof rawMax === "number" && Number.isSafeInteger(rawMax) && rawMax > 0
    ? BigInt(Math.min(rawMax, 32_768))
    : 8192n;

  const reserve = computeConservativePoolReserve({
    brandId: brandId ?? "deepseek",
    resourceMode: mode,
    inputUpperBound,
    effectiveMaxTokens,
  });

  return {
    inputUpperBound,
    effectiveMaxTokens,
    estimatedCostCnyMicro: reserve.reservedCostCnyMicro,
    estimatedPlanQuota: reserve.reservedPlanQuota,
  };
}

export function spaceErrorClassification(_error: SpaceDomainError): string {
  return "DOWNSTREAM_AUTH_OR_QUOTA";
}

export function sendSpaceGuardError(
  reply: FastifyReply,
  traceId: string,
  requestId: string,
  error: SpaceDomainError,
): void {
  if (error.options.retryAfter !== undefined && error.options.retryAfter !== null) {
    void reply.header("retry-after", String(error.options.retryAfter));
  }
  void reply
    .code(error.httpStatus)
    .header("x-request-id", traceId)
    .send(error.toEnvelope(requestId, true));
}

export function ensurePersonalSpaceReadyForAdmission(principal: PrincipalAuthResult): void {
  if (principal.principalType !== "PERSONAL") return;
  const ctx = principal.spaceContext;
  if (!ctx) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人接入上下文缺失，已拒绝调用",
    );
  }
  if (!ctx.spaceConsumptionEnabled) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人服务已关闭，未触达上游");
  }
  if (!ctx.poolBudget) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人运营总盘预算未配置",
    );
  }
}

async function filterCandidateGroup(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    candidates: RouteCandidateRow[];
    modelAlias: string;
    body: GatewayPipelineBody;
    poolBudget: SpacePoolBudgetConfig | null;
    now: Date;
  },
): Promise<RouteCandidateRow[]> {
  const groups = new Map<string, RouteCandidateRow[]>();
  for (const candidate of input.candidates) {
    const key = `${candidate.providerCode}\u0000${candidate.mode}`;
    const list = groups.get(key) ?? [];
    list.push(candidate);
    groups.set(key, list);
  }

  const allowedIds = new Set<string>();
  const modelHint = SPACE_MODEL_TO_BRAND[input.modelAlias] ?? null;
  for (const group of groups.values()) {
    const sample = group[0]!;
    const brandId = resolveSpaceBrandFromProvider(sample.providerCode, modelHint);
    const estimate = estimatePersonalPoolReserve(input.body, brandId, sample.mode);
    const upstreamModelByResourceId = new Map(
      group.map((candidate) => [candidate.resourceId, candidate.upstreamModel] as const),
    );
    const allowedSet = await filterIsolatedResourcesForPersonalPg(db, {
      enterpriseId: input.enterpriseId,
      candidateResourceIds: group.map((c) => c.resourceId),
      providerCode: sample.providerCode,
      brandId,
      upstreamModel: sample.upstreamModel,
      upstreamModelByResourceId,
      inputUpperBound: estimate.inputUpperBound,
      effectiveMaxTokens: estimate.effectiveMaxTokens,
      poolBudget: input.poolBudget,
      now: input.now,
    });
    for (const id of allowedSet) {
      allowedIds.add(id);
    }
  }

  return input.candidates.filter((c) => allowedIds.has(c.resourceId));
}

export async function guardPersonalAdmission(input: {
  db: Kysely<Database>;
  principal: PrincipalAuthResult;
  body: GatewayPipelineBody;
  candidates: RouteCandidateRow[];
  requestId: string;
  now: Date;
}): Promise<RouteCandidateRow[]> {
  ensurePersonalSpaceReadyForAdmission(input.principal);
  const ctx = input.principal.spaceContext!;

  const isolatedCandidates = await filterCandidateGroup(input.db, {
    enterpriseId: input.principal.enterpriseId,
    candidates: input.candidates,
    modelAlias: input.body.model,
    body: input.body,
    poolBudget: ctx.poolBudget,
    now: input.now,
  });

  if (isolatedCandidates.length === 0) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人服务通道未完成上游隔离核验或暂未开放",
      { retryAfter: 30, details: { model: input.body.model, reason: "isolation_required" } },
    );
  }

  const checkedBrands = new Set<string>();
  const modelHint = SPACE_MODEL_TO_BRAND[input.body.model] ?? null;
  for (const candidate of isolatedCandidates) {
    const brandId = resolveSpaceBrandFromProvider(candidate.providerCode, modelHint);
    const key = `${brandId ?? "other"}:${candidate.providerCode}:${candidate.mode}`;
    if (checkedBrands.has(key)) continue;
    checkedBrands.add(key);
    await checkPersonalPoolGuardPg(input.db, {
      enterpriseId: input.principal.enterpriseId,
      brandId,
      providerCode: candidate.providerCode,
      principalId: input.principal.principalId,
      poolBudget: ctx.poolBudget,
      estimatedCostCnyMicro: 0n,
      estimatedPlanQuota: 0n,
      excludeRequestId: input.requestId,
      now: input.now,
    });
  }

  return isolatedCandidates;
}

export async function verifyPersonalDispatchOnly(
  principal: PrincipalAuthResult,
  now: Date,
): Promise<void> {
  if (principal.principalType !== "PERSONAL") return;
  const ctx = principal.spaceContext;
  if (!ctx) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人接入上下文缺失，已拒绝调用",
    );
  }
  await ctx.verifyDispatch(now);
  if (!ctx.poolBudget) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人运营总盘预算未配置",
    );
  }
}

export async function reservePersonalAttemptBudget(input: {
  db: Kysely<Database>;
  principal: PrincipalAuthResult;
  body: GatewayPipelineBody;
  candidate: Pick<RouteCandidateRow, "resourceId" | "providerCode" | "upstreamModel" | "mode">;
  billingRule: BillingRule;
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  requestId: string;
  attemptNo: number;
  upstreamAttemptId: string;
  now: Date;
}): Promise<string | null> {
  if (input.principal.principalType !== "PERSONAL") return null;
  await verifyPersonalDispatchOnly(input.principal, input.now);
  const ctx = input.principal.spaceContext!;
  const poolBudget = ctx.poolBudget!;

  const modelHint = SPACE_MODEL_TO_BRAND[input.body.model] ?? null;
  const brandId = resolveSpaceBrandFromProvider(input.candidate.providerCode, modelHint);

  const allowedSet = await filterIsolatedResourcesForPersonalPg(input.db, {
    enterpriseId: input.principal.enterpriseId,
    candidateResourceIds: [input.candidate.resourceId],
    providerCode: input.candidate.providerCode,
    brandId,
    upstreamModel: input.candidate.upstreamModel,
    inputUpperBound: input.inputUpperBound,
    effectiveMaxTokens: input.effectiveMaxTokens,
    poolBudget,
    now: input.now,
  });
  if (!allowedSet.has(input.candidate.resourceId)) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人可用上游容量或隔离策略校验未通过，已暂停个人调用",
      { retryAfter: 10, details: { brand_id: brandId, resource_id: input.candidate.resourceId } },
    );
  }

  const reserveCost = computeConservativePoolReserveFromRule({
    resourceMode: input.candidate.mode,
    inputUpperBound: input.inputUpperBound,
    effectiveMaxTokens: input.effectiveMaxTokens,
    rule: input.billingRule,
  });

  const reserved = await reservePersonalPoolBudgetPg(input.db, {
    enterpriseId: input.principal.enterpriseId,
    principalId: input.principal.principalId,
    aiRequestId: input.requestId,
    attemptNo: input.attemptNo,
    upstreamAttemptId: input.upstreamAttemptId,
    brandId,
    providerCode: input.candidate.providerCode,
    resourceMode: input.candidate.mode,
    poolBudget,
    estimatedCostCnyMicro: reserveCost.reservedCostCnyMicro,
    estimatedPlanQuota: reserveCost.reservedPlanQuota,
    now: input.now,
  });
  return reserved.reservationId;
}

export async function settlePersonalAttemptBudget(
  db: Kysely<Database>,
  input: {
    reservationId: string;
    outcome: "SETTLED" | "RELEASED" | "UNKNOWN_HELD";
    upstreamAttemptId?: string;
    now?: Date;
  },
): Promise<void> {
  await settlePersonalPoolBudgetPg(db, {
    reservationId: input.reservationId,
    outcome: input.outcome,
    upstreamAttemptId: input.upstreamAttemptId,
    now: input.now,
  });
}
