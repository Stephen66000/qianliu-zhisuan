import { Decimal } from "decimal.js";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  SpaceDomainError,
  computeConservativePoolReserveFromRule,
  matchSpaceBillingRule,
  resolveSpaceDayKey,
  resolveSpaceMonth,
  type BillingRule,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import type { Database, SpaceUnifiedBudgetReservationStatus } from "../kysely.js";
import { listEnabledBillingRulesAt } from "../repositories/billing-rule-applicability.js";
import { toBigInt } from "./postgres-accounting-mappers.js";
import { DEFAULT_SHARED_SNAPSHOT_MAX_AGE_MS } from "./snapshot-builder.js";
import type { SpaceStorePoolBudget } from "./types.js";

export type GuardDb = Kysely<Database> | Transaction<Database>;

export interface CheckPersonalPoolGuardInput {
  enterpriseId: string;
  principalId?: string;
  brandId?: SpaceLedgerBrandId | null;
  providerCode?: string;
  poolBudget: SpaceStorePoolBudget | null;
  estimatedCostCnyMicro?: bigint;
  estimatedPlanQuota?: bigint;
  /** 若调用前已落库当前 `ai_request`，传入以排除当前请求自身的并发/RPM 占位。 */
  excludeRequestId?: string;
  /** 若配合 `excludeRequestId` 二次复核，指定当前 Attempt 序号以免重复计算自身 `HELD` 预占。 */
  excludeAttemptNo?: number;
  now?: Date;
}

export interface ReservePersonalPoolBudgetInput {
  enterpriseId: string;
  principalId: string;
  aiRequestId: string;
  attemptNo: number;
  upstreamAttemptId?: string | null;
  brandId?: SpaceLedgerBrandId | null;
  providerCode: string;
  resourceMode: "API" | "CODING_PLAN";
  poolBudget: SpaceStorePoolBudget | null;
  estimatedCostCnyMicro: bigint;
  estimatedPlanQuota: bigint;
  now?: Date;
}

export interface ReservePersonalPoolBudgetResult {
  reservationId: string;
  reservedCostCnyMicro: bigint;
  reservedPlanQuota: bigint;
}

export interface SettlePersonalPoolBudgetInput {
  reservationId: string;
  outcome: "SETTLED" | "RELEASED" | "UNKNOWN_HELD";
  upstreamAttemptId?: string | null;
  now?: Date;
}

export interface SettlePersonalPoolBudgetResult {
  updated: boolean;
  status: SpaceUnifiedBudgetReservationStatus | null;
}

export interface FilterIsolatedResourcesForPersonalInput {
  enterpriseId: string;
  candidateResourceIds: readonly string[];
  providerCode?: string;
  brandId?: SpaceLedgerBrandId | null;
  upstreamModel?: string;
  upstreamModelByResourceId?: ReadonlyMap<string, string>;
  inputUpperBound?: bigint;
  effectiveMaxTokens?: bigint;
  poolBudget?: SpaceStorePoolBudget | null;
  now?: Date;
}

interface IsolationPolicyCandidateRow {
  provider_resource_id: string;
  brand_id: SpaceLedgerBrandId;
  resource_mode: "API" | "CODING_PLAN";
  concurrency_limit: number | null;
  isolation_tier: "DEDICATED_UPSTREAM_ACCOUNT" | "SHARED_UPSTREAM_POOL";
  enterprise_reserved_balance_floor: bigint;
  enterprise_reserved_plan_quota: bigint;
  enterprise_reserved_concurrency: number;
  enterprise_reserved_rpm: number;
}

export function resolveSpaceBrandFromProvider(
  providerCode?: string | null,
  brandId?: SpaceLedgerBrandId | string | null,
): SpaceLedgerBrandId | null {
  if (brandId === "deepseek" || brandId === "zhipu") return brandId;
  const normalized = providerCode?.trim().toLowerCase();
  if (normalized === "deepseek") return "deepseek";
  if (normalized === "zhipu" || normalized === "glm") return "zhipu";
  return null;
}

function runInGuardTransaction<T>(
  db: GuardDb,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  if ("isTransaction" in db && db.isTransaction) {
    return fn(db as Transaction<Database>);
  }
  return (db as Kysely<Database>).transaction().execute(fn);
}

async function assertNoOpenSpaceBreakerPg(
  db: GuardDb,
  enterpriseId: string,
  principalId: string | undefined,
  resolvedBrandId: SpaceLedgerBrandId | null,
): Promise<void> {
  const breakers = await db
    .selectFrom("space_circuit_breaker")
    .selectAll()
    .where("enterprise_id", "=", enterpriseId)
    .where("status", "=", "OPEN")
    .execute();

  const blocking = breakers.find((b) => {
    if (b.scope === "PERSONAL_GLOBAL_POOL_BREAKER") return true;
    if (resolvedBrandId !== null && b.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && b.brand_id === resolvedBrandId) {
      return true;
    }
    return (
      principalId !== undefined &&
      b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
      b.principal_id === principalId &&
      (resolvedBrandId === null || b.brand_id === resolvedBrandId || b.brand_id === null)
    );
  });
  if (!blocking) return;

  if (blocking.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY") {
    throw new SpaceDomainError(
      503,
      "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN",
      "该账号品牌存在未解除的账务异常熔断",
      { details: { breaker_id: blocking.id, scope: blocking.scope, brand_id: resolvedBrandId } },
    );
  }
  throw new SpaceDomainError(
    503,
    "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
    "个人服务总盘或品牌通道已熔断暂停",
    {
      retryAfter: 30,
      details: { breaker_id: blocking.id, scope: blocking.scope, brand_id: resolvedBrandId },
    },
  );
}

function buildReservationSelfExclusion(excludeRequestId?: string, excludeAttemptNo?: number) {
  if (!excludeRequestId) return sql``;
  if (excludeAttemptNo !== undefined) {
    return sql`AND NOT (subr.status = 'HELD' AND subr.ai_request_id = ${excludeRequestId}::uuid AND subr.attempt_no = ${excludeAttemptNo})`;
  }
  return sql`AND NOT (subr.status = 'HELD' AND subr.ai_request_id = ${excludeRequestId}::uuid)`;
}

async function queryPersonalPoolUsageAggPg(
  db: GuardDb,
  params: {
    enterpriseId: string;
    resolvedBrandId: SpaceLedgerBrandId | null;
    todayKey: string;
    monthKey: string;
    minuteAgo: Date;
    excludeRequestId?: string;
    excludeAttemptNo?: number;
  },
) {
  const reqExclusion = params.excludeRequestId
    ? sql`AND r.id <> ${params.excludeRequestId}::uuid`
    : sql``;
  const subrExclusion = buildReservationSelfExclusion(
    params.excludeRequestId,
    params.excludeAttemptNo,
  );
  const brandFilter = params.resolvedBrandId ?? "";

  const [reqAgg, ledgerAgg, legacyAgg, reservationAgg] = await Promise.all([
    sql<{ inflight_cnt: string; rpm_cnt: string }>`
      SELECT
        COUNT(*) FILTER (WHERE r.status = 'IN_PROGRESS' AND r.finished_at IS NULL ${reqExclusion})::text AS inflight_cnt,
        COUNT(*) FILTER (WHERE r.started_at >= ${params.minuteAgo} ${reqExclusion})::text AS rpm_cnt
      FROM ai_request r
      INNER JOIN principal p
        ON p.id = r.principal_id
       AND p.enterprise_id = r.enterprise_id
      WHERE r.enterprise_id = ${params.enterpriseId}::uuid
        AND p.type = 'PERSONAL'
    `.execute(db),
    sql<{
      daily_settled_cny: string;
      monthly_settled_cny: string;
      brand_daily_settled_cny: string;
      brand_daily_settled_plan: string;
    }>`
      SELECT
        COALESCE(SUM(COALESCE(CEIL(ll.api_cost * 1000000), 0)) FILTER (
          WHERE ll.api_cost_status = 'PRICED_USAGE'
            AND to_char(COALESCE(ll.settled_at, ll.created_at) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
        ), 0)::text AS daily_settled_cny,
        COALESCE(SUM(COALESCE(CEIL(ll.api_cost * 1000000), 0)) FILTER (
          WHERE ll.api_cost_status = 'PRICED_USAGE'
            AND to_char(COALESCE(ll.settled_at, ll.created_at) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM') = ${params.monthKey}
        ), 0)::text AS monthly_settled_cny,
        COALESCE(SUM(COALESCE(CEIL(ll.api_cost * 1000000), 0)) FILTER (
          WHERE ll.api_cost_status = 'PRICED_USAGE'
            AND to_char(COALESCE(ll.settled_at, ll.created_at) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
            AND (CASE
              WHEN LOWER(pv.code) = 'deepseek' THEN 'deepseek'
              WHEN LOWER(pv.code) IN ('zhipu', 'glm') THEN 'zhipu'
              ELSE ''
            END) = ${brandFilter}
        ), 0)::text AS brand_daily_settled_cny,
        COALESCE(SUM(COALESCE(ll.deducted_quota, 0)) FILTER (
          WHERE ll.resource_mode = 'CODING_PLAN'
            AND to_char(COALESCE(ll.settled_at, ll.created_at) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
            AND (CASE
              WHEN LOWER(pv.code) = 'deepseek' THEN 'deepseek'
              WHEN LOWER(pv.code) IN ('zhipu', 'glm') THEN 'zhipu'
              ELSE ''
            END) = ${brandFilter}
        ), 0)::text AS brand_daily_settled_plan
      FROM ledger_line ll
      INNER JOIN principal p
        ON p.id = ll.principal_id
       AND p.enterprise_id = ll.enterprise_id
      INNER JOIN provider_resource pr
        ON pr.id = ll.provider_resource_id
      INNER JOIN provider pv
        ON pv.id = pr.provider_id
      WHERE ll.enterprise_id = ${params.enterpriseId}::uuid
        AND p.type = 'PERSONAL'
    `.execute(db),
    sql<{
      legacy_inflight_cnt: string;
      legacy_rpm_cnt: string;
      unresolved_cny: string;
      brand_unresolved_cny: string;
      brand_unresolved_plan: string;
      legacy_daily_settled_cny: string;
      legacy_monthly_settled_cny: string;
      legacy_brand_daily_settled_cny: string;
      legacy_brand_daily_settled_plan: string;
    }>`
      SELECT
        COUNT(*) FILTER (
          WHERE sua.usage_evidence_status = 'pending'
            AND sua.reservation_disposition = 'held'
            AND NOT EXISTS (SELECT 1 FROM ai_request r2 WHERE r2.id = sua.request_id)
        )::text AS legacy_inflight_cnt,
        COUNT(*) FILTER (
          WHERE sua.created_at >= ${params.minuteAgo}
            AND NOT EXISTS (SELECT 1 FROM ai_request r2 WHERE r2.id = sua.request_id)
        )::text AS legacy_rpm_cnt,
        COALESCE(SUM(sua.reserved_cost_cny_micro) FILTER (
          WHERE sua.reservation_disposition = 'held'
             OR (sua.usage_evidence_status = 'unverifiable_unknown'
                 AND sua.reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
             OR (sua.usage_evidence_status = 'confirmed_actual'
                 AND sua.resource_mode = 'API'
                 AND sua.actual_cost_cny_micro IS NULL)
        ), 0)::text AS unresolved_cny,
        COALESCE(SUM(sua.reserved_cost_cny_micro) FILTER (
          WHERE sua.brand_id = ${brandFilter}
            AND (sua.reservation_disposition = 'held'
                 OR (sua.usage_evidence_status = 'unverifiable_unknown'
                     AND sua.reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
                 OR (sua.usage_evidence_status = 'confirmed_actual'
                     AND sua.resource_mode = 'API'
                     AND sua.actual_cost_cny_micro IS NULL))
        ), 0)::text AS brand_unresolved_cny,
        COALESCE(SUM(sua.reserved_plan_quota) FILTER (
          WHERE sua.brand_id = ${brandFilter}
            AND (sua.reservation_disposition = 'held'
                 OR (sua.usage_evidence_status = 'unverifiable_unknown'
                     AND sua.reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated'))
                 OR (sua.usage_evidence_status = 'confirmed_actual'
                     AND sua.resource_mode = 'CODING_PLAN'
                     AND sua.actual_plan_quota IS NULL))
        ), 0)::text AS brand_unresolved_plan,
        COALESCE(SUM(sua.actual_cost_cny_micro) FILTER (
          WHERE sua.usage_evidence_status = 'confirmed_actual'
            AND to_char(sua.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
            AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = sua.request_id)
        ), 0)::text AS legacy_daily_settled_cny,
        COALESCE(SUM(sua.actual_cost_cny_micro) FILTER (
          WHERE sua.usage_evidence_status = 'confirmed_actual'
            AND to_char(sua.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM') = ${params.monthKey}
            AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = sua.request_id)
        ), 0)::text AS legacy_monthly_settled_cny,
        COALESCE(SUM(sua.actual_cost_cny_micro) FILTER (
          WHERE sua.usage_evidence_status = 'confirmed_actual'
            AND sua.brand_id = ${brandFilter}
            AND to_char(sua.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
            AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = sua.request_id)
        ), 0)::text AS legacy_brand_daily_settled_cny,
        COALESCE(SUM(sua.actual_plan_quota) FILTER (
          WHERE sua.usage_evidence_status = 'confirmed_actual'
            AND sua.brand_id = ${brandFilter}
            AND to_char(sua.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = ${params.todayKey}
            AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = sua.request_id)
        ), 0)::text AS legacy_brand_daily_settled_plan
      FROM space_usage_attempt sua
      WHERE sua.enterprise_id = ${params.enterpriseId}::uuid
    `.execute(db),
    sql<{
      res_inflight_cnt: string;
      res_unresolved_cny: string;
      res_brand_unresolved_cny: string;
      res_brand_unresolved_plan: string;
    }>`
      SELECT
        COUNT(*) FILTER (
          WHERE subr.status = 'HELD'
            AND NOT EXISTS (
              SELECT 1 FROM ai_request r3
              WHERE r3.id = subr.ai_request_id
                AND r3.status = 'IN_PROGRESS'
                AND r3.finished_at IS NULL
            )
            ${subrExclusion}
        )::text AS res_inflight_cnt,
        COALESCE(SUM(subr.reserved_cost_cny_micro) FILTER (
          WHERE subr.status IN ('HELD', 'UNKNOWN_HELD') ${subrExclusion}
        ), 0)::text AS res_unresolved_cny,
        COALESCE(SUM(subr.reserved_cost_cny_micro) FILTER (
          WHERE subr.status IN ('HELD', 'UNKNOWN_HELD')
            AND subr.brand_id = ${brandFilter}
            ${subrExclusion}
        ), 0)::text AS res_brand_unresolved_cny,
        COALESCE(SUM(subr.reserved_plan_quota) FILTER (
          WHERE subr.status IN ('HELD', 'UNKNOWN_HELD')
            AND subr.brand_id = ${brandFilter}
            ${subrExclusion}
        ), 0)::text AS res_brand_unresolved_plan
      FROM space_unified_budget_reservation subr
      WHERE subr.enterprise_id = ${params.enterpriseId}::uuid
    `.execute(db),
  ]);

  const lRow = ledgerAgg.rows[0];
  const sRow = legacyAgg.rows[0];
  const rRow = reservationAgg.rows[0];
  return {
    inflightCnt:
      Number(reqAgg.rows[0]?.inflight_cnt ?? 0) +
      Number(sRow?.legacy_inflight_cnt ?? 0) +
      Number(rRow?.res_inflight_cnt ?? 0),
    rpmCnt: Number(reqAgg.rows[0]?.rpm_cnt ?? 0) + Number(sRow?.legacy_rpm_cnt ?? 0),
    dailySettledCny: toBigInt(lRow?.daily_settled_cny) + toBigInt(sRow?.legacy_daily_settled_cny),
    monthlySettledCny:
      toBigInt(lRow?.monthly_settled_cny) + toBigInt(sRow?.legacy_monthly_settled_cny),
    brandDailySettledCny:
      toBigInt(lRow?.brand_daily_settled_cny) + toBigInt(sRow?.legacy_brand_daily_settled_cny),
    brandDailySettledPlan:
      toBigInt(lRow?.brand_daily_settled_plan) + toBigInt(sRow?.legacy_brand_daily_settled_plan),
    unresolvedCny: toBigInt(sRow?.unresolved_cny) + toBigInt(rRow?.res_unresolved_cny),
    brandUnresolvedCny:
      toBigInt(sRow?.brand_unresolved_cny) + toBigInt(rRow?.res_brand_unresolved_cny),
    brandUnresolvedPlan:
      toBigInt(sRow?.brand_unresolved_plan) + toBigInt(rRow?.res_brand_unresolved_plan),
  };
}

async function assertPersonalPoolGuardChecksPg(
  db: GuardDb,
  input: CheckPersonalPoolGuardInput,
  resolvedBrandId: SpaceLedgerBrandId | null,
): Promise<void> {
  if (!input.poolBudget) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人运营总盘预算未配置",
    );
  }
  const poolBudget = input.poolBudget;
  const now = input.now ?? new Date();

  await assertNoOpenSpaceBreakerPg(db, input.enterpriseId, input.principalId, resolvedBrandId);

  const agg = await queryPersonalPoolUsageAggPg(db, {
    enterpriseId: input.enterpriseId,
    resolvedBrandId,
    todayKey: resolveSpaceDayKey(now),
    monthKey: resolveSpaceMonth(now).periodMonth,
    minuteAgo: new Date(now.getTime() - 60_000),
    excludeRequestId: input.excludeRequestId,
    excludeAttemptNo: input.excludeAttemptNo,
  });

  if (agg.inflightCnt >= poolBudget.maxConcurrency || agg.rpmCnt >= poolBudget.rpmLimit) {
    throw new SpaceDomainError(429, "PERSONAL_RATE_LIMITED", "个人通道并发或 RPM 上限已满", {
      retryAfter: 5,
    });
  }

  const estimatedCost = input.estimatedCostCnyMicro ?? 0n;
  const estimatedPlan = input.estimatedPlanQuota ?? 0n;
  const effDaily = agg.dailySettledCny + agg.unresolvedCny + estimatedCost;
  const effMonthly = agg.monthlySettledCny + agg.unresolvedCny + estimatedCost;
  const effBrandDaily = agg.brandDailySettledCny + agg.brandUnresolvedCny + estimatedCost;
  const effBrandPlan = agg.brandDailySettledPlan + agg.brandUnresolvedPlan + estimatedPlan;

  const brandDailyExceeded =
    (resolvedBrandId === "deepseek" && effBrandDaily > poolBudget.deepseekDailyCapCnyMicro) ||
    (resolvedBrandId === "zhipu" &&
      (effBrandDaily > poolBudget.zhipuDailyCapCnyMicro ||
        effBrandPlan > poolBudget.zhipuDailyPlanQuotaCap));

  if (
    effDaily > poolBudget.dailyCostCapCnyMicro ||
    effMonthly > poolBudget.monthlyCostCapCnyMicro ||
    brandDailyExceeded
  ) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人运营总盘预算已达上限",
      { retryAfter: 60 },
    );
  }
}

/**
 * R1：统一网关中 `PERSONAL` 主体的个人总盘门禁检查（fail-closed）：
 * - `poolBudget !== null`
 * - `space_circuit_breaker`（全局/品牌/账号品牌异常 OPEN 熔断）
 * - `PERSONAL` 独立并发与 RPM 限流
 * - 个人日/月 CNY 预算及品牌日 CNY / 计划配额上限（含 `space_unified_budget_reservation` 在途与 UNKNOWN_HELD 风险）
 */
export async function checkPersonalPoolGuardPg(
  db: GuardDb,
  input: CheckPersonalPoolGuardInput,
): Promise<void> {
  const resolvedBrandId = resolveSpaceBrandFromProvider(input.providerCode, input.brandId);
  await assertPersonalPoolGuardChecksPg(db, input, resolvedBrandId);
}

/**
 * F1：在企业级总盘顾问锁事务内原子校验个人总预算并持久化 `HELD` 预占记录（幂等按 `(ai_request_id, attempt_no)` 复用）。
 */
export async function reservePersonalPoolBudgetPg(
  db: GuardDb,
  input: ReservePersonalPoolBudgetInput,
): Promise<ReservePersonalPoolBudgetResult> {
  if (input.estimatedCostCnyMicro < 0n || input.estimatedPlanQuota < 0n) {
    throw new SpaceDomainError(400, "INVALID_BUDGET_ESTIMATE", "预算估算不能为负");
  }
  const now = input.now ?? new Date();
  const resolvedBrandId = resolveSpaceBrandFromProvider(input.providerCode, input.brandId);

  return runInGuardTransaction(db, async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-pool:${input.enterpriseId}`}, 0))`.execute(
      trx,
    );

    const existing = await trx
      .selectFrom("space_unified_budget_reservation")
      .selectAll()
      .where("ai_request_id", "=", input.aiRequestId)
      .where("attempt_no", "=", input.attemptNo)
      .forUpdate()
      .executeTakeFirst();
    if (existing) {
      if (existing.status === "HELD") {
        return {
          reservationId: existing.id,
          reservedCostCnyMicro: toBigInt(existing.reserved_cost_cny_micro),
          reservedPlanQuota: toBigInt(existing.reserved_plan_quota),
        };
      }
      throw new SpaceDomainError(409, "BUDGET_RESERVATION_CONFLICT", "该 Attempt 预算预占已终结");
    }

    await assertPersonalPoolGuardChecksPg(
      trx,
      {
        enterpriseId: input.enterpriseId,
        principalId: input.principalId,
        brandId: resolvedBrandId,
        providerCode: input.providerCode,
        poolBudget: input.poolBudget,
        estimatedCostCnyMicro: input.estimatedCostCnyMicro,
        estimatedPlanQuota: input.estimatedPlanQuota,
        excludeRequestId: input.aiRequestId,
        excludeAttemptNo: input.attemptNo,
        now,
      },
      resolvedBrandId,
    );

    const inserted = await trx
      .insertInto("space_unified_budget_reservation")
      .values({
        enterprise_id: input.enterpriseId,
        principal_id: input.principalId,
        ai_request_id: input.aiRequestId,
        attempt_no: input.attemptNo,
        upstream_attempt_id: input.upstreamAttemptId ?? null,
        brand_id: resolvedBrandId,
        provider_code: input.providerCode,
        resource_mode: input.resourceMode,
        reserved_cost_cny_micro: input.estimatedCostCnyMicro,
        reserved_plan_quota: input.estimatedPlanQuota,
        status: "HELD",
        created_at: now,
        settled_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      reservationId: inserted.id,
      reservedCostCnyMicro: toBigInt(inserted.reserved_cost_cny_micro),
      reservedPlanQuota: toBigInt(inserted.reserved_plan_quota),
    };
  });
}

/**
 * F1：将 `space_unified_budget_reservation` 状态更新为 `SETTLED`（实扣替代）、`RELEASED`（未发出释放）或 `UNKNOWN_HELD`（保留保守风险）。
 */
export async function settlePersonalPoolBudgetPg(
  db: GuardDb,
  input: SettlePersonalPoolBudgetInput,
): Promise<SettlePersonalPoolBudgetResult> {
  const now = input.now ?? new Date();
  return runInGuardTransaction(db, async (trx) => {
    const existing = await trx
      .selectFrom("space_unified_budget_reservation")
      .select(["id", "status"])
      .where("id", "=", input.reservationId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      return { updated: false, status: null };
    }
    if (existing.status === input.outcome) {
      return { updated: false, status: existing.status };
    }
    if (existing.status === "SETTLED" || existing.status === "RELEASED") {
      return { updated: false, status: existing.status };
    }

    await trx
      .updateTable("space_unified_budget_reservation")
      .set({
        status: input.outcome,
        settled_at: input.outcome === "UNKNOWN_HELD" ? null : now,
        ...(input.upstreamAttemptId !== undefined
          ? { upstream_attempt_id: input.upstreamAttemptId }
          : {}),
      })
      .where("id", "=", existing.id)
      .execute();

    return { updated: true, status: input.outcome };
  });
}

function computeSharedConservativeRequestCost(params: {
  policy: IsolationPolicyCandidateRow;
  enabledRules: BillingRule[];
  modelForResource: string | undefined;
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  now: Date;
}): { ok: boolean; reqCost: bigint; reqPlan: bigint } {
  if (!params.modelForResource) return { ok: true, reqCost: 0n, reqPlan: 0n };
  const matchedRule = matchSpaceBillingRule(
    params.enabledRules,
    params.policy.provider_resource_id,
    params.modelForResource,
    params.policy.resource_mode,
    params.now,
  );
  if (!matchedRule) return { ok: false, reqCost: 0n, reqPlan: 0n };
  if (params.inputUpperBound === 0n && params.effectiveMaxTokens === 0n) {
    return { ok: true, reqCost: 0n, reqPlan: 0n };
  }
  try {
    const reserve = computeConservativePoolReserveFromRule({
      resourceMode: params.policy.resource_mode,
      inputUpperBound: params.inputUpperBound,
      effectiveMaxTokens: params.effectiveMaxTokens,
      rule: matchedRule,
    });
    return {
      ok: true,
      reqCost: reserve.reservedCostCnyMicro,
      reqPlan: reserve.reservedPlanQuota,
    };
  } catch {
    return { ok: false, reqCost: 0n, reqPlan: 0n };
  }
}

function parseSnapshotWatermarks(
  snapRow: {
    collected_at: Date;
    balance_updated_at: Date | null;
    current_balance: string | null;
    remaining_quota: string | null;
  } | undefined,
  policy: IsolationPolicyCandidateRow,
  now: Date,
) {
  if (!snapRow) return null;
  const ageMs = now.getTime() - snapRow.collected_at.getTime();
  if (ageMs > DEFAULT_SHARED_SNAPSHOT_MAX_AGE_MS || ageMs < -60_000) return null;

  const floor = toBigInt(policy.enterprise_reserved_balance_floor);
  const planFloor = toBigInt(policy.enterprise_reserved_plan_quota);
  const currentBalance =
    snapRow.current_balance !== null && snapRow.current_balance !== undefined
      ? BigInt(new Decimal(String(snapRow.current_balance)).mul(1_000_000).floor().toFixed(0))
      : undefined;
  const currentPlanQuotaRemaining =
    snapRow.remaining_quota !== null && snapRow.remaining_quota !== undefined
      ? BigInt(new Decimal(String(snapRow.remaining_quota)).floor().toFixed(0))
      : undefined;

  if ((policy.resource_mode === "API" || floor > 0n) && currentBalance === undefined) {
    return null;
  }
  if (policy.resource_mode === "CODING_PLAN" && currentPlanQuotaRemaining === undefined) {
    return null;
  }

  return {
    watermarkAt: snapRow.balance_updated_at ?? snapRow.collected_at,
    floor,
    planFloor,
    currentBalance,
    currentPlanQuotaRemaining,
  };
}

async function querySharedPoolPostWatermarkRiskPg(
  db: GuardDb,
  enterpriseId: string,
  policy: IsolationPolicyCandidateRow,
  watermarkAt: Date,
) {
  const [personalLedgerAgg, personalLegacyRiskAgg, unifiedReservedAgg, enterpriseAgg] =
    await Promise.all([
      sql<{ p_cny: string; p_plan: string }>`
        SELECT
          COALESCE(SUM(COALESCE(CEIL(ll.api_cost * 1000000), 0)), 0)::text AS p_cny,
          COALESCE(SUM(COALESCE(ll.deducted_quota, 0)), 0)::text AS p_plan
        FROM ledger_line ll
        INNER JOIN principal p
          ON p.id = ll.principal_id
         AND p.enterprise_id = ll.enterprise_id
        WHERE ll.enterprise_id = ${enterpriseId}::uuid
          AND ll.provider_resource_id = ${policy.provider_resource_id}::uuid
          AND p.type = 'PERSONAL'
          AND COALESCE(ll.settled_at, ll.created_at) >= ${watermarkAt}
      `.execute(db),
      sql<{ risk_cny: string; risk_plan: string }>`
        SELECT
          COALESCE(SUM(
            CASE
              WHEN reservation_disposition = 'held' THEN reserved_cost_cny_micro
              WHEN usage_evidence_status = 'unverifiable_unknown'
                   AND reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated')
                THEN reserved_cost_cny_micro
              WHEN usage_evidence_status = 'confirmed_actual'
                   AND COALESCE(settled_at, created_at) >= ${watermarkAt}
                   AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = space_usage_attempt.request_id)
                THEN COALESCE(actual_cost_cny_micro, reserved_cost_cny_micro)
              ELSE 0
            END
          ), 0)::text AS risk_cny,
          COALESCE(SUM(
            CASE
              WHEN reservation_disposition = 'held' THEN reserved_plan_quota
              WHEN usage_evidence_status = 'unverifiable_unknown'
                   AND reservation_disposition IN ('written_off_operator_absorbed', 'written_off_estimated')
                THEN reserved_plan_quota
              WHEN usage_evidence_status = 'confirmed_actual'
                   AND COALESCE(settled_at, created_at) >= ${watermarkAt}
                   AND NOT EXISTS (SELECT 1 FROM ledger_line ll2 WHERE ll2.ai_request_id = space_usage_attempt.request_id)
                THEN COALESCE(actual_plan_quota, reserved_plan_quota)
              ELSE 0
            END
          ), 0)::text AS risk_plan
        FROM space_usage_attempt
        WHERE enterprise_id = ${enterpriseId}::uuid
          AND provider_resource_id = ${policy.provider_resource_id}::uuid
      `.execute(db),
      sql<{ u_cny: string; u_plan: string }>`
        SELECT
          COALESCE(SUM(subr.reserved_cost_cny_micro), 0)::text AS u_cny,
          COALESCE(SUM(subr.reserved_plan_quota), 0)::text AS u_plan
        FROM space_unified_budget_reservation subr
        INNER JOIN upstream_attempt ua
          ON ua.id = subr.upstream_attempt_id
         AND ua.enterprise_id = subr.enterprise_id
        WHERE subr.enterprise_id = ${enterpriseId}::uuid
          AND ua.provider_resource_id = ${policy.provider_resource_id}::uuid
          AND subr.status IN ('HELD', 'UNKNOWN_HELD')
      `.execute(db),
      sql<{ ent_cny: string; ent_plan: string; has_uncertain_api: boolean }>`
        SELECT
          COALESCE(SUM(COALESCE(CEIL(ll.api_cost * 1000000), 0)), 0)::text AS ent_cny,
          COALESCE(SUM(COALESCE(ll.deducted_quota, 0)), 0)::text AS ent_plan,
          COALESCE(BOOL_OR(ll.api_cost_status = 'UNKNOWN_COST' OR ll.usage_quality = 'UNKNOWN'), false) AS has_uncertain_api
        FROM ledger_line ll
        INNER JOIN principal p
          ON p.id = ll.principal_id
         AND p.enterprise_id = ll.enterprise_id
        WHERE ll.enterprise_id = ${enterpriseId}::uuid
          AND ll.provider_resource_id = ${policy.provider_resource_id}::uuid
          AND p.type <> 'PERSONAL'
          AND COALESCE(ll.settled_at, ll.created_at) >= ${watermarkAt}
      `.execute(db),
    ]);

  const uncertainApi =
    policy.resource_mode === "API" && Boolean(enterpriseAgg.rows[0]?.has_uncertain_api);
  const inFlightRiskCost =
    toBigInt(personalLegacyRiskAgg.rows[0]?.risk_cny) +
    toBigInt(unifiedReservedAgg.rows[0]?.u_cny) +
    (policy.resource_mode === "API"
      ? toBigInt(personalLedgerAgg.rows[0]?.p_cny) + toBigInt(enterpriseAgg.rows[0]?.ent_cny)
      : 0n);
  const inFlightRiskPlan =
    toBigInt(personalLegacyRiskAgg.rows[0]?.risk_plan) +
    toBigInt(unifiedReservedAgg.rows[0]?.u_plan) +
    (policy.resource_mode === "CODING_PLAN"
      ? toBigInt(personalLedgerAgg.rows[0]?.p_plan) + toBigInt(enterpriseAgg.rows[0]?.ent_plan)
      : 0n);

  return { uncertainApi, inFlightRiskCost, inFlightRiskPlan };
}

async function isSharedIsolationResourceEligiblePg(
  db: GuardDb,
  params: {
    enterpriseId: string;
    policy: IsolationPolicyCandidateRow;
    reqCost: bigint;
    reqPlan: bigint;
    poolBudget: SpaceStorePoolBudget | null | undefined;
    minuteAgo: Date;
    now: Date;
  },
): Promise<boolean> {
  const { enterpriseId, policy, reqCost, reqPlan, poolBudget, minuteAgo, now } = params;
  const [snapRow, leaseAgg, upstreamRpmAgg, legacySpaceRpmAgg] = await Promise.all([
    db
      .selectFrom("provider_resource_operating_snapshot")
      .select(["collected_at", "balance_updated_at", "current_balance", "remaining_quota"])
      .where("enterprise_id", "=", enterpriseId)
      .where("provider_resource_id", "=", policy.provider_resource_id)
      .orderBy("collected_at", "desc")
      .orderBy("version", "desc")
      .limit(1)
      .executeTakeFirst(),
    sql<{ cnt: string }>`
      SELECT COUNT(*)::text AS cnt
      FROM concurrency_lease
      WHERE enterprise_id = ${enterpriseId}::uuid
        AND provider_resource_id = ${policy.provider_resource_id}::uuid
        AND released_at IS NULL AND expires_at > ${now}
    `.execute(db),
    sql<{ cnt: string }>`
      SELECT COUNT(*)::text AS cnt
      FROM upstream_attempt
      WHERE enterprise_id = ${enterpriseId}::uuid
        AND provider_resource_id = ${policy.provider_resource_id}::uuid
        AND started_at >= ${minuteAgo}
    `.execute(db),
    sql<{ cnt: string }>`
      SELECT COUNT(*)::text AS cnt
      FROM space_usage_attempt
      WHERE enterprise_id = ${enterpriseId}::uuid
        AND provider_resource_id = ${policy.provider_resource_id}::uuid
        AND upstream_attempt_id IS NULL
        AND created_at >= ${minuteAgo}
    `.execute(db),
  ]);

  const parsed = parseSnapshotWatermarks(snapRow, policy, now);
  if (!parsed) return false;

  const risk = await querySharedPoolPostWatermarkRiskPg(
    db,
    enterpriseId,
    policy,
    parsed.watermarkAt,
  );
  if (risk.uncertainApi) return false;

  if ((policy.resource_mode === "API" || parsed.floor > 0n) && parsed.currentBalance !== undefined) {
    const remaining = parsed.currentBalance - risk.inFlightRiskCost - reqCost;
    const balanceOk = reqCost > 0n ? remaining >= parsed.floor : remaining > parsed.floor;
    if (!balanceOk) return false;
  }
  if (policy.resource_mode === "CODING_PLAN" && parsed.currentPlanQuotaRemaining !== undefined) {
    const remainingPlan = parsed.currentPlanQuotaRemaining - risk.inFlightRiskPlan - reqPlan;
    const planOk = reqPlan > 0n ? remainingPlan >= parsed.planFloor : remainingPlan > parsed.planFloor;
    if (!planOk) return false;
  }

  const sharedConcUsed = Number(leaseAgg.rows[0]?.cnt ?? 0);
  const concBase = policy.concurrency_limit ?? poolBudget?.maxConcurrency ?? null;
  if (concBase !== null) {
    const concCeiling = Math.max(0, concBase - policy.enterprise_reserved_concurrency);
    if (sharedConcUsed + 1 > concCeiling) return false;
  }

  if (poolBudget) {
    const sharedRpmUsed =
      Number(upstreamRpmAgg.rows[0]?.cnt ?? 0) + Number(legacySpaceRpmAgg.rows[0]?.cnt ?? 0);
    const rpmCeiling = Math.max(0, poolBudget.rpmLimit - policy.enterprise_reserved_rpm);
    if (sharedRpmUsed >= rpmCeiling) return false;
  }

  return true;
}

/**
 * R1：结合 `space_provider_isolation_policy`（`upstream_isolation_verified = true` 且 `public_open = true`，
 * 以及 `SHARED_UPSTREAM_POOL` 快照与企业保留底线）过滤允许 `PERSONAL` 使用的 `provider_resource_id` 集合。
 * 无合格隔离资源时返回空集合（fail-closed）。
 */
export async function filterIsolatedResourcesForPersonalPg(
  db: GuardDb,
  input: FilterIsolatedResourcesForPersonalInput,
): Promise<Set<string>> {
  const candidateIds = [...new Set(input.candidateResourceIds)];
  if (candidateIds.length === 0) return new Set();

  const now = input.now ?? new Date();
  const minuteAgo = new Date(now.getTime() - 60_000);
  const inputUpperBound = input.inputUpperBound ?? 0n;
  const effectiveMaxTokens = input.effectiveMaxTokens ?? 0n;
  const resolvedBrandId = resolveSpaceBrandFromProvider(input.providerCode, input.brandId);

  let query = db
    .selectFrom("space_provider_isolation_policy as pol")
    .innerJoin("provider_resource as pr", "pr.id", "pol.provider_resource_id")
    .innerJoin("provider as pv", "pv.id", "pr.provider_id")
    .select([
      "pol.provider_resource_id",
      "pol.brand_id",
      "pr.mode as resource_mode",
      "pr.concurrency_limit",
      "pol.isolation_tier",
      "pol.enterprise_reserved_balance_floor",
      "pol.enterprise_reserved_plan_quota",
      "pol.enterprise_reserved_concurrency",
      "pol.enterprise_reserved_rpm",
    ])
    .where("pol.enterprise_id", "=", input.enterpriseId)
    .where("pol.provider_resource_id", "in", candidateIds)
    .where("pol.upstream_isolation_verified", "=", true)
    .where("pol.public_open", "=", true)
    .where("pr.status", "in", ["ACTIVE", "DEGRADED"])
    .where("pr.archived_at", "is", null)
    .where("pv.status", "=", "ACTIVE")
    .where("pv.archived_at", "is", null)
    .orderBy("pr.id", "asc");

  if (resolvedBrandId) {
    query = query.where("pol.brand_id", "=", resolvedBrandId);
  }

  const policyRows = await query.execute();
  if (policyRows.length === 0) return new Set();

  const hasSharedPool = policyRows.some((p) => p.isolation_tier === "SHARED_UPSTREAM_POOL");
  const needsBillingCheck =
    hasSharedPool && (Boolean(input.upstreamModel) || Boolean(input.upstreamModelByResourceId));
  const enabledRules = needsBillingCheck
    ? await listEnabledBillingRulesAt(db, input.enterpriseId, now)
    : [];

  const allowed = new Set<string>();
  for (const policy of policyRows) {
    if (policy.isolation_tier === "DEDICATED_UPSTREAM_ACCOUNT") {
      allowed.add(policy.provider_resource_id);
      continue;
    }

    const costCheck = computeSharedConservativeRequestCost({
      policy,
      enabledRules,
      modelForResource:
        input.upstreamModelByResourceId?.get(policy.provider_resource_id) ?? input.upstreamModel,
      inputUpperBound,
      effectiveMaxTokens,
      now,
    });
    if (!costCheck.ok) continue;

    const eligible = await isSharedIsolationResourceEligiblePg(db, {
      enterpriseId: input.enterpriseId,
      policy,
      reqCost: costCheck.reqCost,
      reqPlan: costCheck.reqPlan,
      poolBudget: input.poolBudget,
      minuteAgo,
      now,
    });
    if (eligible) allowed.add(policy.provider_resource_id);
  }

  return allowed;
}
