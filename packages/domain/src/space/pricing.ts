import { Decimal } from "decimal.js";
import {
  billingPriceMultiplier,
  computeApiCostFromRule,
  computeDeductedQuota,
  configuredTimeWindows,
  findMatchedTimeWindow,
  matchMultiplierRule,
  matchPriceRule,
  type BillingRule,
} from "../billing-rule.js";
import { SpaceDomainError } from "./errors.js";

export interface NormalizedSpaceUsage {
  inputTokens: bigint;
  outputTokens: bigint;
  cacheTokens: bigint;
  reasoningTokens: bigint;
  /** C-RAW：用户账唯一扣减单位 = input_tokens + output_tokens，严禁再累加 cache/reasoning */
  rawTokens: bigint;
}

export function normalizeSpaceUsage(usage: {
  input: number;
  output: number;
  cache?: number;
  reasoning?: number;
}): NormalizedSpaceUsage {
  if (
    !Number.isSafeInteger(usage.input) || usage.input < 0 ||
    !Number.isSafeInteger(usage.output) || usage.output < 0
  ) {
    throw new SpaceDomainError(500, "INVALID_UPSTREAM_USAGE", "上游返回的 Token 计数值非法");
  }
  const cache = usage.cache ?? 0;
  const reasoning = usage.reasoning ?? 0;
  if (!Number.isSafeInteger(cache) || cache < 0 || !Number.isSafeInteger(reasoning) || reasoning < 0) {
    throw new SpaceDomainError(500, "INVALID_UPSTREAM_USAGE", "上游返回的缓存或推理 Token 计数值非法");
  }
  const inputTokens = BigInt(usage.input);
  const outputTokens = BigInt(usage.output);
  return {
    inputTokens,
    outputTokens,
    cacheTokens: BigInt(cache),
    reasoningTokens: BigInt(reasoning),
    rawTokens: inputTokens + outputTokens,
  };
}

export interface SpacePoolCostUnitPrices {
  inputCnyMicroPerMillion: bigint;
  outputCnyMicroPerMillion: bigint;
  cacheHitCnyMicroPerMillion: bigint;
  codingPlanQuotaPerRequest: bigint;
}

export const DEFAULT_SPACE_POOL_PRICES: Record<"deepseek" | "zhipu", SpacePoolCostUnitPrices> = {
  // DeepSeek chat 默认参考单价：输入 2 元/1M、缓存命中 0.2 元/1M、输出 8 元/1M（微元：1 元 = 1_000_000 微元）
  deepseek: {
    inputCnyMicroPerMillion: 2_000_000n,
    outputCnyMicroPerMillion: 8_000_000n,
    cacheHitCnyMicroPerMillion: 200_000n,
    codingPlanQuotaPerRequest: 0n,
  },
  // 智谱 GLM-5.2 默认参考单价：API 输入 5 元/1M、输出 20 元/1M；Coding Plan 每次 1 PLAN_QUOTA
  zhipu: {
    inputCnyMicroPerMillion: 5_000_000n,
    outputCnyMicroPerMillion: 20_000_000n,
    cacheHitCnyMicroPerMillion: 1_000_000n,
    codingPlanQuotaPerRequest: 1n,
  },
};

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

export function computeConservativePoolReserve(input: {
  brandId: "deepseek" | "zhipu";
  resourceMode: "API" | "CODING_PLAN";
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  prices?: SpacePoolCostUnitPrices;
}): { reservedCostCnyMicro: bigint; reservedPlanQuota: bigint } {
  const prices = input.prices ?? DEFAULT_SPACE_POOL_PRICES[input.brandId];
  if (input.resourceMode === "CODING_PLAN") {
    return {
      reservedCostCnyMicro: 0n,
      reservedPlanQuota: prices.codingPlanQuotaPerRequest > 0n ? prices.codingPlanQuotaPerRequest : 1n,
    };
  }
  const inputMicro = ceilDiv(input.inputUpperBound * prices.inputCnyMicroPerMillion, 1_000_000n);
  const outputMicro = ceilDiv(input.effectiveMaxTokens * prices.outputCnyMicroPerMillion, 1_000_000n);
  return {
    reservedCostCnyMicro: inputMicro + outputMicro,
    reservedPlanQuota: 0n,
  };
}

export function computeActualPoolCost(input: {
  brandId: "deepseek" | "zhipu";
  resourceMode: "API" | "CODING_PLAN";
  usage: NormalizedSpaceUsage;
  prices?: SpacePoolCostUnitPrices;
}): { actualCostCnyMicro: bigint; actualPlanQuota: bigint } {
  const prices = input.prices ?? DEFAULT_SPACE_POOL_PRICES[input.brandId];
  if (input.resourceMode === "CODING_PLAN") {
    return {
      actualCostCnyMicro: 0n,
      actualPlanQuota: input.usage.rawTokens > 0n ? (prices.codingPlanQuotaPerRequest > 0n ? prices.codingPlanQuotaPerRequest : 1n) : 0n,
    };
  }
  const uncachedInput = input.usage.inputTokens > input.usage.cacheTokens
    ? input.usage.inputTokens - input.usage.cacheTokens
    : 0n;
  const cachedInput = input.usage.inputTokens > input.usage.cacheTokens
    ? input.usage.cacheTokens
    : input.usage.inputTokens;
  const inputMicro = ceilDiv(uncachedInput * prices.inputCnyMicroPerMillion, 1_000_000n);
  const cacheMicro = ceilDiv(cachedInput * prices.cacheHitCnyMicroPerMillion, 1_000_000n);
  const outputMicro = ceilDiv(input.usage.outputTokens * prices.outputCnyMicroPerMillion, 1_000_000n);
  return {
    actualCostCnyMicro: inputMicro + cacheMicro + outputMicro,
    actualPlanQuota: 0n,
  };
}

export function matchSpaceBillingRule(
  rules: BillingRule[],
  resourceId: string,
  upstreamModel: string,
  resourceMode: "API" | "CODING_PLAN",
  at: Date,
): BillingRule | null {
  const epochMs = at.getTime();
  if (resourceMode === "API") {
    const rule = matchPriceRule(
      rules.filter((r) => r.cacheHitPrice !== null || r.cacheMissPrice !== null || r.outputPrice !== null),
      resourceId,
      upstreamModel,
      epochMs,
    );
    if (!rule || rule.currency !== "CNY") return null;
    if (rule.cacheHitPrice === null || rule.cacheMissPrice === null || rule.outputPrice === null) {
      return null;
    }
    if (rule.pricingMode === "MULTIPLIER" && !rule.multiplier) {
      return null;
    }
    try {
      if (computeApiCostFromRule(rule, 1, 1, 1) === null) return null;
    } catch {
      return null;
    }
    return rule;
  }
  const match = matchMultiplierRule(
    rules.filter((r) => r.multiplier !== null),
    resourceId,
    upstreamModel,
    epochMs,
  );
  return match?.rule ?? null;
}

export function freezeSpaceBillingRuleSnapshot(
  rule: BillingRule,
  at: Date,
): Record<string, unknown> {
  const matchedWindow = findMatchedTimeWindow(rule, at.getTime());
  return {
    pricingMode: rule.pricingMode ?? "ABSOLUTE",
    baseRuleId: rule.id,
    baseRuleVersion: rule.ruleVersion,
    windowRuleId: matchedWindow ? rule.id : null,
    effectiveMultiplier: billingPriceMultiplier(rule),
    ruleType: rule.ruleType,
    ruleVersion: rule.ruleVersion,
    providerResourceId: rule.providerResourceId,
    upstreamModel: rule.upstreamModel,
    effectiveFrom: new Date(rule.effectiveFrom).toISOString(),
    effectiveTo: rule.effectiveTo === null ? null : new Date(rule.effectiveTo).toISOString(),
    timezone: rule.timezone,
    daysOfWeek: rule.daysOfWeek,
    startTime: rule.startTime,
    endTime: rule.endTime,
    timeWindows: configuredTimeWindows(rule),
    matchedWindow,
    multiplier: rule.multiplier,
    cacheHitPrice: rule.cacheHitPrice,
    cacheMissPrice: rule.cacheMissPrice,
    outputPrice: rule.outputPrice,
    currency: rule.currency,
    priority: rule.priority,
    sourceStatus: rule.sourceStatus ?? "UNVERIFIED",
    frozenAt: at.toISOString(),
  };
}

export function rehydrateFrozenBillingRule(
  snapshot: Record<string, unknown> | null | undefined,
): BillingRule | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const s = snapshot;
  const id = typeof s.baseRuleId === "string" ? s.baseRuleId : null;
  const ruleVersion = typeof s.ruleVersion === "string" ? s.ruleVersion : null;
  const ruleType = typeof s.ruleType === "string" ? (s.ruleType as BillingRule["ruleType"]) : null;
  if (!id || !ruleVersion || !ruleType) return null;
  return {
    id,
    pricingMode: s.pricingMode === "MULTIPLIER" ? "MULTIPLIER" : "ABSOLUTE",
    ruleType,
    ruleVersion,
    providerResourceId: typeof s.providerResourceId === "string" ? s.providerResourceId : null,
    upstreamModel: typeof s.upstreamModel === "string" ? s.upstreamModel : null,
    effectiveFrom: typeof s.effectiveFrom === "string" ? Date.parse(s.effectiveFrom) : 0,
    effectiveTo: typeof s.effectiveTo === "string" ? Date.parse(s.effectiveTo) : null,
    timezone: typeof s.timezone === "string" ? s.timezone : null,
    daysOfWeek: Array.isArray(s.daysOfWeek) ? (s.daysOfWeek as number[]) : null,
    startTime: typeof s.startTime === "string" ? s.startTime : null,
    endTime: typeof s.endTime === "string" ? s.endTime : null,
    timeWindows: Array.isArray(s.timeWindows) ? (s.timeWindows as BillingRule["timeWindows"]) : null,
    multiplier: typeof s.multiplier === "string" ? s.multiplier : null,
    cacheHitPrice: typeof s.cacheHitPrice === "string" ? s.cacheHitPrice : null,
    cacheMissPrice: typeof s.cacheMissPrice === "string" ? s.cacheMissPrice : null,
    outputPrice: typeof s.outputPrice === "string" ? s.outputPrice : null,
    currency: typeof s.currency === "string" ? s.currency : "CNY",
    priority: typeof s.priority === "number" ? s.priority : 100,
    sourceStatus: s.sourceStatus === "VERIFIED" ? "VERIFIED" : "UNVERIFIED",
  };
}

function toSafeTokenNumber(value: bigint): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new SpaceDomainError(500, "INVALID_UPSTREAM_USAGE", "Token 数量超出安全整数范围");
  }
  return num;
}

export function computeConservativePoolReserveFromRule(input: {
  resourceMode: "API" | "CODING_PLAN";
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  rule: BillingRule;
}): { reservedCostCnyMicro: bigint; reservedPlanQuota: bigint } {
  if (input.resourceMode === "CODING_PLAN") {
    if (!input.rule.multiplier) {
      throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "套餐倍率规则缺失，拒绝预占");
    }
    const rawTotal = toSafeTokenNumber(input.inputUpperBound + input.effectiveMaxTokens);
    return {
      reservedCostCnyMicro: 0n,
      reservedPlanQuota: BigInt(computeDeductedQuota(rawTotal, input.rule.multiplier)),
    };
  }
  let costStr: string | null = null;
  try {
    costStr = computeApiCostFromRule(
      input.rule,
      toSafeTokenNumber(input.inputUpperBound),
      toSafeTokenNumber(input.effectiveMaxTokens),
      0,
    );
  } catch {
    costStr = null;
  }
  if (costStr === null) {
    throw new SpaceDomainError(503, "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE", "计价规则缺少适用单价，拒绝预占");
  }
  const micro = new Decimal(costStr).mul(1_000_000).ceil().toFixed(0);
  return {
    reservedCostCnyMicro: BigInt(micro),
    reservedPlanQuota: 0n,
  };
}

export function computeActualPoolCostFromRule(input: {
  resourceMode: "API" | "CODING_PLAN";
  usage: NormalizedSpaceUsage;
  rule: BillingRule;
}): {
  actualCostCnyMicro: bigint | null;
  actualPlanQuota: bigint | null;
  actualApiCost: string | null;
  actualCurrency: string | null;
} {
  if (input.resourceMode === "CODING_PLAN") {
    if (!input.rule.multiplier) {
      return {
        actualCostCnyMicro: null,
        actualPlanQuota: null,
        actualApiCost: null,
        actualCurrency: null,
      };
    }
    const rawTotal = toSafeTokenNumber(input.usage.rawTokens);
    return {
      actualCostCnyMicro: 0n,
      actualPlanQuota: BigInt(computeDeductedQuota(rawTotal, input.rule.multiplier)),
      actualApiCost: null,
      actualCurrency: null,
    };
  }
  let costStr: string | null = null;
  try {
    costStr = computeApiCostFromRule(
      input.rule,
      toSafeTokenNumber(input.usage.inputTokens),
      toSafeTokenNumber(input.usage.outputTokens),
      toSafeTokenNumber(input.usage.cacheTokens),
    );
  } catch {
    costStr = null;
  }
  if (costStr === null) {
    return {
      actualCostCnyMicro: null,
      actualPlanQuota: 0n,
      actualApiCost: null,
      actualCurrency: null,
    };
  }
  const micro = new Decimal(costStr).mul(1_000_000).ceil().toFixed(0);
  return {
    actualCostCnyMicro: BigInt(micro),
    actualPlanQuota: 0n,
    actualApiCost: costStr,
    actualCurrency: input.rule.currency,
  };
}
