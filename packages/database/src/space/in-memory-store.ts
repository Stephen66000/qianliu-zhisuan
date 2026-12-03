import { randomUUID } from "node:crypto";
import { SpaceDomainError, resolveSpaceMonth, type BillingRule, type SpaceLedgerBrandId } from "@qianliu/domain";
import {
  createEmptyInMemorySpaceState,
  hasOpenScopeBreakerInMemory,
  recomputePeriodQualityInMemory,
  type InMemorySpaceState,
} from "./in-memory-state.js";
import {
  openBreakerInMemory,
  reserveAttemptInMemory,
  resolveBreakerInMemory,
  resolveUnknownAttemptInMemory,
  runUnknownInvestigationTickInMemory,
  settleAttemptActualInMemory,
  syncNotDispatchedInMemoryCore,
  syncUnknownInMemoryCore,
  updateIdempotencyByRequestId,
} from "./in-memory-accounting.js";
import {
  buildBrandsForPrincipalInMemory,
  claimMonthlyEntitlementsInMemory,
  getEntitlementsSnapshotInMemory,
  getPersonalUsageInMemory,
} from "./in-memory-entitlements.js";
import type {
  SpaceBreakerRecord,
  SpaceIsolationPolicyRecord,
  SpacePrincipalRecord,
  SpaceReserveInput,
  SpaceReserveResult,
  SpaceStore,
  SpaceStoreOpenClaimConfig,
  SpaceUsageAttemptRecord,
  SpaceUsageQueryResult,
} from "./types.js";

export class InMemorySpaceStore implements SpaceStore {
  public readonly state: InMemorySpaceState;
  private lockQueue: Promise<unknown> = Promise.resolve();

  constructor(options: { requireBillingRules?: boolean } = {}) {
    this.state = createEmptyInMemorySpaceState(options.requireBillingRules ?? false);
  }

  setBillingRules(enterpriseId: string, rules: BillingRule[]): void {
    this.state.billingRulesByEnterprise.set(enterpriseId, [...rules]);
  }

  private runSerialized<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.lockQueue.then(fn, fn);
    this.lockQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async ensurePersonalPrincipal(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    displayLabel: string;
    accountStatus: "active" | "disabled";
    now?: Date;
  }) {
    return this.runSerialized(() => {
      const now = input.now ?? new Date();
      const accountKey = `${input.issuer}::${input.accountId}`;
      const existingId = this.state.principalIdByAccount.get(accountKey);
      if (existingId) {
        const existing = this.state.principalsById.get(existingId)!;
        if (input.accountStatus === "disabled") {
          existing.accountStatus = "disabled";
        }
        return {
          principal_id: existing.id,
          status: existing.status,
          archived: existing.archivedAt !== null,
          created: false,
        };
      }
      const id = randomUUID();
      const status = input.accountStatus === "disabled" ? ("DISABLED" as const) : ("ACTIVE" as const);
      const record: SpacePrincipalRecord = {
        id,
        enterpriseId: input.enterpriseId,
        type: "PERSONAL",
        name: input.displayLabel,
        status,
        archivedAt: null,
        issuer: input.issuer,
        accountId: input.accountId,
        displayLabel: input.displayLabel,
        accountStatus: input.accountStatus,
        createdAt: now,
        updatedAt: now,
      };
      this.state.principalsById.set(id, record);
      this.state.principalIdByAccount.set(accountKey, id);
      return { principal_id: id, status, archived: false, created: true };
    });
  }

  async findPrincipalByAccount(issuer: string, accountId: string): Promise<SpacePrincipalRecord | null> {
    const id = this.state.principalIdByAccount.get(`${issuer}::${accountId}`);
    return id ? (this.state.principalsById.get(id) ?? null) : null;
  }

  async adminUpdatePrincipalStatus(input: {
    enterpriseId: string;
    principalId: string;
    status: "ACTIVE" | "DISABLED";
    adminUserId: string;
    reason?: string;
    now?: Date;
  }): Promise<SpacePrincipalRecord | null> {
    return this.runSerialized(() => {
      const principal = this.state.principalsById.get(input.principalId);
      if (!principal || principal.enterpriseId !== input.enterpriseId) return null;
      if (input.status === "ACTIVE" && principal.archivedAt !== null) {
        throw new SpaceDomainError(409, "principal_archived", "已归档主体不能重新启用");
      }
      const now = input.now ?? new Date();
      const before = principal.status;
      principal.status = input.status;
      principal.updatedAt = now;
      this.state.auditLogs.push({
        id: randomUUID(),
        enterpriseId: input.enterpriseId,
        adminUserId: input.adminUserId,
        action: input.status === "DISABLED" ? "principal.disable" : "principal.reactivate",
        targetType: "principal",
        targetId: principal.id,
        changeSummary: {
          principal_type: principal.type,
          reason: input.reason ?? null,
          before: { status: before },
          after: { status: principal.status },
        },
        result: "SUCCESS",
        createdAt: now,
      });
      return { ...principal };
    });
  }

  async listPrincipals(enterpriseId: string, type?: "EMPLOYEE" | "PROJECT" | "PERSONAL"): Promise<SpacePrincipalRecord[]> {
    return [...this.state.principalsById.values()].filter(
      (p) => p.enterpriseId === enterpriseId && (!type || p.type === type),
    );
  }

  async upsertAuthInvalidationBarrier(input: {
    issuer: string;
    targetType: "ACCOUNT" | "DEVICE_SESSION" | "GLOBAL_TERMS";
    targetId: string;
    reason: string;
    invalidatedAfter: Date;
  }): Promise<void> {
    return this.runSerialized(() => {
      const key = `${input.issuer}::${input.targetType}::${input.targetId}`;
      const existing = this.state.barriers.get(key);
      if (!existing || input.invalidatedAfter.getTime() > existing.invalidatedAfter.getTime()) {
        this.state.barriers.set(key, { ...input });
      }
    });
  }

  async getAuthInvalidationBarriers(input: { issuer: string; accountId?: string; deviceSessionId?: string }) {
    const account = input.accountId
      ? this.state.barriers.get(`${input.issuer}::ACCOUNT::${input.accountId}`)?.invalidatedAfter ?? null
      : null;
    const device = input.deviceSessionId
      ? this.state.barriers.get(`${input.issuer}::DEVICE_SESSION::${input.deviceSessionId}`)?.invalidatedAfter ?? null
      : null;
    const global = this.state.barriers.get(`${input.issuer}::GLOBAL_TERMS::*`)?.invalidatedAfter ?? null;
    return {
      accountInvalidatedAfter: account,
      deviceInvalidatedAfter: device,
      globalTermsInvalidatedAfter: global,
    };
  }

  async setRolloutAllowlist(input: { issuer: string; accountId: string; enabled: boolean }): Promise<void> {
    this.state.allowlist.set(`${input.issuer}::${input.accountId}`, input.enabled);
  }

  async upsertIsolationPolicy(input: SpaceIsolationPolicyRecord): Promise<void> {
    if (input.publicOpen && !input.upstreamIsolationVerified) {
      throw new SpaceDomainError(400, "ISOLATION_NOT_VERIFIED", "未通过上游隔离核验禁止设置 public_open=true");
    }
    this.state.isolationPolicies.set(`${input.enterpriseId}::${input.providerResourceId}`, { ...input });
  }

  async getEntitlementsSnapshot(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }) {
    return this.runSerialized(() => getEntitlementsSnapshotInMemory(this.state, input));
  }

  async claimMonthlyEntitlements(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    idempotencyKey: string;
    expectedPeriodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }) {
    return this.runSerialized(() => claimMonthlyEntitlementsInMemory(this.state, input));
  }

  async getPersonalUsage(input: {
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
  }): Promise<SpaceUsageQueryResult> {
    return this.runSerialized(() => getPersonalUsageInMemory(this.state, input));
  }

  async reserveAttempt(input: SpaceReserveInput): Promise<SpaceReserveResult> {
    return this.runSerialized(() => reserveAttemptInMemory(this.state, input));
  }

  async markAttemptNotDispatched(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void> {
    return this.runSerialized(() => {
      const now = input.now ?? new Date();
      const attempt = this.state.attemptsById.get(input.attemptId);
      if (!attempt || attempt.reservationDisposition !== "held") return;
      const period = this.state.periodsById.get(attempt.periodId)!;
      period.activeReservedTokens =
        period.activeReservedTokens >= attempt.reservedTokens
          ? period.activeReservedTokens - attempt.reservedTokens
          : 0n;
      attempt.usageEvidenceStatus = "proven_not_dispatched";
      attempt.reservationDisposition = "released_unreached";
      attempt.actualRawTokens = 0n;
      attempt.settledAt = now;
      attempt.resolvedAt = now;
      period.snapshotWatermarkAt = now;
      recomputePeriodQualityInMemory(this.state, period);
      const errObj = (input.errorBody?.error ?? {}) as Record<string, unknown>;
      const errCode = typeof errObj.code === "string" ? errObj.code : `HTTP_${input.errorHttpStatus}`;
      syncNotDispatchedInMemoryCore(this.state, attempt, input.errorHttpStatus, errCode, now);
      updateIdempotencyByRequestId(this.state, attempt.requestId, "FAILED", input.errorHttpStatus, input.errorBody, now);
    });
  }

  async settleAttemptActual(input: Parameters<SpaceStore["settleAttemptActual"]>[0]) {
    return this.runSerialized(() => settleAttemptActualInMemory(this.state, input));
  }

  async markAttemptUnknown(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void> {
    return this.runSerialized(() => {
      const now = input.now ?? new Date();
      const attempt = this.state.attemptsById.get(input.attemptId);
      if (!attempt) return;
      const period = this.state.periodsById.get(attempt.periodId)!;
      period.periodQuality = "UNKNOWN";
      period.snapshotWatermarkAt = now;
      const errObj = (input.errorBody?.error ?? {}) as Record<string, unknown>;
      const errCode = typeof errObj.code === "string" ? errObj.code : `HTTP_${input.errorHttpStatus}`;
      syncUnknownInMemoryCore(this.state, attempt, input.errorHttpStatus, errCode, now);
      updateIdempotencyByRequestId(this.state, attempt.requestId, "UNKNOWN", input.errorHttpStatus, input.errorBody, now);
    });
  }

  async runUnknownInvestigationTick(now = new Date()) {
    return this.runSerialized(() => runUnknownInvestigationTickInMemory(this.state, now));
  }

  async resolveUnknownAttempt(input: Parameters<SpaceStore["resolveUnknownAttempt"]>[0]): Promise<SpaceUsageAttemptRecord> {
    return this.runSerialized(() => resolveUnknownAttemptInMemory(this.state, input));
  }

  async runUnknownExpiryJob(input: { estimatedWriteoffEnabled: boolean; now?: Date }) {
    return this.runSerialized(() => {
      const now = input.now ?? new Date();
      const expiredIds: string[] = [];
      for (const attempt of this.state.attemptsById.values()) {
        if (
          attempt.reservationDisposition === "held" &&
          now.getTime() >= attempt.manualResolutionDeadlineAt.getTime()
        ) {
          resolveUnknownAttemptInMemory(this.state, {
            attemptId: attempt.id,
            disposition: input.estimatedWriteoffEnabled ? "written_off_estimated" : "written_off_operator_absorbed",
            actor: "system:unknown-expiry-job",
            reason: "manual_resolution_deadline_exceeded_72h",
            evidenceRef: `expiry:${attempt.id}`,
            estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
            now,
          });
          expiredIds.push(attempt.id);
        }
      }
      return { expiredCount: expiredIds.length, attemptIds: expiredIds };
    });
  }

  async openCircuitBreaker(input: Parameters<SpaceStore["openCircuitBreaker"]>[0]): Promise<SpaceBreakerRecord> {
    return this.runSerialized(() => openBreakerInMemory(this.state, input));
  }

  async resolveCircuitBreaker(input: Parameters<SpaceStore["resolveCircuitBreaker"]>[0]): Promise<SpaceBreakerRecord> {
    return this.runSerialized(() => resolveBreakerInMemory(this.state, input));
  }

  async getAdminPrincipalEntitlements(input: {
    enterpriseId: string;
    principalId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  }) {
    return this.runSerialized(() => {
      const now = input.now ?? new Date();
      const currentMonth = resolveSpaceMonth(now).periodMonth;
      const targetMonth = input.periodMonth ?? currentMonth;
      const principal = this.state.principalsById.get(input.principalId);
      if (!principal || principal.enterpriseId !== input.enterpriseId) return null;
      const hasGlobalBreaker = hasOpenScopeBreakerInMemory(
        this.state,
        input.enterpriseId,
        "PERSONAL_GLOBAL_POOL_BREAKER",
      );
      const periods = buildBrandsForPrincipalInMemory(this.state, {
        enterpriseId: input.enterpriseId,
        principal,
        targetMonth,
        currentMonth,
        poolHealthy: input.poolBudgetReady && !hasGlobalBreaker,
        estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
        now,
      });
      const breakers = [...this.state.breakersById.values()].filter(
        (b) =>
          b.enterpriseId === input.enterpriseId &&
          (b.principalId === principal.id || b.principalId === null),
      );
      return {
        principal: {
          id: principal.id,
          name: principal.name,
          type: principal.type,
          status: principal.status,
          archived_at: principal.archivedAt ? principal.archivedAt.toISOString() : null,
          issuer: principal.issuer,
          account_id: principal.accountId,
          display_label: principal.displayLabel,
        },
        current_period_month: currentMonth,
        periods,
        breakers,
      };
    });
  }
}
