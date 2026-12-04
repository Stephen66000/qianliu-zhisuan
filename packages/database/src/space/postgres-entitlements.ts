import { sql, type Kysely } from "kysely";
import {
  SPACE_DEFAULT_MONTHLY_GRANT,
  SpaceDomainError,
  canonicalJsonHash,
  resolveSpaceMonth,
} from "@qianliu/domain";
import type { Database } from "../kysely.js";
import {
  SPACE_CAMPAIGN_ID,
  SPACE_IDEMPOTENCY_REGEX,
  buildPendingSyncSnapshots,
  computeServiceStatus,
} from "./snapshot-builder.js";
import { loadSnapshotsForPrincipalPg } from "./postgres-accounting-mappers.js";
import { ensurePersonalDefaultAccessPg, findPrincipalByAccountPg } from "./postgres-admin.js";
import {
  claimMonthlyEntitlementsUnifiedPg,
  getEntitlementsSnapshotUnifiedPg,
  isSpaceUnifiedPrincipalMode,
  type SpaceDefaultAccessCompensator,
} from "./postgres-unified-entitlements.js";
import type { SpaceStoreBrandSnapshot, SpaceStoreOpenClaimConfig } from "./types.js";

export async function getEntitlementsSnapshotPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    unifiedPrincipalMode?: boolean;
    now?: Date;
  },
) {
  if (isSpaceUnifiedPrincipalMode(input.unifiedPrincipalMode)) {
    return getEntitlementsSnapshotUnifiedPg(db, input);
  }
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const principal = await findPrincipalByAccountPg(db, input.issuer, input.accountId);
  const [allowRow, capRow, globalBreaker] = await Promise.all([
    db
      .selectFrom("space_rollout_allowlist")
      .select("enabled")
      .where("issuer", "=", input.issuer)
      .where("account_id", "=", input.accountId)
      .executeTakeFirst(),
    db
      .selectFrom("space_campaign_period_cap")
      .select(["cap_accounts", "claimed_accounts"])
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", currentMonth)
      .executeTakeFirst(),
    db
      .selectFrom("space_circuit_breaker")
      .select("id")
      .where("enterprise_id", "=", input.enterpriseId)
      .where("scope", "=", "PERSONAL_GLOBAL_POOL_BREAKER")
      .where("status", "=", "OPEN")
      .executeTakeFirst(),
  ]);
  const capReached =
    capRow !== undefined && capRow.claimed_accounts >= (input.openConfig.capAccounts ?? capRow.cap_accounts);
  const serviceStatus = computeServiceStatus({
    principal,
    openConfig: input.openConfig,
    poolBudgetReady: input.poolBudgetReady,
    inRollout: allowRow?.enabled === true,
    capReached,
    hasGlobalPoolBreaker: Boolean(globalBreaker),
  });
  if (!principal) {
    return {
      account_sync_status: "pending" as const,
      service_status: serviceStatus,
      period_month: targetMonth,
      has_prior_claims: false,
      is_first_claim: true,
      brands: buildPendingSyncSnapshots(targetMonth, now),
      snapshot_watermark_at: now.toISOString(),
    };
  }
  const prior = await db
    .selectFrom("space_entitlement_period")
    .select("id")
    .where("principal_id", "=", principal.id)
    .limit(1)
    .executeTakeFirst();
  const brands = await loadSnapshotsForPrincipalPg(db, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady && !globalBreaker,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    now,
  });
  return {
    account_sync_status: "ready" as const,
    service_status: serviceStatus,
    period_month: targetMonth,
    has_prior_claims: Boolean(prior),
    is_first_claim: !prior,
    brands,
    snapshot_watermark_at: now.toISOString(),
  };
}

export async function claimMonthlyEntitlementsPg(
  db: Kysely<Database>,
  input: {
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
  },
) {
  if (isSpaceUnifiedPrincipalMode(input.unifiedPrincipalMode)) {
    return claimMonthlyEntitlementsUnifiedPg(db, {
      ...input,
      compensateAccess: input.compensateAccess ?? ensurePersonalDefaultAccessPg,
    });
  }
  const now = input.now ?? new Date();
  if (!SPACE_IDEMPOTENCY_REGEX.test(input.idempotencyKey)) {
    throw new SpaceDomainError(400, "IDEMPOTENCY_KEY_MISSING", "缺少或格式非法的 idempotency_key");
  }
  const requestHash = canonicalJsonHash({
    issuer: input.issuer,
    account_id: input.accountId,
    expected_period_month: input.expectedPeriodMonth ?? null,
  });

  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-claim:${input.issuer}:${input.accountId}`}, 0))`.execute(trx);
    const principal = await trx
      .selectFrom("space_principal_binding as b")
      .innerJoin("principal as p", (join) =>
        join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
      )
      .select([
        "p.id",
        "p.enterprise_id",
        "p.type",
        "p.name",
        "p.status",
        "p.archived_at",
        "b.issuer",
        "b.account_id",
        "b.display_label",
        "b.account_status",
        "p.created_at",
        "p.updated_at",
      ])
      .where("b.issuer", "=", input.issuer)
      .where("b.account_id", "=", input.accountId)
      .forUpdate()
      .executeTakeFirst();
    if (!principal) {
      throw new SpaceDomainError(409, "PRINCIPAL_SYNC_PENDING", "个人主体尚未完成同步准备");
    }

    const existingIdem = await trx
      .selectFrom("space_entitlement_claim_idempotency")
      .selectAll()
      .where("principal_id", "=", principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("idempotency_key", "=", input.idempotencyKey)
      .executeTakeFirst();
    if (existingIdem) {
      if (existingIdem.request_hash !== requestHash) {
        throw new SpaceDomainError(409, "IDEMPOTENCY_CONFLICT", "同一 idempotency_key 不允许提交不同载荷");
      }
      const snap = existingIdem.response_snapshot as {
        service_status: "open";
        brands: SpaceStoreBrandSnapshot[];
        snapshot_watermark_at: string;
      };
      return {
        httpStatus: 200 as const,
        body: {
          replayed: true,
          service_status: snap.service_status,
          period_month: existingIdem.accepted_period_month,
          brands: snap.brands,
          snapshot_watermark_at: snap.snapshot_watermark_at,
        },
      };
    }

    if (principal.account_status === "disabled") {
      throw new SpaceDomainError(403, "ACCOUNT_DISABLED", "Space 账号已停用，禁止领取月度权益");
    }
    if (principal.status === "DISABLED" || principal.archived_at !== null) {
      throw new SpaceDomainError(403, "PRINCIPAL_DISABLED", "个人主体已停用或归档，禁止领取月度权益");
    }
    if (!input.openConfig.spaceConsumptionEnabled) {
      throw new SpaceDomainError(503, "PERSONAL_SERVICE_DISABLED", "个人权益消费服务已暂停");
    }
    if (!input.openConfig.spaceEntitlementOpen || !input.openConfig.capAccounts || input.openConfig.capAccounts <= 0) {
      throw new SpaceDomainError(403, "ENTITLEMENT_NOT_OPEN", "月度权益领取尚未开放");
    }
    if (input.openConfig.grayscaleMode === "allowlist") {
      const allow = await trx
        .selectFrom("space_rollout_allowlist")
        .select("enabled")
        .where("issuer", "=", input.issuer)
        .where("account_id", "=", input.accountId)
        .executeTakeFirst();
      if (allow?.enabled !== true) {
        throw new SpaceDomainError(403, "ENTITLEMENT_NOT_IN_ROLLOUT", "当前账号未在灰度开放名单内");
      }
    }

    const month = resolveSpaceMonth(now);
    if (input.expectedPeriodMonth && input.expectedPeriodMonth !== month.periodMonth) {
      throw new SpaceDomainError(409, "ENTITLEMENT_PERIOD_MISMATCH", "当前月度权益周期已切换", {
        details: { expected_period_month: input.expectedPeriodMonth, current_period_month: month.periodMonth },
      });
    }

    const alreadyClaimed = await trx
      .selectFrom("space_entitlement_period")
      .select("id")
      .where("principal_id", "=", principal.id)
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", month.periodMonth)
      .executeTakeFirst();
    if (alreadyClaimed) {
      throw new SpaceDomainError(409, "ENTITLEMENT_ALREADY_CLAIMED", "本月个人权益已领取，不可重复领取", {
        details: { period_month: month.periodMonth },
      });
    }

    await sql`
      INSERT INTO space_campaign_period_cap (campaign_id, period_month, cap_accounts, claimed_accounts)
      VALUES (${SPACE_CAMPAIGN_ID}, ${month.periodMonth}, ${input.openConfig.capAccounts}, 0)
      ON CONFLICT (campaign_id, period_month) DO NOTHING
    `.execute(trx);
    const cap = await trx
      .selectFrom("space_campaign_period_cap")
      .selectAll()
      .where("campaign_id", "=", SPACE_CAMPAIGN_ID)
      .where("period_month", "=", month.periodMonth)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (cap.claimed_accounts >= input.openConfig.capAccounts) {
      throw new SpaceDomainError(409, "ENTITLEMENT_OPEN_CAP_REACHED", "本月个人权益开放名额暂满", {
        details: { period_month: month.periodMonth, cap_accounts: input.openConfig.capAccounts },
      });
    }
    await trx
      .updateTable("space_campaign_period_cap")
      .set({ cap_accounts: input.openConfig.capAccounts, claimed_accounts: cap.claimed_accounts + 1, updated_at: now })
      .where("id", "=", cap.id)
      .execute();

    for (const brandId of ["deepseek", "zhipu"] as const) {
      await trx
        .insertInto("space_entitlement_period")
        .values({
          enterprise_id: principal.enterprise_id,
          principal_id: principal.id,
          issuer: principal.issuer,
          account_id: principal.account_id,
          campaign_id: SPACE_CAMPAIGN_ID,
          brand_id: brandId,
          period_month: month.periodMonth,
          period_start: month.periodStart,
          period_end: month.periodEnd,
          timezone: "Asia/Shanghai",
          quota_basis: "RAW_TOKEN",
          policy_version: input.openConfig.policyVersion,
          granted_tokens: SPACE_DEFAULT_MONTHLY_GRANT,
          claimed_at: now,
          snapshot_watermark_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }

    const snapshots = await loadSnapshotsForPrincipalPg(trx, {
      enterpriseId: principal.enterprise_id,
      principal: {
        id: principal.id,
        enterpriseId: principal.enterprise_id,
        type: principal.type,
        name: principal.name,
        status: principal.status,
        archivedAt: principal.archived_at,
        issuer: principal.issuer,
        accountId: principal.account_id,
        displayLabel: principal.display_label,
        accountStatus: principal.account_status,
        createdAt: principal.created_at,
        updatedAt: principal.updated_at,
      },
      targetMonth: month.periodMonth,
      currentMonth: month.periodMonth,
      poolHealthy: input.poolBudgetReady,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
      now,
    });

    const snapshotBody = {
      service_status: "open" as const,
      period_month: month.periodMonth,
      brands: snapshots,
      snapshot_watermark_at: now.toISOString(),
    };
    await trx
      .insertInto("space_entitlement_claim_idempotency")
      .values({
        enterprise_id: principal.enterprise_id,
        principal_id: principal.id,
        campaign_id: SPACE_CAMPAIGN_ID,
        idempotency_key: input.idempotencyKey,
        request_hash: requestHash,
        accepted_period_month: month.periodMonth,
        response_snapshot: snapshotBody as unknown as Record<string, unknown>,
        created_at: now,
      })
      .execute();

    return { httpStatus: 201 as const, body: { replayed: false, ...snapshotBody } };
  });
}
