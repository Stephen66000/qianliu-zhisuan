/**
 * principal-auth —— 下游 Key Bearer 校验（W05）。
 *
 * 依据：TRD §6.1 行 393「标准 Bearer Key」、§5.3（Key 校验顺序）、§15 行 828「下游 Key 无效立即拒绝，不访问上游」。
 * W05 简化：直接查 principal_key 表比对 HMAC digest（M1 已建表）。
 * 完整热路径（Redis 缓存 5 秒 TTL）在 W07 接入。
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import type { Database } from "@qianliu/database";
import { digestApiKey } from "@qianliu/provider-adapters";
import { ipMatchesAllowlist } from "@qianliu/domain";
import { fromClassification } from "../plugins/error-envelope.js";
import type { SpaceConfig, SpacePoolBudgetConfig } from "@qianliu/config";
import { ERROR_CLASSIFICATION } from "@qianliu/domain";

export interface SpacePrincipalContext {
  issuer: string;
  accountId: string;
  deviceSessionId: string;
  /** 实时读取个人消费总开关状态（允许配置热更新在 dispatch 阶段即时拦截）。 */
  readonly spaceConsumptionEnabled: boolean;
  /** 实时读取个人运营总盘预算配置（null 时必须拒绝个人调用）。 */
  readonly poolBudget: SpacePoolBudgetConfig | null;
  /** 实时读取最新 SpaceConfig。 */
  getConfig: () => SpaceConfig;
  /** Attempt 实际发出上游前复核 OAuth 撤权（含 >15s 窗口）与消费总开关。 */
  verifyDispatch: (now: Date) => Promise<void>;
}

export interface PrincipalAuthResult {
  principalId: string;
  enterpriseId: string;
  keyId: string;
  /** 仅允许对应 unified_model.id；空数组表示不允许任何模型。 */
  allowedModelIds: string[];
  /** POOL-043：模型鉴权已确认的稳定 ID，仅对当前请求有效。 */
  authorizedModelId: string | null;
  /** Key 级 IP 白名单（CIDR 数组）；null=不限制，空数组=拒绝所有来源。 */
  ipAllowlist: string[] | null;
  /** Key 级 Token 额度上限；null=跟随主体 Grant 与资源级限制。 */
  quotaLimit: bigint | null;
  /** Key 级最大并发请求数；null=不限制，0=禁止调用。 */
  concurrencyLimit: number | null;
  /** 主体类型；默认企业 Key 鉴权可省略，Space 统一鉴权注入 "PERSONAL"。 */
  principalType?: "EMPLOYEE" | "PROJECT" | "PERSONAL";
  /** Space 个人接入上下文（仅 `PERSONAL` 统一入口注入）。 */
  spaceContext?: SpacePrincipalContext;
}

declare module "fastify" {
  interface FastifyRequest {
    principal?: PrincipalAuthResult;
  }
}

export function createPrincipalAuth(db: Kysely<Database>, pepper: string) {
  return async function requirePrincipalKey(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const auth = req.headers.authorization;
    const match = typeof auth === "string" ? auth.match(/^Bearer\s+(.+)$/i) : null;
    if (!match) {
      const err = fromClassification(
        ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
        "invalid_principal_key",
        "缺少 Bearer Key",
        req.requestId,
      );
      return sendAuthError(reply, err);
    }
    const key = match[1]!;
    const digest = digestApiKey(key, pepper);

    // 查有效 Key（status=ACTIVE）
    const row = await db
      .selectFrom("principal_key")
      .innerJoin("principal", "principal.id", "principal_key.principal_id")
      .select([
        "principal_key.id as key_id",
        "principal_key.principal_id as principal_id",
        "principal.enterprise_id as enterprise_id",
        "principal.type as principal_type",
        "principal.status as principal_status",
        "principal_key.status as key_status",
        "principal_key.expires_at as expires_at",
        "principal_key.allowed_model_ids as allowed_model_ids",
        "principal_key.ip_allowlist as ip_allowlist",
        "principal_key.quota_limit as quota_limit",
        "principal_key.concurrency_limit as concurrency_limit",
      ])
      .where("principal_key.key_digest", "=", digest)
      .executeTakeFirst();

    if (!row || row.key_status !== "ACTIVE") {
      const err = fromClassification(
        ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
        "invalid_principal_key",
        "主体 Key 无效",
        req.requestId,
      );
      return sendAuthError(reply, err);
    }
    if (row.principal_status !== "ACTIVE") {
      const err = fromClassification(
        ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
        "principal_disabled",
        "主体已停用",
        req.requestId,
      );
      return sendAuthError(reply, err);
    }
    if (row.expires_at && row.expires_at.getTime() < Date.now()) {
      const err = fromClassification(
        ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
        "key_expired",
        "主体 Key 已过期",
        req.requestId,
      );
      return sendAuthError(reply, err);
    }

    // TRD §5.3：IP 白名单在 Key 校验后执行。null=不限制；非空但未命中（含空数组）即拒绝。
    if (row.ip_allowlist !== null && !ipMatchesAllowlist(req.ip, row.ip_allowlist)) {
      const err = fromClassification(
        ERROR_CLASSIFICATION.DOWNSTREAM_AUTH_OR_QUOTA,
        "key_ip_not_allowed",
        "来源 IP 不在该 Key 的白名单内",
        req.requestId,
      );
      return sendAuthError(reply, err);
    }

    req.principal = {
      principalId: row.principal_id,
      enterpriseId: row.enterprise_id,
      keyId: row.key_id,
      // 防御滚动升级或异常历史数据：NULL 或非数组也必须 fail-closed，绝不解释为“全部模型”。
      allowedModelIds: Array.isArray(row.allowed_model_ids) ? row.allowed_model_ids : [],
      authorizedModelId: null,
      ipAllowlist: row.ip_allowlist,
      quotaLimit: row.quota_limit === null ? null : BigInt(row.quota_limit),
      concurrencyLimit: row.concurrency_limit,
      ...(row.principal_type ? { principalType: row.principal_type } : {}),
    };
  };
}

/**
 * 所有模型调用端点共用的 Key 模型硬门禁。
 * 放在 pipeline 前，拒绝请求不会创建 ai_request/attempt/usage/ledger，也不会访问上游。
 */
export function createModelAuthorization(db: Kysely<Database>) {
  return async function requireAllowedModel(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const body = req.body as { model?: unknown } | null;
    const model = body?.model;
    if (typeof model !== "string" || !req.principal) return;
    const allowed = req.principal.allowedModelIds;
    if (allowed.length === 0) return sendModelNotAllowed(reply, req, model);
    let query = db
      .selectFrom("unified_model")
      .select("id")
      .where("enterprise_id", "=", req.principal.enterpriseId)
      .where("alias", "=", model)
      .where("status", "=", "ACTIVE")
      .where("id", "in", allowed);
    const authorized = await query.executeTakeFirst();
    if (authorized) {
      req.principal.authorizedModelId = authorized.id;
      return;
    }

    return sendModelNotAllowed(reply, req, model);
  };
}

export function sendModelNotAllowed(reply: FastifyReply, req: FastifyRequest, model: string): void {
  reply
    .code(403)
    .header("x-request-id", req.requestId)
    .send({
      error: {
        message: `当前主体 Key 未获授权模型 ${model}`,
        type: "authentication_error",
        code: "model_not_allowed",
        param: "model",
        retryable: false,
        request_id: req.requestId,
      },
    });
}

function sendAuthError(reply: FastifyReply, err: ReturnType<typeof fromClassification>): void {
  reply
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
