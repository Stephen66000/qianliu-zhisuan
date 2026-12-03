import type { SpaceBrandLedgerCounters, SpaceLedgerBrandId } from "@qianliu/domain";

export type { SpaceStore } from "./store-interface.js";

export type SpaceStoreServiceStatus =
  | "open"
  | "not_open"
  | "rollout_excluded"
  | "cap_reached"
  | "pool_paused"
  | "disabled";

export type SpaceStoreEntitlementStatus =
  | "sync_pending"
  | "claimable"
  | "active"
  | "exhausted"
  | "expired"
  | "breaker_blocked"
  | "pool_paused"
  | "principal_disabled";

export type SpaceStoreEvidenceStatus =
  | "pending"
  | "confirmed_actual"
  | "proven_not_dispatched"
  | "unverifiable_unknown";

export type SpaceStoreDisposition =
  | "held"
  | "settled_actual"
  | "released_unreached"
  | "written_off_operator_absorbed"
  | "written_off_estimated";

export type SpaceStorePeriodQuality = "COMPLETE" | "UNKNOWN" | "PARTIAL_WRITTEN_OFF";

export type SpaceStoreBreakerScope =
  | "ACCOUNT_BRAND_MONTHLY_EXHAUSTED"
  | "ACCOUNT_BRAND_LEDGER_ANOMALY"
  | "CHANNEL_OR_BRAND_POOL_BREAKER"
  | "PERSONAL_GLOBAL_POOL_BREAKER";

export interface SpaceStoreBrandSnapshot {
  brand_id: SpaceLedgerBrandId;
  period_month: string;
  period_start: string;
  period_end: string;
  timezone: "Asia/Shanghai";
  quota_basis: "RAW_TOKEN";
  status: SpaceStoreEntitlementStatus;
  claimed_at: string | null;
  policy_version: string | null;
  granted_tokens: string;
  confirmed_actual_tokens: string;
  actual_deducted_tokens: string;
  estimated_writeoff_deducted_tokens: string;
  adjustments_tokens: string;
  active_reserved_tokens: string;
  net_deducted_tokens: string;
  net_balance_tokens: string;
  available_tokens: string;
  actual_overage_tokens: string;
  budget_overcommit_tokens: string;
  period_quality: SpaceStorePeriodQuality;
  active_breaker_id: string | null;
  active_breaker_scope: SpaceStoreBreakerScope | null;
  allowed_models: string[];
  snapshot_watermark_at: string;
}

export interface SpaceStoreOpenClaimConfig {
  spaceConsumptionEnabled: boolean;
  spaceEntitlementOpen: boolean;
  grayscaleMode: "allowlist" | "all";
  capAccounts: number | null;
  policyVersion: string;
}

export interface SpaceStorePoolBudget {
  dailyCostCapCnyMicro: bigint;
  monthlyCostCapCnyMicro: bigint;
  deepseekDailyCapCnyMicro: bigint;
  zhipuDailyCapCnyMicro: bigint;
  zhipuDailyPlanQuotaCap: bigint;
  maxConcurrency: number;
  rpmLimit: number;
  maxQueueDepth: number;
}

export interface SpaceIsolationPolicyRecord {
  id: string;
  enterpriseId: string;
  providerResourceId: string;
  brandId: SpaceLedgerBrandId;
  resourceMode: "API" | "CODING_PLAN";
  upstreamModel: string;
  isolationTier: "DEDICATED_UPSTREAM_ACCOUNT" | "SHARED_UPSTREAM_POOL";
  sharedBoundaryEvidence: string;
  enterpriseReservedBalanceFloor: bigint;
  enterpriseReservedPlanQuota: bigint;
  enterpriseReservedConcurrency: number;
  enterpriseReservedRpm: number;
  upstreamIsolationVerified: boolean;
  publicOpen: boolean;
  /** 可选实时共享资源余量评估（由资源池或测试夹具维护） */
  currentBalance?: bigint;
  currentPlanQuotaRemaining?: bigint;
  snapshotCollectedAt?: Date;
  snapshotMaxAgeMs?: number;
  snapshotExpired?: boolean;
  sharedPoolBalanceUncertain?: boolean;
  inFlightRiskCostCnyMicro?: bigint;
  inFlightRiskPlanQuota?: bigint;
  currentRequestCostCnyMicro?: bigint;
  currentRequestPlanQuota?: bigint;
  currentSharedConcurrencyUsed?: number;
  currentSharedRpmUsed?: number;
  sharedMaxConcurrency?: number;
  sharedRpmLimit?: number;
  billingRuleId?: string | null;
  billingRuleVersion?: string | null;
  billingRuleSnapshot?: Record<string, unknown> | null;
}

export interface SpaceBreakerRecord {
  id: string;
  enterpriseId: string;
  scope: SpaceStoreBreakerScope;
  principalId: string | null;
  brandId: SpaceLedgerBrandId | null;
  providerResourceId: string | null;
  periodMonth: string | null;
  status: "OPEN" | "RESOLVED";
  reason: string;
  evidenceJson: Record<string, unknown> | null;
  openedBy: string;
  openedAt: Date;
  resolvedByAdminId: string | null;
  resolveReason: string | null;
  resolvedAt: Date | null;
}

export interface SpaceUsageAttemptRecord {
  id: string;
  enterpriseId: string;
  principalId: string;
  periodId: string;
  periodMonth: string;
  brandId: SpaceLedgerBrandId;
  modelAlias: string;
  providerResourceId: string | null;
  resourceMode: "API" | "CODING_PLAN";
  requestId: string;
  attemptNo: number;
  reservedTokens: bigint;
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  reservedCostCnyMicro: bigint;
  reservedPlanQuota: bigint;
  usageEvidenceStatus: SpaceStoreEvidenceStatus;
  reservationDisposition: SpaceStoreDisposition;
  actualInputTokens: bigint | null;
  actualOutputTokens: bigint | null;
  actualCacheTokens: bigint | null;
  actualReasoningTokens: bigint | null;
  actualRawTokens: bigint | null;
  actualCostCnyMicro: bigint | null;
  actualPlanQuota: bigint | null;
  billingRuleId?: string | null;
  billingRuleVersion?: string | null;
  billingRuleSnapshot?: Record<string, unknown> | null;
  actualApiCost?: string | null;
  actualApiCostCurrency?: string | null;
  upstreamAttemptId?: string | null;
  estimatedWriteoffTokens: bigint;
  investigationAttempts: number;
  autoInvestigationDeadlineAt: Date;
  manualResolutionDeadlineAt: Date;
  resolvedBy: string | null;
  resolutionReason: string | null;
  evidenceRef: string | null;
  createdAt: Date;
  settledAt: Date | null;
  resolvedAt: Date | null;
}

export interface SpacePeriodRecord extends SpaceBrandLedgerCounters {
  id: string;
  enterpriseId: string;
  principalId: string;
  issuer: string;
  accountId: string;
  campaignId: string;
  brandId: SpaceLedgerBrandId;
  periodMonth: string;
  periodStart: Date;
  periodEnd: Date;
  timezone: "Asia/Shanghai";
  quotaBasis: "RAW_TOKEN";
  policyVersion: string;
  periodQuality: SpaceStorePeriodQuality;
  claimedAt: Date;
  snapshotWatermarkAt: Date;
}

export interface SpacePrincipalRecord {
  id: string;
  enterpriseId: string;
  type: "EMPLOYEE" | "PROJECT" | "PERSONAL";
  name: string;
  status: "ACTIVE" | "DISABLED";
  archivedAt: Date | null;
  issuer: string;
  accountId: string;
  displayLabel: string;
  accountStatus: "active" | "disabled";
  createdAt: Date;
  updatedAt: Date;
}

export interface SpaceReserveInput {
  enterpriseId: string;
  issuer: string;
  accountId: string;
  idempotencyKey: string;
  requestHash: string;
  modelAlias: string;
  brandId: SpaceLedgerBrandId;
  upstreamModel?: string;
  messages: unknown[];
  tools?: unknown;
  toolChoice?: unknown;
  maxTokens?: unknown;
  minTokens?: unknown;
  reasoningEffort?: unknown;
  thinking?: unknown;
  stream?: boolean;
  openConfig: SpaceStoreOpenClaimConfig;
  poolBudget: SpaceStorePoolBudget | null;
  estimatedWriteoffEnabled: boolean;
  now?: Date;
}

export type SpaceReserveResult =
  | { kind: "replayed"; httpStatus: number; body: Record<string, unknown> }
  | {
      kind: "reserved";
      requestId: string;
      attempt: SpaceUsageAttemptRecord;
      resource: SpaceIsolationPolicyRecord;
      effectiveMaxTokens: bigint;
    };

export interface SpaceUsageQueryResult {
  period_month: string;
  brands: SpaceStoreBrandSnapshot[];
  items: Array<{
    attempt_id: string;
    request_id: string;
    brand_id: SpaceLedgerBrandId;
    model_alias: string;
    period_month: string;
    usage_evidence_status: SpaceStoreEvidenceStatus;
    reservation_disposition: SpaceStoreDisposition;
    input_tokens: string | null;
    output_tokens: string | null;
    reserved_tokens: string;
    deducted_tokens: string;
    is_estimated_writeoff: boolean;
    created_at: string;
    settled_at: string | null;
  }>;
  pagination: { limit: number; offset: number; total: number };
  snapshot_watermark_at: string;
}
