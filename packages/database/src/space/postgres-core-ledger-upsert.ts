import type { Transaction } from "kysely";
import type { Database } from "../kysely.js";
import { ensureRequestAttributionSnapshot } from "../repositories/request-attribution-writer.js";

export interface UpsertCoreLedgerFactsInput {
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
  deductedQuota: bigint | null;
  totalDeductedQuota: bigint;
  apiCost: string | null;
  apiCostCurrency: "CNY" | "USD" | null;
  apiCostStatus: "PRICED_USAGE" | "CONFIRMED_ZERO_NO_UPSTREAM" | "UNKNOWN_COST" | "NOT_APPLICABLE";
  subscriptionPeriodId: string | null;
  usageQuality: string;
  overage: boolean;
  billingRuleId: string | null;
  ruleVersion: string | null;
  multiplier: string | null;
  billingRuleSnapshot: Record<string, unknown> | null;
  requestStatus: "SUCCEEDED" | "FAILED";
  errorClassification: string | null;
  errorCode: string | null;
  accountingAt: Date;
  now: Date;
}

export async function upsertCoreLedgerFactsPg(
  trx: Transaction<Database>,
  input: UpsertCoreLedgerFactsInput,
): Promise<void> {
  const dedupKey = `${input.requestId}:attempt1`;
  let usageEvent = await trx
    .selectFrom("usage_event")
    .selectAll()
    .where("dedup_key", "=", dedupKey)
    .forUpdate()
    .executeTakeFirst();

  if (!usageEvent) {
    await trx
      .insertInto("usage_event")
      .values({
        ai_request_id: input.requestId,
        enterprise_id: input.enterpriseId,
        upstream_attempt_id: input.attemptId,
        provider_resource_id: input.providerResourceId,
        input_tokens: input.inputTokens,
        output_tokens: input.outputTokens,
        cache_tokens: input.cacheTokens,
        reasoning_tokens: input.reasoningTokens,
        usage_quality: input.usageQuality,
        dedup_key: dedupKey,
        created_at: input.accountingAt,
      })
      .onConflict((oc) => oc.column("dedup_key").doNothing())
      .execute();
    usageEvent = await trx
      .selectFrom("usage_event")
      .selectAll()
      .where("dedup_key", "=", dedupKey)
      .executeTakeFirstOrThrow();
  } else {
    await trx
      .updateTable("usage_event")
      .set({
        input_tokens: input.inputTokens,
        output_tokens: input.outputTokens,
        cache_tokens: input.cacheTokens,
        reasoning_tokens: input.reasoningTokens,
        usage_quality: input.usageQuality,
      })
      .where("id", "=", usageEvent.id)
      .execute();
  }

  const existingLine = await trx
    .selectFrom("ledger_line")
    .select(["id", "settled_at", "subscription_period_id"])
    .where("usage_event_id", "=", usageEvent.id)
    .forUpdate()
    .executeTakeFirst();

  const sharedLineValues = {
    raw_input_tokens: input.inputTokens,
    raw_output_tokens: input.outputTokens,
    raw_cache_tokens: input.cacheTokens,
    raw_reasoning_tokens: input.reasoningTokens,
    deducted_quota: input.deductedQuota,
    api_cost: input.apiCost,
    api_cost_currency: input.apiCostCurrency,
    api_cost_status: input.apiCostStatus,
    usage_quality: input.usageQuality,
    billing_rule_id: input.billingRuleId,
    rule_version: input.ruleVersion,
    multiplier: input.multiplier,
    billing_rule_snapshot: input.billingRuleSnapshot,
  };
  if (!existingLine) {
    await trx
      .insertInto("ledger_line")
      .values({
        ai_request_id: input.requestId,
        enterprise_id: input.enterpriseId,
        usage_event_id: usageEvent.id,
        upstream_attempt_id: input.attemptId,
        provider_resource_id: input.providerResourceId,
        principal_id: input.principalId,
        resource_mode: input.resourceMode,
        ...sharedLineValues,
        subscription_period_id: input.subscriptionPeriodId,
        settled_at: input.accountingAt,
        created_at: usageEvent.created_at,
      })
      .execute();
  } else {
    await trx
      .updateTable("ledger_line")
      .set({
        ...sharedLineValues,
        subscription_period_id: existingLine.subscription_period_id ?? input.subscriptionPeriodId,
      })
      .where("id", "=", existingLine.id)
      .execute();
  }

  const existingTx = await trx
    .selectFrom("ledger_transaction")
    .select("id")
    .where("ai_request_id", "=", input.requestId)
    .forUpdate()
    .executeTakeFirst();

  const txValues = {
    total_input_tokens: input.inputTokens,
    total_output_tokens: input.outputTokens,
    total_cache_tokens: input.cacheTokens,
    total_reasoning_tokens: input.reasoningTokens,
    total_deducted_quota: input.totalDeductedQuota,
    total_api_cost: input.apiCost,
    api_cost_status: input.apiCostStatus,
    overage: input.overage,
    usage_quality: input.usageQuality,
    attempt_count: 1,
    status: "SETTLED",
  };
  if (!existingTx) {
    await trx
      .insertInto("ledger_transaction")
      .values({
        ai_request_id: input.requestId,
        enterprise_id: input.enterpriseId,
        principal_id: input.principalId,
        ...txValues,
        created_at: input.accountingAt,
      })
      .onConflict((oc) => oc.column("ai_request_id").doNothing())
      .execute();
  } else {
    await trx.updateTable("ledger_transaction").set(txValues).where("id", "=", existingTx.id).execute();
  }

  await trx
    .updateTable("ai_request")
    .set({
      status: input.requestStatus,
      finished_at: input.now,
      error_classification: input.errorClassification,
      error_code: input.errorCode,
    })
    .where("id", "=", input.requestId)
    .execute();

  await ensureRequestAttributionSnapshot(trx, input.enterpriseId, input.requestId);
}
