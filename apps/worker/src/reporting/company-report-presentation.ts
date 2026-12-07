import { companyMonthlyMetrics } from "./company-monthly-metrics.js";
import { formatNumber } from "./format-utils.js";
import type { EmployeeReportFacts } from "./report-facts.js";
import type { CompanyWeeklyReportData } from "./templates/company-weekly-svg.js";

/** Keep image KPI values and text summary on the same monthly contract. */
export function companyReportPresentation(monthly: boolean, facts: EmployeeReportFacts) {
  const { overview, quota } = facts;
  if (monthly) {
    const metrics = companyMonthlyMetrics(facts.companyMonthlyAllocation, overview.metrics.realTokens, overview.metrics.requestCount);
    return { reportTitle: "Token使用量月报", requestsLabel: "当月总请求次数", tokenUsageLabel: "当月Token使用量", monthlyMetrics: metrics, monthQuotaTotal: metrics.allocation, monthTokenUsageRate: metrics.usageRate,
      monthQuotaRemaining: metrics.remaining, quotaByBasis: undefined, showWeeklyQuota: undefined,
      totalRequests: metrics.requestsWan,
      quotaSummaryLines: [`💎 当月分配额度：${metrics.allocation}`, `📊 当月Token使用率：${metrics.usageRate}`, `🧮 月末剩余额度：${metrics.remaining}`] };
  }
  const { companyMonthlyAllocation, companyMonthToDateTokens } = facts;
  const metrics = companyMonthlyAllocation !== null && companyMonthToDateTokens !== null
    ? companyMonthlyMetrics(companyMonthlyAllocation, companyMonthToDateTokens, overview.metrics.requestCount, true)
    : null;
  const quotaByBasis: NonNullable<CompanyWeeklyReportData["quotaByBasis"]> = (["RAW_TOKEN", "PLAN_QUOTA"] as const).flatMap(basis => {
    const periods = facts.weeklyQuotaPeriods.filter(period => period.quota_basis === basis);
    if (!periods.length || !periods.every(period => period.limitAtCutoffKnown)) return [];
    const limit = periods.reduce((sum, period) => sum + BigInt(period.limit_value), 0n);
    const used = periods.reduce((sum, period) => sum + BigInt(period.used_value), 0n);
    const complete = periods.every(period => period.quality === "COMPLETE");
    const values = companyMonthlyMetrics(String(limit), String(used), "0", true);
    return [{
      label: basis === "RAW_TOKEN" ? "实际 Token" : "套餐折算",
      allocation: values.allocation,
      ...(complete ? { usageRate: values.usageRate, remaining: values.remaining } : {}),
    }];
  });
  const legacy = facts.weeklyQuotaPeriods.length ? null : metrics;
  const quotaLines = quotaByBasis.length ? quotaByBasis.map(row => [
    `${row.label}：分配 ${row.allocation}`,
    row.usageRate ? `使用率 ${row.usageRate}` : null,
    row.remaining ? `余额 ${row.remaining}` : null,
  ].filter(Boolean).join(" · ")) : legacy ? [
    `💎 当月分配额度：${legacy.allocation}`, `📊 当月Token使用率：${legacy.usageRate}`,
    `🧮 剩余额度：${legacy.remaining}`,
  ] : [];
  return { reportTitle: "Token使用量周报", requestsLabel: "全周总请求次数", tokenUsageLabel: "全周Token使用量", monthlyMetrics: undefined,
    monthQuotaTotal: legacy?.allocation ?? "", monthTokenUsageRate: legacy?.usageRate, monthQuotaRemaining: legacy?.remaining ?? "",
    quotaByBasis: quotaByBasis.length ? quotaByBasis : undefined,
    showWeeklyQuota: quotaLines.length > 0,
    totalRequests: `${formatNumber(overview.metrics.requestCount)} 次`,
    quotaSummaryLines: quotaLines.length ? [`额度${quota.asOfLabel}`, ...quotaLines] : [] };
}
