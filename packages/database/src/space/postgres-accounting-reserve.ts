import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import {
  SpaceDomainError,
  computeSpaceBrandLedgerMetrics,
  planStrictSpaceTokenBudget,
  resolveSpaceDayKey,
  resolveSpaceMonth,
} from "@qianliu/domain";
import type { Database } from "../kysely.js";
import {
  SPACE_CAMPAIGN_ID,
  SPACE_IDEMPOTENCY_REGEX,
  SPACE_MODEL_UPSTREAM,
  selectPersonalIsolationCandidate,
} from "./snapshot-builder.js";
import {
  AUTO_INVESTIGATION_DEADLINE_MS,
  GATEWAY_IDEMPOTENCY_TTL_MS,
  MANUAL_RESOLUTION_DEADLINE_MS,
  mapAttemptRow,
  toBigInt,
} from "./postgres-accounting-mappers.js";
import { bridgeSpaceReserveToCorePipelinePg } from "./postgres-core-ledger-bridge.js";
import { loadPgIsolationCandidates } from "./postgres-isolation-candidates.js";
import type { SpaceReserveInput, SpaceReserveResult } from "./types.js";

function assertReserveBudgetAndLimitsPg(input: {
  brandId: SpaceReserveInput["brandId"];
  poolBudget: NonNullable<SpaceReserveInput["poolBudget"]>;
  agg: {
    inflight_cnt: string;
    rpm_cnt: string;
    unresolved_cny: string;
    brand_unresolved_cny: string;
    brand_unresolved_plan: string;
    daily_settled_cny: string;
    monthly_settled_cny: string;
    brand_daily_settled_cny: string;
    brand_daily_settled_plan: string;
  };
  reserveCostCnyMicro: bigint;
  reservePlanQuota: bigint;
}): void {
  const { brandId, poolBudget, agg, reserveCostCnyMicro, reservePlanQuota } = input;
  if (Number(agg.inflight_cnt) >= poolBudget.maxConcurrency || Number(agg.rpm_cnt) >= poolBudget.rpmLimit) {
    throw new SpaceDomainError(429, "PERSONAL_RATE_LIMITED", "个人通道并发或 RPM 上限已满", { retryAfter: 5 });
  }
  const brandDailyCap = brandId === "deepseek" ? poolBudget.deepseekDailyCapCnyMicro : poolBudget.zhipuDailyCapCnyMicro;
  const effDaily = toBigInt(agg.daily_settled_cny) + toBigInt(agg.unresolved_cny) + reserveCostCnyMicro;
  const effMonthly = toBigInt(agg.monthly_settled_cny) + toBigInt(agg.unresolved_cny) + reserveCostCnyMicro;
  const effBrandDaily = toBigInt(agg.brand_daily_settled_cny) + toBigInt(agg.brand_unresolved_cny) + reserveCostCnyMicro;
  const effBrandPlan = toBigInt(agg.brand_daily_settled_plan) + toBigInt(agg.brand_unresolved_plan) + reservePlanQuota;
  if (
    effDaily > poolBudget.dailyCostCapCnyMicro ||
    effMonthly > poolBudget.monthlyCostCapCnyMicro ||
    effBrandDaily > brandDailyCap ||
    (brandId === "zhipu" && effBrandPlan > poolBudget.zhipuDailyPlanQuotaCap)
  ) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人运营总盘预算已达上限", {
      retryAfter: 60,
    });
  }
}

export async function reserveAttemptPg(
  db: Kysely<Database>,
  input: SpaceReserveInput,
): Promise<SpaceReserveResult> {
  const now = input.now ?? new Date();
  if (!SPACE_IDEMPOTENCY_REGEX.test(input.idempotencyKey)) {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "缺少或格式非法的 Idempotency-Key");
  }
  return db.transaction().execute(async (trx) => {
    const binding = await trx
      .selectFrom("space_principal_binding as b")
      .innerJoin("principal as p", (join) =>
        join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
      )
      .select(["b.principal_id", "b.enterprise_id", "b.account_status", "p.status", "p.archived_at"])
      .where("b.issuer", "=", input.issuer)
      .where("b.account_id", "=", input.accountId)
      .executeTakeFirst();
    if (!binding) {
      throw new SpaceDomainError(409, "PRINCIPAL_SYNC_PENDING", "个人主体尚未同步准备就绪");
    }

    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-req:${binding.principal_id}:${input.idempotencyKey}`}, 0))`.execute(trx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-pool:${input.enterpriseId}`}, 0))`.execute(trx);

    const existingIdem = await trx
      .selectFrom("space_gateway_idempotency")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .where("idempotency_key", "=", input.idempotencyKey)
      .forUpdate()
      .executeTakeFirst();
    if (existingIdem) {
      if (existingIdem.expires_at.getTime() <= now.getTime()) {
        throw new SpaceDomainError(409, "IDEMPOTENCY_KEY_EXPIRED", "幂等键已超过 24 小时有效期，请生成新键重试");
      }
      if (existingIdem.request_hash !== input.requestHash) {
        throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 Idempotency-Key 不允许提交不同请求载荷");
      }
      if (existingIdem.status === "IN_PROGRESS") {
        throw new SpaceDomainError(409, "IDEMPOTENCY_IN_PROGRESS", "同幂等键请求正在执行中", {
          retryAfter: 2,
          details: { request_id: existingIdem.request_id },
        });
      }
      return {
        kind: "replayed",
        httpStatus: existingIdem.http_status ?? 200,
        body: existingIdem.response_snapshot ?? {},
      };
    }

    if (!input.openConfig.spaceConsumptionEnabled) {
      throw new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人模型服务当前已暂停");
    }
    if (binding.status === "DISABLED" || binding.archived_at !== null || binding.account_status === "disabled") {
      throw new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用或归档");
    }

    const breakers = await trx
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("status", "=", "OPEN")
      .execute();
    const blocking = breakers.find(
      (b) =>
        b.scope === "PERSONAL_GLOBAL_POOL_BREAKER" ||
        (b.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && b.brand_id === input.brandId) ||
        (b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
          b.principal_id === binding.principal_id &&
          b.brand_id === input.brandId),
    );
    if (blocking) {
      if (blocking.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY") {
        throw new SpaceDomainError(503, "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN", "该账号品牌存在未解除的账务异常熔断", {
          details: { breaker_id: blocking.id, scope: blocking.scope, brand_id: input.brandId },
        });
      }
      throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人服务总盘或品牌通道已熔断暂停", {
        retryAfter: 30,
        details: { breaker_id: blocking.id, scope: blocking.scope },
      });
    }
    if (!input.poolBudget) {
      throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "个人运营总盘预算未配置");
    }

    const month = resolveSpaceMonth(now);
    const period = await trx
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("brand_id", "=", input.brandId)
      .where("period_month", "=", month.periodMonth)
      .forUpdate()
      .executeTakeFirst();
    if (!period) {
      throw new SpaceDomainError(403, "ENTITLEMENT_NOT_CLAIMED", `尚未领取 ${month.periodMonth} 月度的 ${input.brandId} 个人权益`, {
        details: { brand_id: input.brandId, period_month: month.periodMonth, entitlement_status: "claimable" },
      });
    }

    const metrics = computeSpaceBrandLedgerMetrics({
      grantedTokens: toBigInt(period.granted_tokens),
      confirmedActualTokens: toBigInt(period.confirmed_actual_tokens),
      actualDeductedTokens: toBigInt(period.actual_deducted_tokens),
      estimatedWriteoffDeductedTokens: toBigInt(period.estimated_writeoff_deducted_tokens),
      adjustmentsTokens: toBigInt(period.adjustments_tokens),
      activeReservedTokens: toBigInt(period.active_reserved_tokens),
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
    });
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

    const minuteAgo = new Date(now.getTime() - 60_000);
    const upstreamModel =
      input.upstreamModel?.trim() ||
      SPACE_MODEL_UPSTREAM[input.modelAlias] ||
      (input.brandId === "deepseek" ? "deepseek-chat" : "glm-5.2");
    const { candidates, missingBillingRuleCount } = await loadPgIsolationCandidates(trx, {
      enterpriseId: input.enterpriseId,
      brandId: input.brandId,
      upstreamModel,
      inputUpperBound: plan.inputUpperBound,
      effectiveMaxTokens: plan.effectiveMaxTokens,
      now,
      minuteAgo,
    });
    if (candidates.length === 0 && missingBillingRuleCount > 0) {
      throw new SpaceDomainError(
        503,
        "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
        "个人渠道缺少适用计价规则，已拒绝准入",
        { retryAfter: 30, details: { brand_id: input.brandId, reason: "billing_rule_missing" } },
      );
    }

    const todayKey = resolveSpaceDayKey(now);
    const poolAgg = await sql<{
      inflight_cnt: string;
      rpm_cnt: string;
      unresolved_cny: string;
      brand_unresolved_cny: string;
      brand_unresolved_plan: string;
      daily_settled_cny: string;
      monthly_settled_cny: string;
      brand_daily_settled_cny: string;
      brand_daily_settled_plan: string;
    }>`
      SELECT
        COUNT(*) FILTER (WHERE usage_evidence_status = 'pending' AND reservation_disposition = 'held')::text AS inflight_cnt,
        COUNT(*) FILTER (WHERE created_at >= ${minuteAgo})::text AS rpm_cnt,
        COALESCE(SUM(reserved_cost_cny_micro) FILTER (
          WHERE reservation_disposition = 'held'
             OR (usage_evidence_status = 'unverifiable_unknown'
                 AND reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
             OR (usage_evidence_status = 'confirmed_actual'
                 AND resource_mode = 'API'
                 AND actual_cost_cny_micro IS NULL)
        ), 0)::text AS unresolved_cny,
        COALESCE(SUM(reserved_cost_cny_micro) FILTER (
          WHERE brand_id = ${input.brandId}
            AND (reservation_disposition = 'held'
                 OR (usage_evidence_status = 'unverifiable_unknown'
                     AND reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
                 OR (usage_evidence_status = 'confirmed_actual'
                     AND resource_mode = 'API'
                     AND actual_cost_cny_micro IS NULL))
        ), 0)::text AS brand_unresolved_cny,
        COALESCE(SUM(reserved_plan_quota) FILTER (
          WHERE brand_id = ${input.brandId}
            AND (reservation_disposition = 'held'
                 OR (usage_evidence_status = 'unverifiable_unknown'
                     AND reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
                 OR (usage_evidence_status = 'confirmed_actual'
                     AND resource_mode = 'CODING_PLAN'
                     AND actual_plan_quota IS NULL))
        ), 0)::text AS brand_unresolved_plan,
        COALESCE(SUM(actual_cost_cny_micro) FILTER (
          WHERE usage_evidence_status = 'confirmed_actual'
            AND to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${todayKey}
        ), 0)::text AS daily_settled_cny,
        COALESCE(SUM(actual_cost_cny_micro) FILTER (
          WHERE usage_evidence_status = 'confirmed_actual'
            AND to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM') = ${month.periodMonth}
        ), 0)::text AS monthly_settled_cny,
        COALESCE(SUM(actual_cost_cny_micro) FILTER (
          WHERE usage_evidence_status = 'confirmed_actual'
            AND brand_id = ${input.brandId}
            AND to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${todayKey}
        ), 0)::text AS brand_daily_settled_cny,
        COALESCE(SUM(actual_plan_quota) FILTER (
          WHERE usage_evidence_status = 'confirmed_actual'
            AND brand_id = ${input.brandId}
            AND to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${todayKey}
        ), 0)::text AS brand_daily_settled_plan
      FROM space_usage_attempt
      WHERE enterprise_id = ${input.enterpriseId}::uuid
    `.execute(trx);
    const agg = poolAgg.rows[0]!;
    const resource = selectPersonalIsolationCandidate({
      candidates,
      brandId: input.brandId,
      poolBudget: input.poolBudget,
      personalInflightCount: Number(agg.inflight_cnt),
      personalRpmCount: Number(agg.rpm_cnt),
      now,
    });

    const reserveCostCnyMicro = resource.currentRequestCostCnyMicro ?? 0n;
    const reservePlanQuota = resource.currentRequestPlanQuota ?? 0n;
    assertReserveBudgetAndLimitsPg({
      brandId: input.brandId,
      poolBudget: input.poolBudget,
      agg,
      reserveCostCnyMicro,
      reservePlanQuota,
    });

    const requestId = randomUUID();
    const attemptId = randomUUID();
    await bridgeSpaceReserveToCorePipelinePg(trx, {
      requestId,
      attemptId,
      enterpriseId: input.enterpriseId,
      principalId: binding.principal_id,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      modelAlias: input.modelAlias,
      providerResourceId: resource.providerResourceId,
      upstreamModel: resource.upstreamModel,
      stream: input.stream ?? false,
      now,
    });

    const insertedAttempt = await trx
      .insertInto("space_usage_attempt")
      .values({
        id: attemptId,
        enterprise_id: input.enterpriseId,
        principal_id: binding.principal_id,
        period_id: period.id,
        period_month: period.period_month,
        brand_id: input.brandId,
        model_alias: input.modelAlias,
        provider_resource_id: resource.providerResourceId,
        resource_mode: resource.resourceMode,
        request_id: requestId,
        attempt_no: 1,
        reserved_tokens: plan.attemptReserveTokens,
        input_upper_bound: plan.inputUpperBound,
        effective_max_tokens: plan.effectiveMaxTokens,
        reserved_cost_cny_micro: reserveCostCnyMicro,
        reserved_plan_quota: reservePlanQuota,
        billing_rule_id: resource.billingRuleId ?? null,
        billing_rule_version: resource.billingRuleVersion ?? null,
        billing_rule_snapshot: resource.billingRuleSnapshot ?? null,
        upstream_attempt_id: attemptId,
        usage_evidence_status: "pending",
        reservation_disposition: "held",
        auto_investigation_deadline_at: new Date(now.getTime() + AUTO_INVESTIGATION_DEADLINE_MS),
        manual_resolution_deadline_at: new Date(now.getTime() + MANUAL_RESOLUTION_DEADLINE_MS),
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await trx
      .updateTable("space_entitlement_period")
      .set({
        active_reserved_tokens: toBigInt(period.active_reserved_tokens) + plan.attemptReserveTokens,
        snapshot_watermark_at: now,
        updated_at: now,
      })
      .where("id", "=", period.id)
      .execute();

    await trx
      .insertInto("space_gateway_idempotency")
      .values({
        enterprise_id: input.enterpriseId,
        principal_id: binding.principal_id,
        idempotency_key: input.idempotencyKey,
        request_hash: input.requestHash,
        request_id: requestId,
        brand_id: input.brandId,
        model_alias: input.modelAlias,
        status: "IN_PROGRESS",
        http_status: null,
        response_snapshot: null,
        expires_at: new Date(now.getTime() + GATEWAY_IDEMPOTENCY_TTL_MS),
        created_at: now,
        updated_at: now,
      })
      .execute();

    return {
      kind: "reserved",
      requestId,
      attempt: mapAttemptRow(insertedAttempt),
      resource,
      effectiveMaxTokens: plan.effectiveMaxTokens,
    };
  });
}
