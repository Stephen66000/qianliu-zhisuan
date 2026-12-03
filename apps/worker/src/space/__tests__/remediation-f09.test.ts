/**
 * F09 整改验证：关闭消费开关 C（SPACE_CONSUMPTION_ENABLED=false）仅阻断新领取与新预占，
 * worker 的 runSpaceReconciliationOnce 仍持续执行存量 UNKNOWN 调查（5 分钟）与 72 小时核销及晚到实结。
 */
import { describe, expect, it } from "vitest";
import type { BillingRule, SpaceDomainError } from "@qianliu/domain";
import { InMemorySpaceStore, type Database, type SpaceStoreOpenClaimConfig, type SpaceStorePoolBudget } from "@qianliu/database";
import type { Kysely } from "kysely";
import { runSpaceReconciliationOnce } from "../reconciliation-jobs.js";

const ENT_ID = "00000000-0000-4000-8000-000000000001";
const RES_ID = "00000000-0000-4000-8000-000000000101";

const OPEN_CFG: SpaceStoreOpenClaimConfig = {
  spaceConsumptionEnabled: true,
  spaceEntitlementOpen: true,
  grayscaleMode: "all",
  capAccounts: 1000,
  policyVersion: "2026-12-v1",
};

const CLOSED_CFG: SpaceStoreOpenClaimConfig = {
  ...OPEN_CFG,
  spaceConsumptionEnabled: false,
};

const POOL_BUDGET: SpaceStorePoolBudget = {
  dailyCostCapCnyMicro: 100_000_000n,
  monthlyCostCapCnyMicro: 1_000_000_000n,
  deepseekDailyCapCnyMicro: 50_000_000n,
  zhipuDailyCapCnyMicro: 50_000_000n,
  zhipuDailyPlanQuotaCap: 100_000n,
  maxConcurrency: 100,
  rpmLimit: 1000,
  maxQueueDepth: 10,
};

const DS_RULE: BillingRule = {
  id: "rule-ds-f09",
  ruleType: "API_PRICE",
  ruleVersion: "v1",
  providerResourceId: RES_ID,
  upstreamModel: "deepseek-chat",
  effectiveFrom: Date.parse("2026-01-01T00:00:00.000Z"),
  effectiveTo: null,
  timezone: null,
  daysOfWeek: null,
  startTime: null,
  endTime: null,
  timeWindows: null,
  multiplier: null,
  cacheHitPrice: "0.0000002",
  cacheMissPrice: "0.000002",
  outputPrice: "0.000008",
  currency: "CNY",
  priority: 100,
  sourceStatus: "VERIFIED",
};

async function seedStoreWithAttempt(now: Date) {
  const store = new InMemorySpaceStore({ requireBillingRules: true });
  store.setBillingRules(ENT_ID, [DS_RULE]);
  await store.ensurePersonalPrincipal({
    enterpriseId: ENT_ID,
    issuer: "https://space.example.test",
    accountId: "acc-f09",
    displayLabel: "acc-f09",
    accountStatus: "active",
    now,
  });
  await store.upsertIsolationPolicy({
    id: "pol-f09",
    enterpriseId: ENT_ID,
    providerResourceId: RES_ID,
    brandId: "deepseek",
    resourceMode: "API",
    upstreamModel: "deepseek-chat",
    isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
    sharedBoundaryEvidence: "dedicated-f09",
    enterpriseReservedBalanceFloor: 0n,
    enterpriseReservedPlanQuota: 0n,
    enterpriseReservedConcurrency: 0,
    enterpriseReservedRpm: 0,
    upstreamIsolationVerified: true,
    publicOpen: true,
    currentBalance: 10_000_000n,
    currentPlanQuotaRemaining: 0n,
    snapshotCollectedAt: now,
  });
  await store.claimMonthlyEntitlements({
    enterpriseId: ENT_ID,
    issuer: "https://space.example.test",
    accountId: "acc-f09",
    idempotencyKey: "claim-f09-00000001",
    openConfig: OPEN_CFG,
    poolBudgetReady: true,
    now,
  });
  const reserve = await store.reserveAttempt({
    enterpriseId: ENT_ID,
    issuer: "https://space.example.test",
    accountId: "acc-f09",
    idempotencyKey: "req-f09-existing-0001",
    requestHash: "hash-1",
    brandId: "deepseek",
    modelAlias: "qianliu-deepseek",
    messages: [{ role: "user", content: "hello" }],
    maxTokens: 256,
    estimatedWriteoffEnabled: false,
    openConfig: OPEN_CFG,
    poolBudget: POOL_BUDGET,
    now,
  });
  if (reserve.kind !== "reserved") {
    throw new Error("expected reserved attempt");
  }
  await store.markAttemptUnknown({
    attemptId: reserve.attempt.id,
    errorHttpStatus: 502,
    errorBody: { error: { code: "BAD_GATEWAY", message: "upstream timeout" } },
    now,
  });
  return { store, attemptId: reserve.attempt.id };
}

describe("F09：关闭 SPACE_CONSUMPTION_ENABLED 后存量对账与核销仍继续运行", () => {
  it("SPACE_CONSUMPTION_ENABLED=false 阻断新领取和新消费，但 runSpaceReconciliationOnce 仍执行调查、72h 核销及晚到实结", async () => {
    const t0 = new Date("2026-12-02T01:00:00.000Z");
    const { store, attemptId } = await seedStoreWithAttempt(t0);

    // 1. 验证关闭 C 阻断新用户领取与已有用户新请求预占
    await store.ensurePersonalPrincipal({
      enterpriseId: ENT_ID,
      issuer: "https://space.example.test",
      accountId: "acc-f09-new",
      displayLabel: "acc-f09-new",
      accountStatus: "active",
      now: t0,
    });
    await expect(
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: "https://space.example.test",
        accountId: "acc-f09-new",
        idempotencyKey: "claim-blocked-0001",
        openConfig: CLOSED_CFG,
        poolBudgetReady: true,
        now: t0,
      }),
    ).rejects.toMatchObject({
      code: "PERSONAL_SERVICE_DISABLED",
    } satisfies Partial<SpaceDomainError>);

    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: "https://space.example.test",
        accountId: "acc-f09",
        idempotencyKey: "req-f09-blocked-0001",
        requestHash: "hash-2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "blocked" }],
        maxTokens: 128,
        estimatedWriteoffEnabled: false,
        openConfig: CLOSED_CFG,
        poolBudget: POOL_BUDGET,
        now: t0,
      }),
    ).rejects.toMatchObject({
      code: "PERSONAL_SERVICE_DISABLED",
    } satisfies Partial<SpaceDomainError>);

    const fakeDb = {} as unknown as Kysely<Database>;
    const disabledEnv: NodeJS.ProcessEnv = {
      SPACE_CONSUMPTION_ENABLED: "false",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "1000",
      ESTIMATED_WRITEOFF_ENABLED: "false",
      SPACE_PUBLIC_ORIGIN: "https://space.example.test",
    };

    // 2. 超过 5 分钟：即使 SPACE_CONSUMPTION_ENABLED=false，生产入口仍继续调查并标记 unverifiable_unknown
    const tickRes = await runSpaceReconciliationOnce(
      fakeDb,
      new Date(t0.getTime() + 6 * 60_000),
      { store, env: disabledEnv },
    );
    expect(tickRes.skipped).toBe(false);
    expect(tickRes.investigation.investigatedCount).toBe(1);
    expect(tickRes.investigation.markedUnverifiableCount).toBe(1);
    expect(store.state.attemptsById.get(attemptId)?.usageEvidenceStatus).toBe("unverifiable_unknown");

    // 3. 超过 72 小时：生产入口不跳过，正常执行核销释放用户预占
    const t73h = new Date(t0.getTime() + 73 * 3600_000);
    const expiryRes = await runSpaceReconciliationOnce(fakeDb, t73h, { store, env: disabledEnv });
    expect(expiryRes.skipped).toBe(false);
    expect(expiryRes.expiry.expiredCount).toBe(1);
    expect(expiryRes.expiry.attemptIds).toEqual([attemptId]);
    expect(store.state.attemptsById.get(attemptId)?.reservationDisposition).toBe(
      "written_off_operator_absorbed",
    );

    // 4. 核销后晚到真实证据到达仍可正常完成实结，且不再追扣已豁免用户的个人额度
    const settled = await store.settleAttemptActual({
      attemptId,
      inputTokens: 300,
      outputTokens: 200,
      responseHttpStatus: 200,
      responseBody: { id: "late-1" },
      evidenceSource: "late_callback",
      evidenceDigest: "digest-late-1",
      estimatedWriteoffEnabled: false,
      now: new Date(t73h.getTime() + 60_000),
    });
    expect(settled.applied).toBe(true);
    expect(store.state.attemptsById.get(attemptId)?.usageEvidenceStatus).toBe("confirmed_actual");
    expect(store.state.attemptsById.get(attemptId)?.actualRawTokens).toBe(500n);
  });
});
