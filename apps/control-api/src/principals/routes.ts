/**
 * Principal 路由 —— 员工/项目统一主体 CRUD（W02）。
 *
 * 依据：TRD §5.2、PRD §6（创建四步、停用语义）。
 * 所有写操作：preHandler requireAuth + 自动 audit-write。
 * enterprise_id 从 session 注入，客户端不能跨企业访问。
 */
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import {
  PrincipalRepository,
  savePrincipalAccountingInTransaction,
  PrincipalAccountingError,
  applyPublishedEmployeeRules,
  ensureSpaceManagedPrincipalKey,
} from "@qianliu/database";
import { z } from "zod";
import { requireAuth } from "../plugins/auth-guard.js";

import { registerPrincipalAccountingRoutes } from "./accounting-route.js";
import { registerProjectDepartmentAssignmentRoutes } from "./department-assignment-route.js";

const CreatePrincipalSchema = z.object({
  type: z.enum(["EMPLOYEE", "PROJECT"]),
  name: z.string().min(1).max(255),
  department_label: z.string().max(255).optional(),
  owner_principal_id: z.string().uuid().optional(),
  accounting_required: z.boolean().optional(),
  person_id: z.string().uuid().nullable().optional(),
});

const UpdatePrincipalSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  department_label: z.string().max(255).nullable().optional(),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
  reason: z.string().trim().max(500).optional(),
});

const ListPrincipalQuerySchema = z.object({
  type: z.enum(["EMPLOYEE", "PROJECT", "PERSONAL"]).optional(),
  archived: z.enum(["exclude", "only", "all"]).default("exclude"),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
  search: z.string().trim().max(255).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

const ResolveExactPrincipalQuerySchema = z.object({
  type: z.enum(["EMPLOYEE", "PROJECT"]),
  name: z.string().trim().min(1).max(255),
});

export function registerPrincipalRoutes(
  app: FastifyInstance,
  options: { departmentCost?: boolean } = {},
): void {
  if (options.departmentCost !== false) {
    registerPrincipalAccountingRoutes(app);
    registerProjectDepartmentAssignmentRoutes(app);
  }
  // 列表
  app.get("/principals", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = ListPrincipalQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: parsed.error.message });
    }
    const [list, total] = await Promise.all([
      app.principalRepo.list(req.admin!.enterpriseId, parsed.data),
      app.principalRepo.count(req.admin!.enterpriseId, parsed.data),
    ]);
    return {
      principals: list,
      total,
      limit: parsed.data.limit ?? list.length,
      offset: parsed.data.offset,
    };
  });

  app.get("/principals/resolve-exact", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = ResolveExactPrincipalQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: parsed.error.message });
    }
    const rows = await app.db.selectFrom("principal").selectAll()
      .where("enterprise_id", "=", req.admin!.enterpriseId)
      .where("type", "=", parsed.data.type).where("status", "=", "ACTIVE")
      .where("archived_at", "is", null)
      .where(sql<boolean>`lower(btrim(name)) = lower(btrim(${parsed.data.name}))`)
      .orderBy("id", "asc").limit(2).execute();
    return { principal: rows.length === 1 ? rows[0] : null, match_count: rows.length };
  });

  // 详情
  app.get<{ Params: { id: string } }>(
    "/principals/:id",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const p = await app.principalRepo.findById(req.admin!.enterpriseId, req.params.id);
      if (!p) return reply.code(404).send({ error: "not_found", message: "主体不存在" });
      return { principal: p };
    },
  );

  // 创建（B 方式：可携带 person_id 绑定企微自然人并继承全员规则）
  app.post("/principals", { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = CreatePrincipalSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: parsed.error.message });
    }
    const personId = parsed.data.person_id ?? null;
    if (personId && parsed.data.type !== "EMPLOYEE") {
      return reply.code(400).send({ error: "invalid_request", message: "只有员工主体可以绑定通讯录自然人" });
    }
    let created;
    try {
      if (personId) {
        const outcome = await app.db.transaction().execute(async (trx) => {
          const person = await trx.selectFrom("person").select(["id"])
            .where("enterprise_id", "=", req.admin!.enterpriseId)
            .where("id", "=", personId).forUpdate().executeTakeFirst();
          if (!person) return { kind: "person_not_found" as const };
          const existing = await trx.selectFrom("principal").select("id")
            .where("enterprise_id", "=", req.admin!.enterpriseId)
            .where("type", "=", "EMPLOYEE").where("person_id", "=", person.id)
            .where("archived_at", "is", null).forUpdate().executeTakeFirst();
          if (existing) return { kind: "already_active" as const, principalId: existing.id };
          const principal = await trx.insertInto("principal").values({
            enterprise_id: req.admin!.enterpriseId,
            type: parsed.data.type,
            name: parsed.data.name,
            department_label: parsed.data.department_label ?? null,
            person_id: person.id,
            status: "ACTIVE",
          }).returningAll().executeTakeFirstOrThrow();
          await trx.insertInto("principal_access_config_state").values({
            enterprise_id: req.admin!.enterpriseId, principal_id: principal.id, config_version: 1,
          }).onConflict((oc) => oc.doNothing()).execute();
          const rulesApplied = await applyPublishedEmployeeRules(
            trx, req.admin!.enterpriseId, principal.id, new Date(),
          );
          if (parsed.data.accounting_required) {
            await savePrincipalAccountingInTransaction(trx, {
              enterpriseId: req.admin!.enterpriseId,
              principalId: principal.id,
              adminId: req.admin!.adminUserId,
              departmentName: parsed.data.department_label,
              ownerPrincipalId: parsed.data.owner_principal_id,
              expectedVersion: 0,
            });
          }
          await trx
            .insertInto("operation_log")
            .values({
              actor_source: "ADMIN",
              enterprise_id: req.admin!.enterpriseId,
              admin_user_id: req.admin!.adminUserId,
              action: "principal.create",
              target_type: "principal",
              target_id: principal.id,
              result: "SUCCESS",
              failure_reason: null,
              change_summary: {
                type: principal.type,
                name: principal.name,
                person_id: personId,
                directory_bound: true,
                rule_assignment_count: rulesApplied,
              },
            })
            .execute();
          return { kind: "ok" as const, principal, rulesApplied };
        });
        if (outcome.kind === "person_not_found") {
          return reply.code(404).send({ error: "person_not_found", message: "关联的通讯录人员不存在" });
        }
        if (outcome.kind === "already_active") {
          return reply.code(409).send({
            error: "person_already_active",
            message: "该通讯录人员已开通 AI 员工主体",
            principal_id: outcome.principalId,
          });
        }
        created = outcome.principal;
        return reply.code(201).send({ principal: created });
      }

      created = await app.db.transaction().execute(async (trx) => {
        const principal = await new PrincipalRepository(trx).create({
          enterprise_id: req.admin!.enterpriseId,
          type: parsed.data.type,
          name: parsed.data.name,
          department_label: parsed.data.department_label,
        });
        if (parsed.data.accounting_required) {
          await savePrincipalAccountingInTransaction(trx, {
            enterpriseId: req.admin!.enterpriseId,
            principalId: principal.id,
            adminId: req.admin!.adminUserId,
            departmentName: parsed.data.department_label,
            ownerPrincipalId: parsed.data.owner_principal_id,
            expectedVersion: 0,
          });
        }
        await trx
          .insertInto("operation_log")
          .values({
            actor_source: "ADMIN",
            enterprise_id: req.admin!.enterpriseId,
            admin_user_id: req.admin!.adminUserId,
            action: "principal.create",
            target_type: "principal",
            target_id: principal.id,
            result: "SUCCESS",
            failure_reason: null,
            change_summary: { type: principal.type, name: principal.name },
          })
          .execute();
        return principal;
      });
    } catch (error) {
      if (error instanceof PrincipalAccountingError) {
        return reply.code(400).send({ error: error.code, message: error.message });
      }
      throw error;
    }
    return reply.code(201).send({ principal: created });
  });

  // 更新（含停用/重新启用）
  app.patch<{ Params: { id: string } }>(
    "/principals/:id",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const parsed = UpdatePrincipalSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_request", message: parsed.error.message });
      }
      const existing = await app.principalRepo.findById(req.admin!.enterpriseId, req.params.id);
      if (!existing) return reply.code(404).send({ error: "not_found", message: "主体不存在" });

      if (existing.type === "PERSONAL" && parsed.data.department_label !== undefined) {
        return reply.code(400).send({
          error: "invalid_request",
          message: "Space 个人主体不支持设置企业部门",
        });
      }

      if (parsed.data.status === "ACTIVE" && existing.archived_at !== null) {
        return reply.code(409).send({
          error: "principal_archived",
          message: "已归档主体不能直接重新启用，请保留历史并新建主体",
        });
      }

      const { reason, ...updateInput } = parsed.data;
      let updated;
      let revokedKeyCount = 0;
      let disabledGrantCount = 0;
      if (parsed.data.status === "DISABLED") {
        const deactivated = await app.principalRepo.deactivate(
          req.admin!.enterpriseId,
          req.params.id,
          false,
          { adminUserId: req.admin!.adminUserId, reason },
        );
        if (!deactivated) {
          return reply.code(404).send({ error: "not_found", message: "主体不存在" });
        }
        updated = deactivated.principal;
        revokedKeyCount = deactivated.revokedKeyCount;
        disabledGrantCount = deactivated.disabledGrantCount;
        if (existing.type === "PERSONAL") {
          await app.db
            .updateTable("space_principal_binding")
            .set({ account_status: "disabled", updated_at: new Date() })
            .where("enterprise_id", "=", req.admin!.enterpriseId)
            .where("principal_id", "=", updated.id)
            .execute();
        }
      } else {
        updated = await app.principalRepo.update(
          req.admin!.enterpriseId,
          req.params.id,
          updateInput,
        );
        if (existing.type === "PERSONAL" && parsed.data.status === "ACTIVE") {
          await ensureSpaceManagedPrincipalKey(app.db, req.admin!.enterpriseId, updated.id);
          await app.db
            .updateTable("space_principal_binding")
            .set({ account_status: "active", updated_at: new Date() })
            .where("enterprise_id", "=", req.admin!.enterpriseId)
            .where("principal_id", "=", updated.id)
            .execute();
        }
      }

      const action =
        parsed.data.status === "DISABLED"
          ? "principal.disable"
          : parsed.data.status === "ACTIVE"
            ? "principal.reactivate"
            : "principal.update";

      if (parsed.data.status !== "DISABLED") {
        await app.auditRepo.write({
          enterprise_id: req.admin!.enterpriseId,
          admin_user_id: req.admin!.adminUserId,
          action,
          target_type: "principal",
          target_id: updated.id,
          change_summary: {
            principal_type: existing.type,
            reason: reason ?? null,
            before: {
              status: existing.status,
              name: existing.name,
              department_label: existing.department_label,
            },
            after: {
              status: updated.status,
              name: updated.name,
              department_label: updated.department_label,
            },
            revoked_keys: revokedKeyCount,
            disabled_grants: disabledGrantCount,
          },
          result: "SUCCESS",
        });
      }
      return { principal: updated };
    },
  );

  // 清理影响预览（企业隔离；二次确认前展示）
  app.get<{ Params: { id: string } }>(
    "/principals/:id/cleanup-preview",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const preview = await app.principalRepo.cleanupPreview(
        req.admin!.enterpriseId,
        req.params.id,
      );
      if (!preview) {
        return reply.code(404).send({ error: "not_found", message: "主体不存在" });
      }
      return { preview };
    },
  );

  // 归档：保留主体及历史引用，默认列表隐藏，同时撤销 Key/Grant。
  app.post<{ Params: { id: string } }>(
    "/principals/:id/archive",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const result = await app.principalRepo.deactivate(
        req.admin!.enterpriseId,
        req.params.id,
        true,
        { adminUserId: req.admin!.adminUserId },
      );
      if (!result) {
        return reply.code(404).send({ error: "not_found", message: "主体不存在" });
      }
      return {
        principal: result.principal,
        revoked_keys: result.revokedKeyCount,
        disabled_grants: result.disabledGrantCount,
      };
    },
  );

  // 安全删除：存在请求/Usage/账本/登录引用时拒绝，管理员应改用归档。
  app.delete<{ Params: { id: string } }>(
    "/principals/:id",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const result = await app.principalRepo.deleteSafely(
        req.admin!.enterpriseId,
        req.params.id,
        { adminUserId: req.admin!.adminUserId },
      );
      if (!result) {
        return reply.code(404).send({ error: "not_found", message: "主体不存在" });
      }
      if (!result.deleted) {
        return reply.code(409).send({
          error: "principal_has_history",
          message: "主体已有请求、Usage、账本或登录引用，不能删除，请改为归档",
          preview: result.preview,
        });
      }
      return {
        deleted: true,
        removed_keys: result.removedKeyCount,
        removed_grants: result.removedGrantCount,
      };
    },
  );
}
