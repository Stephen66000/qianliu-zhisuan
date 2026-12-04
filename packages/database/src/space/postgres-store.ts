import { sql, type Kysely } from "kysely";
import type { SpaceLedgerBrandId } from "@qianliu/domain";
import type { Database } from "../kysely.js";
import {
  listUsageHistoryPg,
  mapBreakerRow,
  reserveAttemptPg,
  resolveCircuitBreakerPg,
  resolveUnknownAttemptPg,
  runUnknownInvestigationTickPg,
  settleAttemptActualPg,
} from "./postgres-accounting.js";
import {
  getAdminPrincipalEntitlementsUnifiedPg,
  isSpaceUnifiedPrincipalMode,
  type SpaceDefaultAccessCompensator,
} from "./postgres-unified-entitlements.js";
import { bridgeSpaceUnknownToCorePipelinePg } from "./postgres-core-ledger-bridge.js";
import {
  assertIsolationVerified,
  ensurePersonalPrincipalPg,
  findPrincipalByAccountPg,
  getAdminPrincipalEntitlementsPg,
  getPersonalUsagePg,
  markAttemptNotDispatchedPg,
} from "./postgres-admin.js";
import {
  claimMonthlyEntitlementsPg,
  getEntitlementsSnapshotPg,
} from "./postgres-entitlements.js";
import type {
  SpaceBreakerRecord,
  SpaceIsolationPolicyRecord,
  SpacePrincipalRecord,
  SpaceReserveInput,
  SpaceReserveResult,
  SpaceStore,
  SpaceStoreOpenClaimConfig,
  SpaceUsageQueryResult,
} from "./types.js";

export interface PostgresSpaceStoreOptions {
  unifiedPrincipalMode?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class PostgresSpaceStore implements SpaceStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly options?: PostgresSpaceStoreOptions,
  ) {}

  private resolveUnifiedMode(override?: boolean): boolean {
    return isSpaceUnifiedPrincipalMode(
      override ?? this.options?.unifiedPrincipalMode,
      this.options?.env,
    );
  }

  ensurePersonalPrincipal(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    displayLabel: string;
    accountStatus: "active" | "disabled";
    now?: Date;
  }) {
    return ensurePersonalPrincipalPg(this.db, input);
  }

  findPrincipalByAccount(issuer: string, accountId: string): Promise<SpacePrincipalRecord | null> {
    return findPrincipalByAccountPg(this.db, issuer, accountId);
  }

  async upsertAuthInvalidationBarrier(input: {
    issuer: string;
    targetType: "ACCOUNT" | "DEVICE_SESSION" | "GLOBAL_TERMS";
    targetId: string;
    reason: string;
    invalidatedAfter: Date;
  }): Promise<void> {
    await sql`
      INSERT INTO space_auth_invalidation_barrier (issuer, target_type, target_id, reason, invalidated_after)
      VALUES (${input.issuer}, ${input.targetType}, ${input.targetId}, ${input.reason}, ${input.invalidatedAfter})
      ON CONFLICT (issuer, target_type, target_id)
      DO UPDATE SET
        reason = EXCLUDED.reason,
        invalidated_after = GREATEST(space_auth_invalidation_barrier.invalidated_after, EXCLUDED.invalidated_after)
    `.execute(this.db);
  }

  async getAuthInvalidationBarriers(input: { issuer: string; accountId?: string; deviceSessionId?: string }) {
    const rows = await this.db
      .selectFrom("space_auth_invalidation_barrier")
      .select(["target_type", "target_id", "invalidated_after"])
      .where("issuer", "=", input.issuer)
      .execute();
    const account = input.accountId
      ? rows.find((r) => r.target_type === "ACCOUNT" && r.target_id === input.accountId)?.invalidated_after ?? null
      : null;
    const device = input.deviceSessionId
      ? rows.find((r) => r.target_type === "DEVICE_SESSION" && r.target_id === input.deviceSessionId)?.invalidated_after ?? null
      : null;
    const global =
      rows.find((r) => r.target_type === "GLOBAL_TERMS" && r.target_id === "*")?.invalidated_after ?? null;
    return {
      accountInvalidatedAfter: account,
      deviceInvalidatedAfter: device,
      globalTermsInvalidatedAfter: global,
    };
  }

  async setRolloutAllowlist(input: { issuer: string; accountId: string; enabled: boolean; note?: string }): Promise<void> {
    await sql`
      INSERT INTO space_rollout_allowlist (issuer, account_id, enabled, note)
      VALUES (${input.issuer}, ${input.accountId}, ${input.enabled}, ${input.note ?? null})
      ON CONFLICT (issuer, account_id)
      DO UPDATE SET enabled = EXCLUDED.enabled, note = EXCLUDED.note, updated_at = now()
    `.execute(this.db);
  }

  async upsertIsolationPolicy(input: SpaceIsolationPolicyRecord): Promise<void> {
    assertIsolationVerified(input);
    await sql`
      INSERT INTO space_provider_isolation_policy (
        enterprise_id, provider_resource_id, brand_id, isolation_tier, shared_boundary_evidence,
        enterprise_reserved_balance_floor, enterprise_reserved_plan_quota,
        enterprise_reserved_concurrency, enterprise_reserved_rpm,
        upstream_isolation_verified, public_open
      )
      VALUES (
        ${input.enterpriseId}::uuid, ${input.providerResourceId}::uuid, ${input.brandId},
        ${input.isolationTier}, ${input.sharedBoundaryEvidence},
        ${input.enterpriseReservedBalanceFloor}, ${input.enterpriseReservedPlanQuota},
        ${input.enterpriseReservedConcurrency}, ${input.enterpriseReservedRpm},
        ${input.upstreamIsolationVerified}, ${input.publicOpen}
      )
      ON CONFLICT (enterprise_id, provider_resource_id)
      DO UPDATE SET
        isolation_tier = EXCLUDED.isolation_tier,
        shared_boundary_evidence = EXCLUDED.shared_boundary_evidence,
        enterprise_reserved_balance_floor = EXCLUDED.enterprise_reserved_balance_floor,
        enterprise_reserved_plan_quota = EXCLUDED.enterprise_reserved_plan_quota,
        enterprise_reserved_concurrency = EXCLUDED.enterprise_reserved_concurrency,
        enterprise_reserved_rpm = EXCLUDED.enterprise_reserved_rpm,
        upstream_isolation_verified = EXCLUDED.upstream_isolation_verified,
        public_open = EXCLUDED.public_open,
        updated_at = now()
    `.execute(this.db);
  }

  getEntitlementsSnapshot(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    unifiedPrincipalMode?: boolean;
    now?: Date;
  }) {
    return getEntitlementsSnapshotPg(this.db, {
      ...input,
      unifiedPrincipalMode: this.resolveUnifiedMode(input.unifiedPrincipalMode),
    });
  }

  claimMonthlyEntitlements(input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    idempotencyKey: string;
    expectedPeriodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    unifiedPrincipalMode?: boolean;
    compensateAccess?: SpaceDefaultAccessCompensator;
    now?: Date;
  }) {
    return claimMonthlyEntitlementsPg(this.db, {
      ...input,
      unifiedPrincipalMode: this.resolveUnifiedMode(input.unifiedPrincipalMode),
    });
  }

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
    unifiedPrincipalMode?: boolean;
    now?: Date;
  }): Promise<SpaceUsageQueryResult> {
    if (this.resolveUnifiedMode(input.unifiedPrincipalMode)) {
      return listUsageHistoryPg(this.db, input);
    }
    return getPersonalUsagePg(this.db, input);
  }

  reserveAttempt(input: SpaceReserveInput): Promise<SpaceReserveResult> {
    return reserveAttemptPg(this.db, input);
  }

  markAttemptNotDispatched(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void> {
    return markAttemptNotDispatchedPg(this.db, input);
  }

  settleAttemptActual(input: Parameters<SpaceStore["settleAttemptActual"]>[0]) {
    return settleAttemptActualPg(this.db, input);
  }

  async markAttemptUnknown(input: {
    attemptId: string;
    errorHttpStatus: number;
    errorBody: Record<string, unknown>;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    await this.db.transaction().execute(async (trx) => {
      const attempt = await trx
        .selectFrom("space_usage_attempt")
        .selectAll()
        .where("id", "=", input.attemptId)
        .forUpdate()
        .executeTakeFirst();
      if (!attempt) return;
      await trx
        .updateTable("space_entitlement_period")
        .set({ period_quality: "UNKNOWN", snapshot_watermark_at: now, updated_at: now })
        .where("id", "=", attempt.period_id)
        .execute();
      if (attempt.provider_resource_id) {
        const errorObj = (input.errorBody?.error ?? {}) as Record<string, unknown>;
        const errorCode =
          typeof errorObj.code === "string" ? errorObj.code : `HTTP_${input.errorHttpStatus}`;
        const multiplier =
          attempt.billing_rule_snapshot &&
          typeof attempt.billing_rule_snapshot.multiplier === "string"
            ? attempt.billing_rule_snapshot.multiplier
            : null;
        await bridgeSpaceUnknownToCorePipelinePg(trx, {
          enterpriseId: attempt.enterprise_id,
          requestId: attempt.request_id,
          attemptId: attempt.upstream_attempt_id ?? attempt.id,
          principalId: attempt.principal_id,
          providerResourceId: attempt.provider_resource_id,
          resourceMode: attempt.resource_mode,
          errorHttpStatus: input.errorHttpStatus,
          errorCode,
          billingRuleId: attempt.billing_rule_id ?? null,
          ruleVersion: attempt.billing_rule_version ?? null,
          multiplier,
          billingRuleSnapshot: attempt.billing_rule_snapshot ?? null,
          accountingAt: attempt.created_at,
          reconciledAt: now,
          now,
        });
      }
      await trx
        .updateTable("space_gateway_idempotency")
        .set({
          status: "UNKNOWN",
          http_status: input.errorHttpStatus,
          response_snapshot: input.errorBody,
          updated_at: now,
        })
        .where("request_id", "=", attempt.request_id)
        .execute();
    });
  }

  runUnknownInvestigationTick(now = new Date()) {
    return runUnknownInvestigationTickPg(this.db, now);
  }

  resolveUnknownAttempt(input: Parameters<SpaceStore["resolveUnknownAttempt"]>[0]) {
    return resolveUnknownAttemptPg(this.db, input);
  }

  async runUnknownExpiryJob(input: { estimatedWriteoffEnabled: boolean; now?: Date }) {
    const now = input.now ?? new Date();
    const due = await this.db
      .selectFrom("space_usage_attempt")
      .select("id")
      .where("reservation_disposition", "=", "held")
      .where("manual_resolution_deadline_at", "<=", now)
      .execute();
    for (const row of due) {
      await this.resolveUnknownAttempt({
        attemptId: row.id,
        disposition: input.estimatedWriteoffEnabled ? "written_off_estimated" : "written_off_operator_absorbed",
        actor: "system:unknown-expiry-job",
        reason: "manual_resolution_deadline_exceeded_72h",
        evidenceRef: `expiry:${row.id}`,
        estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
        now,
      });
    }
    return { expiredCount: due.length, attemptIds: due.map((r) => r.id) };
  }

  async openCircuitBreaker(input: Parameters<SpaceStore["openCircuitBreaker"]>[0]): Promise<SpaceBreakerRecord> {
    const row = await this.db
      .insertInto("space_circuit_breaker")
      .values({
        enterprise_id: input.enterpriseId,
        scope: input.scope,
        principal_id: input.principalId ?? null,
        brand_id: input.brandId ?? null,
        provider_resource_id: input.providerResourceId ?? null,
        period_month: input.periodMonth ?? null,
        status: "OPEN",
        reason: input.reason,
        evidence_json: input.evidenceJson ?? null,
        opened_by: input.openedBy,
        opened_at: input.now ?? new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return mapBreakerRow(row);
  }

  resolveCircuitBreaker(input: Parameters<SpaceStore["resolveCircuitBreaker"]>[0]): Promise<SpaceBreakerRecord> {
    return resolveCircuitBreakerPg(this.db, input);
  }

  getAdminPrincipalEntitlements(input: {
    enterpriseId: string;
    principalId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    unifiedPrincipalMode?: boolean;
    now?: Date;
  }) {
    if (this.resolveUnifiedMode(input.unifiedPrincipalMode)) {
      return getAdminPrincipalEntitlementsUnifiedPg(this.db, input);
    }
    return getAdminPrincipalEntitlementsPg(this.db, input);
  }
}
