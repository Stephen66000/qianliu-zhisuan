import type { Transaction } from "kysely";
import type { Database } from "../kysely.js";
import { guardOperatingBillLedgerWrite } from "../repositories/operating-bill-write-barrier.js";
import { resolveSubscriptionPeriodAtSettlement } from "../repositories/subscription-period-attribution.js";
import { upsertCoreLedgerFactsPg } from "./postgres-core-ledger-upsert.js";

const SPACE_LEASE_TTL_MS = 120_000;

export async function bridgeSpaceReserveToCorePipelinePg(
  trx: Transaction<Database>,
  input: {
    requestId: string;
    attemptId: string;
    enterpriseId: string;
    principalId: string;
    idempotencyKey: string;
    requestHash: string;
    modelAlias: string;
    providerResourceId: string;
    upstreamModel: string;
    stream: boolean;
    now: Date;
  },
): Promise<string> {
  await guardOperatingBillLedgerWrite(trx, input.enterpriseId, input.now);
  const unifiedModel = await trx
    .selectFrom("unified_model")
    .select("id")
    .where("enterprise_id", "=", input.enterpriseId)
    .where("alias", "=", input.modelAlias)
    .where("archived_at", "is", null)
    .executeTakeFirst();

  await trx
    .insertInto("ai_request")
    .values({
      id: input.requestId,
      enterprise_id: input.enterpriseId,
      principal_id: input.principalId,
      principal_key_id: null,
      idempotency_key: input.idempotencyKey,
      client_request_id: input.requestId,
      request_fingerprint: input.requestHash,
      protocol: "OPENAI_CHAT",
      unified_model: input.modelAlias,
      unified_model_id: unifiedModel?.id ?? null,
      stream: input.stream,
      status: "IN_PROGRESS",
      client_id: "qianliu-space",
      agent_family: "QIANLIU_IDE",
      agent_identity_source: "SPACE_PERSONAL",
      agent_identity_confidence: "HIGH",
      client_identity_rule_version: "space-v1",
      started_at: input.now,
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();

  await trx
    .insertInto("upstream_attempt")
    .values({
      id: input.attemptId,
      ai_request_id: input.requestId,
      enterprise_id: input.enterpriseId,
      attempt_no: 1,
      provider_resource_id: input.providerResourceId,
      upstream_model: input.upstreamModel,
      started_at: input.now,
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();

  await trx
    .insertInto("concurrency_lease")
    .values({
      enterprise_id: input.enterpriseId,
      provider_resource_id: input.providerResourceId,
      ai_request_id: input.requestId,
      acquired_at: input.now,
      expires_at: new Date(input.now.getTime() + SPACE_LEASE_TTL_MS),
    })
    .execute();

  return input.attemptId;
}

export async function releaseSpaceConcurrencyLeasePg(
  trx: Transaction<Database>,
  enterpriseId: string,
  requestId: string,
  now: Date,
): Promise<void> {
  await trx
    .updateTable("concurrency_lease")
    .set({ released_at: now })
    .where("enterprise_id", "=", enterpriseId)
    .where("ai_request_id", "=", requestId)
    .where("released_at", "is", null)
    .execute();
}

async function resolveSpaceCoreSubscriptionPeriodIdPg(
  trx: Transaction<Database>,
  input: {
    enterpriseId: string;
    requestId: string;
    providerResourceId: string;
    resourceMode: "API" | "CODING_PLAN";
  },
  accountingAt: Date,
): Promise<string | null> {
  const existing = await trx
    .selectFrom("ledger_line as ll")
    .innerJoin("usage_event as ue", "ue.id", "ll.usage_event_id")
    .select("ll.subscription_period_id")
    .where("ue.dedup_key", "=", `${input.requestId}:attempt1`)
    .executeTakeFirst();
  if (existing?.subscription_period_id) {
    return existing.subscription_period_id;
  }
  return resolveSubscriptionPeriodAtSettlement(
    trx,
    {
      enterprise_id: input.enterpriseId,
      provider_resource_id: input.providerResourceId,
      resource_mode: input.resourceMode,
      subscription_period_id: null,
    },
    accountingAt,
  );
}

export async function bridgeSpaceNotDispatchedToCorePipelinePg(
  trx: Transaction<Database>,
  input: {
    enterpriseId: string;
    requestId: string;
    attemptId: string;
    principalId: string;
    providerResourceId: string;
    resourceMode: "API" | "CODING_PLAN";
    errorHttpStatus: number;
    errorCode: string;
    accountingAt?: Date;
    reconciledAt?: Date;
    now: Date;
  },
): Promise<void> {
  const accountingAt = input.accountingAt ?? input.now;
  const reconciledAt = input.reconciledAt ?? input.now;
  await releaseSpaceConcurrencyLeasePg(trx, input.enterpriseId, input.requestId, reconciledAt);
  const reqRow = await trx.selectFrom("ai_request").select("id").where("id", "=", input.requestId).executeTakeFirst();
  if (!reqRow) return;

  await guardOperatingBillLedgerWrite(trx, input.enterpriseId, accountingAt);
  await trx
    .updateTable("upstream_attempt")
    .set({
      finished_at: reconciledAt,
      http_status: input.errorHttpStatus,
      response_committed: false,
      error_classification: "PRE_DISPATCH_REJECTED",
      error_code: input.errorCode,
      failure_layer: "GATEWAY",
    })
    .where("id", "=", input.attemptId)
    .execute();

  const apiCostStatus =
    input.resourceMode === "API" ? ("CONFIRMED_ZERO_NO_UPSTREAM" as const) : ("NOT_APPLICABLE" as const);
  const subPeriodId = await resolveSpaceCoreSubscriptionPeriodIdPg(trx, input, accountingAt);

  await upsertCoreLedgerFactsPg(trx, {
    enterpriseId: input.enterpriseId,
    requestId: input.requestId,
    attemptId: input.attemptId,
    principalId: input.principalId,
    providerResourceId: input.providerResourceId,
    resourceMode: input.resourceMode,
    inputTokens: 0n,
    outputTokens: 0n,
    cacheTokens: 0n,
    reasoningTokens: 0n,
    deductedQuota: null,
    totalDeductedQuota: 0n,
    apiCost: input.resourceMode === "API" ? "0.00000000" : null,
    apiCostCurrency: null,
    apiCostStatus,
    subscriptionPeriodId: subPeriodId,
    usageQuality: "UNKNOWN",
    overage: false,
    billingRuleId: null,
    ruleVersion: null,
    multiplier: null,
    billingRuleSnapshot: null,
    requestStatus: "FAILED",
    errorClassification: "PRE_DISPATCH_REJECTED",
    errorCode: input.errorCode,
    accountingAt,
    now: reconciledAt,
  });
}

export async function bridgeSpaceUnknownToCorePipelinePg(
  trx: Transaction<Database>,
  input: {
    enterpriseId: string;
    requestId: string;
    attemptId: string;
    principalId: string;
    providerResourceId: string;
    resourceMode: "API" | "CODING_PLAN";
    errorHttpStatus: number;
    errorCode: string;
    billingRuleId: string | null;
    ruleVersion: string | null;
    multiplier: string | null;
    billingRuleSnapshot: Record<string, unknown> | null;
    accountingAt?: Date;
    reconciledAt?: Date;
    now: Date;
  },
): Promise<void> {
  const accountingAt = input.accountingAt ?? input.now;
  const reconciledAt = input.reconciledAt ?? input.now;
  await releaseSpaceConcurrencyLeasePg(trx, input.enterpriseId, input.requestId, reconciledAt);
  const reqRow = await trx.selectFrom("ai_request").select("id").where("id", "=", input.requestId).executeTakeFirst();
  if (!reqRow) return;

  await guardOperatingBillLedgerWrite(trx, input.enterpriseId, accountingAt);
  await trx
    .updateTable("upstream_attempt")
    .set({
      finished_at: reconciledAt,
      http_status: input.errorHttpStatus,
      response_committed: true,
      error_classification: "UPSTREAM_UNKNOWN",
      error_code: input.errorCode,
      failure_layer: "UPSTREAM",
    })
    .where("id", "=", input.attemptId)
    .execute();

  const apiCostStatus =
    input.resourceMode === "API" ? ("UNKNOWN_COST" as const) : ("NOT_APPLICABLE" as const);
  const subPeriodId = await resolveSpaceCoreSubscriptionPeriodIdPg(trx, input, accountingAt);

  await upsertCoreLedgerFactsPg(trx, {
    enterpriseId: input.enterpriseId,
    requestId: input.requestId,
    attemptId: input.attemptId,
    principalId: input.principalId,
    providerResourceId: input.providerResourceId,
    resourceMode: input.resourceMode,
    inputTokens: 0n,
    outputTokens: 0n,
    cacheTokens: 0n,
    reasoningTokens: 0n,
    deductedQuota: null,
    totalDeductedQuota: 0n,
    apiCost: null,
    apiCostCurrency: null,
    apiCostStatus,
    subscriptionPeriodId: subPeriodId,
    usageQuality: "UNKNOWN",
    overage: false,
    billingRuleId: input.billingRuleId,
    ruleVersion: input.ruleVersion,
    multiplier: input.multiplier,
    billingRuleSnapshot: input.billingRuleSnapshot,
    requestStatus: "FAILED",
    errorClassification: "UPSTREAM_UNKNOWN",
    errorCode: input.errorCode,
    accountingAt,
    now: reconciledAt,
  });
}

export async function bridgeSpaceSettlementToCorePipelinePg(
  trx: Transaction<Database>,
  input: {
    enterpriseId: string;
    requestId: string;
    attemptId: string;
    principalId: string;
    providerResourceId: string;
    resourceMode: "API" | "CODING_PLAN";
    inputTokens: bigint;
    outputTokens: bigint;
    cacheTokens: bigint;
    reasoningTokens: bigint;
    actualDeductedQuota: bigint | null;
    actualApiCost: string | null;
    actualApiCostCurrency: string | null;
    responseHttpStatus: number;
    overage: boolean;
    billingRuleId: string | null;
    ruleVersion: string | null;
    multiplier: string | null;
    billingRuleSnapshot: Record<string, unknown> | null;
    accountingAt?: Date;
    reconciledAt?: Date;
    now: Date;
  },
): Promise<void> {
  const accountingAt = input.accountingAt ?? input.now;
  const reconciledAt = input.reconciledAt ?? input.now;
  await releaseSpaceConcurrencyLeasePg(trx, input.enterpriseId, input.requestId, reconciledAt);
  const reqRow = await trx.selectFrom("ai_request").select("id").where("id", "=", input.requestId).executeTakeFirst();
  if (!reqRow) return;

  await guardOperatingBillLedgerWrite(trx, input.enterpriseId, accountingAt);
  const isErrorZero =
    input.responseHttpStatus >= 400 &&
    input.inputTokens === 0n &&
    input.outputTokens === 0n &&
    input.cacheTokens === 0n;
  const usageQuality = isErrorZero ? "UNKNOWN" : "PROVIDER_REPORTED";

  await trx
    .updateTable("upstream_attempt")
    .set({
      finished_at: reconciledAt,
      http_status: input.responseHttpStatus,
      response_committed: input.responseHttpStatus < 400 || !isErrorZero,
      error_classification: input.responseHttpStatus >= 400 ? "UPSTREAM_HTTP_ERROR" : null,
      error_code: input.responseHttpStatus >= 400 ? `HTTP_${input.responseHttpStatus}` : null,
    })
    .where("id", "=", input.attemptId)
    .execute();

  let apiCostStatus: "PRICED_USAGE" | "CONFIRMED_ZERO_NO_UPSTREAM" | "UNKNOWN_COST" | "NOT_APPLICABLE";
  let apiCost: string | null = null;
  let apiCostCurrency: "CNY" | "USD" | null = null;
  if (input.resourceMode === "CODING_PLAN") {
    apiCostStatus = "NOT_APPLICABLE";
  } else if (isErrorZero) {
    apiCostStatus = "CONFIRMED_ZERO_NO_UPSTREAM";
    apiCost = "0.00000000";
  } else if (
    input.actualApiCost !== null &&
    (input.actualApiCostCurrency === "CNY" || input.actualApiCostCurrency === "USD")
  ) {
    apiCostStatus = "PRICED_USAGE";
    apiCost = input.actualApiCost;
    apiCostCurrency = input.actualApiCostCurrency;
  } else {
    apiCostStatus = "UNKNOWN_COST";
  }

  const subPeriodId = await resolveSpaceCoreSubscriptionPeriodIdPg(trx, input, accountingAt);

  await upsertCoreLedgerFactsPg(trx, {
    enterpriseId: input.enterpriseId,
    requestId: input.requestId,
    attemptId: input.attemptId,
    principalId: input.principalId,
    providerResourceId: input.providerResourceId,
    resourceMode: input.resourceMode,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    cacheTokens: input.cacheTokens,
    reasoningTokens: input.reasoningTokens,
    deductedQuota: input.resourceMode === "CODING_PLAN" ? input.actualDeductedQuota : null,
    totalDeductedQuota: input.resourceMode === "CODING_PLAN" ? (input.actualDeductedQuota ?? 0n) : 0n,
    apiCost,
    apiCostCurrency,
    apiCostStatus,
    subscriptionPeriodId: subPeriodId,
    usageQuality,
    overage: input.overage,
    billingRuleId: input.billingRuleId,
    ruleVersion: input.ruleVersion,
    multiplier: input.multiplier,
    billingRuleSnapshot: input.billingRuleSnapshot,
    requestStatus: isErrorZero ? "FAILED" : "SUCCEEDED",
    errorClassification: isErrorZero ? "UPSTREAM_HTTP_ERROR" : null,
    errorCode: isErrorZero ? `HTTP_${input.responseHttpStatus}` : null,
    accountingAt,
    now: reconciledAt,
  });
}
