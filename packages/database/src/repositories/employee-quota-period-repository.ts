import type { Kysely } from "kysely";
import { employeeQuotaMonth, employeeQuotaBalance } from "@qianliu/domain";
import type { Database } from "../kysely.js";
import type { EmployeeQuotaPeriod } from "../employee-quota-types.js";
import { isIndividualQuotaPrincipalType } from "./space-managed-key.js";
import { resolveSpaceBrandFromProvider } from "../space/postgres-unified-guard.js";
export type QuotaDb = Kysely<Database>;
export interface EmployeeQuotaScope {
  enterpriseId: string;
  principalId: string;
  provider: string;
  now?: Date;
}
export async function currentScope(db: QuotaDb, input: EmployeeQuotaScope) {
  const now = input.now ?? new Date();
  const enterprise = await db
    .selectFrom("enterprise")
    .select(["timezone", "employee_quota_monthly_from"])
    .where("id", "=", input.enterpriseId)
    .executeTakeFirstOrThrow();
  const principal = await db
    .selectFrom("principal")
    .select(["type", "status", "archived_at"])
    .where("enterprise_id", "=", input.enterpriseId)
    .where("id", "=", input.principalId)
    .executeTakeFirst();
  if (!principal || !isIndividualQuotaPrincipalType(principal.type)) return null;
  const isPersonal = principal.type === "PERSONAL";
  if (
    !isPersonal &&
    (!enterprise.employee_quota_monthly_from ||
      enterprise.employee_quota_monthly_from > now)
  )
    return null;
  const established = await db
    .selectFrom("principal_quota_period")
    .select(["timezone", "period_start", "period_end"])
    .where("enterprise_id", "=", input.enterpriseId)
    .orderBy("period_start", "desc")
    .limit(1)
    .executeTakeFirst();
  const timezone =
    established &&
    now >= established.period_start &&
    now < established.period_end
      ? established.timezone
      : enterprise.timezone;
  const month = employeeQuotaMonth(now, timezone);
  // Validate the first activation once. Existing periods retain the original timezone proof.
  // PERSONAL 主体不依赖企业员工月度配额启用日，始终使用自然月周期。
  if (!established && !isPersonal) {
    const activation = employeeQuotaMonth(
      enterprise.employee_quota_monthly_from!,
      timezone,
    );
    if (+activation.periodStart !== +enterprise.employee_quota_monthly_from!)
      throw new Error("quota_activation_not_month_start");
  }
  return { now, month, principal };
}
export async function activePool(
  db: QuotaDb,
  input: EmployeeQuotaScope,
  now: Date,
) {
  const grants = await db
    .selectFrom("principal_grant")
    .selectAll()
    .where("enterprise_id", "=", input.enterpriseId)
    .where("principal_id", "=", input.principalId)
    .where("provider", "=", input.provider)
    .where("pool_model_alias", "=", "*")
    .where("status", "=", "ACTIVE")
    .where("valid_from", "<=", now)
    .where((eb) =>
      eb.or([eb("valid_until", "is", null), eb("valid_until", ">", now)]),
    )
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  if (grants.length > 1) throw new Error("quota_ambiguous_active_pool");
  return grants[0];
}

/**
 * F3：当 `PERSONAL` 主体在同月同品牌存在旧 `space_entitlement_period` 消耗时，
 * 调用方须在事务内持有 period 行锁。按旧净消耗的有符号差值同步导入贡献，
 * 包括晚到证据冲正后的返还，不改变原生消费；同时返回仍有效的旧在途预占。
 */
export async function syncLegacySpaceEntitlementsForPeriod(
  db: QuotaDb,
  input: {
    enterpriseId: string;
    principalId: string;
    provider: string;
    period: EmployeeQuotaPeriod;
    now: Date;
  },
): Promise<{ period: EmployeeQuotaPeriod; legacyActiveReservedTokens: bigint }> {
  const brandId = resolveSpaceBrandFromProvider(input.provider);
  if (!brandId) {
    return { period: input.period, legacyActiveReservedTokens: 0n };
  }
  const legacyRow = await db
    .selectFrom("space_entitlement_period")
    .select([
      "actual_deducted_tokens",
      "estimated_writeoff_deducted_tokens",
      "adjustments_tokens",
      "active_reserved_tokens",
    ])
    .where("enterprise_id", "=", input.enterpriseId)
    .where("principal_id", "=", input.principalId)
    .where("brand_id", "=", brandId)
    .where("period_month", "=", input.period.period_key)
    .executeTakeFirst();
  if (!legacyRow) {
    return { period: input.period, legacyActiveReservedTokens: 0n };
  }

  const rawLegacyConsumed =
    BigInt(legacyRow.actual_deducted_tokens) +
    BigInt(legacyRow.estimated_writeoff_deducted_tokens) -
    BigInt(legacyRow.adjustments_tokens);
  const legacyConsumed = rawLegacyConsumed > 0n ? rawLegacyConsumed : 0n;
  const legacyActiveReservedTokens =
    BigInt(legacyRow.active_reserved_tokens) > 0n
      ? BigInt(legacyRow.active_reserved_tokens)
      : 0n;
  const alreadyImported = BigInt(input.period.legacy_imported_tokens ?? 0n);

  if (legacyConsumed !== alreadyImported) {
    const delta = legacyConsumed - alreadyImported;
    const updated = await db
      .updateTable("principal_quota_period")
      .set({
        used_value: BigInt(input.period.used_value) + delta,
        legacy_imported_tokens: legacyConsumed,
        updated_at: input.now,
      })
      .where("id", "=", input.period.id)
      .where("enterprise_id", "=", input.enterpriseId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { period: updated, legacyActiveReservedTokens };
  }

  return { period: input.period, legacyActiveReservedTokens };
}

/** Current month only. Historical reads never initialize from today's authorization. */
export async function ensureCurrentQuotaPeriod(
  db: QuotaDb,
  input: EmployeeQuotaScope,
): Promise<EmployeeQuotaPeriod | null> {
  const scope = await currentScope(db, input);
  if (
    !scope ||
    scope.principal.status !== "ACTIVE" ||
    scope.principal.archived_at
  )
    return null;
  const grant = await activePool(db, input, scope.now);
  if (!grant) return null;
  const isPersonal = scope.principal.type === "PERSONAL";
  const effectiveBasis = isPersonal ? ("RAW_TOKEN" as const) : grant.quota_basis;
  if (!effectiveBasis) throw new Error("quota_basis_not_configured");
  const frozen = await db
    .selectFrom("principal_quota_period")
    .selectAll()
    .where("enterprise_id", "=", input.enterpriseId)
    .where("principal_id", "=", input.principalId)
    .where("provider", "=", input.provider)
    .where("period_start", "<=", scope.now)
    .where("period_end", ">", scope.now)
    .forUpdate()
    .executeTakeFirst();
  if (frozen) {
    let resolvedPeriod = frozen;
    if (isPersonal && frozen.quota_basis !== "RAW_TOKEN") {
      resolvedPeriod = await db
        .updateTable("principal_quota_period")
        .set({ quota_basis: "RAW_TOKEN", updated_at: scope.now })
        .where("id", "=", frozen.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } else if (frozen.quota_basis !== effectiveBasis) {
      throw new Error("quota_basis_frozen_for_month");
    }
    if (isPersonal) {
      const synced = await syncLegacySpaceEntitlementsForPeriod(db, {
        enterpriseId: input.enterpriseId,
        principalId: input.principalId,
        provider: input.provider,
        period: resolvedPeriod,
        now: scope.now,
      });
      return synced.period;
    }
    return resolvedPeriod;
  }
  await db
    .insertInto("principal_quota_period")
    .values({
      enterprise_id: input.enterpriseId,
      principal_id: input.principalId,
      provider: input.provider,
      period_key: scope.month.periodKey,
      period_start: scope.month.periodStart,
      period_end: scope.month.periodEnd,
      timezone: scope.month.timezone,
      quota_basis: effectiveBasis,
      limit_value: BigInt(grant.quota_value),
      allow_overage: grant.allow_overage,
      open_grant_version: grant.version,
      limit_updated_at: scope.now,
      created_at: scope.now,
      updated_at: scope.now,
    })
    .onConflict((oc) =>
      oc
        .columns(["enterprise_id", "principal_id", "provider", "period_key"])
        .doNothing(),
    )
    .execute();
  const period = await db
    .selectFrom("principal_quota_period")
    .selectAll()
    .where("enterprise_id", "=", input.enterpriseId)
    .where("principal_id", "=", input.principalId)
    .where("provider", "=", input.provider)
    .where("period_key", "=", scope.month.periodKey)
    .forUpdate()
    .executeTakeFirstOrThrow();
  let resolvedPeriod = period;
  if (isPersonal && period.quota_basis !== "RAW_TOKEN") {
    resolvedPeriod = await db
      .updateTable("principal_quota_period")
      .set({ quota_basis: "RAW_TOKEN", updated_at: scope.now })
      .where("id", "=", period.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  } else if (period.quota_basis !== effectiveBasis) {
    throw new Error("quota_basis_frozen_for_month");
  }
  // Existing period boundaries/timezone are frozen and cannot be silently reinterpreted.
  if (scope.now < resolvedPeriod.period_start || scope.now >= resolvedPeriod.period_end)
    throw new Error("quota_period_timezone_conflict");
  if (isPersonal) {
    const synced = await syncLegacySpaceEntitlementsForPeriod(db, {
      enterpriseId: input.enterpriseId,
      principalId: input.principalId,
      provider: input.provider,
      period: resolvedPeriod,
      now: scope.now,
    });
    return synced.period;
  }
  return resolvedPeriod;
}

export interface PersonalQuotaAvailability {
  hasGrant: boolean;
  allowOverage: boolean;
  period: EmployeeQuotaPeriod | null;
  legacyActiveReservedTokens: bigint;
  availableTokens: bigint;
  periodEnd: Date | null;
}

/**
 * F2 + F3：在事务内锁住并同步 `PERSONAL` 当月周期（含旧 `space_entitlement_period` 已消耗与在途预占），
 * 返回可用于严格预算规划的实时剩余可用 Token 数。
 */
export async function getPersonalQuotaAvailabilityPg(
  db: QuotaDb,
  input: EmployeeQuotaScope,
): Promise<PersonalQuotaAvailability | null> {
  const run = async (trx: QuotaDb): Promise<PersonalQuotaAvailability | null> => {
    const scope = await currentScope(trx, input);
    if (
      !scope ||
      scope.principal.type !== "PERSONAL" ||
      scope.principal.status !== "ACTIVE" ||
      scope.principal.archived_at
    ) {
      return null;
    }
    const grant = await activePool(trx, input, scope.now);
    if (!grant) {
      return {
        hasGrant: false,
        allowOverage: false,
        period: null,
        legacyActiveReservedTokens: 0n,
        availableTokens: 0n,
        periodEnd: null,
      };
    }
    const period = await ensureCurrentQuotaPeriod(trx, input);
    if (!period) {
      return {
        hasGrant: false,
        allowOverage: false,
        period: null,
        legacyActiveReservedTokens: 0n,
        availableTokens: 0n,
        periodEnd: null,
      };
    }
    const synced = await syncLegacySpaceEntitlementsForPeriod(trx, {
      enterpriseId: input.enterpriseId,
      principalId: input.principalId,
      provider: input.provider,
      period,
      now: scope.now,
    });
    const remaining =
      BigInt(synced.period.limit_value) -
      BigInt(synced.period.used_value) -
      BigInt(synced.period.reserved_value) -
      synced.legacyActiveReservedTokens;
    return {
      hasGrant: true,
      allowOverage: grant.allow_overage,
      period: synced.period,
      legacyActiveReservedTokens: synced.legacyActiveReservedTokens,
      availableTokens: remaining > 0n ? remaining : 0n,
      periodEnd: synced.period.period_end,
    };
  };
  if ("isTransaction" in db && db.isTransaction) {
    return run(db);
  }
  return db.transaction().execute((trx) => run(trx));
}

export function employeeQuotaPeriodSnapshot(period: EmployeeQuotaPeriod) {
  const balance = employeeQuotaBalance(
    BigInt(period.limit_value),
    BigInt(period.used_value),
    BigInt(period.reserved_value),
  );
  return {
    periodId: period.id,
    periodKey: period.period_key,
    periodStart: period.period_start.toISOString(),
    periodEnd: period.period_end.toISOString(),
    timezone: period.timezone,
    quotaBasis: period.quota_basis,
    limit: String(period.limit_value),
    allowOverage: period.allow_overage,
    used: String(period.used_value),
    reserved: String(period.reserved_value),
    available: String(balance.available),
    overage: String(balance.overage),
    quality: period.quality,
  };
}

/** Caller updates grant template first, and records returned before/after in the same operation_log transaction. */
export async function adjustEmployeeQuotaPeriod(
  db: QuotaDb,
  input: EmployeeQuotaScope,
) {
  const scope = await currentScope(db, input);
  if (!scope) return null;
  // Match reserve's grant-before-period order; caller also holds grant writes in this transaction.
  await activePool(db, input, scope.now);
  const existing = await db
    .selectFrom("principal_quota_period")
    .selectAll()
    .where("enterprise_id", "=", input.enterpriseId)
    .where("principal_id", "=", input.principalId)
    .where("provider", "=", input.provider)
    .where("period_start", "<=", scope.now)
    .where("period_end", ">", scope.now)
    .forUpdate()
    .executeTakeFirst();
  const before = existing ? employeeQuotaPeriodSnapshot(existing) : null;
  const period = await ensureCurrentQuotaPeriod(db, input);
  // Disabled/revoked pools retain the previous month's facts and do not create new allocations.
  if (!period) return existing ? { before, after: before } : null;
  const grant = await activePool(db, input, scope.now);
  if (!grant) throw new Error("quota_grant_disappeared");
  const updated = await db
    .updateTable("principal_quota_period")
    .set({
      limit_value: BigInt(grant.quota_value),
      allow_overage: grant.allow_overage,
      limit_updated_at:
        BigInt(period.limit_value) === BigInt(grant.quota_value) &&
        period.allow_overage === grant.allow_overage
          ? period.limit_updated_at
          : scope.now,
      updated_at: scope.now,
    })
    .where("id", "=", period.id)
    .where("enterprise_id", "=", input.enterpriseId)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { before, after: employeeQuotaPeriodSnapshot(updated) };
}
