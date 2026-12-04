/**
 * GET /v1/models —— 列出统一模型别名（W05）。
 *
 * 依据：TRD §6.1 行 387、§6.4 行 432-439（客户端只看到 qianliu-* 别名）。
 * OpenAI 兼容：{ object:"list", data:[{id,object:"model",owned_by:"qianliu"}] }。
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import type { Database } from "@qianliu/database";
import type { ListModelsResponse } from "@qianliu/contracts";
import { listCurrentAuthorizedModels } from "../auth/current-model-authorization.js";

/** preHandler 类型：从 principal-auth 注入。 */
export type AuthHandler = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

export interface RegisterModelsRouteOptions {
  path?: string;
  includeCatalogMeta?: boolean;
}

export function registerModelsRoute(
  app: FastifyInstance,
  db: Kysely<Database>,
  auth: AuthHandler,
  options?: RegisterModelsRouteOptions,
): void {
  const path = options?.path ?? "/v1/models";
  const includeCatalogMeta = options?.includeCatalogMeta === true;
  app.get<{ Querystring: { client_version?: string } }>(
    path,
    { preHandler: [auth] },
    async (req): Promise<ListModelsResponse | { models: Array<Record<string, unknown>> }> => {
    const now = new Date();
    const models = await listCurrentAuthorizedModels(db, {
      enterpriseId: req.principal!.enterpriseId,
      principalId: req.principal!.principalId,
      keyId: req.principal!.keyId,
      now,
    });

    // 官方 Codex CLI 会带 client_version，并使用 Codex model manifest（{models:[...]}）。
    // 其他 OpenAI-compatible 客户端继续得到标准 {object:"list",data:[...]}。
    if (req.query.client_version) {
      return {
        models: models.map((model, index) => codexModelInfo(model.alias, model.display_name, index)),
      };
    }
    return {
      object: "list",
      data: models.map((m) => ({
        id: m.alias,
        object: "model" as const,
        owned_by: "qianliu",
        ...(includeCatalogMeta ? { display_name: m.display_name } : {}),
      })),
    };
    },
  );
}

function codexModelInfo(alias: string, displayName: string, index: number): Record<string, unknown> {
  return {
    slug: alias,
    display_name: displayName,
    description: "仟流智算 Gateway 授权模型",
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "low", description: "较快" },
      { effort: "medium", description: "平衡" },
      { effort: "high", description: "较深" },
    ],
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: 100 - index,
    availability_nux: null,
    upgrade: null,
    base_instructions: "",
    support_verbosity: true,
    default_verbosity: "medium",
    apply_patch_tool_type: "freeform",
    truncation_policy: { mode: "tokens", limit: 100_000 },
    supports_parallel_tool_calls: true,
    context_window: 100_000,
    experimental_supported_tools: [],
  };
}
