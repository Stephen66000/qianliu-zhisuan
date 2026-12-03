/**
 * 真实 PostgreSQL 隔离集成测试（面向 process.env.DATABASE_URL；F04 / F05 / F06 / F08 / F10）。
 *
 * 环境说明：
 * - 设置 `DATABASE_URL` 时连接隔离 PostgreSQL 实例执行迁移（含 0100）与全量事务/SQL 实跑校验；
 * - 未设置 `DATABASE_URL` 时（例如宿主机 DOCKER_DOWN 且无本地 Postgres）明确跳过而不以 InMemory 冒充 PG 实证。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { SpaceDomainError } from "@qianliu/domain";
import {
  OperatingBillRepository,
  PostgresSpaceStore,
  QuotaGateRepository,
  createKysely,
  loadApiCostEstimation,
  migrateToLatest,
  type Database,
  type SpaceStoreOpenClaimConfig,
  type SpaceStorePoolBudget,
} from "../../index.js";

const PG_URL = process.env.DATABASE_URL?.trim();
const describePg = PG_URL ? describe : describe.skip;
const ISSUER = "https://space.example.test";

let db: Kysely<Database> | undefined;
let store: PostgresSpaceStore | undefined;

const OPEN_CFG: SpaceStoreOpenClaimConfig = {
  spaceConsumptionEnabled: true,
  spaceEntitlementOpen: true,
  grayscaleMode: "all",
  capAccounts: 1000,
  policyVersion: "2026-12-v1",
};

function makeBudget(overrides: Partial<SpaceStorePoolBudget> = {}): SpaceStorePoolBudget {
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

interface SeedPgOpts {
  balance?: string;
  snapshotCollectedAt?: Date;
  balanceUpdatedAt?: Date;
  floor?: bigint;
  withRule?: boolean;
  concurrencyLimit?: number;
  mode?: "API" | "CODING_PLAN";
  cacheHitPrice?: string | null;
  cacheMissPrice?: string | null;
  outputPrice?: string | null;
  multiplier?: string | null;
}

async function seedPgSnapshotAndRule(
  database: Kysely<Database>,
  enterpriseId: string,
  resourceId: string,
  now: Date,
  opts: SeedPgOpts,
): Promise<string | null> {
  const isPlan = (opts.mode ?? "API") === "CODING_PLAN";
  const upstreamModel = isPlan ? "glm-5.2" : "deepseek-chat";
  if (opts.balance !== undefined || isPlan) {
    await database
      .insertInto("provider_resource_operating_snapshot")
      .values({
        enterprise_id: enterpriseId,
        provider_resource_id: resourceId,
        version: 1,
        source: "PROVIDER_SYNC",
        collected_at: opts.snapshotCollectedAt ?? now,
        balance_updated_at: opts.balanceUpdatedAt ?? opts.snapshotCollectedAt ?? now,
        current_balance: opts.balance ?? null,
        remaining_quota: isPlan ? "100000" : null,
        currency: isPlan ? null : "CNY",
      })
      .execute();
  }
  if (opts.withRule === false) return null;
  const rule = await database
    .insertInto("billing_rule")
    .values({
      enterprise_id: enterpriseId,
      provider_resource_id: resourceId,
      upstream_model: upstreamModel,
      rule_type: isPlan ? "MODEL_TIER" : "API_PRICE",
      rule_version: "pg-v1",
      effective_from: new Date("2026-01-01T00:00:00.000Z"),
      multiplier: isPlan ? (opts.multiplier ?? "3") : null,
      cache_hit_price: isPlan ? null : opts.cacheHitPrice === undefined ? "0.0000002" : opts.cacheHitPrice,
      cache_miss_price: isPlan ? null : opts.cacheMissPrice === undefined ? "0.000002" : opts.cacheMissPrice,
      output_price: isPlan ? null : opts.outputPrice === undefined ? "0.000008" : opts.outputPrice,
      currency: "CNY",
      priority: 100,
      source: "pg-test",
      source_status: "VERIFIED",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return rule.id;
}

async function seedPgEnterpriseFixture(
  database: Kysely<Database>,
  now: Date,
  opts: SeedPgOpts = {},
) {
  const enterpriseId = randomUUID();
  const adminId = randomUUID();
  const mode = opts.mode ?? "API";
  const isPlan = mode === "CODING_PLAN";
  const brandId = isPlan ? ("zhipu" as const) : ("deepseek" as const);
  const modelAlias = isPlan ? "ql-glm-5.2" : "qianliu-deepseek";
  const upstreamModel = isPlan ? "glm-5.2" : "deepseek-chat";

  await database.insertInto("enterprise").values({ id: enterpriseId, name: "PG Space 整改测试" }).execute();
  await database
    .insertInto("admin_user")
    .values({
      id: adminId,
      enterprise_id: enterpriseId,
      username: `admin-${enterpriseId.slice(0, 8)}`,
      password_hash: "not-used",
      status: "ACTIVE",
    })
    .execute();

  const provider = await database
    .insertInto("provider")
    .values({
      enterprise_id: enterpriseId,
      code: isPlan ? "zhipu" : "deepseek",
      name: isPlan ? "Zhipu" : "DeepSeek",
      adapter_type: "OPENAI_COMPATIBLE",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const resource = await database
    .insertInto("provider_resource")
    .values({
      enterprise_id: enterpriseId,
      provider_id: provider.id,
      name: isPlan ? "共享套餐资源" : "共享池资源",
      mode,
      credential_type: "API_KEY",
      concurrency_limit: opts.concurrencyLimit ?? 10,
      created_at: now,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  await database
    .insertInto("unified_model")
    .values({
      enterprise_id: enterpriseId,
      alias: modelAlias,
      display_name: isPlan ? "GLM 5.2" : "DeepSeek Chat",
    })
    .execute();

  const ruleId = await seedPgSnapshotAndRule(database, enterpriseId, resource.id, now, opts);

  const pgStore = new PostgresSpaceStore(database);
  await pgStore.upsertIsolationPolicy({
    id: `pol-${resource.id}`,
    enterpriseId,
    providerResourceId: resource.id,
    brandId,
    resourceMode: mode,
    upstreamModel,
    isolationTier: "SHARED_UPSTREAM_POOL",
    sharedBoundaryEvidence: "pg-shared-pool",
    enterpriseReservedBalanceFloor: isPlan ? 0n : (opts.floor ?? 100n),
    enterpriseReservedPlanQuota: isPlan ? (opts.floor ?? 10n) : 0n,
    enterpriseReservedConcurrency: 0,
    enterpriseReservedRpm: 0,
    publicOpen: true,
    upstreamIsolationVerified: true,
    sharedMaxConcurrency: opts.concurrencyLimit ?? 10,
    sharedRpmLimit: 100,
  });

  const accountId = `pg-acc-${enterpriseId.slice(0, 8)}`;
  const ensured = await pgStore.ensurePersonalPrincipal({
    enterpriseId,
    issuer: ISSUER,
    accountId,
    displayLabel: accountId,
    accountStatus: "active",
    now,
  });
  await pgStore.claimMonthlyEntitlements({
    enterpriseId,
    issuer: ISSUER,
    accountId,
    idempotencyKey: `claim-${enterpriseId}`,
    openConfig: OPEN_CFG,
    poolBudgetReady: true,
    now,
  });

  return { enterpriseId, adminId, resourceId: resource.id, principalId: ensured.principal_id, accountId, ruleId };
}

describePg("PostgresSpaceStore F04/F05/F06/F08/F10 真实 PG 隔离集成测试（需提供 DATABASE_URL）", () => {
  beforeAll(async () => {
    db = createKysely(PG_URL!);
    await migrateToLatest(db);
    store = new PostgresSpaceStore(db);
  }, 120_000);

  afterAll(async () => {
    if (db) await db.destroy();
  }, 60_000);

  it("F04 & F06：PG 缺规则/缺快照/余额低于底线拒绝，且共享 concurrency_lease 与企业 QuotaGateRepository 联动生效", async () => {
    const now = new Date("2026-12-02T05:00:00.000Z");

    const noRuleFx = await seedPgEnterpriseFixture(db!, now, { balance: "100", withRule: false });
    await expect(
      store!.reserveAttempt({
        enterpriseId: noRuleFx.enterpriseId,
        issuer: ISSUER,
        accountId: noRuleFx.accountId,
        idempotencyKey: "pg-no-rule-0000001",
        requestHash: "h1",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    const noSnapFx = await seedPgEnterpriseFixture(db!, now, { balance: undefined });
    await expect(
      store!.reserveAttempt({
        enterpriseId: noSnapFx.enterpriseId,
        issuer: ISSUER,
        accountId: noSnapFx.accountId,
        idempotencyKey: "pg-no-snap-0000001",
        requestHash: "h2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    const tightFx = await seedPgEnterpriseFixture(db!, now, { balance: "0.000101", floor: 100n });
    await expect(
      store!.reserveAttempt({
        enterpriseId: tightFx.enterpriseId,
        issuer: ISSUER,
        accountId: tightFx.accountId,
        idempotencyKey: "pg-tight-000000001",
        requestHash: "h3",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 500,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    const leaseFx = await seedPgEnterpriseFixture(db!, now, { balance: "100", concurrencyLimit: 1 });
    const entLeaseReqId = randomUUID();
    await db!
      .insertInto("ai_request")
      .values({
        id: entLeaseReqId,
        enterprise_id: leaseFx.enterpriseId,
        principal_id: leaseFx.principalId,
        protocol: "OPENAI_CHAT",
        unified_model: "qianliu-deepseek",
        status: "IN_PROGRESS",
        started_at: now,
      })
      .execute();
    const quotaRepo = new QuotaGateRepository(db!);
    const leaseCheck = await quotaRepo.acquireLease({
      enterpriseId: leaseFx.enterpriseId,
      providerResourceId: leaseFx.resourceId,
      aiRequestId: entLeaseReqId,
      leaseTtlMs: 60_000,
    });
    expect(leaseCheck).not.toBeNull();
    await expect(
      store!.reserveAttempt({
        enterpriseId: leaseFx.enterpriseId,
        issuer: ISSUER,
        accountId: leaseFx.accountId,
        idempotencyKey: "pg-conc-full-00001",
        requestHash: "h4",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);
  });

  it("F05 & F08 & F10：PG 核心管线落库、运营投影、核销后预算替换以及自动持久熔断", async () => {
    const now = new Date("2026-12-02T06:00:00.000Z");
    const fx = await seedPgEnterpriseFixture(db!, now, { balance: "100" });

    const r1 = await store!.reserveAttempt({
      enterpriseId: fx.enterpriseId,
      issuer: ISSUER,
      accountId: fx.accountId,
      idempotencyKey: "pg-f05-00000000001",
      requestHash: "h-pg-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hello pg" }],
      maxTokens: 2000,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now,
    });
    expect(r1.kind).toBe("reserved");
    if (r1.kind !== "reserved") throw new Error("unexpected");

    const aiReq = await db!
      .selectFrom("ai_request")
      .selectAll()
      .where("id", "=", r1.attempt.requestId)
      .executeTakeFirst();
    expect(aiReq?.principal_key_id).toBeNull();
    expect(aiReq?.principal_id).toBe(fx.principalId);

    await store!.markAttemptUnknown({
      attemptId: r1.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "BAD_GATEWAY" } },
      now,
    });
    await store!.resolveUnknownAttempt({
      attemptId: r1.attempt.id,
      disposition: "written_off_operator_absorbed",
      actor: "system:expiry",
      reason: "72h",
      evidenceRef: "ev-pg-1",
      estimatedWriteoffEnabled: false,
      now,
    });

    const lateSettled = await store!.settleAttemptActual({
      attemptId: r1.attempt.id,
      inputTokens: 1000,
      outputTokens: 500,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late_callback",
      evidenceDigest: "pg-dig-1",
      estimatedWriteoffEnabled: false,
      now,
    });
    expect(lateSettled.applied).toBe(true);

    const ueCount = await db!
      .selectFrom("usage_event")
      .select(({ fn }) => fn.countAll<string>().as("cnt"))
      .where("ai_request_id", "=", r1.attempt.requestId)
      .executeTakeFirstOrThrow();
    expect(Number(ueCount.cnt)).toBe(1);

    const apiCostEst = await loadApiCostEstimation(db!, fx.enterpriseId, {
      start: new Date("2026-12-01T00:00:00.000Z"),
      end: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(apiCostEst.amounts.length).toBeGreaterThan(0);

    const operatingBill = await new OperatingBillRepository(db!).getBill(fx.enterpriseId, "2026-12");
    expect(operatingBill.month).toBe("2026-12");

    const r2 = await store!.reserveAttempt({
      enterpriseId: fx.enterpriseId,
      issuer: ISSUER,
      accountId: fx.accountId,
      idempotencyKey: "pg-f10-overage-001",
      requestHash: "h-pg-2",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "overage" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now,
    });
    if (r2.kind !== "reserved") throw new Error("unexpected");
    await store!.settleAttemptActual({
      attemptId: r2.attempt.id,
      inputTokens: 1_500_000,
      outputTokens: 500_000,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "pg-dig-overage",
      estimatedWriteoffEnabled: false,
      now,
    });
    await expect(
      store!.reserveAttempt({
        enterpriseId: fx.enterpriseId,
        issuer: ISSUER,
        accountId: fx.accountId,
        idempotencyKey: "pg-f10-blocked-001",
        requestHash: "h-pg-3",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "blocked" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_BRAND_LEDGER_BREAKER_OPEN" });
  });

  it("R1(a/b/c)：PG 共享池按快照水位扣除后续已结算消耗、核销风险与企业非个人侧消耗，刷新快照后退出差额", async () => {
    const t0 = new Date("2026-12-02T07:00:00.000Z");
    const t1 = new Date("2026-12-02T07:01:00.000Z");
    const t2 = new Date("2026-12-02T07:02:00.000Z");
    const t3 = new Date("2026-12-02T07:03:00.000Z");

    // R1(a) 连续成功结算但快照未刷新 -> 拒绝；刷新新快照 -> 放行
    const fxA = await seedPgEnterpriseFixture(db!, t0, {
      balance: "0.000110",
      snapshotCollectedAt: t0,
      floor: 100n,
      cacheHitPrice: "0.00000002",
      cacheMissPrice: "0.0000001",
      outputPrice: "0.0000001",
    });
    const rA1 = await store!.reserveAttempt({
      enterpriseId: fxA.enterpriseId,
      issuer: ISSUER,
      accountId: fxA.accountId,
      idempotencyKey: "pg-r1a-first-00001",
      requestHash: "pg-r1a-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now: t0,
    });
    if (rA1.kind !== "reserved") throw new Error("unexpected");
    await store!.settleAttemptActual({
      attemptId: rA1.attempt.id,
      inputTokens: 50,
      outputTokens: 50,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "pg-r1a-d1",
      estimatedWriteoffEnabled: false,
      now: t1,
    });
    await expect(
      store!.reserveAttempt({
        enterpriseId: fxA.enterpriseId,
        issuer: ISSUER,
        accountId: fxA.accountId,
        idempotencyKey: "pg-r1a-second-block",
        requestHash: "pg-r1a-2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: t2,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    await db!
      .insertInto("provider_resource_operating_snapshot")
      .values({
        enterprise_id: fxA.enterpriseId,
        provider_resource_id: fxA.resourceId,
        version: 2,
        source: "PROVIDER_SYNC",
        collected_at: t2,
        balance_updated_at: t2,
        current_balance: "0.000120",
        currency: "CNY",
      })
      .execute();
    const rA2 = await store!.reserveAttempt({
      enterpriseId: fxA.enterpriseId,
      issuer: ISSUER,
      accountId: fxA.accountId,
      idempotencyKey: "pg-r1a-second-pass1",
      requestHash: "pg-r1a-2",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now: t3,
    });
    expect(rA2.kind).toBe("reserved");

    // R1(b) 核销后仍未确认（两种核销）持续保留风险
    for (const [idx, disposition, estEnabled] of [
      [1, "written_off_operator_absorbed", false] as const,
      [2, "written_off_estimated", true] as const,
    ]) {
      const fxB = await seedPgEnterpriseFixture(db!, t0, {
        balance: "0.000110",
        snapshotCollectedAt: t0,
        floor: 100n,
        cacheHitPrice: "0.00000002",
        cacheMissPrice: "0.0000001",
        outputPrice: "0.0000001",
      });
      const rB1 = await store!.reserveAttempt({
        enterpriseId: fxB.enterpriseId,
        issuer: ISSUER,
        accountId: fxB.accountId,
        idempotencyKey: `pg-r1b-${idx}-first-0001`,
        requestHash: `pg-r1b-${idx}-1`,
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: t0,
      });
      if (rB1.kind !== "reserved") throw new Error("unexpected");
      await store!.markAttemptUnknown({
        attemptId: rB1.attempt.id,
        errorHttpStatus: 502,
        errorBody: { error: { code: "BAD_GATEWAY" } },
        now: t0,
      });
      await store!.resolveUnknownAttempt({
        attemptId: rB1.attempt.id,
        disposition,
        actor: "system:expiry",
        reason: "72h",
        evidenceRef: `pg-r1b-ev-${idx}`,
        estimatedWriteoffEnabled: estEnabled,
        now: t1,
      });
      await expect(
        store!.reserveAttempt({
          enterpriseId: fxB.enterpriseId,
          issuer: ISSUER,
          accountId: fxB.accountId,
          idempotencyKey: `pg-r1b-${idx}-second-001`,
          requestHash: `pg-r1b-${idx}-2`,
          brandId: "deepseek",
          modelAlias: "qianliu-deepseek",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 56,
          estimatedWriteoffEnabled: estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makeBudget(),
          now: t2,
        }),
      ).rejects.toBeInstanceOf(SpaceDomainError);
    }

    // R1(c) 企业非个人主体先消费 5 -> 个人成本 6 拒入、成本 5 允许
    const fxC = await seedPgEnterpriseFixture(db!, t0, {
      balance: "0.000110",
      snapshotCollectedAt: t0,
      floor: 100n,
      cacheHitPrice: "0.00000002",
      cacheMissPrice: "0.0000001",
      outputPrice: "0.0000001",
    });
    const emp = await db!
      .insertInto("principal")
      .values({ enterprise_id: fxC.enterpriseId, type: "EMPLOYEE", name: "pg-emp-1", status: "ACTIVE" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entReqId = randomUUID();
    const entAttemptId = randomUUID();
    await db!
      .insertInto("ai_request")
      .values({
        id: entReqId,
        enterprise_id: fxC.enterpriseId,
        principal_id: emp.id,
        protocol: "OPENAI_CHAT",
        unified_model: "qianliu-deepseek",
        status: "SUCCEEDED",
        started_at: t1,
        finished_at: t1,
      })
      .execute();
    await db!
      .insertInto("upstream_attempt")
      .values({
        id: entAttemptId,
        ai_request_id: entReqId,
        enterprise_id: fxC.enterpriseId,
        attempt_no: 1,
        provider_resource_id: fxC.resourceId,
        upstream_model: "deepseek-chat",
        started_at: t1,
        finished_at: t1,
      })
      .execute();
    const entUe = await db!
      .insertInto("usage_event")
      .values({
        ai_request_id: entReqId,
        enterprise_id: fxC.enterpriseId,
        upstream_attempt_id: entAttemptId,
        provider_resource_id: fxC.resourceId,
        input_tokens: 50n,
        output_tokens: 0n,
        cache_tokens: 0n,
        reasoning_tokens: 0n,
        usage_quality: "PROVIDER_REPORTED",
        dedup_key: `${entReqId}:attempt1`,
        created_at: t1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db!
      .insertInto("ledger_line")
      .values({
        ai_request_id: entReqId,
        enterprise_id: fxC.enterpriseId,
        usage_event_id: entUe.id,
        upstream_attempt_id: entAttemptId,
        provider_resource_id: fxC.resourceId,
        principal_id: emp.id,
        resource_mode: "API",
        raw_input_tokens: 50n,
        raw_output_tokens: 0n,
        raw_cache_tokens: 0n,
        raw_reasoning_tokens: 0n,
        api_cost: "0.00000500",
        api_cost_currency: "CNY",
        api_cost_status: "PRICED_USAGE",
        settled_at: t1,
        usage_quality: "PROVIDER_REPORTED",
        created_at: t1,
      })
      .execute();

    await expect(
      store!.reserveAttempt({
        enterpriseId: fxC.enterpriseId,
        issuer: ISSUER,
        accountId: fxC.accountId,
        idempotencyKey: "pg-r1c-cost6-reject1",
        requestHash: "pg-r1c-6",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 16,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: t2,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    const passC = await store!.reserveAttempt({
      enterpriseId: fxC.enterpriseId,
      issuer: ISSUER,
      accountId: fxC.accountId,
      idempotencyKey: "pg-r1c-cost5-pass001",
      requestHash: "pg-r1c-5",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 6,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now: t2,
    });
    expect(passC.kind).toBe("reserved");
  });

  it("R1 回归 A/B：PG 共享池 API 与 CODING_PLAN 在两种 unverifiable_unknown 核销后推进快照至 t2 > resolved_at 仍拒绝；settleAttemptActual 补证并于 t3 > settled_at 推进快照后不双扣放行", async () => {
    const t0 = new Date("2026-12-02T07:30:00.000Z");
    const t1 = new Date("2026-12-02T07:31:00.000Z");
    const t2 = new Date("2026-12-02T07:32:00.000Z");
    const t3 = new Date("2026-12-02T07:33:00.000Z");

    const scenarios = [
      {
        label: "api-abs",
        mode: "API" as const,
        brandId: "deepseek" as const,
        modelAlias: "qianliu-deepseek",
        disposition: "written_off_operator_absorbed" as const,
        estEnabled: false,
      },
      {
        label: "api-est",
        mode: "API" as const,
        brandId: "deepseek" as const,
        modelAlias: "qianliu-deepseek",
        disposition: "written_off_estimated" as const,
        estEnabled: true,
      },
      {
        label: "plan-abs",
        mode: "CODING_PLAN" as const,
        brandId: "zhipu" as const,
        modelAlias: "ql-glm-5.2",
        disposition: "written_off_operator_absorbed" as const,
        estEnabled: false,
      },
      {
        label: "plan-est",
        mode: "CODING_PLAN" as const,
        brandId: "zhipu" as const,
        modelAlias: "ql-glm-5.2",
        disposition: "written_off_estimated" as const,
        estEnabled: true,
      },
    ];

    for (const sc of scenarios) {
      const fx = await seedPgEnterpriseFixture(db!, t0, {
        mode: sc.mode,
        balance: sc.mode === "API" ? "0.000110" : undefined,
        snapshotCollectedAt: t0,
        floor: sc.mode === "API" ? 100n : 99_700n,
        ...(sc.mode === "API"
          ? {
              cacheHitPrice: "0.00000002",
              cacheMissPrice: "0.0000001",
              outputPrice: "0.0000001",
            }
          : { multiplier: "3" }),
      });

      const r1 = await store!.reserveAttempt({
        enterpriseId: fx.enterpriseId,
        issuer: ISSUER,
        accountId: fx.accountId,
        idempotencyKey: `pg-r1reg-${sc.label}-1`,
        requestHash: `pg-r1reg-${sc.label}-1`,
        brandId: sc.brandId,
        modelAlias: sc.modelAlias,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 56,
        estimatedWriteoffEnabled: sc.estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: t0,
      });
      if (r1.kind !== "reserved") throw new Error("unexpected");

      await store!.markAttemptUnknown({
        attemptId: r1.attempt.id,
        errorHttpStatus: 502,
        errorBody: { error: { code: "BAD_GATEWAY" } },
        now: t0,
      });
      await store!.resolveUnknownAttempt({
        attemptId: r1.attempt.id,
        disposition: sc.disposition,
        actor: "system:expiry",
        reason: "72h",
        evidenceRef: `pg-r1reg-ev-${sc.label}`,
        estimatedWriteoffEnabled: sc.estEnabled,
        now: t1,
      });

      // 快照时间推进至 t2 > resolved_at(t1)，余额/配额不变且无覆盖证据
      await db!
        .insertInto("provider_resource_operating_snapshot")
        .values({
          enterprise_id: fx.enterpriseId,
          provider_resource_id: fx.resourceId,
          version: 2,
          source: "PROVIDER_SYNC",
          collected_at: t2,
          balance_updated_at: t2,
          current_balance: sc.mode === "API" ? "0.000110" : null,
          remaining_quota: sc.mode === "CODING_PLAN" ? "100000" : null,
          currency: sc.mode === "API" ? "CNY" : null,
        })
        .execute();

      await expect(
        store!.reserveAttempt({
          enterpriseId: fx.enterpriseId,
          issuer: ISSUER,
          accountId: fx.accountId,
          idempotencyKey: `pg-r1reg-${sc.label}-blk-t2`,
          requestHash: `pg-r1reg-${sc.label}-2`,
          brandId: sc.brandId,
          modelAlias: sc.modelAlias,
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 6,
          estimatedWriteoffEnabled: sc.estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makeBudget(),
          now: t2,
        }),
      ).rejects.toBeInstanceOf(SpaceDomainError);

      // 在 t2 写入晚到真实证据（50 tokens -> API 5n / CODING_PLAN 150n）
      const late = await store!.settleAttemptActual({
        attemptId: r1.attempt.id,
        inputTokens: 25,
        outputTokens: 25,
        responseHttpStatus: 200,
        responseBody: { late: true },
        evidenceSource: "reconcile_late",
        evidenceDigest: `pg-r1reg-dig-${sc.label}`,
        estimatedWriteoffEnabled: sc.estEnabled,
        now: t2,
      });
      expect(late.applied).toBe(true);

      // 快照仍在 t2（settled_at = t2 >= watermarkAt）：仅扣实际消耗，不双扣
      await expect(
        store!.reserveAttempt({
          enterpriseId: fx.enterpriseId,
          issuer: ISSUER,
          accountId: fx.accountId,
          idempotencyKey: `pg-r1reg-${sc.label}-t2-6n`,
          requestHash: `pg-r1reg-${sc.label}-6n`,
          brandId: sc.brandId,
          modelAlias: sc.modelAlias,
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 16,
          estimatedWriteoffEnabled: sc.estEnabled,
          openConfig: OPEN_CFG,
          poolBudget: makeBudget(),
          now: t2,
        }),
      ).rejects.toBeInstanceOf(SpaceDomainError);

      // 快照推进至 t3 > t2（余额/配额已扣减实际消耗 5n/150n）：原风险干净退出不双扣，新请求正常放行
      await db!
        .insertInto("provider_resource_operating_snapshot")
        .values({
          enterprise_id: fx.enterpriseId,
          provider_resource_id: fx.resourceId,
          version: 3,
          source: "PROVIDER_SYNC",
          collected_at: t3,
          balance_updated_at: t3,
          current_balance: sc.mode === "API" ? "0.000105" : null,
          remaining_quota: sc.mode === "CODING_PLAN" ? "99850" : null,
          currency: sc.mode === "API" ? "CNY" : null,
        })
        .execute();

      const passAtT3 = await store!.reserveAttempt({
        enterpriseId: fx.enterpriseId,
        issuer: ISSUER,
        accountId: fx.accountId,
        idempotencyKey: `pg-r1reg-${sc.label}-pass-t3`,
        requestHash: `pg-r1reg-${sc.label}-5n-t3`,
        brandId: sc.brandId,
        modelAlias: sc.modelAlias,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: sc.estEnabled,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: t3,
      });
      expect(passAtT3.kind).toBe("reserved");
    }
  });

  it("R2 & R3：PG 跨月补证锁定原 settled_at 与 subscription_period_id 不迁移；缺 cache_hit_price 拒入且 actual_cost_cny_micro=null 保留总盘风险", async () => {
    const dec = new Date("2026-12-20T08:00:00.000Z");
    const jan = new Date("2027-01-05T08:00:00.000Z");

    // R2: Coding Plan 跨月补证不迁移 settled_at 与 subscription_period_id
    const fxPlan = await seedPgEnterpriseFixture(db!, dec, { mode: "CODING_PLAN", floor: 10n });
    const decSub = await db!
      .insertInto("provider_subscription_period")
      .values({
        enterprise_id: fxPlan.enterpriseId,
        provider_resource_id: fxPlan.resourceId,
        finance_event_id: null,
        product_name: "GLM Coding Plan",
        period_start: new Date("2026-12-01T00:00:00.000+08:00"),
        period_end_exclusive: new Date("2027-01-01T00:00:00.000+08:00"),
        source: "MIGRATED_CARRYOVER",
        created_by_admin_user_id: fxPlan.adminId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db!
      .insertInto("provider_subscription_period")
      .values({
        enterprise_id: fxPlan.enterpriseId,
        provider_resource_id: fxPlan.resourceId,
        finance_event_id: null,
        product_name: "GLM Coding Plan",
        period_start: new Date("2027-01-01T00:00:00.000+08:00"),
        period_end_exclusive: new Date("2027-02-01T00:00:00.000+08:00"),
        source: "MIGRATED_CARRYOVER",
        created_by_admin_user_id: fxPlan.adminId,
      })
      .execute();

    const rDec = await store!.reserveAttempt({
      enterpriseId: fxPlan.enterpriseId,
      issuer: ISSUER,
      accountId: fxPlan.accountId,
      idempotencyKey: "pg-r2-dec-unknown-01",
      requestHash: "pg-r2-1",
      brandId: "zhipu",
      modelAlias: "ql-glm-5.2",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now: dec,
    });
    if (rDec.kind !== "reserved") throw new Error("unexpected");
    await store!.markAttemptUnknown({
      attemptId: rDec.attempt.id,
      errorHttpStatus: 502,
      errorBody: { error: { code: "BAD_GATEWAY" } },
      now: dec,
    });
    await store!.claimMonthlyEntitlements({
      enterpriseId: fxPlan.enterpriseId,
      issuer: ISSUER,
      accountId: fxPlan.accountId,
      idempotencyKey: "pg-r2-claim-jan-001",
      openConfig: OPEN_CFG,
      poolBudgetReady: true,
      now: jan,
    });
    const settledJan = await store!.settleAttemptActual({
      attemptId: rDec.attempt.id,
      inputTokens: 40,
      outputTokens: 10,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late_callback",
      evidenceDigest: "pg-r2-dig",
      estimatedWriteoffEnabled: false,
      now: jan,
    });
    expect(settledJan.applied).toBe(true);
    const dupJan = await store!.settleAttemptActual({
      attemptId: rDec.attempt.id,
      inputTokens: 40,
      outputTokens: 10,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "late_callback",
      evidenceDigest: "pg-r2-dig",
      estimatedWriteoffEnabled: false,
      now: jan,
    });
    expect(dupJan.applied).toBe(false);

    const ll = await db!
      .selectFrom("ledger_line")
      .select(["settled_at", "subscription_period_id", "deducted_quota"])
      .where("ai_request_id", "=", rDec.attempt.requestId)
      .executeTakeFirstOrThrow();
    expect(ll.settled_at?.toISOString()).toBe(dec.toISOString());
    expect(ll.subscription_period_id).toBe(decSub.id);
    expect(BigInt(ll.deducted_quota ?? 0)).toBe(150n);

    // R3: 缺 cache_hit_price 拒入 + actual_cost_cny_micro=null 保留总盘风险
    const r3Now = new Date("2026-12-02T09:00:00.000Z");
    const fxMissingCache = await seedPgEnterpriseFixture(db!, r3Now, {
      balance: "100",
      cacheHitPrice: null,
    });
    await expect(
      store!.reserveAttempt({
        enterpriseId: fxMissingCache.enterpriseId,
        issuer: ISSUER,
        accountId: fxMissingCache.accountId,
        idempotencyKey: "pg-r3-no-cache-0001",
        requestHash: "pg-r3-miss",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 10,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget(),
        now: r3Now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);

    const fxNullActual = await seedPgEnterpriseFixture(db!, r3Now, {
      balance: "100",
      cacheHitPrice: "0.00000002",
      cacheMissPrice: "0.0000001",
      outputPrice: "0.0000001",
    });
    const rNull1 = await store!.reserveAttempt({
      enterpriseId: fxNullActual.enterpriseId,
      issuer: ISSUER,
      accountId: fxNullActual.accountId,
      idempotencyKey: "pg-r3-null-actual-01",
      requestHash: "pg-r3-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 56,
      estimatedWriteoffEnabled: false,
      openConfig: OPEN_CFG,
      poolBudget: makeBudget(),
      now: r3Now,
    });
    if (rNull1.kind !== "reserved") throw new Error("unexpected");
    const snap = { ...(rNull1.attempt.billingRuleSnapshot ?? {}), cacheHitPrice: null };
    await db!
      .updateTable("space_usage_attempt")
      .set({ billing_rule_snapshot: snap })
      .where("id", "=", rNull1.attempt.id)
      .execute();
    await store!.settleAttemptActual({
      attemptId: rNull1.attempt.id,
      inputTokens: 80,
      outputTokens: 10,
      cacheTokens: 50,
      responseHttpStatus: 200,
      responseBody: { ok: true },
      evidenceSource: "upstream_json",
      evidenceDigest: "pg-r3-null-dig",
      estimatedWriteoffEnabled: false,
      now: r3Now,
    });
    await expect(
      store!.reserveAttempt({
        enterpriseId: fxNullActual.enterpriseId,
        issuer: ISSUER,
        accountId: fxNullActual.accountId,
        idempotencyKey: "pg-r3-budget-block-1",
        requestHash: "pg-r3-2",
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 6,
        estimatedWriteoffEnabled: false,
        openConfig: OPEN_CFG,
        poolBudget: makeBudget({
          dailyCostCapCnyMicro: 14n,
          deepseekDailyCapCnyMicro: 14n,
        }),
        now: r3Now,
      }),
    ).rejects.toBeInstanceOf(SpaceDomainError);
  });

  it("A-REVOKE：upsertAuthInvalidationBarrier 首次插入、冲突推进不倒退与 getAuthInvalidationBarriers 读取", async () => {
    const barrierIssuer = `https://barrier-${randomUUID()}.example.test`;
    const accountId = `acc-${randomUUID()}`;
    const deviceSessionId = `dev-${randomUUID()}`;

    const t1 = new Date("2026-12-03T01:00:00.000Z");
    const t2 = new Date("2026-12-03T02:00:00.000Z");
    const t0 = new Date("2026-12-03T00:30:00.000Z");

    // 1. 首次插入（DEVICE_SESSION / ACCOUNT / GLOBAL_TERMS）
    await store!.upsertAuthInvalidationBarrier({
      issuer: barrierIssuer,
      targetType: "DEVICE_SESSION",
      targetId: deviceSessionId,
      reason: "oauth_revoke_device",
      invalidatedAfter: t1,
    });
    await store!.upsertAuthInvalidationBarrier({
      issuer: barrierIssuer,
      targetType: "ACCOUNT",
      targetId: accountId,
      reason: "account_disabled",
      invalidatedAfter: t1,
    });
    await store!.upsertAuthInvalidationBarrier({
      issuer: barrierIssuer,
      targetType: "GLOBAL_TERMS",
      targetId: "*",
      reason: "terms_updated",
      invalidatedAfter: t1,
    });

    const afterInsert = await store!.getAuthInvalidationBarriers({
      issuer: barrierIssuer,
      accountId,
      deviceSessionId,
    });
    expect(afterInsert.deviceInvalidatedAfter?.toISOString()).toBe(t1.toISOString());
    expect(afterInsert.accountInvalidatedAfter?.toISOString()).toBe(t1.toISOString());
    expect(afterInsert.globalTermsInvalidatedAfter?.toISOString()).toBe(t1.toISOString());

    // 2. 同键冲突更新：更新时间戳更大时推进 invalidated_after 并更新 reason
    await store!.upsertAuthInvalidationBarrier({
      issuer: barrierIssuer,
      targetType: "DEVICE_SESSION",
      targetId: deviceSessionId,
      reason: "oauth_revoke_device_v2",
      invalidatedAfter: t2,
    });
    const afterAdvance = await store!.getAuthInvalidationBarriers({
      issuer: barrierIssuer,
      accountId,
      deviceSessionId,
    });
    expect(afterAdvance.deviceInvalidatedAfter?.toISOString()).toBe(t2.toISOString());

    // 3. 同键冲突更新：更早时间戳不倒退（GREATEST 保留 t2）
    await store!.upsertAuthInvalidationBarrier({
      issuer: barrierIssuer,
      targetType: "DEVICE_SESSION",
      targetId: deviceSessionId,
      reason: "stale_revoke_event",
      invalidatedAfter: t0,
    });
    const afterStale = await store!.getAuthInvalidationBarriers({
      issuer: barrierIssuer,
      accountId,
      deviceSessionId,
    });
    expect(afterStale.deviceInvalidatedAfter?.toISOString()).toBe(t2.toISOString());

    // 4. 数据库行断言：仅 1 条 DEVICE_SESSION 记录且 reason/invalidated_after 符合预期
    const deviceRow = await db!
      .selectFrom("space_auth_invalidation_barrier")
      .select(["reason", "invalidated_after"])
      .where("issuer", "=", barrierIssuer)
      .where("target_type", "=", "DEVICE_SESSION")
      .where("target_id", "=", deviceSessionId)
      .executeTakeFirstOrThrow();
    expect(deviceRow.reason).toBe("stale_revoke_event");
    expect(deviceRow.invalidated_after.toISOString()).toBe(t2.toISOString());

    // 5. 未命中或未传参返回 null
    const unmatched = await store!.getAuthInvalidationBarriers({
      issuer: barrierIssuer,
      accountId: "non-existent-account",
    });
    expect(unmatched.accountInvalidatedAfter).toBeNull();
    expect(unmatched.deviceInvalidatedAfter).toBeNull();
    expect(unmatched.globalTermsInvalidatedAfter?.toISOString()).toBe(t1.toISOString());
  });
});
