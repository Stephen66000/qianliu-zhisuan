import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type { SpaceConfig } from "@qianliu/config";
import { SPACE_DEFAULT_POLICY_VERSION } from "@qianliu/contracts";
import type { SpaceStore } from "@qianliu/database";
import { SpaceDomainError } from "@qianliu/domain";
import { z } from "zod";
import { requireAuth } from "../plugins/auth-guard.js";

export interface SpaceAdminRouteDeps {
  store: SpaceStore;
  getConfig: () => SpaceConfig;
  authPreHandler?: preHandlerHookHandler;
  nowFn?: () => Date;
}

const QuerySchema = z.object({
  period_month: z.string().regex(/^[0-9]{4}-[0-9]{2}$/u).optional(),
});

const ResolveBreakerBodySchema = z.object({
  reason: z.string().trim().min(1, "解除熔断必须填写审计原因").max(500),
});

const ResolveUnknownBodySchema = z.object({
  disposition: z.enum([
    "settled_actual",
    "released_unreached",
    "written_off_operator_absorbed",
    "written_off_estimated",
  ]),
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  cache_tokens: z.number().int().nonnegative().optional(),
  reasoning_tokens: z.number().int().nonnegative().optional(),
  reason: z.string().trim().min(1).max(500),
  evidence_ref: z.string().trim().min(1).max(500),
});

export function registerSpaceAdminRoutes(
  app: FastifyInstance,
  deps: SpaceAdminRouteDeps,
): void {
  const auth = deps.authPreHandler ?? requireAuth;
  const nowFn = deps.nowFn ?? (() => new Date());

  app.get<{ Params: { id: string } }>(
    "/principals/:id/space-entitlements",
    { preHandler: [auth] },
    async (req, reply) => {
      const id = z.string().uuid().safeParse(req.params.id);
      const query = QuerySchema.safeParse(req.query);
      if (!id.success || !query.success) {
        return reply.code(400).send({ error: "invalid_request", message: "参数格式不合法" });
      }
      const cfg = deps.getConfig();
      const result = await deps.store.getAdminPrincipalEntitlements({
        enterpriseId: req.admin!.enterpriseId,
        principalId: id.data,
        periodMonth: query.data.period_month,
        openConfig: {
          spaceConsumptionEnabled: cfg.spaceConsumptionEnabled,
          spaceEntitlementOpen: cfg.spaceEntitlementOpen,
          grayscaleMode: cfg.spaceEntitlementGrayscaleMode,
          capAccounts: cfg.spaceMonthlyClaimAccountCap,
          policyVersion: SPACE_DEFAULT_POLICY_VERSION,
        },
        poolBudgetReady: cfg.poolBudget !== null,
        estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
        now: nowFn(),
      });
      if (!result) {
        return reply.code(404).send({ error: "not_found", message: "主体不存在" });
      }
      if (result.principal.type !== "PERSONAL") {
        return reply.code(400).send({ error: "invalid_request", message: "仅 Space 个人主体拥有个人月度权益" });
      }
      return {
        ...result,
        breakers: result.breakers.map((b) => ({
          id: b.id,
          scope: b.scope,
          principal_id: b.principalId,
          brand_id: b.brandId,
          provider_resource_id: b.providerResourceId,
          period_month: b.periodMonth,
          status: b.status,
          reason: b.reason,
          opened_by: b.openedBy,
          opened_at: b.openedAt.toISOString(),
          resolved_by_admin_id: b.resolvedByAdminId,
          resolve_reason: b.resolveReason,
          resolved_at: b.resolvedAt ? b.resolvedAt.toISOString() : null,
        })),
      };
    },
  );

  app.post<{ Params: { id: string; breakerId: string } }>(
    "/principals/:id/space-breakers/:breakerId/resolve",
    { preHandler: [auth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid(), breakerId: z.string().uuid() }).safeParse(req.params);
      const body = ResolveBreakerBodySchema.safeParse(req.body);
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: "invalid_request", message: "熔断解除参数不合法" });
      }
      try {
        const resolved = await deps.store.resolveCircuitBreaker({
          enterpriseId: req.admin!.enterpriseId,
          breakerId: params.data.breakerId,
          adminUserId: req.admin!.adminUserId,
          reason: body.data.reason,
          now: nowFn(),
        });
        return {
          breaker: {
            id: resolved.id,
            scope: resolved.scope,
            principal_id: resolved.principalId,
            brand_id: resolved.brandId,
            provider_resource_id: resolved.providerResourceId,
            period_month: resolved.periodMonth,
            status: resolved.status,
            reason: resolved.reason,
            opened_by: resolved.openedBy,
            opened_at: resolved.openedAt.toISOString(),
            resolved_by_admin_id: resolved.resolvedByAdminId,
            resolve_reason: resolved.resolveReason,
            resolved_at: resolved.resolvedAt ? resolved.resolvedAt.toISOString() : null,
          },
        };
      } catch (error) {
        if (error instanceof SpaceDomainError) {
          return reply.code(error.httpStatus).send({ error: error.code, message: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string; attemptId: string } }>(
    "/principals/:id/space-unknowns/:attemptId/resolve",
    { preHandler: [auth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid(), attemptId: z.string().uuid() }).safeParse(req.params);
      const body = ResolveUnknownBodySchema.safeParse(req.body);
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: "invalid_request", message: "UNKNOWN 核销参数不合法" });
      }
      try {
        const cfg = deps.getConfig();
        const attempt = await deps.store.resolveUnknownAttempt({
          attemptId: params.data.attemptId,
          disposition: body.data.disposition,
          inputTokens: body.data.input_tokens,
          outputTokens: body.data.output_tokens,
          cacheTokens: body.data.cache_tokens,
          reasoningTokens: body.data.reasoning_tokens,
          actor: `admin:${req.admin!.adminUserId}`,
          reason: body.data.reason,
          evidenceRef: body.data.evidence_ref,
          estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
          adminUserId: req.admin!.adminUserId,
          now: nowFn(),
        });
        return {
          attempt: {
            id: attempt.id,
            usage_evidence_status: attempt.usageEvidenceStatus,
            reservation_disposition: attempt.reservationDisposition,
            reserved_tokens: String(attempt.reservedTokens),
            actual_raw_tokens: attempt.actualRawTokens !== null ? String(attempt.actualRawTokens) : null,
            estimated_writeoff_tokens: String(attempt.estimatedWriteoffTokens),
            resolved_at: attempt.resolvedAt ? attempt.resolvedAt.toISOString() : null,
          },
        };
      } catch (error) {
        if (error instanceof SpaceDomainError) {
          return reply.code(error.httpStatus).send({ error: error.code, message: error.message });
        }
        throw error;
      }
    },
  );
}
