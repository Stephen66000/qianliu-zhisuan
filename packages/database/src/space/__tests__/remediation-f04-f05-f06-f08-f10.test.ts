/**
 * F04 / F05 / F06 / F08 / F10 整改综合验证（InMemorySpaceStore 严格计价模式 + domain 选路/计价函数）。
 * 说明：本文件验证与 PostgresSpaceStore 对齐的语义逻辑；真实 PostgreSQL 行锁/SQL 汇总与原表外键约束
 * 见 postgres-space-remediation.integration.test.ts（需 DATABASE_URL 实跑）。
 */
import { describe, expect, it } from "vitest";
import {
  SpaceDomainError,
  computeSpaceBrandLedgerMetrics,
  matchSpaceBillingRule,
  type BillingRule,
} from "@qianliu/domain";
import {
  InMemorySpaceStore,
  selectPersonalIsolationCandidate,
  type SpaceStoreOpenClaimConfig,
  type SpaceStorePoolBudget,
} from "../index.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const RES_DS_SHARED = "00000000-0000-4000-8000-000000000201";
const RES_ZP_PLAN = "00000000-0000-4000-8000-000000000202";
const ISSUER = "https://space.example.test";

const OPEN_CFG: SpaceStoreOpenClaimConfig = {
  spaceConsumptionEnabled: true,
  spaceEntitlementOpen: true,
  grayscaleMode: "all",
  capAccounts: 1000,
  policyVersion: "2026-12-v1",
};

function makePoolBudget(overrides: Partial<SpaceStorePoolBudget> = {}): SpaceStorePoolBudget {
  return {
    dailyCostCapCnyMicro: 10_000_000n,
    monthlyCostCapCnyMicro: 100_000_000n,
    deepseekDailyCapCnyMicro: 10_000_000n,
    zhipuDailyCapCnyMicro: 10_000_000n,
    zhipuDailyPlanQuotaCap: 10_000n,
    maxConcurrency: 50,
    rpmLimit: 500,
    maxQueueDepth: 10,
    ...overrides,
  };
}

function makeDsApiRule(resourceId = RES_DS_SHARED): BillingRule {
  return {
    id: "rule-ds-api-v1",
    ruleType: "API_PRICE",
    ruleVersion: "v1",
    providerResourceId: resourceId,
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
}

function makeZpPlanRule(resourceId = RES_ZP_PLAN): BillingRule {
  return {
    id: "rule-zp-plan-v2",
    ruleType: "MODEL_TIER",
    ruleVersion: "v2",
    providerResourceId: resourceId,
    upstreamModel: "glm-5.2",
    effectiveFrom: Date.parse("2026-01-01T00:00:00.000Z"),
    effectiveTo: null,
    timezone: null,
    daysOfWeek: null,
    startTime: null,
    endTime: null,
    timeWindows: null,
    multiplier: "3",
    cacheHitPrice: null,
    cacheMissPrice: null,
    outputPrice: null,
    currency: "CNY",
    priority: 100,
    sourceStatus: "VERIFIED",
  };
}

async function setupClaimedStore(now: Date, accountId = "acc-test") {
  const store = new InMemorySpaceStore({ requireBillingRules: true });
  await store.ensurePersonalPrincipal({
    enterpriseId: ENT_ID,
    issuer: ISSUER,
    accountId,
    displayLabel: accountId,
    accountStatus: "active",
    now,
  });
  await store.claimMonthlyEntitlements({
    enterpriseId: ENT_ID,
    issuer: ISSUER,
    accountId,
    idempotencyKey: `claim-${accountId}-${now.toISOString()}`,
    openConfig: OPEN_CFG,
    poolBudgetReady: true,
    now,
  });
  return store;
}

describe("F04：共享企业池严格 fail-closed 保护", () => {
  it("共享池余额/套餐缺失或快照超过 15 分钟均拒绝；扣减在途风险与本次消耗低于保留底线时拒绝", () => {
    const now = new Date("2026-12-02T03:00:00.000Z");
    const budget = makePoolBudget();

    const baseShared = {
      id: "pol-shared",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek" as const,
      resourceMode: "API" as const,
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL" as const,
      sharedBoundaryEvidence: "shared-pool",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
      currentRequestCostCnyMicro: 10n,
    };

    // 1. 余额缺失
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [{ ...baseShared, currentBalance: undefined, snapshotCollectedAt: now }],
        brandId: "deepseek",
        poolBudget: budget,
        personalInflightCount: 0,
        personalRpmCount: 0,
        now,
      }),
    ).toThrow(SpaceDomainError);

    // 2. 快照过期（> 15 分钟）
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [
          {
            ...baseShared,
            currentBalance: 10_000n,
            snapshotCollectedAt: new Date(now.getTime() - 16 * 60_000),
          },
        ],
        brandId: "deepseek",
        poolBudget: budget,
        personalInflightCount: 0,
        personalRpmCount: 0,
        now,
      }),
    ).toThrow(SpaceDomainError);

    // 3. 审核基准场景：余额 101 / 底线 100 / 本次需求 10 -> 101 - 0 - 10 = 91 < 100 -> 拒绝
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [
          {
            ...baseShared,
            currentBalance: 101n,
            snapshotCollectedAt: now,
            inFlightRiskCostCnyMicro: 0n,
          },
        ],
        brandId: "deepseek",
        poolBudget: budget,
        personalInflightCount: 0,
        personalRpmCount: 0,
        now,
      }),
    ).toThrow(SpaceDomainError);

    // 4. 在途风险扣减 + Coding Plan 套餐底线校验
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [
          {
            id: "pol-zp-shared",
            enterpriseId: ENT_ID,
            providerResourceId: RES_ZP_PLAN,
            brandId: "zhipu",
            resourceMode: "CODING_PLAN",
            upstreamModel: "glm-5.2",
            isolationTier: "SHARED_UPSTREAM_POOL",
            sharedBoundaryEvidence: "shared-zp",
            enterpriseReservedBalanceFloor: 0n,
            enterpriseReservedPlanQuota: 50n,
            enterpriseReservedConcurrency: 0,
            enterpriseReservedRpm: 0,
            publicOpen: true,
            upstreamIsolationVerified: true,
            currentPlanQuotaRemaining: 60n,
            snapshotCollectedAt: now,
            sharedMaxConcurrency: 10,
            sharedRpmLimit: 100,
            inFlightRiskPlanQuota: 8n,
            currentRequestPlanQuota: 3n,
          },
        ],
        brandId: "zhipu",
        poolBudget: budget,
        personalInflightCount: 0,
        personalRpmCount: 0,
        now,
      }),
    ).toThrow(SpaceDomainError);

    // 5. 并发/RPM 上限同时涵盖个人在途与企业共享侧占用
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [
          {
            ...baseShared,
            currentBalance: 1_000_000n,
            snapshotCollectedAt: now,
            sharedMaxConcurrency: 5,
            currentSharedConcurrencyUsed: 5,
            currentSharedRpmUsed: 1,
          },
        ],
        brandId: "deepseek",
        poolBudget: budget,
        personalInflightCount: 0,
        personalRpmCount: 0,
        now,
      }),
    ).toThrow(SpaceDomainError);
  });
});

describe("F05 & F06：真实 billing_rule 计价、缺规则拒绝与核心管线/总账幂等桥接", () => {
  it("缺失适用 billing_rule 时拒绝准入；有规则时冻结规则版本并按分项单价/multiplier 精确计算并桥接核心管线", async () => {
    const now = new Date("2026-12-02T04:00:00.000Z");
    const store = await setupClaimedStore(now);
    await store.upsertIsolationPolicy({
      id: "pol-ds-f05",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-ds",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 5_000_000n,
      currentPlanQuotaRemaining: 0n,
      snapshotCollectedAt: now,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });
    await store.upsertIsolationPolicy({
      id: "pol-zp-f05",
      enterpriseId: ENT_ID,
      providerResourceId: RES_ZP_PLAN,
      brandId: "zhipu",
      resourceMode: "CODING_PLAN",
      upstreamModel: "glm-5.2",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-zp",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 5n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 0n,
      currentPlanQuotaRemaining: 100_000n,
      snapshotCollectedAt: now,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });

    // 无 billing_rule 时拒绝
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-test",
        idempotencyKey: "no-rule-0000000001",
        requestHash: "h-no-rule",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hello" }],
        maxTokens: 100,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 配置真实 API 规则 + Coding Plan multiplier=3 规则
    store.setBillingRules(ENT_ID, [makeDsApiRule(), makeZpPlanRule()]);

    const dsRes = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "ds-rule-0000000001",
      requestHash: "h-ds-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 2000,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now,
    });
    expect(dsRes.kind).toBe("reserved");
    if (dsRes.kind !== "reserved") throw new Error("unexpected");
    expect(dsRes.attempt.billingRuleId).toBe("rule-ds-api-v1");
    expect(dsRes.attempt.billingRuleVersion).toBe("v1");
    expect(dsRes.attempt.billingRuleSnapshot).not.toBeNull();

    // 实结 API：1000 input (2元/1M = 0.002) + 500 output (8元/1M = 0.004) => 0.006 元 = 6000 微元
    await store.settleAttemptActual({
      attemptId: dsRes.attempt.id,
      inputTokens: 1000,
      outputTokens: 500,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "d-ds-1",
      estimatedWriteoffEnabled: false,
      now,
    });
    const settledDs = store.state.attemptsById.get(dsRes.attempt.id)!;
    expect(settledDs.actualCostCnyMicro).toBe(6000n);
    expect(settledDs.actualApiCost).toBe("0.00600000");

    // 核心管线与总账落库核验
    const dsUe = store.state.corePipeline.usageEvents.get(`${dsRes.attempt.requestId}:attempt1`);
    expect(dsUe).toBeDefined();
    const dsLine = store.state.corePipeline.ledgerLines.get(dsUe!.id);
    expect(dsLine?.billingRuleId).toBe("rule-ds-api-v1");
    expect(dsLine?.ruleVersion).toBe("v1");
    expect(dsLine?.apiCost).toBe("0.00600000");
    expect(dsLine?.apiCostStatus).toBe("PRICED_USAGE");

    // Coding Plan multiplier=3：不再是硬编码 1，而是 3
    const zpRes = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "zp-rule-0000000001",
      requestHash: "h-zp-1",
      brandId: "zhipu",
      modelAlias: "ql-glm-5.2",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now,
    });
    expect(zpRes.kind).toBe("reserved");
    if (zpRes.kind !== "reserved") throw new Error("unexpected");
    expect(zpRes.attempt.reservedPlanQuota).toBe(zpRes.attempt.reservedTokens * 3n);
    await store.settleAttemptActual({
      attemptId: zpRes.attempt.id,
      inputTokens: 50,
      outputTokens: 20,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "d-zp-1",
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(store.state.attemptsById.get(zpRes.attempt.id)?.actualPlanQuota).toBe(210n);
    const zpTx = store.state.corePipeline.ledgerTransactions.get(zpRes.attempt.requestId);
    expect(zpTx?.totalDeductedQuota).toBe(210n);

    // 失败释放不产生双记，记 FAILED + CONFIRMED_ZERO_NO_UPSTREAM
    const failRes = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "ds-fail-0000000001",
      requestHash: "h-ds-fail",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "fail" }],
      maxTokens: 50,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now,
    });
    if (failRes.kind !== "reserved") throw new Error("unexpected");
    await store.markAttemptNotDispatched({
      attemptId: failRes.attempt.id,
      errorHttpStatus: 503,
      errorBody: { error: { code: "UPSTREAM_ENDPOINT_UNCONFIGURED" } },
      now,
    });
    expect(store.state.corePipeline.aiRequests.get(failRes.attempt.requestId)?.status).toBe("FAILED");
    const failUe = store.state.corePipeline.usageEvents.get(`${failRes.attempt.requestId}:attempt1`);
    expect(store.state.corePipeline.ledgerLines.get(failUe!.id)?.apiCostStatus).toBe("CONFIRMED_ZERO_NO_UPSTREAM");
  });
});

describe("F08：核销后总盘预算汇总、晚到实结替换与跨窗口归属", () => {
  it("两种核销在 unverifiable_unknown 时均保留风险，晚到真实证据到达后仅按实结计数且幂等不双记", async () => {
    const day1 = new Date("2026-12-02T08:00:00.000Z");
    const store = await setupClaimedStore(day1);
    const highRule: BillingRule = {
      ...makeDsApiRule(),
      cacheMissPrice: "0.0005",
      outputPrice: "0.0005",
      cacheHitPrice: "0.00005",
    };
    store.setBillingRules(ENT_ID, [highRule]);
    await store.upsertIsolationPolicy({
      id: "pol-f08",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-f08",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 100_000_000n,
      currentPlanQuotaRemaining: 0n,
      snapshotCollectedAt: day1,
    });

    const r1 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "f08-attempt-000001",
      requestHash: "h-a1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "test" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: day1,
    });
    if (r1.kind !== "reserved") throw new Error("unexpected");
    const a1 = store.state.attemptsById.get(r1.attempt.id)!;
    a1.reservedCostCnyMicro = 700n;
    await store.markAttemptUnknown({
      attemptId: a1.id,
      errorHttpStatus: 500,
      errorBody: { error: { code: "E500" } },
      now: day1,
    });
    await store.resolveUnknownAttempt({
      attemptId: a1.id,
      disposition: "written_off_operator_absorbed",
      actor: "system:expiry",
      reason: "72h",
      evidenceRef: "ev-1",
      estimatedWriteoffEnabled: false,
      now: day1,
    });

    const probeRule: BillingRule = {
      ...makeDsApiRule(),
      cacheMissPrice: "0.00001",
      outputPrice: "0.00001",
      cacheHitPrice: "0",
    };
    store.setBillingRules(ENT_ID, [probeRule]);
    const r2Probe = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "f08-probe-00000001",
      requestHash: "h-p1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 10,
      estimatedWriteoffEnabled: true,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: day1,
    });
    if (r2Probe.kind !== "reserved") throw new Error("unexpected");
    const smallReserveCost = r2Probe.attempt.reservedCostCnyMicro;
    await store.markAttemptNotDispatched({
      attemptId: r2Probe.attempt.id,
      errorHttpStatus: 400,
      errorBody: { error: { code: "CANCEL" } },
      now: day1,
    });

    // written_off_operator_absorbed 保留风险 700，700 + smallReserveCost - 1 必须拒绝
    const tightCap = makePoolBudget({
      dailyCostCapCnyMicro: 700n + smallReserveCost - 1n,
      monthlyCostCapCnyMicro: 100_000n,
      deepseekDailyCapCnyMicro: 700n + smallReserveCost - 1n,
    });
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-test",
        idempotencyKey: "f08-check-written-off",
        requestHash: "h-chk1",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "x" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: tightCap,
        now: day1,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 晚到真实证据到达：实际 500 微元，保留 written_off_operator_absorbed 且总盘只计 500（不双计 700+500）
    a1.billingRuleSnapshot = {
      pricingMode: "ABSOLUTE",
      baseRuleId: "r-snap",
      baseRuleVersion: "v1",
      ruleType: "API_PRICE",
      ruleVersion: "v1",
      providerResourceId: RES_DS_SHARED,
      upstreamModel: "deepseek-chat",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: null,
      timezone: null,
      daysOfWeek: null,
      startTime: null,
      endTime: null,
      timeWindows: null,
      multiplier: null,
      cacheHitPrice: "0",
      cacheMissPrice: "0.00001",
      outputPrice: "0.00001",
      currency: "CNY",
      priority: 100,
      sourceStatus: "VERIFIED",
    };
    const userMetricsBefore = computeSpaceBrandLedgerMetrics({
      ...store.state.periodsById.get(a1.periodId)!,
      estimatedWriteoffEnabled: false,
    });
    const settledLate = await store.settleAttemptActual({
      attemptId: a1.id,
      inputTokens: 50,
      outputTokens: 0,
      responseHttpStatus: 200,
      responseBody: { late: true },
      evidenceSource: "reconcile",
      evidenceDigest: "dig-500",
      estimatedWriteoffEnabled: false,
      now: day1,
    });
    expect(settledLate.applied).toBe(true);
    expect(a1.reservationDisposition).toBe("written_off_operator_absorbed");
    expect(a1.actualCostCnyMicro).toBe(500n);
    const userMetricsAfter = computeSpaceBrandLedgerMetrics({
      ...store.state.periodsById.get(a1.periodId)!,
      estimatedWriteoffEnabled: false,
    });
    expect(userMetricsAfter.availableTokens).toBe(userMetricsBefore.availableTokens);

    // 重复投递证据不双记
    const duplicate = await store.settleAttemptActual({
      attemptId: a1.id,
      inputTokens: 50,
      outputTokens: 0,
      responseHttpStatus: 200,
      responseBody: { late: true },
      evidenceSource: "reconcile",
      evidenceDigest: "dig-500",
      estimatedWriteoffEnabled: false,
      now: day1,
    });
    expect(duplicate.applied).toBe(false);

    // 现在实际成本只有 500n，上限 500 + smallReserveCost 允许通过
    const passAfterLate = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "f08-pass-500-00001",
      requestHash: "h-p500",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 10,
      estimatedWriteoffEnabled: true,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget({
        dailyCostCapCnyMicro: 500n + smallReserveCost,
        monthlyCostCapCnyMicro: 100_000n,
        deepseekDailyCapCnyMicro: 500n + smallReserveCost,
      }),
      now: day1,
    });
    expect(passAfterLate.kind).toBe("reserved");
    if (passAfterLate.kind !== "reserved") throw new Error("unexpected");
    await store.markAttemptNotDispatched({
      attemptId: passAfterLate.attempt.id,
      errorHttpStatus: 400,
      errorBody: { error: { code: "CANCEL" } },
      now: day1,
    });

    // written_off_estimated 核销也计入风险，且跨天晚到按 createdAt 归属昨日窗口
    const rEst = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "f08-est-0000000001",
      requestHash: "h-est",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 200,
      estimatedWriteoffEnabled: true,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: day1,
    });
    if (rEst.kind !== "reserved") throw new Error("unexpected");
    const a2 = store.state.attemptsById.get(rEst.attempt.id)!;
    a2.reservedCostCnyMicro = 400n;
    await store.markAttemptUnknown({
      attemptId: a2.id,
      errorHttpStatus: 504,
      errorBody: { error: { code: "E504" } },
      now: day1,
    });
    await store.resolveUnknownAttempt({
      attemptId: a2.id,
      disposition: "written_off_estimated",
      actor: "system:expiry",
      reason: "72h",
      evidenceRef: "ev-2",
      estimatedWriteoffEnabled: true,
      now: day1,
    });

    const day2 = new Date("2026-12-03T08:00:00.000Z");
    await store.settleAttemptActual({
      attemptId: a2.id,
      inputTokens: 90,
      outputTokens: 0,
      responseHttpStatus: 200,
      responseBody: { late: true },
      evidenceSource: "reconcile",
      evidenceDigest: "dig-900",
      estimatedWriteoffEnabled: true,
      now: day2,
    });
    const day2Res = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-test",
      idempotencyKey: "f08-day2-ok-000001",
      requestHash: "h-d2",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "x" }],
      maxTokens: 10,
      estimatedWriteoffEnabled: true,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget({
        dailyCostCapCnyMicro: smallReserveCost,
        monthlyCostCapCnyMicro: 1400n + smallReserveCost,
        deepseekDailyCapCnyMicro: smallReserveCost,
      }),
      now: day2,
    });
    expect(day2Res.kind).toBe("reserved");
  });
});

describe("F10：账务异常自动持久化真实消耗并触发品牌级持久熔断", () => {
  it("超额透支不回滚且自动建立 ACCOUNT_BRAND_LEDGER_ANOMALY，跨月仍熔断、另一品牌不受影响，管理员解除后恢复", async () => {
    const dec = new Date("2026-12-15T01:00:00.000Z");
    const store = await setupClaimedStore(dec, "acc-f10");
    store.setBillingRules(ENT_ID, [makeDsApiRule(), makeZpPlanRule()]);
    await store.upsertIsolationPolicy({
      id: "pol-ds-f10",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-ds",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 100_000_000n,
      currentPlanQuotaRemaining: 0n,
      snapshotCollectedAt: dec,
    });
    await store.upsertIsolationPolicy({
      id: "pol-zp-f10",
      enterpriseId: ENT_ID,
      providerResourceId: RES_ZP_PLAN,
      brandId: "zhipu",
      resourceMode: "CODING_PLAN",
      upstreamModel: "glm-5.2",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-zp",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 0n,
      currentPlanQuotaRemaining: 100_000n,
      snapshotCollectedAt: dec,
    });

    const r1 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-f10",
      idempotencyKey: "f10-overage-000001",
      requestHash: "h-f10-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: dec,
    });
    if (r1.kind !== "reserved") throw new Error("unexpected");

    // 真实消耗远超预占 -> actual_exceeded_reserved + actual_overage + negative_net_balance
    await store.settleAttemptActual({
      attemptId: r1.attempt.id,
      inputTokens: 1_500_000,
      outputTokens: 500_000,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "dig-f10",
      estimatedWriteoffEnabled: false,
      now: dec,
    });

    const settled = store.state.attemptsById.get(r1.attempt.id)!;
    expect(settled.actualRawTokens).toBe(2_000_000n);
    const period = store.state.periodsById.get(settled.periodId)!;
    expect(period.confirmedActualTokens).toBe(2_000_000n);

    const breakers = [...store.state.breakersById.values()].filter(
      (b) => b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY" && b.status === "OPEN",
    );
    expect(breakers).toHaveLength(1);
    expect(breakers[0]!.brandId).toBe("deepseek");
    expect(breakers[0]!.principalId).toBe(settled.principalId);

    // 同品牌后续请求被阻断
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-f10",
        idempotencyKey: "f10-blocked-same-month",
        requestHash: "h-f10-b1",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "blocked" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: dec,
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN" });

    // 另一品牌 zhipu 不受误停
    const zpOk = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-f10",
      idempotencyKey: "f10-other-brand-001",
      requestHash: "h-f10-zp",
      brandId: "zhipu",
      modelAlias: "ql-glm-5.2",
      messages: [{ role: "user", content: "ok" }],
      maxTokens: 10,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: dec,
    });
    expect(zpOk.kind).toBe("reserved");

    // 跨月领取新月权益后 deepseek 仍保持熔断
    const jan = new Date("2027-01-05T01:00:00.000Z");
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-f10",
      idempotencyKey: "claim-jan-f10-0001",
      openConfig: OPEN_CFG,
      poolBudgetReady: true,
      now: jan,
    });
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-f10",
        idempotencyKey: "f10-blocked-next-month",
        requestHash: "h-f10-b2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "still blocked" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: jan,
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN" });

    // 管理员明确解除后，新月 deepseek 恢复放行
    await store.resolveCircuitBreaker({
      enterpriseId: ENT_ID,
      breakerId: breakers[0]!.id,
      adminUserId: "00000000-0000-4000-8000-000000000999",
      reason: "账务异常复核完毕放行",
      now: jan,
    });
    const afterResolve = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-f10",
      idempotencyKey: "f10-after-resolve-ok",
      requestHash: "h-f10-ok",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "recovered" }],
      maxTokens: 10,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: jan,
    });
    expect(afterResolve.kind).toBe("reserved");
  });

  it("reservedUnderflow 时钳位 activeReservedTokens=0n 并持久化实际消耗与开启持久熔断", async () => {
    const now = new Date("2026-12-16T01:00:00.000Z");
    const store = await setupClaimedStore(now, "acc-underflow");
    store.setBillingRules(ENT_ID, [makeDsApiRule()]);
    await store.upsertIsolationPolicy({
      id: "pol-ds-uf",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-uf",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 100_000_000n,
      currentPlanQuotaRemaining: 0n,
      snapshotCollectedAt: now,
    });
    const r = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-underflow",
      idempotencyKey: "underflow-0000000001",
      requestHash: "h-uf",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now,
    });
    if (r.kind !== "reserved") throw new Error("unexpected");
    const period = store.state.periodsById.get(r.attempt.periodId)!;
    period.activeReservedTokens = 1n;

    await store.settleAttemptActual({
      attemptId: r.attempt.id,
      inputTokens: 10,
      outputTokens: 5,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "dig-uf",
      estimatedWriteoffEnabled: false,
      now,
    });

    expect(period.activeReservedTokens).toBe(0n);
    expect(period.confirmedActualTokens).toBe(15n);
    const openBreaker = [...store.state.breakersById.values()].find(
      (b) => b.principalId === r.attempt.principalId && b.scope === "ACCOUNT_BRAND_LEDGER_ANOMALY",
    );
    expect(openBreaker?.status).toBe("OPEN");
  });
});

function makeExactTenthMicroRule(resourceId = RES_DS_SHARED): BillingRule {
  return {
    id: "rule-exact-tenth-micro",
    pricingMode: "ABSOLUTE",
    ruleType: "API_PRICE",
    ruleVersion: "v1",
    providerResourceId: resourceId,
    upstreamModel: "deepseek-chat",
    effectiveFrom: Date.parse("2026-01-01T00:00:00.000Z"),
    effectiveTo: null,
    timezone: null,
    daysOfWeek: null,
    startTime: null,
    endTime: null,
    timeWindows: null,
    multiplier: null,
    cacheHitPrice: "0.00000002",
    cacheMissPrice: "0.0000001",
    outputPrice: "0.0000001",
    currency: "CNY",
    priority: 100,
    sourceStatus: "VERIFIED",
  };
}

describe("R1 / R2 / R3 专项回归验证", () => {
  it("R1(a)：连续成功结算但快照未刷新时扣减水位后已结算消耗；刷新新快照后放行且不双扣", async () => {
    const t0 = new Date("2026-12-02T03:00:00.000Z");
    const t1 = new Date("2026-12-02T03:01:00.000Z");
    const t2 = new Date("2026-12-02T03:02:00.000Z");
    const t3 = new Date("2026-12-02T03:03:00.000Z");
    const store = await setupClaimedStore(t0, "acc-r1-a");
    store.setBillingRules(ENT_ID, [makeExactTenthMicroRule()]);

    await store.upsertIsolationPolicy({
      id: "pol-r1-a",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-r1-a",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 110n,
      snapshotCollectedAt: t0,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });

    // 第 1 笔预占成本 10（44 + 56 = 100 tokens * 0.1 微元），实结 10（50 + 50 tokens）
    const r1 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r1-a",
      idempotencyKey: "r1a-first-00000001",
      requestHash: "r1a-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: t0,
    });
    expect(r1.kind).toBe("reserved");
    if (r1.kind !== "reserved") throw new Error("unexpected");
    expect(r1.attempt.reservedCostCnyMicro).toBe(10n);

    await store.settleAttemptActual({
      attemptId: r1.attempt.id,
      inputTokens: 50,
      outputTokens: 50,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "d-r1a-1",
      estimatedWriteoffEnabled: false,
      now: t1,
    });

    // 快照未刷新（仍为 t0 余额 110），held=0，第 2 笔成本 10 必须被拒
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-r1-a",
        idempotencyKey: "r1a-second-blocked",
        requestHash: "r1a-2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t2,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 刷新快照（collected_at=t2 > 第 1 笔 settled_at=t1，新余额 120），旧消费退出差额，第 2 笔放行且不双扣
    await store.upsertIsolationPolicy({
      id: "pol-r1-a",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-r1-a",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 120n,
      snapshotCollectedAt: t2,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });
    const r2 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r1-a",
      idempotencyKey: "r1a-second-passed1",
      requestHash: "r1a-2",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: t3,
    });
    expect(r2.kind).toBe("reserved");
  });

  it("R1(b)：两种核销后仍未确认（unverifiable_unknown）且快照未刷新时持续扣除共享池风险", async () => {
    for (const [idx, disposition, estEnabled] of [
      [1, "written_off_operator_absorbed", false] as const,
      [2, "written_off_estimated", true] as const,
    ]) {
      const t0 = new Date("2026-12-02T03:10:00.000Z");
      const t1 = new Date("2026-12-02T03:11:00.000Z");
      const t2 = new Date("2026-12-02T03:12:00.000Z");
      const store = await setupClaimedStore(t0, `acc-r1-b-${idx}`);
      store.setBillingRules(ENT_ID, [makeExactTenthMicroRule()]);
      await store.upsertIsolationPolicy({
        id: `pol-r1-b-${idx}`,
        enterpriseId: ENT_ID,
        providerResourceId: RES_DS_SHARED,
        brandId: "deepseek",
        resourceMode: "API",
        upstreamModel: "deepseek-chat",
        isolationTier: "SHARED_UPSTREAM_POOL",
        sharedBoundaryEvidence: "shared-r1-b",
        enterpriseReservedBalanceFloor: 100n,
        enterpriseReservedPlanQuota: 0n,
        enterpriseReservedConcurrency: 0,
        enterpriseReservedRpm: 0,
        publicOpen: true,
        upstreamIsolationVerified: true,
        currentBalance: 110n,
        snapshotCollectedAt: t0,
        sharedMaxConcurrency: 10,
        sharedRpmLimit: 100,
      });

      const r1 = await store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: `acc-r1-b-${idx}`,
        idempotencyKey: `r1b-${idx}-first-00001`,
        requestHash: `r1b-${idx}-1`,
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t0,
      });
      if (r1.kind !== "reserved") throw new Error("unexpected");
      await store.markAttemptUnknown({
        attemptId: r1.attempt.id,
        errorHttpStatus: 502,
        errorBody: { error: { code: "BAD_GATEWAY" } },
        now: t0,
      });
      await store.resolveUnknownAttempt({
        attemptId: r1.attempt.id,
        disposition,
        actor: "system:expiry",
        reason: "72h",
        evidenceRef: `ev-r1b-${idx}`,
        estimatedWriteoffEnabled: estEnabled,
        now: t1,
      });

      // 快照仍为 t0 余额 110，未确认核销风险 10 仍在，第 2 笔（10）必须被拒
      await expect(
        store.reserveAttempt({
          enterpriseId: ENT_ID,
          issuer: ISSUER,
          accountId: `acc-r1-b-${idx}`,
          idempotencyKey: `r1b-${idx}-second-0001`,
          requestHash: `r1b-${idx}-2`,
          brandId: "deepseek",
          modelAlias: "qianliu-deepseek",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 56,
          estimatedWriteoffEnabled: estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makePoolBudget(),
          now: t2,
        }),
      ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });
    }
  });

  it("R1 回归 A & B：API 与 CODING_PLAN 共享池在两种 unverifiable_unknown 核销后推进快照至 t2 > resolvedAt 仍拒入；settleAttemptActual 补证并于 t3 > t2 推进快照后不双扣放行", async () => {
    const scenarios = [
      {
        label: "api-operator-absorbed",
        mode: "API" as const,
        brandId: "deepseek" as const,
        modelAlias: "qianliu-deepseek",
        resourceId: RES_DS_SHARED,
        upstreamModel: "deepseek-chat",
        disposition: "written_off_operator_absorbed" as const,
        estEnabled: false,
      },
      {
        label: "api-estimated",
        mode: "API" as const,
        brandId: "deepseek" as const,
        modelAlias: "qianliu-deepseek",
        resourceId: RES_DS_SHARED,
        upstreamModel: "deepseek-chat",
        disposition: "written_off_estimated" as const,
        estEnabled: true,
      },
      {
        label: "plan-operator-absorbed",
        mode: "CODING_PLAN" as const,
        brandId: "zhipu" as const,
        modelAlias: "ql-glm-5.2",
        resourceId: RES_ZP_PLAN,
        upstreamModel: "glm-5.2",
        disposition: "written_off_operator_absorbed" as const,
        estEnabled: false,
      },
      {
        label: "plan-estimated",
        mode: "CODING_PLAN" as const,
        brandId: "zhipu" as const,
        modelAlias: "ql-glm-5.2",
        resourceId: RES_ZP_PLAN,
        upstreamModel: "glm-5.2",
        disposition: "written_off_estimated" as const,
        estEnabled: true,
      },
    ];

    for (const sc of scenarios) {
      const t0 = new Date("2026-12-02T03:15:00.000Z");
      const t1 = new Date("2026-12-02T03:16:00.000Z");
      const t2 = new Date("2026-12-02T03:17:00.000Z");
      const t3 = new Date("2026-12-02T03:18:00.000Z");
      const accountId = `acc-r1-reg-${sc.label}`;
      const store = await setupClaimedStore(t0, accountId);
      store.setBillingRules(ENT_ID, [
        sc.mode === "API" ? makeExactTenthMicroRule(sc.resourceId) : makeZpPlanRule(sc.resourceId),
      ]);

      const upsertPoolSnapshot = (snapshotAt: Date, balanceOrQuota: bigint) =>
        store.upsertIsolationPolicy({
          id: `pol-r1-reg-${sc.label}`,
          enterpriseId: ENT_ID,
          providerResourceId: sc.resourceId,
          brandId: sc.brandId,
          resourceMode: sc.mode,
          upstreamModel: sc.upstreamModel,
          isolationTier: "SHARED_UPSTREAM_POOL",
          sharedBoundaryEvidence: `shared-r1-${sc.label}`,
          enterpriseReservedBalanceFloor: sc.mode === "API" ? 100n : 0n,
          enterpriseReservedPlanQuota: sc.mode === "CODING_PLAN" ? 99_700n : 0n,
          enterpriseReservedConcurrency: 0,
          enterpriseReservedRpm: 0,
          publicOpen: true,
          upstreamIsolationVerified: true,
          currentBalance: sc.mode === "API" ? balanceOrQuota : 0n,
          currentPlanQuotaRemaining: sc.mode === "CODING_PLAN" ? balanceOrQuota : 0n,
          snapshotCollectedAt: snapshotAt,
          sharedMaxConcurrency: 10,
          sharedRpmLimit: 100,
        });

      const initialPoolHeadroom = sc.mode === "API" ? 110n : 100_000n;
      const settledPoolHeadroom = sc.mode === "API" ? 105n : 99_850n;
      await upsertPoolSnapshot(t0, initialPoolHeadroom);

      const r1 = await store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId,
        idempotencyKey: `r1reg-${sc.label}-first-01`,
        requestHash: `r1reg-${sc.label}-1`,
        brandId: sc.brandId,
        modelAlias: sc.modelAlias,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: sc.estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t0,
      });
      if (r1.kind !== "reserved") throw new Error("unexpected");
      expect(r1.attempt.reservedTokens).toBe(100n);
      if (sc.mode === "API") {
        expect(r1.attempt.reservedCostCnyMicro).toBe(10n);
      } else {
        expect(r1.attempt.reservedPlanQuota).toBe(300n);
      }

      const period = store.state.periodsById.get(r1.attempt.periodId)!;
      const metricsWhileHeld = computeSpaceBrandLedgerMetrics({
        ...period,
        estimatedWriteoffEnabled: sc.estEnabled,
      });

      await store.markAttemptUnknown({
        attemptId: r1.attempt.id,
        errorHttpStatus: 502,
        errorBody: { error: { code: "BAD_GATEWAY" } },
        now: t0,
      });
      await store.resolveUnknownAttempt({
        attemptId: r1.attempt.id,
        disposition: sc.disposition,
        actor: "system:expiry",
        reason: "72h",
        evidenceRef: `ev-r1reg-${sc.label}`,
        estimatedWriteoffEnabled: sc.estEnabled,
        now: t1,
      });

      const attemptAfterResolve = store.state.attemptsById.get(r1.attempt.id)!;
      expect(attemptAfterResolve.usageEvidenceStatus).toBe("unverifiable_unknown");
      expect(attemptAfterResolve.reservationDisposition).toBe(sc.disposition);
      expect(attemptAfterResolve.resolvedAt?.toISOString()).toBe(t1.toISOString());

      // 用户侧核销额度释放政策未破坏：activeReservedTokens 归零；operator_absorbed 释放用户额度，estimated 转为估算核销扣除
      expect(period.activeReservedTokens).toBe(0n);
      const metricsAfterResolve = computeSpaceBrandLedgerMetrics({
        ...period,
        estimatedWriteoffEnabled: sc.estEnabled,
      });
      if (sc.disposition === "written_off_operator_absorbed") {
        expect(metricsAfterResolve.availableTokens).toBe(metricsWhileHeld.availableTokens + 100n);
      } else {
        expect(period.estimatedWriteoffDeductedTokens).toBe(100n);
        expect(metricsAfterResolve.availableTokens).toBe(metricsWhileHeld.availableTokens);
      }

      // 回归 A：将快照推进至 t2 > resolvedAt(t1)，余额/配额保持不变且无覆盖证据 -> 新个人请求仍被拒绝
      await upsertPoolSnapshot(t2, initialPoolHeadroom);
      await expect(
        store.reserveAttempt({
          enterpriseId: ENT_ID,
          issuer: ISSUER,
          accountId,
          idempotencyKey: `r1reg-${sc.label}-blocked-t2`,
          requestHash: `r1reg-${sc.label}-2`,
          brandId: sc.brandId,
          modelAlias: sc.modelAlias,
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 6,
          estimatedWriteoffEnabled: sc.estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makePoolBudget(),
          now: t2,
        }),
      ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

      // 回归 B：在 t2 写入晚到真实证据（50 tokens -> API 5n / CODING_PLAN 150n），替换保守预占不双扣
      const lateSettled = await store.settleAttemptActual({
        attemptId: r1.attempt.id,
        inputTokens: 25,
        outputTokens: 25,
        responseHttpStatus: 200,
        responseBody: { late: true },
        evidenceSource: "reconcile_late",
        evidenceDigest: `dig-r1reg-${sc.label}`,
        estimatedWriteoffEnabled: sc.estEnabled,
        now: t2,
      });
      expect(lateSettled.applied).toBe(true);
      expect(attemptAfterResolve.usageEvidenceStatus).toBe("confirmed_actual");
      expect(attemptAfterResolve.settledAt?.toISOString()).toBe(t2.toISOString());

      // 快照仍在 t2（settledAt = t2 >= watermarkAt）：仅扣实际 5n/150n，不与原 10n/300n 双扣；请求 6n/180n 被拒，5n/150n 放行
      await expect(
        store.reserveAttempt({
          enterpriseId: ENT_ID,
          issuer: ISSUER,
          accountId,
          idempotencyKey: `r1reg-${sc.label}-t2-6n-blk`,
          requestHash: `r1reg-${sc.label}-6n`,
          brandId: sc.brandId,
          modelAlias: sc.modelAlias,
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 16,
          estimatedWriteoffEnabled: sc.estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makePoolBudget(),
          now: t2,
        }),
      ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

      const passAtT2 = await store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId,
        idempotencyKey: `r1reg-${sc.label}-t2-5n-ok`,
        requestHash: `r1reg-${sc.label}-5n-t2`,
        brandId: sc.brandId,
        modelAlias: sc.modelAlias,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: sc.estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t2,
      });
      expect(passAtT2.kind).toBe("reserved");
      if (passAtT2.kind !== "reserved") throw new Error("unexpected");
      await store.markAttemptNotDispatched({
        attemptId: passAtT2.attempt.id,
        errorHttpStatus: 499,
        errorBody: { error: { code: "PROBE_RELEASE" } },
        now: t2,
      });

      // 快照推进至 t3 > t2（余额/配额已扣减实际消耗 5n/150n）：原风险干净退出不双扣，新 5n/150n 请求正常放行
      await upsertPoolSnapshot(t3, settledPoolHeadroom);
      const passAtT3 = await store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId,
        idempotencyKey: `r1reg-${sc.label}-t3-5n-ok`,
        requestHash: `r1reg-${sc.label}-5n-t3`,
        brandId: sc.brandId,
        modelAlias: sc.modelAlias,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: sc.estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t3,
      });
      expect(passAtT3.kind).toBe("reserved");
    }
  });

  it("R1(c)：企业非个人主体在快照后消费 5，个人成本 6 拒入、成本 5 允许；企业 UNKNOWN_COST 时 fail-closed", async () => {
    const t0 = new Date("2026-12-02T03:20:00.000Z");
    const t1 = new Date("2026-12-02T03:21:00.000Z");
    const t2 = new Date("2026-12-02T03:22:00.000Z");
    const store = await setupClaimedStore(t0, "acc-r1-c");
    store.setBillingRules(ENT_ID, [makeExactTenthMicroRule()]);
    await store.upsertIsolationPolicy({
      id: "pol-r1-c",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-r1-c",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 110n,
      snapshotCollectedAt: t0,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });

    // 注册企业非个人主体并在快照水位 t0 之后写入 5 微元（0.000005 CNY）消费
    const empPrincipalId = "00000000-0000-4000-8000-000000000888";
    store.state.principalsById.set(empPrincipalId, {
      id: empPrincipalId,
      enterpriseId: ENT_ID,
      type: "EMPLOYEE",
      name: "emp-1",
      status: "ACTIVE",
      archivedAt: null,
      issuer: "",
      accountId: "",
      displayLabel: "emp-1",
      accountStatus: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    store.state.corePipeline.ledgerLines.set("ent-ue-1", {
      id: "ent-ll-1",
      aiRequestId: "ent-req-1",
      usageEventId: "ent-ue-1",
      providerResourceId: RES_DS_SHARED,
      resourceMode: "API",
      apiCost: "0.00000500",
      apiCostCurrency: "CNY",
      apiCostStatus: "PRICED_USAGE",
      deductedQuota: null,
      usageQuality: "PROVIDER_REPORTED",
      billingRuleId: "rule-exact-tenth-micro",
      ruleVersion: "v1",
      enterpriseId: ENT_ID,
      principalId: empPrincipalId,
      principalType: "EMPLOYEE",
      settledAt: t1,
      createdAt: t1,
    });

    // 个人成本 6（44 + 16 = 60 tokens * 0.1 = 6）：110 - 5 - 6 = 99 < 100 -> 拒入
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-r1-c",
        idempotencyKey: "r1c-cost6-reject-01",
        requestHash: "r1c-6",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 16,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: t2,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 个人成本 5（44 + 6 = 50 tokens * 0.1 = 5）：110 - 5 - 5 = 100 >= 100 -> 允许
    const pass = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r1-c",
      idempotencyKey: "r1c-cost5-pass-001",
      requestHash: "r1c-5",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 6,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: t2,
    });
    expect(pass.kind).toBe("reserved");

    // 刷新快照到 t2 后再有企业 UNKNOWN_COST 消费 -> 共享池余额不确定 fail-closed 拒入
    await store.upsertIsolationPolicy({
      id: "pol-r1-c",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared-r1-c",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
      currentBalance: 1_000_000n,
      snapshotCollectedAt: t2,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 100,
    });
    store.state.corePipeline.ledgerLines.set("ent-ue-2", {
      id: "ent-ll-2",
      aiRequestId: "ent-req-2",
      usageEventId: "ent-ue-2",
      providerResourceId: RES_DS_SHARED,
      resourceMode: "API",
      apiCost: null,
      apiCostCurrency: null,
      apiCostStatus: "UNKNOWN_COST",
      deductedQuota: null,
      usageQuality: "UNKNOWN",
      billingRuleId: null,
      ruleVersion: null,
      enterpriseId: ENT_ID,
      principalId: empPrincipalId,
      principalType: "EMPLOYEE",
      settledAt: new Date(t2.getTime() + 1000),
      createdAt: new Date(t2.getTime() + 1000),
    });
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-r1-c",
        idempotencyKey: "r1c-unknown-reject1",
        requestHash: "r1c-unk",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now: new Date(t2.getTime() + 2000),
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });
  });

  it("R2：12 月准入 UNKNOWN → 1 月新订阅期生效后晚到补证，Space 原期、ledger_line.settled_at 与 subscription_period_id 均锁定 12 月且不双计", async () => {
    const dec = new Date("2026-12-20T08:00:00.000Z");
    const jan = new Date("2027-01-05T08:00:00.000Z");
    const store = await setupClaimedStore(dec, "acc-r2");
    store.setBillingRules(ENT_ID, [makeZpPlanRule()]);

    const decSubId = "sub-2026-12";
    const janSubId = "sub-2027-01";
    store.state.corePipeline.subscriptionPeriods.set(decSubId, {
      id: decSubId,
      enterpriseId: ENT_ID,
      providerResourceId: RES_ZP_PLAN,
      periodStart: new Date("2026-12-01T00:00:00.000+08:00"),
      periodEndExclusive: new Date("2027-01-01T00:00:00.000+08:00"),
      reversedByEventId: null,
      createdAt: new Date("2026-12-01T00:00:00.000+08:00"),
    });
    store.state.corePipeline.subscriptionPeriods.set(janSubId, {
      id: janSubId,
      enterpriseId: ENT_ID,
      providerResourceId: RES_ZP_PLAN,
      periodStart: new Date("2027-01-01T00:00:00.000+08:00"),
      periodEndExclusive: new Date("2027-02-01T00:00:00.000+08:00"),
      reversedByEventId: null,
      createdAt: new Date("2027-01-01T00:00:00.000+08:00"),
    });

    await store.upsertIsolationPolicy({
      id: "pol-r2-zp",
      enterpriseId: ENT_ID,
      providerResourceId: RES_ZP_PLAN,
      brandId: "zhipu",
      resourceMode: "CODING_PLAN",
      upstreamModel: "glm-5.2",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-r2",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
    });

    // 12 月准入并进入 UNKNOWN
    const r = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r2",
      idempotencyKey: "r2-dec-unknown-0001",
      requestHash: "r2-dec",
      brandId: "zhipu",
      modelAlias: "ql-glm-5.2",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now: dec,
    });
    if (r.kind !== "reserved") throw new Error("unexpected");
    await store.markAttemptUnknown({
      attemptId: r.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "BAD_GATEWAY" } },
      now: dec,
    });
    const ueDec = store.state.corePipeline.usageEvents.get(`${r.attempt.requestId}:attempt1`)!;
    const lineBefore = store.state.corePipeline.ledgerLines.get(ueDec.id)!;
    expect(lineBefore.settledAt?.toISOString()).toBe(dec.toISOString());
    expect(lineBefore.subscriptionPeriodId).toBe(decSubId);

    // 1 月领取 1 月权益（模拟跨月且 1 月新订阅期已生效）
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r2",
      idempotencyKey: "claim-r2-jan-00001",
      openConfig: OPEN_CFG,
      poolBudgetReady: true,
      now: jan,
    });

    // 1 月晚到补证
    const settled = await store.settleAttemptActual({
      attemptId: r.attempt.id,
      inputTokens: 40,
      outputTokens: 10,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late_callback",
      evidenceDigest: "dig-r2-jan",
      estimatedWriteoffEnabled: false,
      now: jan,
    });
    expect(settled.applied).toBe(true);

    // 重复补证幂等不双计
    const dup = await store.settleAttemptActual({
      attemptId: r.attempt.id,
      inputTokens: 40,
      outputTokens: 10,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late_callback",
      evidenceDigest: "dig-r2-jan",
      estimatedWriteoffEnabled: false,
      now: jan,
    });
    expect(dup.applied).toBe(false);

    const decPeriod = store.state.periodsById.get(r.attempt.periodId)!;
    expect(decPeriod.periodMonth).toBe("2026-12");
    expect(decPeriod.confirmedActualTokens).toBe(50n);
    const lineAfter = store.state.corePipeline.ledgerLines.get(ueDec.id)!;
    expect(lineAfter.settledAt?.toISOString()).toBe(dec.toISOString());
    expect(lineAfter.subscriptionPeriodId).toBe(decSubId);
    expect(lineAfter.deductedQuota).toBe(150n);
  });

  it("R3：复现 compute-review.ts 缺 cacheHitPrice 规则被 matchSpaceBillingRule 与 reserveAttempt 拒绝；异常 actualCostCnyMicro=null 持续保留保守风险", async () => {
    const now = new Date("2026-12-02T10:00:00.000Z");
    const incompleteRule: BillingRule = {
      id: "r-missing-cache-hit",
      pricingMode: "ABSOLUTE",
      ruleType: "API_PRICE",
      ruleVersion: "v1",
      providerResourceId: RES_DS_SHARED,
      upstreamModel: "deepseek-chat",
      effectiveFrom: 0,
      effectiveTo: null,
      timezone: null,
      daysOfWeek: null,
      startTime: null,
      endTime: null,
      timeWindows: null,
      multiplier: null,
      cacheHitPrice: null,
      cacheMissPrice: "0.000002",
      outputPrice: "0.000008",
      currency: "CNY",
      priority: 100,
      sourceStatus: "VERIFIED",
    };
    expect(matchSpaceBillingRule([incompleteRule], RES_DS_SHARED, "deepseek-chat", "API", now)).toBeNull();

    const store = await setupClaimedStore(now, "acc-r3");
    store.setBillingRules(ENT_ID, [incompleteRule]);
    await store.upsertIsolationPolicy({
      id: "pol-r3",
      enterpriseId: ENT_ID,
      providerResourceId: RES_DS_SHARED,
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated-r3",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
    });
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-r3",
        idempotencyKey: "r3-missing-cache-01",
        requestHash: "r3-miss",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget(),
        now,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 纵深防御：正常准入后模拟冻结规则异常导致 actualCostCnyMicro=null，总盘预算仍保留保守 reservedCostCnyMicro
    store.setBillingRules(ENT_ID, [makeExactTenthMicroRule()]);
    const r1 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r3",
      idempotencyKey: "r3-null-actual-001",
      requestHash: "r3-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget(),
      now,
    });
    if (r1.kind !== "reserved") throw new Error("unexpected");
    const a1 = store.state.attemptsById.get(r1.attempt.id)!;
    expect(a1.reservedCostCnyMicro).toBe(10n);
    a1.billingRuleSnapshot = { ...(a1.billingRuleSnapshot ?? {}), cacheHitPrice: null };

    await store.settleAttemptActual({
      attemptId: a1.id,
      inputTokens: 80,
      outputTokens: 10,
      cacheTokens: 50,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "dig-r3-null",
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(a1.usageEvidenceStatus).toBe("confirmed_actual");
    expect(a1.actualCostCnyMicro).toBeNull();

    // 总盘日限额为 14n（a1 保守风险 10n + 新请求 5n = 15n > 14n）必须拒绝
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc-r3",
        idempotencyKey: "r3-budget-block-01",
        requestHash: "r3-2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makePoolBudget({
          dailyCostCapCnyMicro: 14n,
          deepseekDailyCapCnyMicro: 14n,
        }),
        now,
      }),
    ).rejects.toMatchObject({ code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 限额恰好 15n（10n + 5n = 15n）时放行，证明总盘精准计入了保守风险 10n
    const passTight = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc-r3",
      idempotencyKey: "r3-budget-pass-001",
      requestHash: "r3-3",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 6,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makePoolBudget({
        dailyCostCapCnyMicro: 15n,
        deepseekDailyCapCnyMicro: 15n,
      }),
      now,
    });
    expect(passTight.kind).toBe("reserved");
  });
});
