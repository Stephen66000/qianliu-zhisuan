import type { Kysely } from "kysely";
import {
  computeActualPoolCostFromRule,
  computeSpaceBrandLedgerMetrics,
  normalizeSpaceUsage,
  rehydrateFrozenBillingRule,
} from "@qianliu/domain";
import type { Database } from "../kysely.js";
import {
  loadSnapshotsForPrincipalPg,
  mapAttemptRow,
  mapBreakerRow,
  recomputePeriodQualityPg,
  toBigInt,
} from "./postgres-accounting-mappers.js";
import { reserveAttemptPg } from "./postgres-accounting-reserve.js";
import { bridgeSpaceSettlementToCorePipelinePg } from "./postgres-core-ledger-bridge.js";
import {
  resolveCircuitBreakerPg,
  resolveUnknownAttemptPgImpl,
  runUnknownInvestigationTickPg,
} from "./postgres-resolution.js";
import { listUsageHistoryPg } from "./postgres-unified-entitlements.js";
import type { SpaceStoreDisposition, SpaceUsageAttemptRecord } from "./types.js";

export {
  listUsageHistoryPg,
  loadSnapshotsForPrincipalPg,
  mapAttemptRow,
  mapBreakerRow,
  recomputePeriodQualityPg,
  reserveAttemptPg,
  resolveCircuitBreakerPg,
  runUnknownInvestigationTickPg,
  toBigInt,
};

export async function settleAttemptActualPg(
  db: Kysely<Database>,
  input: {
    attemptId: string;
    inputTokens: number;
    outputTokens: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    responseHttpStatus: number;
    responseBody: Record<string, unknown>;
    evidenceSource: string;
    evidenceDigest: string;
    estimatedWriteoffEnabled: boolean;
    now?: Date;
  },
): Promise<{ applied: boolean; adjustmentCreated: boolean }> {
  const now = input.now ?? new Date();
  return db.transaction().execute(async (trx) => {
    const attempt = await trx
      .selectFrom("space_usage_attempt")
      .selectAll()
      .where("id", "=", input.attemptId)
      .forUpdate()
      .executeTakeFirst();
    if (!attempt) throw new Error(`attempt_not_found:${input.attemptId}`);
    if (attempt.usage_evidence_status === "confirmed_actual") {
      return { applied: false, adjustmentCreated: false };
    }
    const period = await trx
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("id", "=", attempt.period_id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    const normalized = normalizeSpaceUsage({
      input: input.inputTokens,
      output: input.outputTokens,
      cache: input.cacheTokens,
      reasoning: input.reasoningTokens,
    });
    const frozenRule = rehydrateFrozenBillingRule(attempt.billing_rule_snapshot);
    const poolCost = frozenRule
      ? computeActualPoolCostFromRule({
          resourceMode: attempt.resource_mode,
          usage: normalized,
          rule: frozenRule,
        })
      : normalized.rawTokens === 0n && normalized.cacheTokens === 0n
        ? {
            actualCostCnyMicro: 0n,
            actualPlanQuota: 0n,
            actualApiCost: attempt.resource_mode === "API" ? "0.00000000" : null,
            actualCurrency: null,
          }
        : {
            actualCostCnyMicro: null,
            actualPlanQuota: null,
            actualApiCost: null,
            actualCurrency: null,
          };

    const reservedTokens = toBigInt(attempt.reserved_tokens);
    let adjustmentCreated = false;
    let reservedUnderflow = false;
    let nextActiveReserved = toBigInt(period.active_reserved_tokens);
    let nextConfirmedActual = toBigInt(period.confirmed_actual_tokens);
    let nextActualDeducted = toBigInt(period.actual_deducted_tokens);
    const nextEstimatedWriteoff = toBigInt(period.estimated_writeoff_deducted_tokens);
    let nextAdjustments = toBigInt(period.adjustments_tokens);

    if (attempt.reservation_disposition === "held") {
      reservedUnderflow = nextActiveReserved < reservedTokens;
      nextActiveReserved = reservedUnderflow ? 0n : nextActiveReserved - reservedTokens;
      nextConfirmedActual += normalized.rawTokens;
      nextActualDeducted += normalized.rawTokens;

      await trx
        .updateTable("space_entitlement_period")
        .set({
          active_reserved_tokens: nextActiveReserved,
          confirmed_actual_tokens: nextConfirmedActual,
          actual_deducted_tokens: nextActualDeducted,
          snapshot_watermark_at: now,
          updated_at: now,
        })
        .where("id", "=", period.id)
        .execute();
      await trx
        .updateTable("space_usage_attempt")
        .set({
          usage_evidence_status: "confirmed_actual",
          reservation_disposition: "settled_actual",
          actual_input_tokens: normalized.inputTokens,
          actual_output_tokens: normalized.outputTokens,
          actual_cache_tokens: normalized.cacheTokens,
          actual_reasoning_tokens: normalized.reasoningTokens,
          actual_raw_tokens: normalized.rawTokens,
          actual_cost_cny_micro: poolCost.actualCostCnyMicro,
          actual_plan_quota: poolCost.actualPlanQuota,
          actual_api_cost: poolCost.actualApiCost,
          actual_api_cost_currency: poolCost.actualCurrency,
          settled_at: now,
        })
        .where("id", "=", attempt.id)
        .execute();
    } else if (
      attempt.reservation_disposition === "written_off_operator_absorbed" ||
      attempt.reservation_disposition === "written_off_estimated"
    ) {
      const adjTokens =
        attempt.reservation_disposition === "written_off_operator_absorbed"
          ? normalized.rawTokens
          : toBigInt(attempt.estimated_writeoff_tokens);
      const inserted = await trx
        .insertInto("space_entitlement_adjustment")
        .values({
          enterprise_id: attempt.enterprise_id,
          principal_id: attempt.principal_id,
          period_id: period.id,
          original_attempt_id: attempt.id,
          evidence_source: input.evidenceSource,
          evidence_digest: input.evidenceDigest,
          adjustment_tokens: adjTokens,
          reason:
            attempt.reservation_disposition === "written_off_operator_absorbed"
              ? "operator_absorbed_late_evidence_waiver"
              : "estimated_writeoff_late_evidence_reversal",
          evidence_ref: input.evidenceDigest,
          actor_or_rule_version: input.evidenceSource,
          created_at: now,
        })
        .onConflict((oc) => oc.doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!inserted) return { applied: false, adjustmentCreated: false };
      adjustmentCreated = true;
      nextConfirmedActual += normalized.rawTokens;
      nextActualDeducted += normalized.rawTokens;
      nextAdjustments += adjTokens;

      await trx
        .updateTable("space_entitlement_period")
        .set({
          confirmed_actual_tokens: nextConfirmedActual,
          actual_deducted_tokens: nextActualDeducted,
          adjustments_tokens: nextAdjustments,
          snapshot_watermark_at: now,
          updated_at: now,
        })
        .where("id", "=", period.id)
        .execute();
      await trx
        .updateTable("space_usage_attempt")
        .set({
          usage_evidence_status: "confirmed_actual",
          ...(attempt.reservation_disposition === "written_off_estimated"
            ? { reservation_disposition: "settled_actual" as const }
            : {}),
          actual_input_tokens: normalized.inputTokens,
          actual_output_tokens: normalized.outputTokens,
          actual_cache_tokens: normalized.cacheTokens,
          actual_reasoning_tokens: normalized.reasoningTokens,
          actual_raw_tokens: normalized.rawTokens,
          actual_cost_cny_micro: poolCost.actualCostCnyMicro,
          actual_plan_quota: poolCost.actualPlanQuota,
          actual_api_cost: poolCost.actualApiCost,
          actual_api_cost_currency: poolCost.actualCurrency,
          settled_at: now,
        })
        .where("id", "=", attempt.id)
        .execute();
    } else {
      return { applied: false, adjustmentCreated: false };
    }

    const postMetrics = computeSpaceBrandLedgerMetrics({
      grantedTokens: toBigInt(period.granted_tokens),
      confirmedActualTokens: nextConfirmedActual,
      actualDeductedTokens: nextActualDeducted,
      estimatedWriteoffDeductedTokens: nextEstimatedWriteoff,
      adjustmentsTokens: nextAdjustments,
      activeReservedTokens: nextActiveReserved,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
    });

    if (attempt.provider_resource_id) {
      await bridgeSpaceSettlementToCorePipelinePg(trx, {
        enterpriseId: attempt.enterprise_id,
        requestId: attempt.request_id,
        attemptId: attempt.upstream_attempt_id ?? attempt.id,
        principalId: attempt.principal_id,
        providerResourceId: attempt.provider_resource_id,
        resourceMode: attempt.resource_mode,
        inputTokens: normalized.inputTokens,
        outputTokens: normalized.outputTokens,
        cacheTokens: normalized.cacheTokens,
        reasoningTokens: normalized.reasoningTokens,
        actualDeductedQuota: poolCost.actualPlanQuota,
        actualApiCost: poolCost.actualApiCost,
        actualApiCostCurrency: poolCost.actualCurrency,
        responseHttpStatus: input.responseHttpStatus,
        overage: postMetrics.actualOverageTokens > 0n,
        billingRuleId: attempt.billing_rule_id ?? null,
        ruleVersion: attempt.billing_rule_version ?? null,
        multiplier: frozenRule?.multiplier ?? null,
        billingRuleSnapshot: attempt.billing_rule_snapshot ?? null,
        accountingAt: attempt.created_at,
        reconciledAt: now,
        now,
      });
    }

    const actualExceedsReserved = normalized.rawTokens > reservedTokens;
    const anomalyReasons: string[] = [];
    if (reservedUnderflow) anomalyReasons.push("reserved_underflow");
    if (actualExceedsReserved) anomalyReasons.push("actual_exceeded_reserved");
    if (postMetrics.actualOverageTokens > 0n) anomalyReasons.push("actual_overage");
    if (postMetrics.netBalanceTokens < 0n) anomalyReasons.push("negative_net_balance");

    if (anomalyReasons.length > 0) {
      const existingOpen = await trx
        .selectFrom("space_circuit_breaker")
        .select("id")
        .where("enterprise_id", "=", attempt.enterprise_id)
        .where("scope", "=", "ACCOUNT_BRAND_LEDGER_ANOMALY")
        .where("principal_id", "=", attempt.principal_id)
        .where("brand_id", "=", attempt.brand_id)
        .where("status", "=", "OPEN")
        .executeTakeFirst();
      if (!existingOpen) {
        await trx
          .insertInto("space_circuit_breaker")
          .values({
            enterprise_id: attempt.enterprise_id,
            scope: "ACCOUNT_BRAND_LEDGER_ANOMALY",
            principal_id: attempt.principal_id,
            brand_id: attempt.brand_id,
            provider_resource_id: attempt.provider_resource_id,
            period_month: attempt.period_month,
            status: "OPEN",
            reason: anomalyReasons.join(","),
            evidence_json: {
              attempt_id: attempt.id,
              request_id: attempt.request_id,
              reserved_tokens: String(reservedTokens),
              actual_raw_tokens: String(normalized.rawTokens),
              granted_tokens: String(period.granted_tokens),
              actual_overage_tokens: String(postMetrics.actualOverageTokens),
              net_balance_tokens: String(postMetrics.netBalanceTokens),
              reserved_underflow: reservedUnderflow,
            },
            opened_by: "system:ledger-guard",
            opened_at: now,
          })
          .execute();
      }
    }

    await recomputePeriodQualityPg(trx, period.id);
    await trx
      .updateTable("space_gateway_idempotency")
      .set({
        status: "SUCCEEDED",
        http_status: input.responseHttpStatus,
        response_snapshot: input.responseBody,
        updated_at: now,
      })
      .where("request_id", "=", attempt.request_id)
      .execute();

    return { applied: true, adjustmentCreated };
  });
}

export function resolveUnknownAttemptPg(
  db: Kysely<Database>,
  input: {
    attemptId: string;
    disposition: Exclude<SpaceStoreDisposition, "held">;
    inputTokens?: number;
    outputTokens?: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    actor: string;
    reason: string;
    evidenceRef: string;
    estimatedWriteoffEnabled: boolean;
    adminUserId?: string;
    now?: Date;
  },
): Promise<SpaceUsageAttemptRecord> {
  return resolveUnknownAttemptPgImpl(db, settleAttemptActualPg, input);
}
