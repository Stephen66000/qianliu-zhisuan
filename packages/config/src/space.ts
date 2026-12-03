import { z } from "zod";

const StrictBooleanSchema = z.enum(["true", "false"]).transform((v) => v === "true");

export interface SpacePoolBudgetConfig {
  dailyCostCapCnyMicro: bigint;
  monthlyCostCapCnyMicro: bigint;
  deepseekDailyCapCnyMicro: bigint;
  zhipuDailyCapCnyMicro: bigint;
  zhipuDailyPlanQuotaCap: bigint;
  maxConcurrency: number;
  rpmLimit: number;
  maxQueueDepth: number;
}

export interface SpaceConfig {
  spaceConsumptionEnabled: boolean;
  spaceEntitlementOpen: boolean;
  spaceEntitlementGrayscaleMode: "allowlist" | "all";
  spaceMonthlyClaimAccountCap: number | null;
  spaceOperatingEnterpriseId: string | null;
  spacePublicOrigin: string;
  spaceIntrospectUrl: string | null;
  spaceInternalSharedSecret: string | null;
  estimatedWriteoffEnabled: boolean;
  spaceDeepseekUpstreamModel?: string;
  spaceZhipuUpstreamModel?: string;
  poolBudget: SpacePoolBudgetConfig | null;
}

function parseOptionalPositiveBigInt(raw: string | undefined, name: string): bigint | null {
  if (raw === undefined || raw.trim() === "") return null;
  if (!/^[0-9]+$/u.test(raw.trim())) {
    throw new Error(`${name} 必须是正整数`);
  }
  const value = BigInt(raw.trim());
  if (value <= 0n) throw new Error(`${name} 必须是正整数`);
  return value;
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return value;
}

export function readSpaceConfig(env: NodeJS.ProcessEnv = process.env): SpaceConfig {
  const spaceConsumptionEnabled = StrictBooleanSchema.parse(env.SPACE_CONSUMPTION_ENABLED ?? "false");
  const spaceEntitlementOpen = StrictBooleanSchema.parse(env.SPACE_ENTITLEMENT_OPEN ?? "false");
  const grayscaleRaw = env.SPACE_ENTITLEMENT_GRAYSCALE_MODE ?? "allowlist";
  const spaceEntitlementGrayscaleMode = z.enum(["allowlist", "all"]).parse(grayscaleRaw);
  const spaceMonthlyClaimAccountCap = parseOptionalPositiveInt(
    env.SPACE_MONTHLY_CLAIM_ACCOUNT_CAP,
    "SPACE_MONTHLY_CLAIM_ACCOUNT_CAP",
  );
  const estimatedWriteoffEnabled = StrictBooleanSchema.parse(env.ESTIMATED_WRITEOFF_ENABLED ?? "false");
  const spacePublicOrigin = (env.SPACE_PUBLIC_ORIGIN?.trim() || "https://space.qianliukeji.com.cn").replace(/\/+$/, "");
  const spaceIntrospectUrl = env.SPACE_INTROSPECT_URL?.trim() || null;
  const spaceInternalSharedSecret = env.SPACE_INTERNAL_SHARED_SECRET?.trim() || null;
  const spaceOperatingEnterpriseId = env.SPACE_OPERATING_ENTERPRISE_ID?.trim() || null;
  const spaceDeepseekUpstreamModel = env.SPACE_DEEPSEEK_UPSTREAM_MODEL?.trim() || "deepseek-chat";
  const spaceZhipuUpstreamModel = env.SPACE_ZHIPU_UPSTREAM_MODEL?.trim() || "glm-5.2";

  const dailyCostCapCnyMicro = parseOptionalPositiveBigInt(env.PERSONAL_DAILY_COST_CAP_CNY_MICRO, "PERSONAL_DAILY_COST_CAP_CNY_MICRO");
  const monthlyCostCapCnyMicro = parseOptionalPositiveBigInt(env.PERSONAL_MONTHLY_COST_CAP_CNY_MICRO, "PERSONAL_MONTHLY_COST_CAP_CNY_MICRO");
  const deepseekDailyCapCnyMicro = parseOptionalPositiveBigInt(env.PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO, "PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO");
  const zhipuDailyCapCnyMicro = parseOptionalPositiveBigInt(env.PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO, "PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO");
  const zhipuDailyPlanQuotaCap = parseOptionalPositiveBigInt(env.PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP, "PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP");
  const maxConcurrency = parseOptionalPositiveInt(env.PERSONAL_MAX_CONCURRENCY, "PERSONAL_MAX_CONCURRENCY");
  const rpmLimit = parseOptionalPositiveInt(env.PERSONAL_RPM_LIMIT, "PERSONAL_RPM_LIMIT");
  const maxQueueDepth = parseOptionalPositiveInt(env.PERSONAL_MAX_QUEUE_DEPTH, "PERSONAL_MAX_QUEUE_DEPTH") ?? 1;

  let poolBudget: SpacePoolBudgetConfig | null = null;
  if (
    dailyCostCapCnyMicro !== null &&
    monthlyCostCapCnyMicro !== null &&
    deepseekDailyCapCnyMicro !== null &&
    zhipuDailyCapCnyMicro !== null &&
    zhipuDailyPlanQuotaCap !== null &&
    maxConcurrency !== null &&
    rpmLimit !== null
  ) {
    if (monthlyCostCapCnyMicro < dailyCostCapCnyMicro) {
      throw new Error("PERSONAL_MONTHLY_COST_CAP_CNY_MICRO 必须 >= PERSONAL_DAILY_COST_CAP_CNY_MICRO");
    }
    poolBudget = {
      dailyCostCapCnyMicro,
      monthlyCostCapCnyMicro,
      deepseekDailyCapCnyMicro,
      zhipuDailyCapCnyMicro,
      zhipuDailyPlanQuotaCap,
      maxConcurrency,
      rpmLimit,
      maxQueueDepth,
    };
  }

  return {
    spaceConsumptionEnabled,
    spaceEntitlementOpen,
    spaceEntitlementGrayscaleMode,
    spaceMonthlyClaimAccountCap,
    spaceOperatingEnterpriseId,
    spacePublicOrigin,
    spaceIntrospectUrl,
    spaceInternalSharedSecret,
    estimatedWriteoffEnabled,
    spaceDeepseekUpstreamModel,
    spaceZhipuUpstreamModel,
    poolBudget,
  };
}

export function isSpaceOpenClaimConfigReady(config: SpaceConfig): boolean {
  return (
    config.spaceConsumptionEnabled &&
    config.spaceEntitlementOpen &&
    config.spaceMonthlyClaimAccountCap !== null &&
    config.spaceMonthlyClaimAccountCap > 0
  );
}

export function isSpacePoolConfigReady(config: SpaceConfig): boolean {
  return config.spaceConsumptionEnabled && config.poolBudget !== null;
}
