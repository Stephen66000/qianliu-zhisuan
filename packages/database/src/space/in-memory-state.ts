import type { BillingRule, SpaceLedgerBrandId } from "@qianliu/domain";
import type {
  SpaceBreakerRecord,
  SpaceIsolationPolicyRecord,
  SpacePeriodRecord,
  SpacePrincipalRecord,
  SpaceStoreBreakerScope,
  SpaceUsageAttemptRecord,
} from "./types.js";

export interface InMemoryClaimIdempotencyRecord {
  enterpriseId: string;
  principalId: string;
  campaignId: string;
  idempotencyKey: string;
  requestHash: string;
  acceptedPeriodMonth: string;
  responseSnapshot: {
    service_status: "open";
    period_month: string;
    brands: unknown[];
    snapshot_watermark_at: string;
  };
  createdAt: Date;
}

export interface InMemoryGatewayIdempotencyRecord {
  enterpriseId: string;
  principalId: string;
  idempotencyKey: string;
  requestHash: string;
  requestId: string;
  brandId: SpaceLedgerBrandId;
  modelAlias: string;
  status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  httpStatus: number | null;
  responseSnapshot: Record<string, unknown> | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface InMemoryAdjustmentRecord {
  id: string;
  enterpriseId: string;
  principalId: string;
  periodId: string;
  originalAttemptId: string;
  evidenceSource: string;
  evidenceDigest: string;
  adjustmentTokens: bigint;
  reason: string;
  evidenceRef: string;
  actorOrRuleVersion: string;
  createdAt: Date;
}

export interface InMemoryAuditLogRecord {
  id: string;
  enterpriseId: string;
  adminUserId: string;
  action: string;
  targetType: string;
  targetId: string | null;
  changeSummary: Record<string, unknown>;
  result: "SUCCESS" | "FAILURE";
  createdAt: Date;
}

export interface InMemorySpaceState {
  principalsById: Map<string, SpacePrincipalRecord>;
  principalIdByAccount: Map<string, string>;
  barriers: Map<string, { issuer: string; targetType: string; targetId: string; reason: string; invalidatedAfter: Date }>;
  allowlist: Map<string, boolean>;
  campaignCaps: Map<string, { capAccounts: number; claimedAccounts: number }>;
  claimIdempotency: Map<string, InMemoryClaimIdempotencyRecord>;
  periodsById: Map<string, SpacePeriodRecord>;
  periodIdByUnique: Map<string, string>;
  isolationPolicies: Map<string, SpaceIsolationPolicyRecord>;
  gatewayIdempotency: Map<string, InMemoryGatewayIdempotencyRecord>;
  attemptsById: Map<string, SpaceUsageAttemptRecord>;
  adjustmentsByDedupeKey: Map<string, InMemoryAdjustmentRecord>;
  breakersById: Map<string, SpaceBreakerRecord>;
  auditLogs: InMemoryAuditLogRecord[];
  rpmTimestamps: number[];
  requireBillingRules: boolean;
  billingRulesByEnterprise: Map<string, BillingRule[]>;
  corePipeline: {
    aiRequests: Map<string, { id: string; enterpriseId: string; principalId: string; status: string; errorCode: string | null }>;
    upstreamAttempts: Map<string, { id: string; aiRequestId: string; providerResourceId: string; upstreamModel: string; httpStatus: number | null; finishedAt: Date | null }>;
    usageEvents: Map<string, { id: string; dedupKey: string; aiRequestId: string; inputTokens: bigint; outputTokens: bigint; cacheTokens: bigint; reasoningTokens: bigint; usageQuality: string; createdAt?: Date }>;
    ledgerLines: Map<string, { id: string; aiRequestId: string; usageEventId: string; providerResourceId: string; resourceMode: "API" | "CODING_PLAN"; apiCost: string | null; apiCostCurrency: string | null; apiCostStatus: string; deductedQuota: bigint | null; usageQuality: string; billingRuleId: string | null; ruleVersion: string | null; enterpriseId?: string; principalId?: string; principalType?: "EMPLOYEE" | "PROJECT" | "PERSONAL"; subscriptionPeriodId?: string | null; settledAt?: Date; createdAt?: Date }>;
    ledgerTransactions: Map<string, { id: string; aiRequestId: string; totalInputTokens: bigint; totalOutputTokens: bigint; totalApiCost: string | null; totalDeductedQuota: bigint; apiCostStatus: string; usageQuality: string; status: string; createdAt?: Date }>;
    concurrencyLeases: Map<string, { id: string; providerResourceId: string; aiRequestId: string; releasedAt: Date | null }>;
    subscriptionPeriods: Map<string, { id: string; enterpriseId: string; providerResourceId: string; periodStart: Date; periodEndExclusive: Date; reversedByEventId: string | null; createdAt: Date }>;
  };
}

export function createEmptyInMemorySpaceState(requireBillingRules = false): InMemorySpaceState {
  return {
    principalsById: new Map(),
    principalIdByAccount: new Map(),
    barriers: new Map(),
    allowlist: new Map(),
    campaignCaps: new Map(),
    claimIdempotency: new Map(),
    periodsById: new Map(),
    periodIdByUnique: new Map(),
    isolationPolicies: new Map(),
    gatewayIdempotency: new Map(),
    attemptsById: new Map(),
    adjustmentsByDedupeKey: new Map(),
    breakersById: new Map(),
    auditLogs: [],
    rpmTimestamps: [],
    requireBillingRules,
    billingRulesByEnterprise: new Map(),
    corePipeline: {
      aiRequests: new Map(),
      upstreamAttempts: new Map(),
      usageEvents: new Map(),
      ledgerLines: new Map(),
      ledgerTransactions: new Map(),
      concurrencyLeases: new Map(),
      subscriptionPeriods: new Map(),
    },
  };
}

export function findOpenBreakerInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  principalId: string | null,
  brandId: SpaceLedgerBrandId | null,
): SpaceBreakerRecord | null {
  let matched: SpaceBreakerRecord | null = null;
  for (const breaker of state.breakersById.values()) {
    if (breaker.enterpriseId !== enterpriseId || breaker.status !== "OPEN") continue;
    if (breaker.scope === "PERSONAL_GLOBAL_POOL_BREAKER") return breaker;
    if (breaker.scope === "CHANNEL_OR_BRAND_POOL_BREAKER" && brandId && breaker.brandId === brandId) {
      matched = breaker;
    }
    if (
      breaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" &&
      principalId &&
      brandId &&
      breaker.principalId === principalId &&
      breaker.brandId === brandId
    ) {
      return breaker;
    }
  }
  return matched;
}

export function hasOpenScopeBreakerInMemory(
  state: InMemorySpaceState,
  enterpriseId: string,
  scope: SpaceStoreBreakerScope,
): boolean {
  for (const breaker of state.breakersById.values()) {
    if (breaker.enterpriseId === enterpriseId && breaker.status === "OPEN" && breaker.scope === scope) {
      return true;
    }
  }
  return false;
}

export function recomputePeriodQualityInMemory(
  state: InMemorySpaceState,
  period: SpacePeriodRecord,
): void {
  let hasHeld = false;
  let hasWrittenOff = false;
  for (const attempt of state.attemptsById.values()) {
    if (attempt.periodId !== period.id) continue;
    if (attempt.reservationDisposition === "held") {
      hasHeld = true;
    } else if (
      attempt.reservationDisposition === "written_off_operator_absorbed" ||
      attempt.reservationDisposition === "written_off_estimated"
    ) {
      hasWrittenOff = true;
    }
  }
  period.periodQuality = hasHeld ? "UNKNOWN" : hasWrittenOff ? "PARTIAL_WRITTEN_OFF" : "COMPLETE";
}
