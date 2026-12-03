import { Decimal } from "decimal.js";
import {
  SpaceDomainError,
  computeConservativePoolReserve,
  computeConservativePoolReserveFromRule,
  freezeSpaceBillingRuleSnapshot,
  matchSpaceBillingRule,
  resolveSpaceDayKey,
  resolveSpaceMonth,
  type SpaceLedgerBrandId,
} from "@qianliu/domain";
import { selectPersonalIsolationCandidate } from "./snapshot-builder.js";
import type { InMemorySpaceState } from "./in-memory-state.js";
import type { SpaceIsolationPolicyRecord, SpaceStorePoolBudget } from "./types.js";

function computeEnterpriseSharedConsumptionInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  policy: SpaceIsolationPolicyRecord,
  watermarkMs: number,
): { costCny: bigint; planQuota: bigint; uncertain: boolean } {
  let costCny = 0n;
  let planQuota = 0n;
  let uncertain = false;
  for (const line of state.corePipeline.ledgerLines.values()) {
    const req = state.corePipeline.aiRequests.get(line.aiRequestId);
    const lineEnterpriseId = line.enterpriseId ?? req?.enterpriseId;
    if (lineEnterpriseId !== enterpriseId || line.providerResourceId !== policy.providerResourceId) {
      continue;
    }
    const principalId = line.principalId ?? req?.principalId;
    const principal = principalId ? state.principalsById.get(principalId) : undefined;
    const principalType = principal?.type ?? line.principalType;
    if (!principalType || principalType === "PERSONAL") continue;
    const lineAtMs = (line.settledAt ?? line.createdAt ?? new Date(0)).getTime();
    if (lineAtMs < watermarkMs) continue;
    if (policy.resourceMode === "API") {
      if (line.apiCostStatus === "UNKNOWN_COST" || line.usageQuality === "UNKNOWN") {
        uncertain = true;
      } else if (line.apiCost !== null) {
        costCny += BigInt(new Decimal(line.apiCost).mul(1_000_000).ceil().toFixed(0));
      }
    } else {
      planQuota += line.deductedQuota ?? 0n;
    }
  }
  return { costCny, planQuota, uncertain };
}

function computeCandidateRiskInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  policy: SpaceIsolationPolicyRecord,
  nowMs: number,
): {
  inFlightRiskCny: bigint;
  inFlightRiskPlan: bigint;
  sharedPoolBalanceUncertain: boolean;
  resourceInflight: number;
  resourceRpm: number;
} {
  let inFlightRiskCny = 0n;
  let inFlightRiskPlan = 0n;
  let resourceInflight = 0;
  let resourceRpm = 0;
  const isSharedPool = policy.isolationTier === "SHARED_UPSTREAM_POOL";
  const watermarkMs = policy.snapshotCollectedAt?.getTime() ?? 0;

  for (const attempt of state.attemptsById.values()) {
    if (attempt.enterpriseId !== enterpriseId || attempt.providerResourceId !== policy.providerResourceId) {
      continue;
    }
    if (attempt.reservationDisposition === "held") {
      inFlightRiskCny += attempt.reservedCostCnyMicro;
      inFlightRiskPlan += attempt.reservedPlanQuota;
      if (attempt.usageEvidenceStatus === "pending") {
        resourceInflight += 1;
      }
    } else if (
      isSharedPool &&
      attempt.usageEvidenceStatus === "unverifiable_unknown" &&
      (attempt.reservationDisposition === "written_off_operator_absorbed" ||
        attempt.reservationDisposition === "written_off_estimated")
    ) {
      inFlightRiskCny += attempt.reservedCostCnyMicro;
      inFlightRiskPlan += attempt.reservedPlanQuota;
    } else if (
      isSharedPool &&
      attempt.usageEvidenceStatus === "confirmed_actual" &&
      (attempt.settledAt ?? attempt.createdAt).getTime() >= watermarkMs
    ) {
      inFlightRiskCny += attempt.actualCostCnyMicro ?? attempt.reservedCostCnyMicro;
      inFlightRiskPlan += attempt.actualPlanQuota ?? attempt.reservedPlanQuota;
    }
    if (nowMs - attempt.createdAt.getTime() < 60_000) {
      resourceRpm += 1;
    }
  }

  let sharedPoolBalanceUncertain = false;
  if (isSharedPool) {
    const ent = computeEnterpriseSharedConsumptionInMemory(state, enterpriseId, policy, watermarkMs);
    inFlightRiskCny += ent.costCny;
    inFlightRiskPlan += ent.planQuota;
    sharedPoolBalanceUncertain = ent.uncertain;
  }

  return { inFlightRiskCny, inFlightRiskPlan, sharedPoolBalanceUncertain, resourceInflight, resourceRpm };
}

export function selectPersonalResourceInMemory(
  state: InMemorySpaceState,
  input: {
    enterpriseId: string;
    brandId: SpaceLedgerBrandId;
    upstreamModel: string;
    inputUpperBound: bigint;
    effectiveMaxTokens: bigint;
    poolBudget: SpaceStorePoolBudget;
    now: Date;
  },
): SpaceIsolationPolicyRecord {
  const { enterpriseId, brandId, upstreamModel, inputUpperBound, effectiveMaxTokens, poolBudget, now } = input;
  const nowMs = now.getTime();
  state.rpmTimestamps = state.rpmTimestamps.filter((ts) => nowMs - ts < 60_000);
  let inflightCount = 0;
  for (const attempt of state.attemptsById.values()) {
    if (
      attempt.enterpriseId === enterpriseId &&
      attempt.usageEvidenceStatus === "pending" &&
      attempt.reservationDisposition === "held"
    ) {
      inflightCount += 1;
    }
  }

  const useBillingRules = state.requireBillingRules || state.billingRulesByEnterprise.has(enterpriseId);
  const rules = state.billingRulesByEnterprise.get(enterpriseId) ?? [];
  const rawCandidates = [...state.isolationPolicies.values()].filter(
    (p) => p.enterpriseId === enterpriseId && p.brandId === brandId,
  );
  const candidates: SpaceIsolationPolicyRecord[] = [];
  let missingBillingRuleCount = 0;

  for (const policy of rawCandidates) {
    let reserveCost: { reservedCostCnyMicro: bigint; reservedPlanQuota: bigint };
    let billingRuleId: string | null = null;
    let billingRuleVersion: string | null = null;
    let billingRuleSnapshot: Record<string, unknown> | null = null;

    if (useBillingRules) {
      const matched = matchSpaceBillingRule(
        rules,
        policy.providerResourceId,
        upstreamModel,
        policy.resourceMode,
        now,
      );
      if (!matched) {
        missingBillingRuleCount += 1;
        continue;
      }
      try {
        reserveCost = computeConservativePoolReserveFromRule({
          resourceMode: policy.resourceMode,
          inputUpperBound,
          effectiveMaxTokens,
          rule: matched,
        });
      } catch {
        missingBillingRuleCount += 1;
        continue;
      }
      billingRuleId = matched.id;
      billingRuleVersion = matched.ruleVersion;
      billingRuleSnapshot = freezeSpaceBillingRuleSnapshot(matched, now);
    } else {
      reserveCost = computeConservativePoolReserve({
        brandId,
        resourceMode: policy.resourceMode,
        inputUpperBound,
        effectiveMaxTokens,
      });
    }

    const risk = computeCandidateRiskInMemory(state, enterpriseId, policy, nowMs);
    candidates.push({
      ...policy,
      upstreamModel,
      sharedPoolBalanceUncertain: (policy.sharedPoolBalanceUncertain ?? false) || risk.sharedPoolBalanceUncertain,
      inFlightRiskCostCnyMicro: (policy.inFlightRiskCostCnyMicro ?? 0n) + risk.inFlightRiskCny,
      inFlightRiskPlanQuota: (policy.inFlightRiskPlanQuota ?? 0n) + risk.inFlightRiskPlan,
      currentRequestCostCnyMicro: reserveCost.reservedCostCnyMicro,
      currentRequestPlanQuota: reserveCost.reservedPlanQuota,
      currentSharedConcurrencyUsed: (policy.currentSharedConcurrencyUsed ?? 0) + risk.resourceInflight,
      currentSharedRpmUsed: (policy.currentSharedRpmUsed ?? 0) + risk.resourceRpm,
      billingRuleId,
      billingRuleVersion,
      billingRuleSnapshot,
    });
  }

  if (candidates.length === 0 && missingBillingRuleCount > 0) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人渠道缺少适用计价规则，已拒绝准入",
      { retryAfter: 30, details: { brand_id: brandId, reason: "billing_rule_missing" } },
    );
  }

  return selectPersonalIsolationCandidate({
    candidates,
    brandId,
    poolBudget,
    personalInflightCount: inflightCount,
    personalRpmCount: state.rpmTimestamps.length,
    now,
  });
}

function accumulatePoolBudgetUsageInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  brandId: SpaceLedgerBrandId,
  todayKey: string,
  currentMonth: string,
) {
  let inflightCount = 0;
  let dailySettledCny = 0n;
  let monthlySettledCny = 0n;
  let brandDailySettledCny = 0n;
  let brandDailySettledPlan = 0n;
  let unresolvedCny = 0n;
  let brandUnresolvedCny = 0n;
  let brandUnresolvedPlan = 0n;

  for (const attempt of state.attemptsById.values()) {
    if (attempt.enterpriseId !== enterpriseId) continue;
    const isSameBrand = attempt.brandId === brandId;
    if (attempt.usageEvidenceStatus === "pending" && attempt.reservationDisposition === "held") {
      inflightCount += 1;
    }
    if (attempt.usageEvidenceStatus === "confirmed_actual") {
      const createdDay = resolveSpaceDayKey(attempt.createdAt);
      const createdMonth = resolveSpaceMonth(attempt.createdAt).periodMonth;
      if (attempt.resourceMode === "API" && attempt.actualCostCnyMicro === null) {
        unresolvedCny += attempt.reservedCostCnyMicro;
        if (isSameBrand) brandUnresolvedCny += attempt.reservedCostCnyMicro;
      } else {
        const costCny = attempt.actualCostCnyMicro ?? 0n;
        if (createdMonth === currentMonth) monthlySettledCny += costCny;
        if (createdDay === todayKey) {
          dailySettledCny += costCny;
          if (isSameBrand) brandDailySettledCny += costCny;
        }
      }
      if (attempt.resourceMode === "CODING_PLAN" && attempt.actualPlanQuota === null) {
        if (isSameBrand) brandUnresolvedPlan += attempt.reservedPlanQuota;
      } else if (createdDay === todayKey && isSameBrand) {
        brandDailySettledPlan += attempt.actualPlanQuota ?? 0n;
      }
    } else if (
      attempt.reservationDisposition === "held" ||
      (attempt.usageEvidenceStatus === "unverifiable_unknown" &&
        (attempt.reservationDisposition === "written_off_operator_absorbed" ||
          attempt.reservationDisposition === "written_off_estimated"))
    ) {
      unresolvedCny += attempt.reservedCostCnyMicro;
      if (isSameBrand) {
        brandUnresolvedCny += attempt.reservedCostCnyMicro;
        brandUnresolvedPlan += attempt.reservedPlanQuota;
      }
    }
  }

  return {
    inflightCount,
    dailySettledCny,
    monthlySettledCny,
    brandDailySettledCny,
    brandDailySettledPlan,
    unresolvedCny,
    brandUnresolvedCny,
    brandUnresolvedPlan,
  };
}

export function checkPoolBudgetAndLimitsInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  brandId: SpaceLedgerBrandId,
  reserveCostCnyMicro: bigint,
  reservePlanQuota: bigint,
  poolBudget: SpaceStorePoolBudget,
  now: Date,
): void {
  const todayKey = resolveSpaceDayKey(now);
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const nowMs = now.getTime();
  state.rpmTimestamps = state.rpmTimestamps.filter((ts) => nowMs - ts < 60_000);
  const agg = accumulatePoolBudgetUsageInMemory(state, enterpriseId, brandId, todayKey, currentMonth);

  if (agg.inflightCount >= poolBudget.maxConcurrency || state.rpmTimestamps.length >= poolBudget.rpmLimit) {
    throw new SpaceDomainError(429, "PERSONAL_RATE_LIMITED", "个人通道并发或每分钟请求上限已满，请稍后重试", {
      retryAfter: 5,
      details: { inflight: agg.inflightCount, max_concurrency: poolBudget.maxConcurrency, rpm_limit: poolBudget.rpmLimit },
    });
  }

  const effectiveDailyCny = agg.dailySettledCny + agg.unresolvedCny + reserveCostCnyMicro;
  const effectiveMonthlyCny = agg.monthlySettledCny + agg.unresolvedCny + reserveCostCnyMicro;
  const brandDailyCap = brandId === "deepseek" ? poolBudget.deepseekDailyCapCnyMicro : poolBudget.zhipuDailyCapCnyMicro;
  const effectiveBrandDailyCny = agg.brandDailySettledCny + agg.brandUnresolvedCny + reserveCostCnyMicro;
  const effectiveBrandDailyPlan = agg.brandDailySettledPlan + agg.brandUnresolvedPlan + reservePlanQuota;

  if (
    effectiveDailyCny > poolBudget.dailyCostCapCnyMicro ||
    effectiveMonthlyCny > poolBudget.monthlyCostCapCnyMicro ||
    effectiveBrandDailyCny > brandDailyCap ||
    (brandId === "zhipu" && effectiveBrandDailyPlan > poolBudget.zhipuDailyPlanQuotaCap)
  ) {
    throw new SpaceDomainError(
      503,
      "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE",
      "个人运营总盘预算已达上限，服务暂不可用（您的个人余额已保留）",
      { retryAfter: 60, details: { brand_id: brandId, window_day: todayKey, window_month: currentMonth } },
    );
  }
}
