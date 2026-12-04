import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SpaceConfig } from "@qianliu/config";
import {
  SPACE_DEFAULT_POLICY_VERSION,
  type SpaceAuthInvalidateRequest,
} from "@qianliu/contracts";
import { PostgresSpaceStore, type SpaceStore } from "@qianliu/database";
import { SpaceDomainError, type SpaceLedgerBrandId } from "@qianliu/domain";
import { z } from "zod";

export interface SpaceInternalRouteDeps {
  store: SpaceStore;
  getConfig: () => SpaceConfig;
  unifiedPrincipalMode?: boolean;
  env?: NodeJS.ProcessEnv;
  onAuthInvalidate?: (req: SpaceAuthInvalidateRequest) => Promise<void> | void;
  nowFn?: () => Date;
}

const EnsureBodySchema = z
  .object({
    issuer: z.string().min(1).max(255),
    account_id: z.string().min(1).max(128),
    display_label: z.string().min(1).max(255),
    account_status: z.enum(["active", "disabled"]),
  })
  .strict();

const InvalidateBodySchema = z.object({
  issuer: z.string().min(1).max(255),
  reason: z.enum([
    "device_revoked",
    "all_devices_revoked",
    "account_disabled",
    "mandatory_terms_effective",
  ]),
  account_id: z.string().min(1).max(128).optional(),
  device_session_id: z.string().min(1).max(128).optional(),
  scope: z.enum(["all_devices"]).optional(),
  effective_from: z.string().optional(),
  invalidated_at: z.string().min(1),
});

const EntitlementsQuerySchema = z.object({
  issuer: z.string().min(1).max(255),
  account_id: z.string().min(1).max(128),
  period_month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/u).optional(),
});

const MonthlyClaimBodySchema = z
  .object({
    issuer: z.string().min(1).max(255),
    account_id: z.string().min(1).max(128),
    idempotency_key: z.string().min(1).max(200),
    expected_period_month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/u).optional(),
  })
  .strict();

const UsageQuerySchema = z.object({
  issuer: z.string().min(1).max(255),
  account_id: z.string().min(1).max(128),
  period_month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/u).optional(),
  brand_id: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function sendSpaceInternalError(reply: FastifyReply, requestId: string, err: SpaceDomainError) {
  const payload = err.toEnvelope(requestId, false);
  if (err.options.retryAfter !== undefined && err.options.retryAfter !== null) {
    void reply.header("retry-after", String(err.options.retryAfter));
  }
  return reply.code(err.httpStatus).header("x-request-id", requestId).send(payload);
}

function verifyInternalAuth(req: FastifyRequest, cfg: SpaceConfig): void {
  const expected = cfg.spaceInternalSharedSecret;
  if (!expected || expected.length < 32) {
    throw new SpaceDomainError(503, "AUTH_STATUS_UNVERIFIABLE", "服务间内部鉴权密钥未配置或长度不足");
  }
  const provided = req.headers["x-space-internal-auth"];
  if (typeof provided !== "string" || provided.length === 0) {
    throw new SpaceDomainError(401, "UNAUTHORIZED_INTERNAL_CALL", "缺少 X-Space-Internal-Auth 鉴权头");
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new SpaceDomainError(401, "UNAUTHORIZED_INTERNAL_CALL", "X-Space-Internal-Auth 校验失败");
  }
}

export function registerSpaceInternalRoutes(
  app: FastifyInstance,
  deps: SpaceInternalRouteDeps,
): void {
  const nowFn = deps.nowFn ?? (() => new Date());
  const isUnifiedMode = () =>
    deps.unifiedPrincipalMode ??
    (deps.env ?? process.env).SPACE_UNIFIED_PRINCIPAL_MODE !== "false";

  const handleError = (reply: FastifyReply, reqId: string, error: unknown) => {
    if (error instanceof SpaceDomainError) return sendSpaceInternalError(reply, reqId, error);
    throw error;
  };

  app.post("/internal/space/principals/ensure", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const cfg = deps.getConfig();
      verifyInternalAuth(req, cfg);
      const parsed = EnsureBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", parsed.error.message);
      }
      if (parsed.data.issuer !== cfg.spacePublicOrigin) {
        throw new SpaceDomainError(403, "INVALID_ISSUER", "非法的 Space 发行方标识");
      }
      if (!cfg.spaceOperatingEnterpriseId) {
        throw new SpaceDomainError(503, "PERSISTENCE_UNAVAILABLE", "个人运营企业 ID 未配置");
      }
      const result = await deps.store.ensurePersonalPrincipal({
        enterpriseId: cfg.spaceOperatingEnterpriseId,
        issuer: parsed.data.issuer,
        accountId: parsed.data.account_id,
        displayLabel: parsed.data.display_label,
        accountStatus: parsed.data.account_status,
        now: nowFn(),
      });
      return reply.code(200).header("x-request-id", reqId).send(result);
    } catch (error) {
      return handleError(reply, reqId, error);
    }
  });

  app.post("/internal/space/auth/invalidate", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const cfg = deps.getConfig();
      verifyInternalAuth(req, cfg);
      const parsed = InvalidateBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", parsed.error.message);
      }
      if (parsed.data.issuer !== cfg.spacePublicOrigin) {
        throw new SpaceDomainError(403, "INVALID_ISSUER", "非法的 Space 发行方标识");
      }
      const parsedTs = Date.parse(parsed.data.invalidated_at);
      const barrierAt = Number.isFinite(parsedTs) ? new Date(parsedTs) : nowFn();
      if (parsed.data.reason === "mandatory_terms_effective") {
        await deps.store.upsertAuthInvalidationBarrier({
          issuer: parsed.data.issuer,
          targetType: "GLOBAL_TERMS",
          targetId: "*",
          reason: parsed.data.reason,
          invalidatedAfter: barrierAt,
        });
      }
      if (parsed.data.device_session_id) {
        await deps.store.upsertAuthInvalidationBarrier({
          issuer: parsed.data.issuer,
          targetType: "DEVICE_SESSION",
          targetId: parsed.data.device_session_id,
          reason: parsed.data.reason,
          invalidatedAfter: barrierAt,
        });
      }
      if (
        parsed.data.account_id &&
        (parsed.data.scope === "all_devices" ||
          parsed.data.reason === "account_disabled" ||
          parsed.data.reason === "all_devices_revoked")
      ) {
        await deps.store.upsertAuthInvalidationBarrier({
          issuer: parsed.data.issuer,
          targetType: "ACCOUNT",
          targetId: parsed.data.account_id,
          reason: parsed.data.reason,
          invalidatedAfter: barrierAt,
        });
      }
      await deps.onAuthInvalidate?.(parsed.data);
      return reply.code(200).header("x-request-id", reqId).send({
        ok: true,
        invalidated_at: parsed.data.invalidated_at,
      });
    } catch (error) {
      return handleError(reply, reqId, error);
    }
  });

  app.get("/internal/space/entitlements", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const cfg = deps.getConfig();
      verifyInternalAuth(req, cfg);
      const parsed = EntitlementsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", parsed.error.message);
      }
      if (parsed.data.issuer !== cfg.spacePublicOrigin) {
        throw new SpaceDomainError(403, "INVALID_ISSUER", "非法的 Space 发行方标识");
      }
      if (!cfg.spaceOperatingEnterpriseId) {
        throw new SpaceDomainError(503, "PERSISTENCE_UNAVAILABLE", "个人运营企业 ID 未配置");
      }
      const openConfig = {
        spaceConsumptionEnabled: cfg.spaceConsumptionEnabled,
        spaceEntitlementOpen: cfg.spaceEntitlementOpen,
        grayscaleMode: cfg.spaceEntitlementGrayscaleMode,
        capAccounts: cfg.spaceMonthlyClaimAccountCap,
        policyVersion: SPACE_DEFAULT_POLICY_VERSION,
      };
      const baseInput = {
        enterpriseId: cfg.spaceOperatingEnterpriseId,
        issuer: parsed.data.issuer,
        accountId: parsed.data.account_id,
        periodMonth: parsed.data.period_month,
        openConfig,
        poolBudgetReady: cfg.poolBudget !== null,
        estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
        now: nowFn(),
      };
      const res =
        deps.store instanceof PostgresSpaceStore
          ? await deps.store.getEntitlementsSnapshot({
              ...baseInput,
              unifiedPrincipalMode: isUnifiedMode(),
            })
          : await deps.store.getEntitlementsSnapshot(baseInput);
      return reply.code(200).header("x-request-id", reqId).send(res);
    } catch (error) {
      return handleError(reply, reqId, error);
    }
  });

  const handleMonthlyClaim = async (req: FastifyRequest, reply: FastifyReply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const cfg = deps.getConfig();
      verifyInternalAuth(req, cfg);
      const parsed = MonthlyClaimBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", parsed.error.message);
      }
      if (parsed.data.issuer !== cfg.spacePublicOrigin) {
        throw new SpaceDomainError(403, "INVALID_ISSUER", "非法的 Space 发行方标识");
      }
      if (!cfg.spaceOperatingEnterpriseId) {
        throw new SpaceDomainError(503, "PERSISTENCE_UNAVAILABLE", "个人运营企业 ID 未配置");
      }
      const openConfig = {
        spaceConsumptionEnabled: cfg.spaceConsumptionEnabled,
        spaceEntitlementOpen: cfg.spaceEntitlementOpen,
        grayscaleMode: cfg.spaceEntitlementGrayscaleMode,
        capAccounts: cfg.spaceMonthlyClaimAccountCap,
        policyVersion: SPACE_DEFAULT_POLICY_VERSION,
      };
      const baseInput = {
        enterpriseId: cfg.spaceOperatingEnterpriseId,
        issuer: parsed.data.issuer,
        accountId: parsed.data.account_id,
        idempotencyKey: parsed.data.idempotency_key,
        expectedPeriodMonth: parsed.data.expected_period_month,
        openConfig,
        poolBudgetReady: cfg.poolBudget !== null,
        estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
        now: nowFn(),
      };
      const outcome =
        deps.store instanceof PostgresSpaceStore
          ? await deps.store.claimMonthlyEntitlements({
              ...baseInput,
              unifiedPrincipalMode: isUnifiedMode(),
            })
          : await deps.store.claimMonthlyEntitlements(baseInput);
      return reply.code(outcome.httpStatus).header("x-request-id", reqId).send(outcome.body);
    } catch (error) {
      return handleError(reply, reqId, error);
    }
  };

  app.post("/internal/space/entitlements/monthly-claim", handleMonthlyClaim);
  app.post("/internal/space/entitlements/claim", handleMonthlyClaim);

  app.get("/internal/space/usage", async (req, reply) => {
    const reqId = (req.headers["x-request-id"] as string | undefined) || randomUUID();
    try {
      const cfg = deps.getConfig();
      verifyInternalAuth(req, cfg);
      const parsed = UsageQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", parsed.error.message);
      }
      if (parsed.data.issuer !== cfg.spacePublicOrigin) {
        throw new SpaceDomainError(403, "INVALID_ISSUER", "非法的 Space 发行方标识");
      }
      if (!cfg.spaceOperatingEnterpriseId) {
        throw new SpaceDomainError(503, "PERSISTENCE_UNAVAILABLE", "个人运营企业 ID 未配置");
      }
      const openConfig = {
        spaceConsumptionEnabled: cfg.spaceConsumptionEnabled,
        spaceEntitlementOpen: cfg.spaceEntitlementOpen,
        grayscaleMode: cfg.spaceEntitlementGrayscaleMode,
        capAccounts: cfg.spaceMonthlyClaimAccountCap,
        policyVersion: SPACE_DEFAULT_POLICY_VERSION,
      };
      const baseInput = {
        enterpriseId: cfg.spaceOperatingEnterpriseId,
        issuer: parsed.data.issuer,
        accountId: parsed.data.account_id,
        periodMonth: parsed.data.period_month,
        brandId: parsed.data.brand_id as SpaceLedgerBrandId | undefined,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        openConfig,
        poolBudgetReady: cfg.poolBudget !== null,
        estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
        now: nowFn(),
      };
      const res =
        deps.store instanceof PostgresSpaceStore
          ? await deps.store.getPersonalUsage({
              ...baseInput,
              unifiedPrincipalMode: isUnifiedMode(),
            })
          : await deps.store.getPersonalUsage(baseInput);
      return reply.code(200).header("x-request-id", reqId).send(res);
    } catch (error) {
      return handleError(reply, reqId, error);
    }
  });
}
