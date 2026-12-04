import { sql, type Kysely } from "kysely";
import { SpaceDomainError, resolveSpaceMonth, type SpaceLedgerBrandId } from "@qianliu/domain";
import type {
  Database,
  SpaceDefaultAccessBrandState,
  SpaceDefaultAccessInitStatus,
} from "../kysely.js";
import { buildPendingSyncSnapshots } from "./snapshot-builder.js";
import {
  loadSnapshotsForPrincipalPg,
  mapBreakerRow,
  recomputePeriodQualityPg,
  toBigInt,
} from "./postgres-accounting.js";
import { bridgeSpaceNotDispatchedToCorePipelinePg } from "./postgres-core-ledger-bridge.js";
import {
  applyDefaultSpaceAccessTemplate,
  ensureSpaceManagedPrincipalKey,
  type ApplyDefaultSpaceAccessResult,
} from "../repositories/space-managed-key.js";
import type {
  SpacePrincipalRecord,
  SpaceStoreOpenClaimConfig,
  SpaceUsageQueryResult,
} from "./types.js";

export async function findPrincipalByAccountPg(
  db: Kysely<Database>,
  issuer: string,
  accountId: string,
): Promise<SpacePrincipalRecord | null> {
  const row = await db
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
    .where("b.issuer", "=", issuer)
    .where("b.account_id", "=", accountId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    name: row.name,
    status: row.status,
    archivedAt: row.archived_at,
    issuer: row.issuer,
    accountId: row.account_id,
    displayLabel: row.display_label,
    accountStatus: row.account_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface EnsurePersonalDefaultAccessResult {
  status: SpaceDefaultAccessInitStatus;
  applied: boolean;
  reason?: string;
  error: string | null;
  brandStates?: Record<string, SpaceDefaultAccessBrandState>;
}

/**
 * R6 & F4：按品牌幂等补偿个人主体默认接入模板。
 * - `APPLIED` / `SKIPPED_ADMIN_CONFIGURED` 状态直接幂等返回；
 * - 若部分品牌已生效、部分仍未就绪，整体保持 `PENDING` 并逐品牌持久化 `default_access_brand_states`，后续恢复时仅补齐缺失品牌；
 * - 失败时记录 `default_access_init_error` 并保持 `PENDING`，绝不吞掉底层异常，且绝不覆盖管理员已有配置。
 */
export async function ensurePersonalDefaultAccessPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principalId: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): Promise<EnsurePersonalDefaultAccessResult> {
  const now = input.now ?? new Date();
  const binding = await db
    .selectFrom("space_principal_binding as b")
    .innerJoin("principal as p", (join) =>
      join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
    )
    .select([
      "b.account_status",
      "b.default_access_init_status",
      "b.default_access_init_error",
      "b.default_access_brand_states",
      "p.type",
      "p.status",
      "p.archived_at",
    ])
    .where("b.enterprise_id", "=", input.enterpriseId)
    .where("b.principal_id", "=", input.principalId)
    .executeTakeFirst();

  if (!binding) {
    return {
      status: "PENDING",
      applied: false,
      reason: "binding_not_found",
      error: "binding_not_found",
    };
  }
  const existingBrandStates =
    binding.default_access_brand_states &&
    typeof binding.default_access_brand_states === "object" &&
    !Array.isArray(binding.default_access_brand_states)
      ? binding.default_access_brand_states
      : {};
  if (binding.default_access_init_status !== "PENDING") {
    return {
      status: binding.default_access_init_status,
      applied: false,
      reason: "already_initialized",
      error: binding.default_access_init_error ?? null,
      brandStates: existingBrandStates,
    };
  }
  if (
    binding.type !== "PERSONAL" ||
    binding.account_status !== "active" ||
    binding.status !== "ACTIVE" ||
    binding.archived_at !== null
  ) {
    return {
      status: "PENDING",
      applied: false,
      reason: "principal_not_active",
      error: binding.default_access_init_error ?? null,
      brandStates: existingBrandStates,
    };
  }

  let outcome: ApplyDefaultSpaceAccessResult;
  try {
    outcome = await applyDefaultSpaceAccessTemplate(db, {
      enterpriseId: input.enterpriseId,
      principalId: input.principalId,
      env: input.env,
      now,
      existingBrandStates,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    await db
      .updateTable("space_principal_binding")
      .set({
        default_access_init_status: "PENDING",
        default_access_init_error: message,
        default_access_initialized_at: null,
        updated_at: now,
      })
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principalId)
      .where("default_access_init_status", "=", "PENDING")
      .execute();
    throw error;
  }

  const encodedBrandStates = JSON.stringify(outcome.brandStates) as unknown as Record<
    string,
    SpaceDefaultAccessBrandState
  >;

  if (outcome.status === "APPLIED" || outcome.status === "SKIPPED_ADMIN_CONFIGURED") {
    await db
      .updateTable("space_principal_binding")
      .set({
        default_access_init_status: outcome.status,
        default_access_init_error: null,
        default_access_initialized_at: now,
        default_access_brand_states: encodedBrandStates,
        updated_at: now,
      })
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principalId)
      .where("default_access_init_status", "=", "PENDING")
      .execute();
  } else {
    await db
      .updateTable("space_principal_binding")
      .set({
        default_access_init_status: "PENDING",
        default_access_init_error: outcome.error ?? outcome.reason ?? "init_pending",
        default_access_initialized_at: null,
        default_access_brand_states: encodedBrandStates,
        updated_at: now,
      })
      .where("enterprise_id", "=", input.enterpriseId)
      .where("principal_id", "=", input.principalId)
      .where("default_access_init_status", "=", "PENDING")
      .execute();
  }

  return outcome;
}

export async function ensurePersonalPrincipalPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    issuer: string;
    accountId: string;
    displayLabel: string;
    accountStatus: "active" | "disabled";
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const result = await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-ensure:${input.issuer}:${input.accountId}`}, 0))`.execute(trx);
    const existing = await trx
      .selectFrom("space_principal_binding as b")
      .innerJoin("principal as p", (join) =>
        join.onRef("p.id", "=", "b.principal_id").onRef("p.enterprise_id", "=", "b.enterprise_id"),
      )
      .select([
        "b.principal_id",
        "b.enterprise_id",
        "b.default_access_init_status",
        "b.default_access_init_error",
        "p.status",
        "p.archived_at",
      ])
      .where("b.issuer", "=", input.issuer)
      .where("b.account_id", "=", input.accountId)
      .executeTakeFirst();

    if (existing) {
      if (input.accountStatus === "disabled") {
        await trx
          .updateTable("space_principal_binding")
          .set({ account_status: "disabled", updated_at: now })
          .where("issuer", "=", input.issuer)
          .where("account_id", "=", input.accountId)
          .execute();
      } else if (existing.status === "ACTIVE" && existing.archived_at === null) {
        await ensureSpaceManagedPrincipalKey(trx, existing.enterprise_id, existing.principal_id);
      }
      return {
        principal_id: existing.principal_id,
        enterprise_id: existing.enterprise_id,
        status: existing.status,
        archived: existing.archived_at !== null,
        created: false,
        default_access_init_status: existing.default_access_init_status,
        default_access_init_error: existing.default_access_init_error,
      };
    }

    const initialStatus = input.accountStatus === "disabled" ? "DISABLED" : "ACTIVE";
    const inserted = await trx
      .insertInto("principal")
      .values({
        enterprise_id: input.enterpriseId,
        type: "PERSONAL",
        name: input.displayLabel,
        status: initialStatus,
        created_at: now,
        updated_at: now,
      })
      .returning(["id", "status", "archived_at"])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto("space_principal_binding")
      .values({
        enterprise_id: input.enterpriseId,
        principal_id: inserted.id,
        issuer: input.issuer,
        account_id: input.accountId,
        display_label: input.displayLabel,
        account_status: input.accountStatus,
        default_access_init_status: "PENDING",
        default_access_init_error: null,
        default_access_initialized_at: null,
        default_access_brand_states: JSON.stringify({}) as unknown as Record<
          string,
          SpaceDefaultAccessBrandState
        >,
        created_at: now,
        updated_at: now,
      })
      .execute();

    if (initialStatus === "ACTIVE") {
      await ensureSpaceManagedPrincipalKey(trx, input.enterpriseId, inserted.id);
    }

    return {
      principal_id: inserted.id,
      enterprise_id: input.enterpriseId,
      status: inserted.status,
      archived: inserted.archived_at !== null,
      created: true,
      default_access_init_status: "PENDING" as const,
      default_access_init_error: null as string | null,
    };
  });

  if (
    input.accountStatus === "active" &&
    result.status === "ACTIVE" &&
    !result.archived &&
    result.default_access_init_status === "PENDING"
  ) {
    const compensated = await ensurePersonalDefaultAccessPg(db, {
      enterpriseId: result.enterprise_id,
      principalId: result.principal_id,
      now,
    });
    return {
      principal_id: result.principal_id,
      status: result.status,
      archived: result.archived,
      created: result.created,
      default_access_init_status: compensated.status,
      default_access_init_error: compensated.error,
    };
  }
  return {
    principal_id: result.principal_id,
    status: result.status,
    archived: result.archived,
    created: result.created,
    default_access_init_status: result.default_access_init_status,
    default_access_init_error: result.default_access_init_error,
  };
}

export async function getPersonalUsagePg(
  db: Kysely<Database>,
  input: {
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
  },
): Promise<SpaceUsageQueryResult> {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const offset = Math.max(0, input.offset ?? 0);
  const principal = await findPrincipalByAccountPg(db, input.issuer, input.accountId);
  if (!principal) {
    return {
      period_month: targetMonth,
      brands: buildPendingSyncSnapshots(targetMonth, now),
      items: [],
      pagination: { limit, offset, total: 0 },
      snapshot_watermark_at: now.toISOString(),
    };
  }
  const brands = await loadSnapshotsForPrincipalPg(db, {
    enterpriseId: input.enterpriseId,
    principal,
    targetMonth,
    currentMonth,
    poolHealthy: input.poolBudgetReady,
    estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
    now,
  });
  let q = db
    .selectFrom("space_usage_attempt")
    .selectAll()
    .where("principal_id", "=", principal.id)
    .where("period_month", "=", targetMonth);
  let cq = db
    .selectFrom("space_usage_attempt")
    .select(({ fn }) => fn.countAll<string>().as("cnt"))
    .where("principal_id", "=", principal.id)
    .where("period_month", "=", targetMonth);
  if (input.brandId) {
    q = q.where("brand_id", "=", input.brandId);
    cq = cq.where("brand_id", "=", input.brandId);
  }
  const [rows, countRow] = await Promise.all([
    q.orderBy("created_at", "desc").limit(limit).offset(offset).execute(),
    cq.executeTakeFirstOrThrow(),
  ]);
  return {
    period_month: targetMonth,
    brands,
    items: rows.map((r) => ({
      attempt_id: r.id,
      request_id: r.request_id,
      brand_id: r.brand_id,
      model_alias: r.model_alias,
      period_month: r.period_month,
      usage_evidence_status: r.usage_evidence_status,
      reservation_disposition: r.reservation_disposition,
      input_tokens: r.actual_input_tokens !== null ? String(r.actual_input_tokens) : null,
      output_tokens: r.actual_output_tokens !== null ? String(r.actual_output_tokens) : null,
      reserved_tokens: String(r.reserved_tokens),
      deducted_tokens: String(
        r.reservation_disposition === "written_off_estimated"
          ? r.estimated_writeoff_tokens
          : r.reservation_disposition === "written_off_operator_absorbed" ||
              r.reservation_disposition === "released_unreached"
            ? 0n
            : (r.actual_raw_tokens ?? 0n),
      ),
      is_estimated_writeoff: r.reservation_disposition === "written_off_estimated",
      created_at: r.created_at.toISOString(),
      settled_at: r.settled_at ? r.settled_at.toISOString() : null,
    })),
    pagination: { limit, offset, total: Number(countRow.cnt) },
    snapshot_watermark_at: now.toISOString(),
  };
}

export async function markAttemptNotDispatchedPg(
  db: Kysely<Database>,
  input: { attemptId: string; errorHttpStatus: number; errorBody: Record<string, unknown>; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  await db.transaction().execute(async (trx) => {
    const attempt = await trx
      .selectFrom("space_usage_attempt")
      .selectAll()
      .where("id", "=", input.attemptId)
      .forUpdate()
      .executeTakeFirst();
    if (!attempt || attempt.reservation_disposition !== "held") return;
    const period = await trx
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("id", "=", attempt.period_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const active = toBigInt(period.active_reserved_tokens);
    const reserved = toBigInt(attempt.reserved_tokens);
    await trx
      .updateTable("space_entitlement_period")
      .set({
        active_reserved_tokens: active >= reserved ? active - reserved : 0n,
        snapshot_watermark_at: now,
        updated_at: now,
      })
      .where("id", "=", period.id)
      .execute();
    await trx
      .updateTable("space_usage_attempt")
      .set({
        usage_evidence_status: "proven_not_dispatched",
        reservation_disposition: "released_unreached",
        actual_raw_tokens: 0n,
        settled_at: now,
        resolved_at: now,
      })
      .where("id", "=", attempt.id)
      .execute();
    if (attempt.provider_resource_id) {
      const errorObj = (input.errorBody?.error ?? {}) as Record<string, unknown>;
      const errorCode =
        typeof errorObj.code === "string" ? errorObj.code : `HTTP_${input.errorHttpStatus}`;
      await bridgeSpaceNotDispatchedToCorePipelinePg(trx, {
        enterpriseId: attempt.enterprise_id,
        requestId: attempt.request_id,
        attemptId: attempt.upstream_attempt_id ?? attempt.id,
        principalId: attempt.principal_id,
        providerResourceId: attempt.provider_resource_id,
        resourceMode: attempt.resource_mode,
        errorHttpStatus: input.errorHttpStatus,
        errorCode,
        accountingAt: attempt.created_at,
        reconciledAt: now,
        now,
      });
    }
    await recomputePeriodQualityPg(trx, period.id);
    await trx
      .updateTable("space_gateway_idempotency")
      .set({
        status: "FAILED",
        http_status: input.errorHttpStatus,
        response_snapshot: input.errorBody,
        updated_at: now,
      })
      .where("request_id", "=", attempt.request_id)
      .execute();
  });
}

export async function getAdminPrincipalEntitlementsPg(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principalId: string;
    periodMonth?: string;
    openConfig: SpaceStoreOpenClaimConfig;
    poolBudgetReady: boolean;
    estimatedWriteoffEnabled?: boolean;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const currentMonth = resolveSpaceMonth(now).periodMonth;
  const targetMonth = input.periodMonth ?? currentMonth;
  const row = await db
    .selectFrom("principal as p")
    .leftJoin("space_principal_binding as b", (join) =>
      join.onRef("b.principal_id", "=", "p.id").onRef("b.enterprise_id", "=", "p.enterprise_id"),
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
    .where("p.enterprise_id", "=", input.enterpriseId)
    .where("p.id", "=", input.principalId)
    .executeTakeFirst();
  if (!row) return null;
  const principal: SpacePrincipalRecord = {
    id: row.id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    name: row.name,
    status: row.status,
    archivedAt: row.archived_at,
    issuer: row.issuer ?? "",
    accountId: row.account_id ?? "",
    displayLabel: row.display_label ?? row.name,
    accountStatus: row.account_status ?? "active",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const [periods, breakers] = await Promise.all([
    loadSnapshotsForPrincipalPg(db, {
      enterpriseId: input.enterpriseId,
      principal,
      targetMonth,
      currentMonth,
      poolHealthy: input.poolBudgetReady,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled ?? false,
      now,
    }),
    db
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where((eb) => eb.or([eb("principal_id", "=", principal.id), eb("principal_id", "is", null)]))
      .orderBy("opened_at", "desc")
      .execute(),
  ]);
  return {
    principal: {
      id: principal.id,
      name: principal.name,
      type: principal.type,
      status: principal.status,
      archived_at: principal.archivedAt ? principal.archivedAt.toISOString() : null,
      issuer: row.issuer ?? null,
      account_id: row.account_id ?? null,
      display_label: row.display_label ?? null,
    },
    current_period_month: currentMonth,
    periods,
    breakers: breakers.map(mapBreakerRow),
  };
}

export function assertIsolationVerified(input: { publicOpen: boolean; upstreamIsolationVerified: boolean }): void {
  if (input.publicOpen && !input.upstreamIsolationVerified) {
    throw new SpaceDomainError(400, "ISOLATION_NOT_VERIFIED", "未通过上游隔离核验禁止设置 public_open=true");
  }
}
