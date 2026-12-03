import type { SpaceLedgerBrandId } from "@qianliu/domain";
import type {
  SpaceBreakerRecord,
  SpaceIsolationPolicyRecord,
  SpacePrincipalRecord,
  SpaceReserveInput,
  SpaceReserveResult,
  SpaceStoreBrandSnapshot,
  SpaceStoreBreakerScope,
  SpaceStoreDisposition,
  SpaceStoreOpenClaimConfig,
  SpaceStoreServiceStatus,
  SpaceUsageAttemptRecord,
  SpaceUsageQueryResult,
} from "./types.js";

export interface SpaceStore {
  ensurePersonalPrincipal(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    displayLabel: string;
    accountStatus: "active" | "disabled";
    now?: Date;
  }): Promise<{
    principal_id: string;
    status: "ACTIVE" | "DISABLED";
    archived: boolean;
    created: boolean;
  }>;

  findPrincipalByAccount(
    issuer: string,
    accountId: string,
  ): Promise<SpacePrincipalRecord | null>;

  upsertAuthInvalidationBarrier(input: {
    issuer: string;
    targetType: "ACCOUNT" | "DEVICE_SESSION" | "GLOBAL_TERMS";
    targetId: string;
    reason: string;
    invalidatedAfter: Date;
  }): Promise<void>;

  getAuthInvalidationBarriers(input: {
    issuer: string;
    accountId?: string;
    deviceSessionId?: string;
  }): Promise<{
    accountInvalidatedAfter: Date | null;
    deviceInvalidatedAfter: Date | null;
    globalTermsInvalidatedAfter: Date | null;
  }>;

  setRolloutAllowlist(input: {
    issuer: string;
    accountId: string;
    enabled: boolean;
    note?: string;
  }): Promise<void>;

  upsertIsolationPolicy(input: SpaceIsolationPolicyRecord): Promise<void>;

  getEntitlementsSnapshot(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }): Promise<{
    account_sync_status: "ready" | "pending";
    service_status: SpaceStoreServiceStatus;
    period_month: string;
    has_prior_claims: boolean;
    is_first_claim: boolean;
    brands: SpaceStoreBrandSnapshot[];
    snapshot_watermark_at: string;
  }>;

  claimMonthlyEntitlements(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    idempotencyKey: string;
    expectedPeriodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }): Promise<{
    httpStatus: 200 | 201;
    body: {
      replayed: boolean;
      service_status: SpaceStoreServiceStatus;
      period_month: string;
      brands: SpaceStoreBrandSnapshot[];
      snapshot_watermark_at: string;
    };
  }>;

  getPersonalUsage(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    brandId?: SpaceLedgerBrandId;
    limit?: number;
    offset?: number;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }): Promise<SpaceUsageQueryResult>;

  reserveAttempt(input: SpaceReserveInput): Promise<SpaceReserveResult>;

  markAttemptNotDispatched(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void>;

  settleAttemptActual(input: {
    attemptId: string;
    inputTokens: number;
    outputTokens: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    responseHttpStatus: number;
    responseBody: Record<string, unknown>;
    evidenceSource: string;
    evidenceDigest: string;
    estimatedWriteoffEnabled: boolean;
    now?: Date;
  }): Promise<{ applied: boolean; adjustmentCreated: boolean }>;

  markAttemptUnknown(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void>;

  runUnknownInvestigationTick(now?: Date): Promise<{
    investigatedCount: number;
    markedUnverifiableCount: number;
  }>;

  resolveUnknownAttempt(input: {
    attemptId: string;
    disposition: Exclude<SpaceStoreDisposition, "held">;
    inputTokens?: number;
    outputTokens?: number;
    cacheTokens?: number;
    reasoningTokens?: number;
    actor: string;
    reason: string;
    evidenceRef: string;
    estimatedWriteoffEnabled: boolean;
    adminUserId?: string;
    now?: Date;
  }): Promise<SpaceUsageAttemptRecord>;

  runUnknownExpiryJob(input: {
    estimatedWriteoffEnabled: boolean;
    now?: Date;
  }): Promise<{ expiredCount: number; attemptIds: string[] }>;

  openCircuitBreaker(input: {
    enterpriseId: string;
    scope: SpaceStoreBreakerScope;
    principalId?: string | null;
    brandId?: SpaceLedgerBrandId | null;
    providerResourceId?: string | null;
    periodMonth?: string | null;
    reason: string;
    evidenceJson?: Record<string, unknown> | null;
    openedBy: string;
    now?: Date;
  }): Promise<SpaceBreakerRecord>;

  resolveCircuitBreaker(input: {
    enterpriseId: string;
    breakerId: string;
    adminUserId: string;
    reason: string;
    now?: Date;
  }): Promise<SpaceBreakerRecord>;

  getAdminPrincipalEntitlements(input: {
    enterpriseId: string;
    principalId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }): Promise<{
    principal: {
      id: string;
      name: string;
      type: "EMPLOYEE" | "PROJECT" | "PERSONAL";
      status: "ACTIVE" | "DISABLED";
      archived_at: string | null;
      issuer: string | null;
      account_id: string | null;
      display_label: string | null;
    };
    current_period_month: string;
    periods: SpaceStoreBrandSnapshot[];
    breakers: SpaceBreakerRecord[];
  } | null>;
}
