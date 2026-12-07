import { companyMonthlyMetrics } from "./company-monthly-metrics.js";
import { formatNumber } from "./format-utils.js";
import type { EmployeeReportFacts } from "./report-facts.js";

/** Use the same allocation and activity window in the report image and message. */
export function companyReportPresentation(monthly: boolean, facts: EmployeeReportFacts) {
  const { overview, quota } = facts;
  if (monthly) {
    const metrics = companyMonthlyMetrics(facts.companyMonthlyAllocation, overview.metrics.realTokens, overview.metrics.requestCount);
    return { reportTitle: "Token使用量月报", requestsLabel: "当月总请求次数", tokenUsageLabel: "当月Token使用量", monthlyMetrics: metrics, monthQuotaTotal: metrics.allocation, monthTokenUsageRate: metrics.usageRate,
      monthQuotaRemaining: metrics.remaining, showWeeklyQuota: undefined,
      totalRequests: metrics.requestsWan,
      quotaSummaryLines: [`💎 当月分配额度：${metrics.allocation}`, `📊 当月Token使用率：${metrics.usageRate}`, `🧮 月末剩余额度：${metrics.remaining}`] };
  }
  // Allocation belongs to the month at the end of the week. Consumption covers
  // the entire report week, including days before a month boundary.
  const metrics = facts.companyMonthlyAllocation === null ? null
    : companyMonthlyMetrics(facts.companyMonthlyAllocation, overview.metrics.realTokens, overview.metrics.requestCount, true);
  const quotaSummaryLines = metrics ? [
    `额度${quota.asOfLabel}`,
    `💎 当月分配额度：${metrics.allocation}`,
    `📊 本周使用率：${metrics.usageRate}`,
    `🧮 扣除本周用量后余额：${metrics.remaining}`,
  ] : [];
  return {
    reportTitle: "Token使用量周报",
    requestsLabel: "全周总请求次数",
    tokenUsageLabel: "全周Token使用量",
    monthlyMetrics: undefined,
    monthQuotaTotal: metrics?.allocation ?? "",
    monthTokenUsageRate: metrics?.usageRate,
    monthQuotaRemaining: metrics?.remaining ?? "",
    showWeeklyQuota: metrics !== null,
    totalRequests: `${formatNumber(overview.metrics.requestCount)} 次`,
    quotaSummaryLines,
  };
}
