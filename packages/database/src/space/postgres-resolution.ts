import type { Kysely } from "kysely";
import { SpaceDomainError } from "@qianliu/domain";
import type { Database } from "../kysely.js";
import {
  MAX_AUTO_INVESTIGATION_ATTEMPTS,
  mapAttemptRow,
  mapBreakerRow,
  recomputePeriodQualityPg,
  toBigInt,
} from "./postgres-accounting-mappers.js";
import { bridgeSpaceNotDispatchedToCorePipelinePg } from "./postgres-core-ledger-bridge.js";
import type { SpaceBreakerRecord, SpaceStoreDisposition, SpaceUsageAttemptRecord } from "./types.js";

export type SettleActualFn = (
  db: Kysely<Database>,
  input: {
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
  },
) => Promise<{ applied: boolean; adjustmentCreated: boolean }>;

export async function resolveUnknownAttemptPgImpl(
  db: Kysely<Database>,
  settleActual: SettleActualFn,
  input: {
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
  },
): Promise<SpaceUsageAttemptRecord> {
  const now = input.now ?? new Date();
  if (input.disposition === "written_off_estimated" && !input.estimatedWriteoffEnabled) {
    throw new SpaceDomainError(403, "INVALID_STATE", "当前政策未批准估算核销");
  }
  if (input.disposition === "settled_actual") {
    if (input.inputTokens === undefined || input.outputTokens === undefined) {
      throw new SpaceDomainError(400, "INVALID_REQUEST", "settled_actual 必须提供精确输入/输出 Token");
    }
    await settleActual(db, {
      attemptId: input.attemptId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheTokens: input.cacheTokens,
      reasoningTokens: input.reasoningTokens,
      responseHttpStatus: 200,
      responseBody: { resolved: true },
      evidenceSource: input.actor,
      evidenceDigest: input.evidenceRef,
      estimatedWriteoffEnabled: input.estimatedWriteoffEnabled,
      now,
    });
    const row = await db.selectFrom("space_usage_attempt").selectAll().where("id", "=", input.attemptId).executeTakeFirstOrThrow();
    return mapAttemptRow(row);
  }

  return db.transaction().execute(async (trx) => {
    const attempt = await trx
      .selectFrom("space_usage_attempt")
      .selectAll()
      .where("id", "=", input.attemptId)
      .forUpdate()
      .executeTakeFirst();
    if (!attempt) throw new SpaceDomainError(404, "NOT_FOUND", "attempt 不存在");
    if (attempt.reservation_disposition !== "held") return mapAttemptRow(attempt);

    const period = await trx
      .selectFrom("space_entitlement_period")
      .selectAll()
      .where("id", "=", attempt.period_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const reservedTokens = toBigInt(attempt.reserved_tokens);
    const activeReserved = toBigInt(period.active_reserved_tokens);
    const nextReserved = activeReserved >= reservedTokens ? activeReserved - reservedTokens : 0n;
    const estimatedWriteoff = input.disposition === "written_off_estimated" ? reservedTokens : 0n;
    const evidenceStatus =
      input.disposition === "released_unreached" ? "proven_not_dispatched" : "unverifiable_unknown";

    await trx
      .updateTable("space_entitlement_period")
      .set({
        active_reserved_tokens: nextReserved,
        estimated_writeoff_deducted_tokens: toBigInt(period.estimated_writeoff_deducted_tokens) + estimatedWriteoff,
        snapshot_watermark_at: now,
        updated_at: now,
      })
      .where("id", "=", period.id)
      .execute();

    const updated = await trx
      .updateTable("space_usage_attempt")
      .set({
        usage_evidence_status: evidenceStatus,
        reservation_disposition: input.disposition,
        estimated_writeoff_tokens: estimatedWriteoff,
        ...(input.disposition === "released_unreached" ? { actual_raw_tokens: 0n } : {}),
        resolved_by: input.actor,
        resolution_reason: input.reason,
        evidence_ref: input.evidenceRef,
        resolved_at: now,
      })
      .where("id", "=", attempt.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    if (input.disposition === "released_unreached" && attempt.provider_resource_id) {
      await bridgeSpaceNotDispatchedToCorePipelinePg(trx, {
        enterpriseId: attempt.enterprise_id,
        requestId: attempt.request_id,
        attemptId: attempt.upstream_attempt_id ?? attempt.id,
        principalId: attempt.principal_id,
        providerResourceId: attempt.provider_resource_id,
        resourceMode: attempt.resource_mode,
        errorHttpStatus: 499,
        errorCode: "RELEASED_UNREACHED",
        accountingAt: attempt.created_at,
        reconciledAt: now,
        now,
      });
    }

    await recomputePeriodQualityPg(trx, period.id);
    if (input.adminUserId) {
      await trx.insertInto("operation_log").values({
        actor_source: "ADMIN",
        enterprise_id: attempt.enterprise_id,
        admin_user_id: input.adminUserId,
        action: "space_unknown.resolve",
        target_type: "space_usage_attempt",
        target_id: attempt.id,
        change_summary: { disposition: input.disposition, reason: input.reason, evidence_ref: input.evidenceRef },
        result: "SUCCESS",
        failure_reason: null,
      }).execute();
    }
    return mapAttemptRow(updated);
  });
}

export async function runUnknownInvestigationTickPg(db: Kysely<Database>, now: Date) {
  return db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom("space_usage_attempt")
      .select(["id", "investigation_attempts", "auto_investigation_deadline_at"])
      .where("usage_evidence_status", "=", "pending")
      .where("reservation_disposition", "=", "held")
      .forUpdate()
      .execute();
    let markedUnverifiableCount = 0;
    for (const row of rows) {
      const nextAttempts = row.investigation_attempts + 1;
      const reachedLimit =
        nextAttempts >= MAX_AUTO_INVESTIGATION_ATTEMPTS ||
        now.getTime() >= row.auto_investigation_deadline_at.getTime();
      await trx
        .updateTable("space_usage_attempt")
        .set({
          investigation_attempts: nextAttempts,
          ...(reachedLimit ? { usage_evidence_status: "unverifiable_unknown" as const } : {}),
        })
        .where("id", "=", row.id)
        .execute();
      if (reachedLimit) markedUnverifiableCount += 1;
    }
    return { investigatedCount: rows.length, markedUnverifiableCount };
  });
}

export async function resolveCircuitBreakerPg(
  db: Kysely<Database>,
  input: { enterpriseId: string; breakerId: string; adminUserId: string; reason: string; now?: Date },
): Promise<SpaceBreakerRecord> {
  const now = input.now ?? new Date();
  return db.transaction().execute(async (trx) => {
    const breaker = await trx
      .selectFrom("space_circuit_breaker")
      .selectAll()
      .where("enterprise_id", "=", input.enterpriseId)
      .where("id", "=", input.breakerId)
      .forUpdate()
      .executeTakeFirst();
    if (!breaker) throw new SpaceDomainError(404, "NOT_FOUND", "熔断记录不存在");
    if (breaker.status === "RESOLVED") return mapBreakerRow(breaker);

    if (breaker.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" && breaker.principal_id && breaker.brand_id) {
      const held = await trx
        .selectFrom("space_usage_attempt")
        .select("id")
        .where("principal_id", "=", breaker.principal_id)
        .where("brand_id", "=", breaker.brand_id)
        .where("reservation_disposition", "=", "held")
        .executeTakeFirst();
      if (held) {
        throw new SpaceDomainError(409, "BREAKER_CONSERVATION_UNMET", "仍存在未处置的 held/UNKNOWN 占用，不能解除账务熔断");
      }
      const periods = await trx
        .selectFrom("space_entitlement_period")
        .select(["id", "active_reserved_tokens"])
        .where("principal_id", "=", breaker.principal_id)
        .where("brand_id", "=", breaker.brand_id)
        .execute();
      if (periods.some((p) => toBigInt(p.active_reserved_tokens) !== 0n)) {
        throw new SpaceDomainError(409, "BREAKER_CONSERVATION_UNMET", "账期存在残留 active_reserved_tokens，未通过预算守恒校验");
      }
    }

    const updated = await trx
      .updateTable("space_circuit_breaker")
      .set({
        status: "RESOLVED",
        resolved_by_admin_id: input.adminUserId,
        resolve_reason: input.reason,
        resolved_at: now,
      })
      .where("id", "=", breaker.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await trx.insertInto("operation_log").values({
      actor_source: "ADMIN",
      enterprise_id: input.enterpriseId,
      admin_user_id: input.adminUserId,
      action: "space_breaker.resolve",
      target_type: "space_circuit_breaker",
      target_id: breaker.id,
      change_summary: { scope: breaker.scope, principal_id: breaker.principal_id, brand_id: breaker.brand_id, reason: input.reason },
      result: "SUCCESS",
      failure_reason: null,
    }).execute();

    return mapBreakerRow(updated);
  });
}
