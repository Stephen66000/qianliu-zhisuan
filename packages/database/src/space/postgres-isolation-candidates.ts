import { Decimal } from "decimal.js";
import { sql, type Transaction } from "kysely";
import {
  computeConservativePoolReserveFromRule,
  freezeSpaceBillingRuleSnapshot,
  matchSpaceBillingRule,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import type { Database } from "../kysely.js";
import { listEnabledBillingRulesAt } from "../repositories/billing-rule-applicability.js";
import { toBigInt } from "./postgres-accounting-mappers.js";
import type { SpaceIsolationPolicyRecord } from "./types.js";

export async function loadPgIsolationCandidates(
  trx: Transaction<Database>,
  input: {
    enterpriseId: string;
    brandId: SpaceLedgerBrandId;
    upstreamModel: string;
    inputUpperBound: bigint;
    effectiveMaxTokens: bigint;
    now: Date;
    minuteAgo: Date;
  },
): Promise<{ candidates: SpaceIsolationPolicyRecord[]; missingBillingRuleCount: number }> {
  const { enterpriseId, brandId, upstreamModel, inputUpperBound, effectiveMaxTokens, now, minuteAgo } = input;
  const policyRows = await trx
    .selectFrom("space_provider_isolation_policy as pol")
    .innerJoin("provider_resource as pr", "pr.id", "pol.provider_resource_id")
    .innerJoin("provider as pv", "pv.id", "pr.provider_id")
    .select([
      "pol.id",
      "pol.enterprise_id",
      "pol.provider_resource_id",
      "pol.brand_id",
      "pr.mode as resource_mode",
      "pr.concurrency_limit",
      "pol.isolation_tier",
      "pol.shared_boundary_evidence",
      "pol.enterprise_reserved_balance_floor",
      "pol.enterprise_reserved_plan_quota",
      "pol.enterprise_reserved_concurrency",
      "pol.enterprise_reserved_rpm",
      "pol.upstream_isolation_verified",
      "pol.public_open",
    ])
    .where("pol.enterprise_id", "=", enterpriseId)
    .where("pol.brand_id", "=", brandId)
    .where("pol.upstream_isolation_verified", "=", true)
    .where("pol.public_open", "=", true)
    .where("pr.status", "in", ["ACTIVE", "DEGRADED"])
    .where("pr.archived_at", "is", null)
    .where("pv.status", "=", "ACTIVE")
    .where("pv.archived_at", "is", null)
    .orderBy("pr.id", "asc")
    .forUpdate()
    .execute();

  if (policyRows.length === 0) {
    return { candidates: [], missingBillingRuleCount: 0 };
  }

  const enabledRules = await listEnabledBillingRulesAt(trx, enterpriseId, now);
  const candidates: SpaceIsolationPolicyRecord[] = [];
  let missingBillingRuleCount = 0;

  for (const policy of policyRows) {
    const matchedRule = matchSpaceBillingRule(
      enabledRules,
      policy.provider_resource_id,
      upstreamModel,
      policy.resource_mode,
      now,
    );
    if (!matchedRule) {
      missingBillingRuleCount += 1;
      continue;
    }

    let poolReserve: { reservedCostCnyMicro: bigint; reservedPlanQuota: bigint };
    try {
      poolReserve = computeConservativePoolReserveFromRule({
        resourceMode: policy.resource_mode,
        inputUpperBound,
        effectiveMaxTokens,
        rule: matchedRule,
      });
    } catch {
      missingBillingRuleCount += 1;
      continue;
    }

    let currentBalance: bigint | undefined;
    let currentPlanQuotaRemaining: bigint | undefined;
    let snapshotCollectedAt: Date | undefined;
    let snapshotExpired = false;
    let sharedPoolBalanceUncertain = false;
    let inFlightRiskCostCnyMicro = 0n;
    let inFlightRiskPlanQuota = 0n;
    let currentSharedConcurrencyUsed: number | undefined;
    let currentSharedRpmUsed: number | undefined;

    if (policy.isolation_tier === "SHARED_UPSTREAM_POOL") {
      const [snapRow, leaseAgg, upstreamRpmAgg, legacySpaceRpmAgg] = await Promise.all([
        trx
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
        `.execute(trx),
        sql<{ cnt: string }>`
          SELECT COUNT(*)::text AS cnt
          FROM upstream_attempt
          WHERE enterprise_id = ${enterpriseId}::uuid
            AND provider_resource_id = ${policy.provider_resource_id}::uuid
            AND started_at >= ${minuteAgo}
        `.execute(trx),
        sql<{ cnt: string }>`
          SELECT COUNT(*)::text AS cnt
          FROM space_usage_attempt
          WHERE enterprise_id = ${enterpriseId}::uuid
            AND provider_resource_id = ${policy.provider_resource_id}::uuid
            AND upstream_attempt_id IS NULL
            AND created_at >= ${minuteAgo}
        `.execute(trx),
      ]);

      if (!snapRow) {
        snapshotExpired = true;
      } else {
        snapshotCollectedAt = snapRow.collected_at;
        const watermarkAt = snapRow.balance_updated_at ?? snapRow.collected_at;
        if (snapRow.current_balance !== null && snapRow.current_balance !== undefined) {
          currentBalance = BigInt(
            new Decimal(String(snapRow.current_balance)).mul(1_000_000).floor().toFixed(0),
          );
        }
        if (snapRow.remaining_quota !== null && snapRow.remaining_quota !== undefined) {
          currentPlanQuotaRemaining = BigInt(
            new Decimal(String(snapRow.remaining_quota)).floor().toFixed(0),
          );
        }

        const [personalRiskAgg, enterpriseAgg] = await Promise.all([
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
                    THEN COALESCE(actual_plan_quota, reserved_plan_quota)
                  ELSE 0
                END
              ), 0)::text AS risk_plan
            FROM space_usage_attempt
            WHERE enterprise_id = ${enterpriseId}::uuid
              AND provider_resource_id = ${policy.provider_resource_id}::uuid
          `.execute(trx),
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
          `.execute(trx),
        ]);

        inFlightRiskCostCnyMicro =
          toBigInt(personalRiskAgg.rows[0]?.risk_cny) +
          (policy.resource_mode === "API" ? toBigInt(enterpriseAgg.rows[0]?.ent_cny) : 0n);
        inFlightRiskPlanQuota =
          toBigInt(personalRiskAgg.rows[0]?.risk_plan) +
          (policy.resource_mode === "CODING_PLAN" ? toBigInt(enterpriseAgg.rows[0]?.ent_plan) : 0n);
        sharedPoolBalanceUncertain =
          policy.resource_mode === "API" && Boolean(enterpriseAgg.rows[0]?.has_uncertain_api);
      }
      currentSharedConcurrencyUsed = Number(leaseAgg.rows[0]?.cnt ?? 0);
      currentSharedRpmUsed =
        Number(upstreamRpmAgg.rows[0]?.cnt ?? 0) + Number(legacySpaceRpmAgg.rows[0]?.cnt ?? 0);
    }

    candidates.push({
      id: policy.id,
      enterpriseId: policy.enterprise_id,
      providerResourceId: policy.provider_resource_id,
      brandId: policy.brand_id,
      resourceMode: policy.resource_mode,
      upstreamModel,
      isolationTier: policy.isolation_tier,
      sharedBoundaryEvidence: policy.shared_boundary_evidence,
      enterpriseReservedBalanceFloor: toBigInt(policy.enterprise_reserved_balance_floor),
      enterpriseReservedPlanQuota: toBigInt(policy.enterprise_reserved_plan_quota),
      enterpriseReservedConcurrency: policy.enterprise_reserved_concurrency,
      enterpriseReservedRpm: policy.enterprise_reserved_rpm,
      upstreamIsolationVerified: policy.upstream_isolation_verified,
      publicOpen: policy.public_open,
      sharedMaxConcurrency: policy.concurrency_limit ?? undefined,
      currentBalance,
      currentPlanQuotaRemaining,
      snapshotCollectedAt,
      snapshotExpired,
      sharedPoolBalanceUncertain,
      inFlightRiskCostCnyMicro,
      inFlightRiskPlanQuota,
      currentRequestCostCnyMicro: poolReserve.reservedCostCnyMicro,
      currentRequestPlanQuota: poolReserve.reservedPlanQuota,
      currentSharedConcurrencyUsed,
      currentSharedRpmUsed,
      billingRuleId: matchedRule.id,
      billingRuleVersion: matchedRule.ruleVersion,
      billingRuleSnapshot: freezeSpaceBillingRuleSnapshot(matchedRule, now),
    });
  }
  return { candidates, missingBillingRuleCount };
}
