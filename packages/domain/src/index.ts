/**
 * @qianliu/domain — 仟流智算领域模型与确定性规则的枚举常量。
 *
 * 工程规则 §7：所有金额、倍率、周期、路由和账本规则必须确定、版本化、可回放；不得由 LLM 决定热路径。
 * 本包只放纯枚举与无副作用的领域常量；带状态的领域逻辑在 W02-W08 按工作包逐步落地。
 */

// 业务状态枚举（与 contracts 互补：contracts 放协议层，domain 放业务层）

export const ENTERPRISE_STATUS = {
  ACTIVE: "ACTIVE",
  DISABLED: "DISABLED",
} as const;

export const ADMIN_USER_STATUS = {
  ACTIVE: "ACTIVE",
  DISABLED: "DISABLED",
} as const;

export const PRINCIPAL_STATUS = {
  ACTIVE: "ACTIVE",
  DISABLED: "DISABLED",
} as const;

export const API_KEY_STATUS = {
  ACTIVE: "ACTIVE",
  REVOKED: "REVOKED",
} as const;

export const GRANT_STATUS = {
  ACTIVE: "ACTIVE",
  EXPIRED: "EXPIRED",
  DISABLED: "DISABLED",
} as const;

export const BILLING_RULE_TYPE = {
  API_PRICE: "API_PRICE",
  PLAN_QUOTA_MULTIPLIER: "PLAN_QUOTA_MULTIPLIER",
} as const;

export const DISPATCH_POLICY_STATUS = {
  DRAFT: "DRAFT",
  VALIDATED: "VALIDATED",
  PUBLISHED: "PUBLISHED",
  RETIRED: "RETIRED",
} as const;

export const DISPATCH_ACTION = {
  ALLOW: "ALLOW",
  SWITCH: "SWITCH",
  RATE_LIMIT: "RATE_LIMIT",
  REJECT: "REJECT",
  ALLOW_OVERAGE: "ALLOW_OVERAGE",
} as const;

export const AI_REQUEST_STATUS = {
  PENDING: "PENDING",
  IN_PROGRESS: "IN_PROGRESS",
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
} as const;

export const LEDGER_TRANSACTION_STATUS = {
  PENDING: "PENDING",
  SETTLED: "SETTLED",
  REVERSED: "REVERSED",
} as const;

/** 周期单位（一期主体额度固定为 TOKEN，TRD §5.5 行 289）。 */
export const QUOTA_UNIT = {
  TOKEN: "TOKEN",
} as const;

/**
 * 可重试上游状态码集合（PoC gateway-spike.mjs RETRYABLE 迁移）。
 * 用于 W05/W06 Gateway failover 决策；非此集合的 4xx 不切换。
 */
export const RETRYABLE_UPSTREAM_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * 日志白名单字段（PoC observability.mjs MetadataLogger 白名单迁移）。
 * 只允许这 11 个字段进入结构化日志；其余字段在写入前过滤。
 * 依据：TRD §14.3 行 799-801（长度/Token/模型/规则/状态/错误分类/耗时 + 脱敏请求ID/客户端/网络摘要）。
 */
export const LOG_WHITELIST_FIELDS = [
  "time",
  "level",
  "event",
  "requestId",
  "principalId",
  "model",
  "capability",
  "status",
  "attemptCount",
  "errorCode",
  "durationMs",
] as const;

export type LogWhitelistField = (typeof LOG_WHITELIST_FIELDS)[number];

/** 默认内容留存模式（TRD §14.3 行 788：当前版本固定 METADATA_ONLY）。 */
export const DEFAULT_CONTENT_RETENTION_MODE = "METADATA_ONLY" as const;

export type ContentRetentionMode = "METADATA_ONLY";

// ===== M2：错误分类与提交边界（ai_request/ledger 状态已在前面定义）=====

/**
 * 错误分类（TRD §9 行 588-596）。
 * 每类有明确的"是否切换上游"策略。
 */
export const ERROR_CLASSIFICATION = {
  CLIENT_INVALID: "CLIENT_INVALID", // 参数错误、上下文超限 — 不切换
  CAPABILITY_UNSUPPORTED: "CAPABILITY_UNSUPPORTED", // 工具/内容块不支持 — 不切换
  DOWNSTREAM_AUTH_OR_QUOTA: "DOWNSTREAM_AUTH_OR_QUOTA", // Key/主体/授权/额度 — 不切换
  UPSTREAM_CREDENTIAL_INVALID: "UPSTREAM_CREDENTIAL_INVALID", // 401/403 — 提交前可切换
  UPSTREAM_RATE_LIMITED: "UPSTREAM_RATE_LIMITED", // 429 — 提交前可切换
  UPSTREAM_TEMPORARY: "UPSTREAM_TEMPORARY", // 连接失败/超时/5xx — 提交前可切换
  UPSTREAM_BILLING_BLOCKED: "UPSTREAM_BILLING_BLOCKED", // 上游余额/套餐耗尽 — 按兜底切换
  STREAM_INTERRUPTED_AFTER_COMMIT: "STREAM_INTERRUPTED_AFTER_COMMIT", // 已输出后断流 — 不切换
  LEDGER_FAILURE: "LEDGER_FAILURE", // 内部记账失败 — 不切换
  TRANSPORT_ERROR: "TRANSPORT_ERROR", // 传输层错误 — 可切换
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE", // 入站请求体超过 gateway bodyLimit — 不切换
  UNKNOWN: "UNKNOWN",
} as const;

export type ErrorClassification =
  (typeof ERROR_CLASSIFICATION)[keyof typeof ERROR_CLASSIFICATION];

/** 错误分类是否允许切换上游（提交前）。 */
export function isSwitchable(classification: ErrorClassification): boolean {
  return (
    classification === ERROR_CLASSIFICATION.UPSTREAM_CREDENTIAL_INVALID ||
    classification === ERROR_CLASSIFICATION.UPSTREAM_RATE_LIMITED ||
    classification === ERROR_CLASSIFICATION.UPSTREAM_TEMPORARY ||
    classification === ERROR_CLASSIFICATION.UPSTREAM_BILLING_BLOCKED ||
    classification === ERROR_CLASSIFICATION.TRANSPORT_ERROR
  );
}

/** 流式提交状态（TRD §8.3 response_committed 边界）。 */
export const COMMIT_STATE = {
  NOT_COMMITTED: "NOT_COMMITTED", // 响应头/空白保活阶段
  COMMITTED: "COMMITTED", // 首个有效输出已发给客户端
} as const;

// ===== M3/W11：资源池状态机（凭证生命周期、熔断/冷却/半开）=====
export {
  RESOURCE_STATUS,
  RESOURCE_STATUS_SEVERITY,
  STATE_REASON,
  CREDENTIAL_REFRESH_STATUS,
  RESOURCE_POOL_POLICY,
  clampProviderWindowRecoveryAt,
  computeCooldownMs,
  worstResourceStatus,
  deriveResourceTransition,
  deriveSuccessTransition,
  deriveCredentialExpiry,
  deriveRefreshFailure,
  deriveAdminRecovery,
  deriveQuotaSyncRecovery,
  deriveBalanceSyncRecovery,
  evaluateAdmission,
  type ResourceStatus,
  type StateReason,
  type CredentialRefreshStatus,
  type ResourceRuntimeState,
  type StateTransition,
} from "./resource-lifecycle.js";

// ===== CPQW：Coding Plan 窗口额度阻断记录（纯函数状态机，计划§4）=====
export {
  QUOTA_BLOCK_SCHEMA_VERSION,
  QUOTA_BLOCK_WINDOW_TYPES,
  QUOTA_BLOCK_RESET_SOURCES,
  parseQuotaBlockState,
  serializeQuotaBlockState,
  mergeQuotaExhaustion,
  applyQuotaObservation,
  definiteZeroWindows,
  quotaObservationConfirmsRecovery,
  nextQuotaCheckAt,
  type QuotaBlockWindowType,
  type QuotaBlockResetSource,
  type QuotaBlockWindow,
  type QuotaBlockState,
  type QuotaExhaustionObservation,
  type QuotaWindowObservation,
  type QuotaObservationOutcome,
} from "./quota-block.js";


// ===== M3/W12：路由评分与选择（多因子、稳定 tie-break、Affinity）=====
export {
  ROUTING_POLICY,
  ROUTE_REASON,
  healthScore,
  scoreAndSelect,
  pickWinner,
  type RoutingCandidateInput,
  type ScoreFactor,
  type ScoredCandidate,
  type RouteReason,
} from "./routing-policy.js";

// ===== M4/W13：计价规则匹配与计算（版本化、decimal 精度、历史不重算）=====
export {
  BILLING_RULE_TYPE_W13,
  PACKAGE_INCLUDED,
  toZonedTime,
  configuredTimeWindows,
  findMatchedTimeWindow,
  matchesTimeWindow,
  matchMultiplierRule,
  matchPriceRule,
  matchApplicableBillingRule,
  computeDeductedQuota,
  computeApiCostFromRule,
  billingPriceMultiplier,
  type BillingRule,
  type BillingRuleWindow,
  type BillingResourceMode,
  type RuleMatch,
} from "./billing-rule.js";

// ===== M4/W14：额度门禁（预占/结算/耗尽停止/允许超额）=====
export {
  QUOTA_DECISION,
  evaluateQuotaGate,
  settleQuota,
  type QuotaDecision,
  type QuotaGateInput,
  type QuotaGateResult,
} from "./quota-gate.js";

// ===== M4/W15：供给预测（多窗口速度、耗尽/恢复/覆盖、可信度）=====
export {
  FORECAST_ALGORITHM_VERSION,
  FORECAST_CONFIDENCE,
  FORECAST_WINDOWS,
  computeForecast,
  type ForecastConfidence,
  type ForecastInput,
  type ForecastResult,
  type WindowUsage,
  FORECAST_NOT_CALCULABLE_OFFICIAL_SOURCE_MISSING,
  FORECAST_NOT_CALCULABLE_OFFICIAL_BALANCE_EXPIRED,
} from "./supply-forecast.js";

// ===== M4/W16：经营调度（峰谷/成本/额度策略、等价切换、反事实节省）=====
export {
  DISPATCH_POLICY_VERSION,
  DISPATCH_REASON,
  matchPolicy,
  decideDispatch,
  computeDispatchSaving,
  type DispatchPolicy,
  type DispatchInput,
  type DispatchDecision,
  type DispatchReason,
  type EquivalentResourceGroup,
} from "./dispatch-policy.js";

// ===== M4/W17：对账（重复 0/丢失<0.1%、异常队列）=====
export {
  RECONCILIATION_ALGORITHM_VERSION,
  DISCREPANCY_TYPE,
  RECONCILIATION_RESULT,
  DISCREPANCY_SEVERITY,
  evaluateReconciliation,
  type DiscrepancyType,
  type ReconciliationResultVerdict,
  type DiscrepancyRecord,
  type ReconciliationScan,
  type ReconciliationVerdict,
} from "./reconciliation.js";

// ===== RA-W01：运行保障冻结枚举与既有六态 Shadow 迁移 =====
export {
  RUNTIME_ASSURANCE_MODE,
  AVAILABILITY_RULE_TYPE,
  AVAILABILITY_RULE_VERSION_STATUS,
  AVAILABILITY_ACTION,
  AVAILABILITY_RECOVERY_METHOD,
  UNIFIED_AVAILABILITY_SIGNAL,
  UNIFIED_AVAILABILITY_SIGNAL_LABEL,
  AVAILABILITY_DECISION,
  availabilitySignalSummary,
  planLegacyResourceMigration,
  scheduleMatches,
  matchAvailabilityRule,
  findAvailabilityRuleConflicts,
  recoverAtForRule,
  type RuntimeAssuranceMode,
  type AvailabilityRuleType,
  type AvailabilityRuleVersionStatus,
  type AvailabilityAction,
  type AvailabilityRecoveryMethod,
  type UnifiedAvailabilitySignal,
  type AvailabilityDecision,
  type LegacyResourceStatus,
  type ConfirmedAvailabilitySource,
  type LegacyResourceMigrationDisposition,
  type LegacyResourceMigrationInput,
  type LegacyResourceMigrationPlan,
  type AvailabilityRuleSnapshot,
  type AvailabilityMatchContext,
} from "./runtime-assurance.js";

export * from "./client-identity.js";
export * from "./ip-allowlist.js";

// ===== PF-INIT/WP01：资金账本初始化（规范化、周期语义、候选哈希、守恒摘要）=====
export {
  PROVIDER_FINANCE_ACTIVATION_SCHEMA_VERSION,
  PROVIDER_FINANCE_CUTOVER_ISO,
  ACTIVATION_CANDIDATE_TTL_SECONDS,
  ACTIVATION_QUIESCENCE_MAX_SECONDS,
  ACTIVATION_QUIESCENCE_MIN_REMAINING_SECONDS,
  ACTIVATION_ACCOUNT_AMOUNT_SCALE,
  ACTIVATION_CASH_PAID_CNY_SCALE,
  ACTIVATION_MAX_DRAFT_ROWS,
  ACTIVATION_DESCRIPTION_MAX_LENGTH,
  ACTIVATION_EVIDENCE_MAX_LENGTH,
  ACTIVATION_CANDIDATE_TRANSITIONS,
  USAGE_REPAIR_FIELDS,
  canTransitionCandidateStatus,
  compareActivationGaps,
  sortActivationGaps,
  summarizeActivationGaps,
  normalizeAccountAmount,
  normalizeCashPaidCny,
  normalizeInstant,
  normalizeShanghaiDay,
  defaultServiceEndInclusive,
  shanghaiDayStartUtc,
  shanghaiPeriodBounds,
  isWithinShanghaiDay,
  stableStringify,
  sha256Hex,
  hashStable,
  computeFactWatermarkHash,
  computeCollectionDigest,
  normalizeDraftItem,
  computeCandidateHash,
  rechargeFactDescription,
  rechargeEvidenceRef,
  rechargeRecordIdempotencyKey,
  historicalCostFactDescription,
  historicalCostEvidenceRef,
  historicalCostIdempotencyKey,
  normalizeHistoricalCostAmount,
  carryoverFactDescription,
  carryoverEvidenceRef,
  carryoverDraftKey,
  historicalCostAccountAmount,
  sortUsageRepairBaseline,
  evaluateQuiescenceLease,
  type ActivationCurrency,
  type ActivationResourceMode,
  type ActivationDraft,
  type OpeningBalanceDraftItem,
  type HistoricalRechargeDraftItem,
  type HistoricalApiCostDraftItem,
  type CodingPlanPurchaseDraftItem,
  type CodingPlanCarryoverDraftItem,
  type LegacyPurchaseResolutionDraftItem,
  type LegacyPurchaseResolutionKind,
  type NormalizedActivationCandidate,
  type NormalizedOpeningBalance,
  type NormalizedRecharge,
  type NormalizedHistoricalCost,
  type NormalizedCodingPlanPurchase,
  type NormalizedCodingPlanCarryover,
  type NormalizedLegacyPurchaseResolution,
  type ActivationDecision,
  type ActivationCandidateStatus,
  type ActivationGap,
  type ActivationGapCategory,
  type ActivationGapCode,
  type FactWatermark,
  type FactWatermarkSection,
  type UsageRepairField,
  type UsageRepairBaselineRow,
  type UsageRepairSummary,
  type ProjectedAccountBalance,
  type ProjectedFinanceSummary,
  type ActivationReceipt,
  type ActivationCandidateHashInput,
  type ResourceFinanceState,
  type QuiescenceLeaseView,
  type QuiescenceEvaluation,
} from "./provider-finance-activation.js";

// ===== PF-INIT/WP02：余额聚合语义（唯一公式）与候选假设投影 =====
export {
  Money,
  money,
  BALANCE_COMPONENT_KEYS,
  BALANCE_POSITIVE_COMPONENT_KEYS,
  BALANCE_NEGATIVE_COMPONENT_KEYS,
  emptyBalanceComponents,
  normalizeBalanceComponents,
  sumBalanceComponents,
  balanceAmount,
  addBalanceComponents,
  isBalanceNegative,
  balanceFormulaMatches,
  type BalanceComponentKey,
  type BalanceComponents,
} from "./provider-finance-balance-components.js";

export {
  shanghaiMonthOf,
  shanghaiMonthBounds,
  conservationMonths,
  coveringPeriods,
  virtualPeriodsOf,
  planUsageRepairs,
  usageRepairFieldDigests,
  projectActivationCandidate,
  type ConservationMonth,
  type RequiredCurrencySource,
  type ActivationScopeResourceInput,
  type ActivationScopeAccountInput,
  type FinanceFactRow,
  type PeriodFactRow,
  type LegacyPurchaseFactRow,
  type LedgerLineFactRow,
  type UsageEventFactRow,
  type AccountComponentsFactRow,
  type MonthlyGapFactRow,
  type PeriodCandidate,
  type VirtualPeriod,
  type UsageRepairPlan,
  type UsageRepairTarget,
  type ActivationProjectionInput,
  type ActivationProjectionResult,
} from "./provider-finance-activation-projection.js";

export * from "./project-allocation/index.js";

export const DOMAIN_VERSION = "0.3.0" as const;

export { formatModelName } from "./model-display-name.js";

export { employeeQuotaMonth, employeeQuotaBalance } from "./employee-quota-period.js";

export * from "./space/index.js";
