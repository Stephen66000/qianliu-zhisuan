import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SpaceConfig } from "@qianliu/config";
import {
  SPACE_BRAND_MODELS,
  SPACE_CAMPAIGN_ID,
  SPACE_DEFAULT_POLICY_VERSION,
  SPACE_MODEL_TO_BRAND,
  SPACE_MODEL_UPSTREAM_MAP,
  type SpaceBrandId,
} from "@qianliu/contracts";
import type { SpaceStore } from "@qianliu/database";
import { SpaceDomainError, canonicalJsonHash, resolveSpaceMonth } from "@qianliu/domain";
import type { SpaceAuthVerifier } from "./auth-verifier.js";
import type { SpaceUpstreamCaller } from "./upstream-caller.js";

export interface SpaceGatewayDeps {
  store: SpaceStore;
  authVerifier: SpaceAuthVerifier;
  upstreamCaller: SpaceUpstreamCaller;
  getConfig: () => SpaceConfig;
  nowFn?: () => Date;
}

function sendSpaceError(reply: FastifyReply, requestId: string, err: SpaceDomainError) {
  const payload = err.toEnvelope(requestId, true);
  if (err.options.retryAfter !== undefined && err.options.retryAfter !== null) {
    void reply.header("retry-after", String(err.options.retryAfter));
  }
  return reply.code(err.httpStatus).header("x-request-id", requestId).send(payload);
}

function extractBearerToken(req: FastifyRequest): string | null {
  const raw = req.headers.authorization;
  if (!raw || typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/iu.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

function buildSpaceOpenConfig(cfg: SpaceConfig) {
  return {
    spaceConsumptionEnabled: cfg.spaceConsumptionEnabled,
    spaceEntitlementOpen: cfg.spaceEntitlementOpen,
    grayscaleMode: cfg.spaceEntitlementGrayscaleMode,
    capAccounts: cfg.spaceMonthlyClaimAccountCap,
    policyVersion: SPACE_DEFAULT_POLICY_VERSION,
  };
}

function parseSpaceChatRequest(req: FastifyRequest) {
  const token = extractBearerToken(req);
  if (!token) throw new SpaceDomainError(401, "ACCESS_TOKEN_INVALID", "缺少 Bearer 访问令牌");
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim() === "") {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "个人模型请求必须携带 Idempotency-Key 请求头");
  }
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const modelAlias = typeof body.model === "string" ? body.model.trim() : "";
  const brandId: SpaceBrandId | undefined = SPACE_MODEL_TO_BRAND[modelAlias];
  const modelRoute = SPACE_MODEL_UPSTREAM_MAP[modelAlias];
  if (!modelAlias || !brandId || !modelRoute) {
    throw new SpaceDomainError(403, "MODEL_NOT_ALLOWED", `模型 ${modelAlias || "(empty)"} 未对 Space 个人路径开放`, {
      details: { model: modelAlias || null, allowed_models: Object.keys(SPACE_MODEL_TO_BRAND) },
    });
  }
  const stream = body.stream === true;
  const requestHash = canonicalJsonHash({
    model: modelAlias,
    messages: body.messages ?? null,
    tools: body.tools ?? null,
    tool_choice: body.tool_choice ?? null,
    max_tokens: body.max_tokens ?? null,
    min_tokens: body.min_tokens ?? null,
    stream,
    reasoning_effort: body.reasoning_effort ?? null,
    thinking: body.thinking ?? null,
  });
  return { token, idempotencyKey: idempotencyKey.trim(), body, modelAlias, brandId, modelRoute, stream, requestHash };
}

async function verifyBeforeDispatch(params: {
  deps: SpaceGatewayDeps;
  cfg: SpaceConfig;
  token: string;
  reqId: string;
  brandId: SpaceBrandId;
  attemptId: string;
  principalId: string;
  attemptPeriodMonth: string;
  dispatchNow: Date;
}): Promise<SpaceDomainError | null> {
  const { deps, cfg, token, reqId, brandId, principalId, attemptPeriodMonth, dispatchNow } = params;
  if (!cfg.spaceConsumptionEnabled) {
    return new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人服务已关闭，未触达上游");
  }
  const dispatchMonth = resolveSpaceMonth(dispatchNow).periodMonth;
  if (dispatchMonth !== attemptPeriodMonth) {
    return new SpaceDomainError(409, "ENTITLEMENT_PERIOD_MISMATCH", "请求在发出前已跨自然月，请以新月资格重新发起", {
      details: { attempt_period_month: attemptPeriodMonth, current_period_month: dispatchMonth },
    });
  }
  try {
    await deps.authVerifier.verifyForDispatch(token, reqId);
  } catch (authErr) {
    if (authErr instanceof SpaceDomainError) return authErr;
    throw authErr;
  }
  const operatingEnterpriseId = cfg.spaceOperatingEnterpriseId;
  if (!operatingEnterpriseId) {
    return new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人运营企业配置缺失");
  }
  const adminState = await deps.store.getAdminPrincipalEntitlements({
    enterpriseId: operatingEnterpriseId,
    principalId,
    periodMonth: attemptPeriodMonth,
    openConfig: buildSpaceOpenConfig(cfg),
    poolBudgetReady: cfg.poolBudget !== null,
    estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
    now: dispatchNow,
  });
  if (!adminState || adminState.principal.status === "DISABLED" || adminState.principal.archived_at !== null) {
    return new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用，发出前拦截");
  }
  const openBreaker = adminState.breakers.find(
    (b) =>
      b.status === "OPEN" &&
      (b.scope === "PERSONAL_GLOBAL_POOL_BREAKER" ||
        (b.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && b.brandId === brandId) ||
        (b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
          b.principalId === principalId &&
          b.brandId === brandId)),
  );
  if (openBreaker) {
    return openBreaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY"
      ? new SpaceDomainError(503, "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN", "账户品牌账务熔断开启")
      : new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人服务池熔断开启");
  }
  return null;
}

async function finalizeSpaceOutcome(params: {
  deps: SpaceGatewayDeps;
  reply: FastifyReply;
  reqId: string;
  requestId: string;
  attemptId: string;
  stream: boolean;
  estimatedWriteoffEnabled: boolean;
  settleNow: Date;
  outcome: Awaited<ReturnType<SpaceUpstreamCaller["invoke"]>>;
}) {
  const { deps, reply, reqId, requestId, attemptId, stream, estimatedWriteoffEnabled, settleNow, outcome } = params;
  if (outcome.kind === "completed") {
    const digest = createHash("sha256")
      .update(`${attemptId}:${outcome.usage.input}:${outcome.usage.output}:${outcome.httpStatus}`)
      .digest("hex");
    await deps.store.settleAttemptActual({
      attemptId,
      inputTokens: outcome.usage.input,
      outputTokens: outcome.usage.output,
      cacheTokens: outcome.usage.cache,
      reasoningTokens: outcome.usage.reasoning,
      responseHttpStatus: outcome.httpStatus,
      responseBody: outcome.responseBody,
      evidenceSource: `gateway:${SPACE_CAMPAIGN_ID}`,
      evidenceDigest: digest,
      estimatedWriteoffEnabled,
      now: settleNow,
    });
    if (stream) {
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
      return reply;
    }
    return reply.code(outcome.httpStatus).header("x-request-id", reqId).send(outcome.responseBody);
  }
  if (outcome.kind === "zero_failure") {
    const digest = createHash("sha256").update(`${attemptId}:zero:${outcome.httpStatus}`).digest("hex");
    await deps.store.settleAttemptActual({
      attemptId,
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      reasoningTokens: 0,
      responseHttpStatus: outcome.httpStatus,
      responseBody: outcome.errorBody,
      evidenceSource: "gateway:upstream_zero_reject",
      evidenceDigest: digest,
      estimatedWriteoffEnabled,
      now: settleNow,
    });
    if (stream) {
      reply.raw.write(`data: ${JSON.stringify(outcome.errorBody)}\n\n`);
      reply.raw.end();
      return reply;
    }
    return reply.code(outcome.httpStatus).header("x-request-id", reqId).send(outcome.errorBody);
  }
  if (outcome.kind === "not_dispatched") {
    const notDispatchedErr = new SpaceDomainError(outcome.httpStatus, outcome.errorCode, outcome.message, {
      details: { attempt_id: attemptId, usage_evidence_status: "proven_not_dispatched", reservation_disposition: "released_unreached" },
    });
    const errBody = notDispatchedErr.toEnvelope(requestId, true);
    await deps.store.markAttemptNotDispatched({
      attemptId,
      errorHttpStatus: outcome.httpStatus,
      errorBody: errBody as unknown as Record<string, unknown>,
      now: settleNow,
    });
    if (stream) {
      reply.raw.write(`data: ${JSON.stringify(errBody)}\n\n`);
      reply.raw.end();
      return reply;
    }
    return sendSpaceError(reply, reqId, notDispatchedErr);
  }
  const unknownErr = new SpaceDomainError(outcome.httpStatus, outcome.errorCode, outcome.message, {
    details: { attempt_id: attemptId, usage_evidence_status: "pending", reservation_disposition: "held" },
  });
  const unknownBody = unknownErr.toEnvelope(requestId, true);
  await deps.store.markAttemptUnknown({
    attemptId,
    errorHttpStatus: outcome.httpStatus,
    errorBody: unknownBody as unknown as Record<string, unknown>,
    now: settleNow,
  });
  if (stream) {
    reply.raw.write(`data: ${JSON.stringify(unknownBody)}\n\n`);
    reply.raw.end();
    return reply;
  }
  return sendSpaceError(reply, reqId, unknownErr);
}

export function registerSpaceGatewayRoutes(app: FastifyInstance, deps: SpaceGatewayDeps): void {
  const nowFn = deps.nowFn ?? (() => new Date());

  app.get("/space/v1/models", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const token = extractBearerToken(req);
      if (!token) throw new SpaceDomainError(401, "ACCESS_TOKEN_INVALID", "缺少 Bearer 访问令牌");
      await deps.authVerifier.verifyAccessToken(token, reqId);
      const data = Object.entries(SPACE_BRAND_MODELS).flatMap(([brandId, models]) =>
        models.map((id) => ({ id, object: "model", owned_by: brandId })),
      );
      return reply.header("x-request-id", reqId).send({ object: "list", data });
    } catch (error) {
      if (error instanceof SpaceDomainError) return sendSpaceError(reply, reqId, error);
      throw error;
    }
  });

  app.post("/space/v1/chat/completions", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    const now = nowFn();
    try {
      const parsed = parseSpaceChatRequest(req);
      const identity = await deps.authVerifier.verifyAccessToken(parsed.token, reqId);
      const cfg = deps.getConfig();
      if (!cfg.spaceOperatingEnterpriseId) {
        throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人运营企业配置缺失");
      }
      const effectiveUpstreamModel =
        (parsed.brandId === "deepseek"
          ? cfg.spaceDeepseekUpstreamModel
          : cfg.spaceZhipuUpstreamModel
        )?.trim() || parsed.modelRoute.upstreamModel;
      const reserved = await deps.store.reserveAttempt({
        enterpriseId: cfg.spaceOperatingEnterpriseId,
        issuer: identity.issuer,
        accountId: identity.accountId,
        idempotencyKey: parsed.idempotencyKey,
        requestHash: parsed.requestHash,
        modelAlias: parsed.modelAlias,
        brandId: parsed.brandId,
        upstreamModel: effectiveUpstreamModel,
        messages: Array.isArray(parsed.body.messages) ? parsed.body.messages : [],
        tools: parsed.body.tools,
        toolChoice: parsed.body.tool_choice,
        maxTokens: parsed.body.max_tokens,
        minTokens: parsed.body.min_tokens,
        reasoningEffort: parsed.body.reasoning_effort,
        thinking: parsed.body.thinking,
        stream: parsed.stream,
        openConfig: buildSpaceOpenConfig(cfg),
        poolBudget: cfg.poolBudget,
        estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
        now,
      });
      if (reserved.kind === "replayed") {
        return reply.code(reserved.httpStatus).header("x-request-id", reqId).send(reserved.body);
      }

      const dispatchNow = nowFn();
      const latestCfg = deps.getConfig();
      const dispatchErr = await verifyBeforeDispatch({
        deps,
        cfg: latestCfg,
        token: parsed.token,
        reqId,
        brandId: parsed.brandId,
        attemptId: reserved.attempt.id,
        principalId: reserved.attempt.principalId,
        attemptPeriodMonth: reserved.attempt.periodMonth,
        dispatchNow,
      });
      if (dispatchErr) {
        const errEnvelope = dispatchErr.toEnvelope(reserved.requestId, true);
        await deps.store.markAttemptNotDispatched({
          attemptId: reserved.attempt.id,
          errorHttpStatus: dispatchErr.httpStatus,
          errorBody: errEnvelope as unknown as Record<string, unknown>,
          now: dispatchNow,
        });
        return sendSpaceError(reply, reqId, dispatchErr);
      }

      if (parsed.stream) {
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-request-id": reqId,
        });
      }
      const outcome = await deps.upstreamCaller.invoke({
        requestId: reserved.requestId,
        attemptId: reserved.attempt.id,
        brandId: parsed.brandId,
        modelAlias: parsed.modelAlias,
        upstreamModel: effectiveUpstreamModel,
        resource: reserved.resource,
        effectiveMaxTokens: reserved.effectiveMaxTokens,
        body: parsed.body,
        stream: parsed.stream,
        onSseChunk: parsed.stream
          ? (chunk) => {
              reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
          : undefined,
      });
      return await finalizeSpaceOutcome({
        deps,
        reply,
        reqId,
        requestId: reserved.requestId,
        attemptId: reserved.attempt.id,
        stream: parsed.stream,
        estimatedWriteoffEnabled: latestCfg.estimatedWriteoffEnabled,
        settleNow: nowFn(),
        outcome,
      });
    } catch (error) {
      if (error instanceof SpaceDomainError) return sendSpaceError(reply, reqId, error);
      throw error;
    }
  });
}
