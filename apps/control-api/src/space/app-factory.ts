import Fastify, { type FastifyInstance, type preHandlerHookHandler } from "fastify";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import type { SpaceAuthInvalidateRequest } from "@qianliu/contracts";
import type { InMemorySpaceStore, SpaceStore } from "@qianliu/database";
import { z } from "zod";
import { allowsRoute } from "../admins/access.js";
import type { AdminContext } from "../server.js";
import { registerSpaceAdminRoutes } from "./admin-routes.js";
import { registerSpaceInternalRoutes } from "./internal-routes.js";

export interface BuildSpaceControlApiAppOptions {
  store: SpaceStore;
  inMemoryStore?: InMemorySpaceStore;
  config?: SpaceConfig;
  getConfig?: () => SpaceConfig;
  onAuthInvalidate?: (req: SpaceAuthInvalidateRequest) => Promise<void> | void;
  resolveAdminContext?: (req: { headers: Record<string, string | string[] | undefined> }) => AdminContext | null;
  nowFn?: () => Date;
  logger?: boolean;
}

export function buildSpaceControlApiApp(opts: BuildSpaceControlApiAppOptions): FastifyInstance {
  const getConfig = opts.getConfig ?? (() => opts.config ?? readSpaceConfig(process.env));
  const nowFn = opts.nowFn ?? (() => new Date());
  const app = Fastify({ logger: opts.logger ?? false });

  app.get("/health", async () => ({ status: "ok", service: "control-api" }));

  registerSpaceInternalRoutes(app, {
    store: opts.store,
    getConfig,
    onAuthInvalidate: opts.onAuthInvalidate,
    nowFn,
  });

  const adminPreHandler: preHandlerHookHandler = async (req, reply) => {
    const admin = opts.resolveAdminContext?.({ headers: req.headers });
    if (!admin) {
      await reply.code(401).send({ error: "unauthenticated", message: "未登录" });
      return;
    }
    req.admin = admin;
    if (!allowsRoute(admin, req.routeOptions.url ?? "", req.method)) {
      await reply.code(403).send({ error: "permission_denied", message: "没有此模块的访问或操作权限" });
      return;
    }
  };

  registerSpaceAdminRoutes(app, {
    store: opts.store,
    getConfig,
    authPreHandler: adminPreHandler,
    nowFn,
  });

  if (opts.inMemoryStore) {
    const mem = opts.inMemoryStore;
    app.get("/principals", { preHandler: [adminPreHandler] }, async (req, reply) => {
      const parsed = z
        .object({ type: z.enum(["EMPLOYEE", "PROJECT", "PERSONAL"]).optional() })
        .safeParse(req.query);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
      const items = await mem.listPrincipals(req.admin!.enterpriseId, parsed.data.type);
      return {
        principals: items.map((p) => ({
          id: p.id,
          enterprise_id: p.enterpriseId,
          type: p.type,
          name: p.name,
          department_label: null,
          status: p.status,
          archived_at: p.archivedAt ? p.archivedAt.toISOString() : null,
          version: 1,
          created_at: p.createdAt.toISOString(),
          updated_at: p.updatedAt.toISOString(),
        })),
        total: items.length,
        limit: items.length,
        offset: 0,
      };
    });

    app.patch<{ Params: { id: string } }>(
      "/principals/:id",
      { preHandler: [adminPreHandler] },
      async (req, reply) => {
        const body = z
          .object({
            status: z.enum(["ACTIVE", "DISABLED"]),
            reason: z.string().trim().max(500).optional(),
          })
          .safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: "invalid_request" });
        const updated = await mem.adminUpdatePrincipalStatus({
          enterpriseId: req.admin!.enterpriseId,
          principalId: req.params.id,
          status: body.data.status,
          adminUserId: req.admin!.adminUserId,
          reason: body.data.reason,
          now: nowFn(),
        });
        if (!updated) return reply.code(404).send({ error: "not_found" });
        return {
          principal: {
            id: updated.id,
            enterprise_id: updated.enterpriseId,
            type: updated.type,
            name: updated.name,
            department_label: null,
            status: updated.status,
            archived_at: updated.archivedAt ? updated.archivedAt.toISOString() : null,
            version: 1,
            created_at: updated.createdAt.toISOString(),
            updated_at: updated.updatedAt.toISOString(),
          },
        };
      },
    );
  }

  return app;
}
