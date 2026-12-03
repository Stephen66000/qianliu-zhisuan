import { createHash } from "node:crypto";
import { employeeQuotaMonth } from "../employee-quota-period.js";

export type SpaceLedgerBrandId = "deepseek" | "zhipu";

export const SPACE_LEDGER_TIMEZONE = "Asia/Shanghai" as const;
export const SPACE_DEFAULT_MONTHLY_GRANT = 100_000_000n;

export interface SpaceMonthBounds {
  periodMonth: string;
  periodStart: Date;
  periodEnd: Date;
  timezone: "Asia/Shanghai";
}

export function resolveSpaceMonth(nowOrMonth: Date | string): SpaceMonthBounds {
  if (typeof nowOrMonth === "string") {
    if (!/^[0-9]{4}-[0-9]{2}$/u.test(nowOrMonth)) {
      throw new Error(`invalid_space_period_month:${nowOrMonth}`);
    }
    const start = new Date(`${nowOrMonth}-01T00:00:00.000+08:00`);
    const month = employeeQuotaMonth(start, SPACE_LEDGER_TIMEZONE);
    return {
      periodMonth: month.periodKey,
      periodStart: month.periodStart,
      periodEnd: month.periodEnd,
      timezone: SPACE_LEDGER_TIMEZONE,
    };
  }
  const month = employeeQuotaMonth(nowOrMonth, SPACE_LEDGER_TIMEZONE);
  return {
    periodMonth: month.periodKey,
    periodStart: month.periodStart,
    periodEnd: month.periodEnd,
    timezone: SPACE_LEDGER_TIMEZONE,
  };
}

export function resolveSpaceDayKey(now: Date): string {
  const shifted = new Date(now.getTime() + 8 * 3600_000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface SpaceBrandLedgerCounters {
  grantedTokens: bigint;
  confirmedActualTokens: bigint;
  actualDeductedTokens: bigint;
  estimatedWriteoffDeductedTokens: bigint;
  adjustmentsTokens: bigint;
  activeReservedTokens: bigint;
  estimatedWriteoffEnabled?: boolean;
}

export interface SpaceBrandLedgerMetrics {
  netDeductedTokens: bigint;
  netBalanceTokens: bigint;
  availableTokens: bigint;
  actualOverageTokens: bigint;
  budgetOvercommitTokens: bigint;
}

export class SpaceLedgerInvariantError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SpaceLedgerInvariantError";
  }
}

/**
 * C0 权威账式（03-pool-resolution-breaker-replay §2.4）：
 * 1. net_deducted = actual_deducted + estimated_writeoff_deducted - adjustments
 * 2. net_balance = granted - net_deducted - active_reserved
 * 3. available = max(0, net_balance)
 * 4. actual_overage = max(0, confirmed_actual - granted)
 * 5. budget_overcommit = max(0, net_deducted + active_reserved - granted)
 */
export function computeSpaceBrandLedgerMetrics(
  counters: SpaceBrandLedgerCounters,
): SpaceBrandLedgerMetrics {
  const {
    grantedTokens,
    confirmedActualTokens,
    actualDeductedTokens,
    estimatedWriteoffDeductedTokens,
    adjustmentsTokens,
    activeReservedTokens,
    estimatedWriteoffEnabled = false,
  } = counters;

  if (
    grantedTokens < 0n ||
    confirmedActualTokens < 0n ||
    actualDeductedTokens < 0n ||
    estimatedWriteoffDeductedTokens < 0n ||
    activeReservedTokens < 0n
  ) {
    throw new SpaceLedgerInvariantError(
      "SPACE_NEGATIVE_LEDGER_COUNTER",
      "个人账期计数出现负值，破坏预算守恒",
    );
  }
  if (!estimatedWriteoffEnabled && estimatedWriteoffDeductedTokens > 0n) {
    throw new SpaceLedgerInvariantError(
      "SPACE_UNAUTHORIZED_ESTIMATED_WRITEOFF",
      "未启用估算核销模式时 estimated_writeoff_deducted_tokens 必须为 0",
    );
  }

  const netDeductedTokens =
    actualDeductedTokens + estimatedWriteoffDeductedTokens - adjustmentsTokens;
  const netBalanceTokens = grantedTokens - netDeductedTokens - activeReservedTokens;
  const availableTokens = netBalanceTokens > 0n ? netBalanceTokens : 0n;
  const actualOverageTokens =
    confirmedActualTokens > grantedTokens ? confirmedActualTokens - grantedTokens : 0n;
  const committedTotal = netDeductedTokens + activeReservedTokens;
  const budgetOvercommitTokens =
    committedTotal > grantedTokens ? committedTotal - grantedTokens : 0n;

  return {
    netDeductedTokens,
    netBalanceTokens,
    availableTokens,
    actualOverageTokens,
    budgetOvercommitTokens,
  };
}

export function canonicalJsonHash(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(",")}}`;
}
