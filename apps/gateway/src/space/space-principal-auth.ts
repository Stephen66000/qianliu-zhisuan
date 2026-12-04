import type { FastifyReply, FastifyRequest } from "fastify";
import type { SpaceConfig } from "@qianliu/config";
import {
  ensurePersonalDefaultAccessPg,
  ensureSpaceManagedPrincipalKey,
  type Database,
  type SpaceStore,
} from "@qianliu/database";
import { ERROR_CLASSIFICATION, SpaceDomainError, ipMatchesAllowlist } from "@qianliu/domain";
import type { Kysely } from "kysely";
import { fromClassification } from "../plugins/error-envelope.js";
import type { SpaceAuthVerifier } from "./auth-verifier.js";

export interface SpacePrincipalAuthOptions {
  db: Kysely<Database>;
  spaceStore: SpaceStore;
  authVerifier: SpaceAuthVerifier;
  getConfig: () => SpaceConfig;
  env?: NodeJS.ProcessEnv;
}

function sendClassificationError(
  reply: FastifyReply,
  err: ReturnType<typeof fromClassification>,
): void {
  void reply
    .code(err.status)
    .header("x-request-id", err.requestId ?? "")
    .send({
      error: {
        message: err.message,
        type: err.type,
        code: err.code,
        param: null,
        retryable: err.retryable,
        request_id: err.requestId,
      },
    });
}

/**
 * 统一「仟流 Agent 接入」主体的网关鉴权中间件：
 * 1. 验证 Space OAuth Access Token（保留 `<= 15s` 撤权屏障与服务总开关）；
 * 2. 解析对应 `PERSONAL` 主体（首次调用若尚未绑定则自动绑定并套用默认初始额度模板）；
 * 3. 加载内部托管 `principal_key` 并装配标准 `req.principal`，复用原生模型权限、厂商池、计费与总账流水。
 */
export function createSpacePrincipalAuth(opts: SpacePrincipalAuthOptions) {
  return async function requireSpacePrincipalAuth(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const cfg = opts.getConfig();
    if (!cfg.spaceConsumptionEnabled) {
      const err = new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人服务已关闭，未触达上游");
      return reply
        .code(err.httpStatus)
        .header("x-request-id", req.requestId)
        .send(err.toEnvelope(req.requestId, true));
    }

    const auth = req.headers.authorization;
    const match = typeof auth === "string" ? auth.match(/^Bearer\s+(.+)$/iu) : null;
    if (!match?.[1]?.trim()) {
      const err = new SpaceDomainError(401, "ACCESS_TOKEN_INVALID", "缺少有效的个人访问令牌");
      return reply
        .code(err.httpStatus)
        .header("x-request-id", req.requestId)
        .send(err.toEnvelope(req.requestId, true));
    }

    const token = match[1].trim();
    let identity;
    try {
      identity = await opts.authVerifier.verifyAccessToken(token, req.requestId);
    } catch (error) {
      if (error instanceof SpaceDomainError) {
        if (error.options.retryAfter !== undefined && error.options.retryAfter !== null) {
          void reply.header("retry-after", String(error.options.retryAfter));
        }
        return reply
          .code(error.httpStatus)
          .header("x-request-id", req.requestId)
          .send(error.toEnvelope(req.requestId, true));
      }
      throw error;
    }

    const loadBinding = () =>
      opts.db
        .selectFrom("space_principal_binding as b")
        .innerJoin("principal as p", (join) =>
          join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
        )
        .select([
          "p.id as principal_id",
          "p.enterprise_id as enterprise_id",
          "p.status as principal_status",
          "p.archived_at as archived_at",
          "b.account_status as account_status",
          "b.default_access_init_status as default_access_init_status",
        ])
        .where("b.issuer", "=", identity.issuer)
        .where("b.account_id", "=", identity.accountId)
        .executeTakeFirst();

    let binding = await loadBinding();
    let initFailedInEnsure = false;
    if (!binding && cfg.spaceOperatingEnterpriseId) {
      try {
        await opts.spaceStore.ensurePersonalPrincipal({
          enterpriseId: cfg.spaceOperatingEnterpriseId,
          issuer: identity.issuer,
          accountId: identity.accountId,
          displayLabel: identity.accountId,
          accountStatus: "active",
        });
      } catch (err) {
        binding = await loadBinding();
        if (!binding) throw err;
        initFailedInEnsure = true;
        req.log.warn(
          { err, principalId: binding.principal_id },
          "initial default space access setup failed; kept PENDING for compensation",
        );
      }
      if (!binding) {
        binding = await loadBinding();
      }
    }

    if (
      !binding ||
      binding.principal_status !== "ACTIVE" ||
      binding.archived_at !== null ||
      binding.account_status !== "active"
    ) {
      return sendClassificationError(
        reply,
        fromClassification(
          ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
          "principal_disabled",
          "主体已停用或未完成接入",
          req.requestId,
        ),
      );
    }

    if (!initFailedInEnsure && binding.default_access_init_status === "PENDING") {
      await ensurePersonalDefaultAccessPg(opts.db, {
        enterpriseId: binding.enterprise_id,
        principalId: binding.principal_id,
        env: opts.env,
      }).catch((err) => {
        req.log.warn({ err, principalId: binding.principal_id }, "default space access compensation failed");
      });
    }

    const loadKey = () =>
      opts.db
        .selectFrom("principal_key")
        .select([
          "id",
          "status",
          "expires_at",
          "allowed_model_ids",
          "ip_allowlist",
          "quota_limit",
          "concurrency_limit",
        ])
        .where("enterprise_id", "=", binding.enterprise_id)
        .where("principal_id", "=", binding.principal_id)
        .where("status", "=", "ACTIVE")
        .executeTakeFirst();

    let keyRow = await loadKey();
    if (!keyRow) {
      await ensureSpaceManagedPrincipalKey(opts.db, binding.enterprise_id, binding.principal_id);
      keyRow = await loadKey();
    }
    if (!keyRow || keyRow.status !== "ACTIVE") {
      return sendClassificationError(
        reply,
        fromClassification(
          ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
          "invalid_principal_key",
          "主体接入凭证不可用",
          req.requestId,
        ),
      );
    }
    if (keyRow.expires_at && keyRow.expires_at.getTime() < Date.now()) {
      return sendClassificationError(
        reply,
        fromClassification(
          ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
          "key_expired",
          "主体接入凭证已过期",
          req.requestId,
        ),
      );
    }
    if (keyRow.ip_allowlist !== null && !ipMatchesAllowlist(req.ip, keyRow.ip_allowlist)) {
      return sendClassificationError(
        reply,
        fromClassification(
          ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
          "key_ip_not_allowed",
          "来源 IP 不在允许名单内",
          req.requestId,
        ),
      );
    }

    req.principal = {
      principalId: binding.principal_id,
      enterpriseId: binding.enterprise_id,
      keyId: keyRow.id,
      allowedModelIds: Array.isArray(keyRow.allowed_model_ids) ? keyRow.allowed_model_ids : [],
      authorizedModelId: null,
      ipAllowlist: keyRow.ip_allowlist,
      quotaLimit: keyRow.quota_limit === null ? null : BigInt(keyRow.quota_limit),
      concurrencyLimit: keyRow.concurrency_limit,
      principalType: "PERSONAL",
      spaceContext: {
        issuer: identity.issuer,
        accountId: identity.accountId,
        deviceSessionId: identity.deviceSessionId,
        getConfig: opts.getConfig,
        get spaceConsumptionEnabled() {
          return opts.getConfig().spaceConsumptionEnabled;
        },
        get poolBudget() {
          return opts.getConfig().poolBudget;
        },
        verifyDispatch: async (now: Date) => {
          const latestCfg = opts.getConfig();
          if (!latestCfg.spaceConsumptionEnabled) {
            throw new SpaceDomainError(
              503,
              "PERSONAL_SERVICE_DISABLED",
              "个人服务已关闭，未触达上游",
            );
          }
          const verified = await opts.authVerifier.verifyForDispatch(token, req.requestId);
          if (now.getTime() >= verified.expMs) {
            throw new SpaceDomainError(401, "ACCESS_TOKEN_EXPIRED", "访问令牌已过期");
          }
          const latestBinding = await loadBinding();
          if (
            !latestBinding ||
            latestBinding.principal_status !== "ACTIVE" ||
            latestBinding.archived_at !== null ||
            latestBinding.account_status !== "active"
          ) {
            throw new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用，发出前拦截");
          }
        },
      },
    };
  };
}
