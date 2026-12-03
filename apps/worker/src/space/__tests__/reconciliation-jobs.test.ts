import { describe, expect, it } from "vitest";
import { InMemorySpaceStore } from "@qianliu/database";
import { runSpaceReconciliationTick } from "../reconciliation-jobs.js";

describe("Space Worker 对账定时任务 (11.7)", () => {
  it("按 5 分钟调查与 72 小时逾期兜底推进 UNKNOWN 状态", async () => {
    const store = new InMemorySpaceStore();
    const t0 = new Date("2026-12-01T10:00:00+08:00");
    await store.ensurePersonalPrincipal({
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      issuer: "https://space.qianliukeji.com.cn",
      accountId: "acc_w1",
      displayLabel: "w1***@test.com",
      accountStatus: "active",
      now: t0,
    });
    await store.upsertIsolationPolicy({
      id: "iso-w1",
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      providerResourceId: "res-w1",
      brandId: "deepseek",
      resourceMode: "API",
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
      sharedBoundaryEvidence: "dedicated",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      upstreamIsolationVerified: true,
      publicOpen: true,
    });
    await store.claimMonthlyEntitlements({
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      issuer: "https://space.qianliukeji.com.cn",
      accountId: "acc_w1",
      idempotencyKey: "worker-claim-000001",
      openConfig: {
        spaceConsumptionEnabled: true,
        spaceEntitlementOpen: true,
        grayscaleMode: "all",
        capAccounts: 100,
        policyVersion: "2026-12-v1",
      },
      poolBudgetReady: true,
      now: t0,
    });
    const res = await store.reserveAttempt({
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      issuer: "https://space.qianliukeji.com.cn",
      accountId: "acc_w1",
      idempotencyKey: "worker-gw-req-000001",
      requestHash: "rw1",
      modelAlias: "qianliu-deepseek",
      brandId: "deepseek",
      messages: [{ role: "user", content: "hi" }],
      openConfig: {
        spaceConsumptionEnabled: true,
        spaceEntitlementOpen: true,
        grayscaleMode: "all",
        capAccounts: 100,
        policyVersion: "2026-12-v1",
      },
      poolBudget: {
        dailyCostCapCnyMicro: 1_000_000_000n,
        monthlyCostCapCnyMicro: 10_000_000_000n,
        deepseekDailyCapCnyMicro: 500_000_000n,
        zhipuDailyCapCnyMicro: 500_000_000n,
        zhipuDailyPlanQuotaCap: 100n,
        maxConcurrency: 10,
        rpmLimit: 60,
        maxQueueDepth: 5,
      },
      estimatedWriteoffEnabled: false,
      now: t0,
    });
    if (res.kind !== "reserved") throw new Error("unexpected");
    await store.markAttemptUnknown({
      attemptId: res.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "UPSTREAM_INCOMPLETE_STREAM" } },
      now: t0,
    });

    const tick5m = await runSpaceReconciliationTick(store, {
      estimatedWriteoffEnabled: false,
      now: new Date(t0.getTime() + 310_000),
    });
    expect(tick5m.investigation.markedUnverifiableCount).toBe(1);
    expect(tick5m.expiry.expiredCount).toBe(0);

    const tick72h = await runSpaceReconciliationTick(store, {
      estimatedWriteoffEnabled: false,
      now: new Date(t0.getTime() + 72 * 3600_000 + 1000),
    });
    expect(tick72h.expiry.expiredCount).toBe(1);
    const attempt = store.state.attemptsById.get(res.attempt.id)!;
    expect(attempt.usageEvidenceStatus).toBe("unverifiable_unknown");
    expect(attempt.reservationDisposition).toBe("written_off_operator_absorbed");
  });
});
