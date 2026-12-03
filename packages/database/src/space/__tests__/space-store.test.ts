import { describe, expect, it } from "vitest";
import { InMemorySpaceStore, type SpaceStoreOpenClaimConfig, type SpaceStorePoolBudget } from "../../index.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const ISSUER = "https://space.qianliukeji.com.cn";

function openCfg(overrides: Partial<SpaceStoreOpenClaimConfig> = {}): SpaceStoreOpenClaimConfig {
  return {
    spaceConsumptionEnabled: true,
    spaceEntitlementOpen: true,
    grayscaleMode: "all",
    capAccounts: 100,
    policyVersion: "2026-12-v1",
    ...overrides,
  };
}

function poolBudget(overrides: Partial<SpaceStorePoolBudget> = {}): SpaceStorePoolBudget {
  return {
    dailyCostCapCnyMicro: 1_000_000_000n,
    monthlyCostCapCnyMicro: 10_000_000_000n,
    deepseekDailyCapCnyMicro: 500_000_000n,
    zhipuDailyCapCnyMicro: 500_000_000n,
    zhipuDailyPlanQuotaCap: 1000n,
    maxConcurrency: 20,
    rpmLimit: 100,
    maxQueueDepth: 5,
    ...overrides,
  };
}

async function seedReadyAccount(
  store: InMemorySpaceStore,
  accountId: string,
  now = new Date("2026-12-10T10:00:00+08:00"),
) {
  await store.ensurePersonalPrincipal({
    enterpriseId: ENT_ID,
    issuer: ISSUER,
    accountId,
    displayLabel: `${accountId.slice(0, 4)}***@example.com`,
    accountStatus: "active",
    now,
  });
  await store.upsertIsolationPolicy({
    id: "pol-ds",
    enterpriseId: ENT_ID,
    providerResourceId: "res-ds-1",
    brandId: "deepseek",
    resourceMode: "API",
    upstreamModel: "deepseek-chat",
    isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
    sharedBoundaryEvidence: "dedicated deepseek account",
    enterpriseReservedBalanceFloor: 0n,
    enterpriseReservedPlanQuota: 0n,
    enterpriseReservedConcurrency: 0,
    enterpriseReservedRpm: 0,
    upstreamIsolationVerified: true,
    publicOpen: true,
  });
  await store.upsertIsolationPolicy({
    id: "pol-zp",
    enterpriseId: ENT_ID,
    providerResourceId: "res-zp-1",
    brandId: "zhipu",
    resourceMode: "CODING_PLAN",
    upstreamModel: "glm-5.2",
    isolationTier: "SHARED_UPSTREAM_POOL",
    sharedBoundaryEvidence: "zhipu shared coding plan with reserved enterprise floor",
    enterpriseReservedBalanceFloor: 100_000n,
    enterpriseReservedPlanQuota: 50n,
    enterpriseReservedConcurrency: 5,
    enterpriseReservedRpm: 20,
    upstreamIsolationVerified: true,
    publicOpen: true,
    currentBalance: 500_000n,
    currentPlanQuotaRemaining: 200n,
    currentSharedConcurrencyUsed: 0,
    currentSharedRpmUsed: 0,
  });
}

describe("SpaceStore C1/C2/C3 事务、幂等、门禁、核销与熔断", () => {
  it("9.1 C-IDENTITY & C-DISABLED: 并发 ensure 仅建一主体；停用后 ensure 不复活", async () => {
    const store = new InMemorySpaceStore();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        store.ensurePersonalPrincipal({
          enterpriseId: ENT_ID,
          issuer: ISSUER,
          accountId: "acc_concurrent_1",
          displayLabel: "al***@example.com",
          accountStatus: "active",
        }),
      ),
    );
    const ids = new Set(results.map((r) => r.principal_id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.created).length).toBe(1);

    const pid = results[0]!.principal_id;
    await store.adminUpdatePrincipalStatus({
      enterpriseId: ENT_ID,
      principalId: pid,
      status: "DISABLED",
      adminUserId: "adm_1",
      reason: "manual disable",
    });

    const afterDisable = await store.ensurePersonalPrincipal({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_concurrent_1",
      displayLabel: "al***@example.com",
      accountStatus: "active",
    });
    expect(afterDisable.principal_id).toBe(pid);
    expect(afterDisable.status).toBe("DISABLED");
    expect(afterDisable.created).toBe(false);
  });

  it("10.1–10.4 C-CLAIM / C-MONTH / C-OPEN: 查询不发、单事务双品牌、跨月同键绑定原月、灰度与名额并发门禁", async () => {
    const store = new InMemorySpaceStore();
    const decTime = new Date("2026-12-31T23:59:59.000+08:00");
    const janTime = new Date("2027-01-01T00:00:02.000+08:00");
    await seedReadyAccount(store, "acc_1", decTime);
    await seedReadyAccount(store, "acc_2", decTime);

    // 登录查询不发放
    const snapBefore = await store.getEntitlementsSnapshot({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_1",
      openConfig: openCfg({ grayscaleMode: "allowlist" }),
      poolBudgetReady: true,
      now: decTime,
    });
    expect(snapBefore.service_status).toBe("rollout_excluded");
    expect(snapBefore.brands.every((b) => b.status === "claimable" && b.granted_tokens === "0")).toBe(true);

    // 灰度外拒绝
    await expect(
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_1",
        idempotencyKey: "claim-key-rollout-0001",
        openConfig: openCfg({ grayscaleMode: "allowlist", capAccounts: 1 }),
        poolBudgetReady: true,
        now: decTime,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "ENTITLEMENT_NOT_IN_ROLLOUT" });

    // 加入灰度，名额上限=1，两人并发抢最后 1 个名额
    await store.setRolloutAllowlist({ issuer: ISSUER, accountId: "acc_1", enabled: true });
    await store.setRolloutAllowlist({ issuer: ISSUER, accountId: "acc_2", enabled: true });
    const [r1, r2] = await Promise.allSettled([
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_1",
        idempotencyKey: "claim-key-race-00001",
        openConfig: openCfg({ grayscaleMode: "allowlist", capAccounts: 1 }),
        poolBudgetReady: true,
        now: decTime,
      }),
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_2",
        idempotencyKey: "claim-key-race-00002",
        openConfig: openCfg({ grayscaleMode: "allowlist", capAccounts: 1 }),
        poolBudgetReady: true,
        now: decTime,
      }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      httpStatus: 409,
      code: "ENTITLEMENT_OPEN_CAP_REACHED",
    });

    const winnerAccount = r1.status === "fulfilled" ? "acc_1" : "acc_2";
    const winnerKey = r1.status === "fulfilled" ? "claim-key-race-00001" : "claim-key-race-00002";

    // 跨月同键同载荷重试返回 12 月原结果，不自动领 1 月
    const replayAcrossMonth = await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: winnerAccount,
      idempotencyKey: winnerKey,
      openConfig: openCfg({ grayscaleMode: "allowlist", capAccounts: 10 }),
      poolBudgetReady: true,
      now: janTime,
    });
    expect(replayAcrossMonth.httpStatus).toBe(200);
    expect(replayAcrossMonth.body.replayed).toBe(true);
    expect(replayAcrossMonth.body.period_month).toBe("2026-12");

    // 1月查询仍显示未领取
    const janSnap = await store.getEntitlementsSnapshot({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: winnerAccount,
      openConfig: openCfg({ grayscaleMode: "all", capAccounts: 10 }),
      poolBudgetReady: true,
      now: janTime,
    });
    expect(janSnap.period_month).toBe("2027-01");
    expect(janSnap.is_first_claim).toBe(false);
    expect(janSnap.has_prior_claims).toBe(true);
    expect(janSnap.brands.every((b) => b.status === "claimable")).toBe(true);

    // 过期页面携 expected_period_month=2026-12 在 2027-01 用新键提交返 ENTITLEMENT_PERIOD_MISMATCH
    await expect(
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: winnerAccount,
        idempotencyKey: "claim-key-stale-page-01",
        expectedPeriodMonth: "2026-12",
        openConfig: openCfg({ grayscaleMode: "all", capAccounts: 10 }),
        poolBudgetReady: true,
        now: janTime,
      }),
    ).rejects.toMatchObject({ httpStatus: 409, code: "ENTITLEMENT_PERIOD_MISMATCH" });
  });

  it("11.3–11.7 C-ATTEMPT / C-SETTLE / C-RESOLUTION: 独立预占、跨月结算、72h 兜底与晚到冲正", async () => {
    const store = new InMemorySpaceStore();
    const t0 = new Date("2026-12-31T23:55:00+08:00");
    await seedReadyAccount(store, "acc_u", t0);
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_u",
      idempotencyKey: "claim-key-usage-0001",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now: t0,
    });

    // 把 12 月 DeepSeek granted 设为 1000 模拟精确边界测试
    const p = [...store.state.periodsById.values()].find((x) => x.brandId === "deepseek")!;
    p.grantedTokens = 1000n;

    // A 预占 700 (通过 max_tokens 精确控制: inputUpperBound + effectiveMaxTokens = 700)
    const resA = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_u",
      idempotencyKey: "gw-req-key-aaaa-0001",
      requestHash: "h1",
      modelAlias: "qianliu-deepseek",
      brandId: "deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 600,
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: false,
      now: t0,
    });
    expect(resA.kind).toBe("reserved");
    if (resA.kind !== "reserved") throw new Error("unexpected");
    const reservedA = resA.attempt.reservedTokens;
    expect(reservedA).toBeGreaterThan(600n);
    expect(reservedA).toBeLessThan(700n);

    // 转 UNKNOWN
    await store.markAttemptUnknown({
      attemptId: resA.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "UPSTREAM_STREAM_ABORTED" } },
      now: t0,
    });

    // B 需要 700 -> 剩余不足，必须拒绝
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_u",
        idempotencyKey: "gw-req-key-bbbb-0002",
        requestHash: "h2",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 700,
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: false,
        now: t0,
      }),
    ).rejects.toMatchObject({ httpStatus: 429, code: "QUOTA_EXHAUSTED" });

    // 5 分钟调查期后转为 unverifiable_unknown
    for (let i = 0; i < 3; i++) {
      await store.runUnknownInvestigationTick(new Date(t0.getTime() + 301_000));
    }
    expect(store.state.attemptsById.get(resA.attempt.id)!.usageEvidenceStatus).toBe("unverifiable_unknown");

    // 72 小时逾期自动兜底 written_off_operator_absorbed
    const expired = await store.runUnknownExpiryJob({
      estimatedWriteoffEnabled: false,
      now: new Date(t0.getTime() + 73 * 3600_000),
    });
    expect(expired.expiredCount).toBe(1);
    expect(store.state.attemptsById.get(resA.attempt.id)!.reservationDisposition).toBe(
      "written_off_operator_absorbed",
    );
    expect(p.activeReservedTokens).toBe(0n);

    // 晚到真实证据（实际 500 token）在次月到达 -> 归原 2026-12 期，不反向扣减已豁免用户，重复证据忽略
    const late1 = await store.settleAttemptActual({
      attemptId: resA.attempt.id,
      inputTokens: 300,
      outputTokens: 200,
      cacheTokens: 100,
      reasoningTokens: 50,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "bill-reconcile",
      evidenceDigest: "sha-late-1",
      estimatedWriteoffEnabled: false,
      now: new Date("2027-01-05T10:00:00+08:00"),
    });
    expect(late1).toEqual({ applied: true, adjustmentCreated: true });
    expect(p.confirmedActualTokens).toBe(500n);
    expect(p.actualDeductedTokens).toBe(500n);
    expect(p.adjustmentsTokens).toBe(500n);

    // 重复证据幂等忽略
    const lateDup = await store.settleAttemptActual({
      attemptId: resA.attempt.id,
      inputTokens: 300,
      outputTokens: 200,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "bill-reconcile",
      evidenceDigest: "sha-late-1",
      estimatedWriteoffEnabled: false,
    });
    expect(lateDup).toEqual({ applied: false, adjustmentCreated: false });
  });

  it("11.6 & 11.7 & 11.9: 跨日风险留存、估算核销冲正不双扣、L2 跨月保留与守恒解除", async () => {
    const store = new InMemorySpaceStore();
    const day1 = new Date("2026-12-30T23:50:00+08:00");
    const day2 = new Date("2026-12-31T08:00:00+08:00");
    await seedReadyAccount(store, "acc_pool_1", day1);
    await seedReadyAccount(store, "acc_pool_2", day1);
    for (const acc of ["acc_pool_1", "acc_pool_2"]) {
      await store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: acc,
        idempotencyKey: `claim-${acc}-000001`,
        openConfig: openCfg(),
        poolBudgetReady: true,
        now: day1,
      });
    }

    // 设总盘日预算仅容 1 笔保守成本（单笔 8192 output + input ~ 66_000 micro）
    const tightBudget = poolBudget({
      dailyCostCapCnyMicro: 70_000n,
      deepseekDailyCapCnyMicro: 70_000n,
    });

    const r1 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_1",
      idempotencyKey: "pool-req-00000001",
      requestHash: "p1",
      modelAlias: "qianliu-deepseek",
      brandId: "deepseek",
      messages: [{ role: "user", content: "hello" }],
      openConfig: openCfg(),
      poolBudget: tightBudget,
      estimatedWriteoffEnabled: true,
      now: day1,
    });
    if (r1.kind !== "reserved") throw new Error("unexpected");
    await store.markAttemptUnknown({
      attemptId: r1.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "UPSTREAM_STREAM_ABORTED" } },
      now: day1,
    });

    // 跨日后，day1 遗留的 held UNKNOWN 仍占着总盘风险，acc_pool_2 也无法绕过！
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_pool_2",
        idempotencyKey: "pool-req-00000002",
        requestHash: "p2",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hello" }],
        openConfig: openCfg(),
        poolBudget: tightBudget,
        estimatedWriteoffEnabled: true,
        now: day2,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 开启 ESTIMATED_WRITEOFF_ENABLED 核销为 written_off_estimated，后晚到实际 500，验证不双扣
    await store.resolveUnknownAttempt({
      attemptId: r1.attempt.id,
      disposition: "written_off_estimated",
      actor: "admin:op1",
      reason: "policy estimated",
      evidenceRef: "ev-1",
      estimatedWriteoffEnabled: true,
      now: day2,
    });
    const period1 = store.state.periodsById.get(r1.attempt.periodId)!;
    const estReserved = r1.attempt.reservedTokens;
    expect(period1.estimatedWriteoffDeductedTokens).toBe(estReserved);

    await store.settleAttemptActual({
      attemptId: r1.attempt.id,
      inputTokens: 300,
      outputTokens: 200,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late-actual",
      evidenceDigest: "dig-1",
      estimatedWriteoffEnabled: true,
      now: day2,
    });
    // net_deducted = actual(500) + est(estReserved) - adj(estReserved) = 500
    expect(period1.actualDeductedTokens).toBe(500n);
    expect(period1.adjustmentsTokens).toBe(estReserved);

    // L2 熔断：仅阻断 acc_pool_1 的 deepseek，不影响 zhipu 和 acc_pool_2；恢复主体与跨月都不自动解开
    const breaker = await store.openCircuitBreaker({
      enterpriseId: ENT_ID,
      scope: "ACCOUNT_BRAND_LEDGER_ANOMALY",
      principalId: r1.attempt.principalId,
      brandId: "deepseek",
      periodMonth: "2026-12",
      reason: "anomaly test",
      openedBy: "system:test",
      now: day2,
    });
    await store.adminUpdatePrincipalStatus({
      enterpriseId: ENT_ID,
      principalId: r1.attempt.principalId,
      status: "DISABLED",
      adminUserId: "adm_1",
    });
    await store.adminUpdatePrincipalStatus({
      enterpriseId: ENT_ID,
      principalId: r1.attempt.principalId,
      status: "ACTIVE",
      adminUserId: "adm_1",
    });

    const jan = new Date("2027-01-02T10:00:00+08:00");
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_1",
      idempotencyKey: "claim-jan-00000001",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now: jan,
    });
    // 跨入 1 月且主体 ACTIVE，deepseek 仍被 L2 阻断，而 zhipu 正常可用！
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_pool_1",
        idempotencyKey: "jan-ds-blocked-0001",
        requestHash: "j1",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: true,
        now: jan,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN" });

    const zpOk = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_1",
      idempotencyKey: "jan-zp-allowed-0001",
      requestHash: "j2",
      modelAlias: "ql-glm-5.2",
      brandId: "zhipu",
      messages: [{ role: "user", content: "hi" }],
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: true,
      now: jan,
    });
    expect(zpOk.kind).toBe("reserved");

    // 有权解除 L2 熔断
    const resolved = await store.resolveCircuitBreaker({
      enterpriseId: ENT_ID,
      breakerId: breaker.id,
      adminUserId: "adm_1",
      reason: "reconciled",
      now: jan,
    });
    expect(resolved.status).toBe("RESOLVED");
  });

  it("11.3 C-ATTEMPT 补充：总额 1,000 下 A 预占并实际结算消费 600 后，B 需 700 必须 429 QUOTA_EXHAUSTED 拒绝", async () => {
    const store = new InMemorySpaceStore();
    const t0 = new Date("2026-12-10T10:00:00+08:00");
    await seedReadyAccount(store, "acc_600", t0);
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_600",
      idempotencyKey: "claim-600-00000001",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now: t0,
    });
    const period = [...store.state.periodsById.values()].find((x) => x.brandId === "deepseek")!;
    period.grantedTokens = 1000n;

    const reqA = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_600",
      idempotencyKey: "req-a-600-00000001",
      requestHash: "ra600",
      modelAlias: "qianliu-deepseek",
      brandId: "deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 700,
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: false,
      now: t0,
    });
    expect(reqA.kind).toBe("reserved");
    if (reqA.kind !== "reserved") throw new Error("expected reserved");

    await store.settleAttemptActual({
      attemptId: reqA.attempt.id,
      inputTokens: 100,
      outputTokens: 500,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "gateway:test",
      evidenceDigest: "sha-a-600",
      estimatedWriteoffEnabled: false,
      now: t0,
    });
    expect(period.actualDeductedTokens).toBe(600n);
    expect(period.activeReservedTokens).toBe(0n);

    // 剩余可用仅 400，B 需 700 必须被拒绝（不得复用 A 原预占）
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_600",
        idempotencyKey: "req-b-700-00000002",
        requestHash: "rb700",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 700,
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: false,
        now: t0,
      }),
    ).rejects.toMatchObject({ httpStatus: 429, code: "QUOTA_EXHAUSTED" });
  });

  it("11.6 C-POOL 补充：上游隔离核验门禁、SHARED_UPSTREAM_POOL 四项企业保留底线及 poolBudget 缺失 fail-closed", async () => {
    const store = new InMemorySpaceStore();
    const now = new Date("2026-12-12T10:00:00+08:00");
    await store.ensurePersonalPrincipal({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_guard",
      displayLabel: "pool***@example.com",
      accountStatus: "active",
      now,
    });
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_guard",
      idempotencyKey: "claim-pool-guard-01",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now,
    });

    // 1. poolBudget === null fail-closed 拒绝
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_pool_guard",
        idempotencyKey: "req-null-budget-001",
        requestHash: "nullb",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        openConfig: openCfg(),
        poolBudget: null,
        estimatedWriteoffEnabled: false,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 2. upstreamIsolationVerified=false 禁止 publicOpen=true；仅写入 verified=false&publicOpen=false 时拒绝个人流量
    await expect(
      store.upsertIsolationPolicy({
        id: "pol-unverified",
        enterpriseId: ENT_ID,
        providerResourceId: "res-unverified",
        brandId: "deepseek",
        resourceMode: "API",
        upstreamModel: "deepseek-chat",
        isolationTier: "SHARED_UPSTREAM_POOL",
        sharedBoundaryEvidence: "",
        enterpriseReservedBalanceFloor: 100n,
        enterpriseReservedPlanQuota: 0n,
        enterpriseReservedConcurrency: 2,
        enterpriseReservedRpm: 10,
        upstreamIsolationVerified: false,
        publicOpen: true,
      }),
    ).rejects.toMatchObject({ httpStatus: 400, code: "ISOLATION_NOT_VERIFIED" });

    await store.upsertIsolationPolicy({
      id: "pol-unverified",
      enterpriseId: ENT_ID,
      providerResourceId: "res-unverified",
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "pending",
      enterpriseReservedBalanceFloor: 100n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 2,
      enterpriseReservedRpm: 10,
      upstreamIsolationVerified: false,
      publicOpen: false,
    });

    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_pool_guard",
        idempotencyKey: "req-unverified-0001",
        requestHash: "unv1",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: false,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 3. SHARED_UPSTREAM_POOL 四项企业保留底线校验（balance / planQuota / concurrency / rpm）
    const baseSharedPolicy = {
      id: "pol-shared-zhipu",
      enterpriseId: ENT_ID,
      providerResourceId: "res-shared-zhipu",
      brandId: "zhipu" as const,
      resourceMode: "CODING_PLAN" as const,
      upstreamModel: "glm-5.2",
      isolationTier: "SHARED_UPSTREAM_POOL" as const,
      sharedBoundaryEvidence: "quota-isolation-v1",
      enterpriseReservedBalanceFloor: 1_000_000n,
      enterpriseReservedPlanQuota: 500n,
      enterpriseReservedConcurrency: 4,
      enterpriseReservedRpm: 20,
      sharedMaxConcurrency: 10,
      sharedRpmLimit: 50,
      upstreamIsolationVerified: true,
      publicOpen: true,
    };

    const rejectCases = [
      { ...baseSharedPolicy, currentBalance: 1_000_000n, currentPlanQuotaRemaining: 1000n, currentSharedConcurrencyUsed: 1, currentSharedRpmUsed: 1 },
      { ...baseSharedPolicy, currentBalance: 5_000_000n, currentPlanQuotaRemaining: 500n, currentSharedConcurrencyUsed: 1, currentSharedRpmUsed: 1 },
      // sharedMaxConcurrency=10, reserved=4 -> personal ceiling=6; sharedUsed=6 -> 6+1 > 6 触底拒绝
      { ...baseSharedPolicy, currentBalance: 5_000_000n, currentPlanQuotaRemaining: 1000n, currentSharedConcurrencyUsed: 6, currentSharedRpmUsed: 1 },
      // sharedRpmLimit=50, reserved=20 -> personal ceiling=30; sharedRpmUsed=30 -> 触底拒绝
      { ...baseSharedPolicy, currentBalance: 5_000_000n, currentPlanQuotaRemaining: 1000n, currentSharedConcurrencyUsed: 1, currentSharedRpmUsed: 30 },
    ];
    for (let i = 0; i < rejectCases.length; i++) {
      await store.upsertIsolationPolicy(rejectCases[i]!);
      await expect(
        store.reserveAttempt({
          enterpriseId: ENT_ID,
          issuer: ISSUER,
          accountId: "acc_pool_guard",
          idempotencyKey: `req-floor-reject-${i}-001`,
          requestHash: `floor-${i}`,
          modelAlias: "ql-glm-5.2",
          brandId: "zhipu",
          messages: [{ role: "user", content: "hi" }],
          openConfig: openCfg(),
          poolBudget: poolBudget(),
          estimatedWriteoffEnabled: false,
          now,
        }),
      ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });
    }

    // 各项均严格高于企业保留底线时恢复放行
    await store.upsertIsolationPolicy({
      ...baseSharedPolicy,
      currentBalance: 5_000_000n,
      currentPlanQuotaRemaining: 1000n,
      currentSharedConcurrencyUsed: 2,
      currentSharedRpmUsed: 10,
    });
    const ok = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_pool_guard",
      idempotencyKey: "req-floor-pass-0001",
      requestHash: "floor-ok",
      modelAlias: "ql-glm-5.2",
      brandId: "zhipu",
      messages: [{ role: "user", content: "hi" }],
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(ok.kind).toBe("reserved");
  });

  it("11.9 C-BREAKER 补充：L3 共性品牌熔断与 L4 总盘熔断（保留个人余额、不误报耗尽、隔离企业、有权解除恢复）", async () => {
    const store = new InMemorySpaceStore();
    const now = new Date("2026-12-15T10:00:00+08:00");
    await seedReadyAccount(store, "acc_l34", now);
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_l34",
      idempotencyKey: "claim-l34-00000001",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now,
    });

    // 1. L3 CHANNEL_OR_BRAND_POOL_BREAKER(deepseek)：阻断 deepseek，不影响 zhipu，余额保留
    const l3 = await store.openCircuitBreaker({
      enterpriseId: ENT_ID,
      scope: "CHANNEL_OR_BRAND_POOL_BREAKER",
      brandId: "deepseek",
      reason: "deepseek upstream timeout spike",
      openedBy: "system:breaker",
      now,
    });
    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_l34",
        idempotencyKey: "l3-ds-blocked-0001",
        requestHash: "l3ds",
        modelAlias: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: false,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    const snapL3 = await store.getEntitlementsSnapshot({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_l34",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now,
    });
    const dsL3 = snapL3.brands.find((b) => b.brand_id === "deepseek")!;
    const zpL3 = snapL3.brands.find((b) => b.brand_id === "zhipu")!;
    expect(dsL3.status).toBe("breaker_blocked");
    expect(dsL3.available_tokens).toBe("100000000");
    expect(zpL3.status).toBe("active");

    const zpUnderL3 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_l34",
      idempotencyKey: "l3-zp-allowed-0001",
      requestHash: "l3zp",
      modelAlias: "ql-glm-5.2",
      brandId: "zhipu",
      messages: [{ role: "user", content: "hi" }],
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(zpUnderL3.kind).toBe("reserved");
    if (zpUnderL3.kind === "reserved") {
      await store.settleAttemptActual({
        attemptId: zpUnderL3.attempt.id,
        inputTokens: 10,
        outputTokens: 10,
        responseHttpStatus: 200,
        responseBody: { ok: true },
        evidenceSource: "gateway:test",
        evidenceDigest: "sha-l3-zp",
        estimatedWriteoffEnabled: false,
        now,
      });
    }
    await store.resolveCircuitBreaker({
      enterpriseId: ENT_ID,
      breakerId: l3.id,
      adminUserId: "adm_1",
      reason: "canary verified",
      now,
    });

    // 2. L4 PERSONAL_GLOBAL_POOL_BREAKER：全局暂停个人路径，service_status=pool_paused 且余额完整保留，解除后恢复
    const l4 = await store.openCircuitBreaker({
      enterpriseId: ENT_ID,
      scope: "PERSONAL_GLOBAL_POOL_BREAKER",
      reason: "global pool cap safety stop",
      openedBy: "admin:adm_1",
      now,
    });
    const snapL4 = await store.getEntitlementsSnapshot({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_l34",
      openConfig: openCfg(),
      poolBudgetReady: true,
      now,
    });
    expect(snapL4.service_status).toBe("pool_paused");
    expect(snapL4.brands.every((b) => b.status === "pool_paused" || b.status === "breaker_blocked")).toBe(true);
    expect(snapL4.brands.find((b) => b.brand_id === "deepseek")!.available_tokens).toBe("100000000");

    await expect(
      store.reserveAttempt({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId: "acc_l34",
        idempotencyKey: "l4-zp-blocked-0001",
        requestHash: "l4zp",
        modelAlias: "ql-glm-5.2",
        brandId: "zhipu",
        messages: [{ role: "user", content: "hi" }],
        openConfig: openCfg(),
        poolBudget: poolBudget(),
        estimatedWriteoffEnabled: false,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    await store.resolveCircuitBreaker({
      enterpriseId: ENT_ID,
      breakerId: l4.id,
      adminUserId: "adm_1",
      reason: "pool budget recovered and verified",
      now,
    });
    const afterL4 = await store.reserveAttempt({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_l34",
      idempotencyKey: "l4-ds-resumed-0001",
      requestHash: "l4resumed",
      modelAlias: "qianliu-deepseek",
      brandId: "deepseek",
      messages: [{ role: "user", content: "hi" }],
      openConfig: openCfg(),
      poolBudget: poolBudget(),
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(afterL4.kind).toBe("reserved");
  });
});
