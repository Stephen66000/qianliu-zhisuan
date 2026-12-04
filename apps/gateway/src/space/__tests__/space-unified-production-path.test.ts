import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Outcome } from "@qianliu/contracts";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import {
  createKysely,
  DispatchPolicyRepository,
  EmployeeQuotaRepository,
  GatewayLedgerRepository,
  migrateToLatest,
  PostgresSpaceStore,
  PrincipalAccessConfigRepository,
  QuotaGateRepository,
  ResourcePoolRepository,
} from "@qianliu/database";
import {
  apiKeyPrefix,
  digestApiKey,
  generateApiKey,
  StubUpstream,
} from "@qianliu/provider-adapters";
import { startPostgresContainer, type PostgresTestInstance } from "@qianliu/testing";
import { buildGateway } from "../../server.js";
import { createRealPipeline, type RouteCandidateRow } from "../../pipeline/real-pipeline.js";
import { resolveSpaceMonth } from "@qianliu/domain";
import { getPersonalQuotaAvailabilityPg } from "../../../../../packages/database/src/repositories/employee-quota-period-repository.js";
import { getEntitlementsSnapshotUnifiedPg } from "../../../../../packages/database/src/space/postgres-unified-entitlements.js";

const ISSUER = "https://space.qianliukeji.com.cn";
const INTERNAL_SECRET = "unified-prod-path-test-secret-32chars!!";
const PEPPER = "unified-prod-path-pepper-value-32chars!";

let pg: PostgresTestInstance;
let db: ReturnType<typeof createKysely>;

beforeAll(async () => {
  pg = await startPostgresContainer("space_unified_prod_path");
  db = createKysely(pg.connectionString);
  await migrateToLatest(db);
}, 120_000);

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
}, 60_000);

function makeEnv(enterpriseId: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {
    GATEWAY_KEY_PEPPER: PEPPER,
    SPACE_CONSUMPTION_ENABLED: "true",
    SPACE_ENTITLEMENT_OPEN: "true",
    SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
    SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "1000",
    SPACE_OPERATING_ENTERPRISE_ID: enterpriseId,
    SPACE_PUBLIC_ORIGIN: ISSUER,
    SPACE_INTROSPECT_URL: "https://space.test.local/internal/v1/oauth/introspect",
    SPACE_INTERNAL_SHARED_SECRET: INTERNAL_SECRET,
    ESTIMATED_WRITEOFF_ENABLED: "false",
    PERSONAL_DAILY_COST_CAP_CNY_MICRO: "500000000",
    PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "5000000000",
    PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "200000000",
    PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO: "200000000",
    PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP: "100000",
    PERSONAL_MAX_CONCURRENCY: "10",
    PERSONAL_RPM_LIMIT: "60",
    PERSONAL_MAX_QUEUE_DEPTH: "5",
    ...overrides,
  };
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) delete base[k];
  }
  return base as NodeJS.ProcessEnv;
}

interface SeedOptions {
  monthlyFrom?: Date | null;
  withAdmin?: boolean;
  resources: Array<{
    providerCode: string;
    mode: "API" | "CODING_PLAN";
    modelAlias: string;
    upstreamModel: string;
    concurrencyLimit?: number;
    isolated?: boolean;
    isolationVerified?: boolean;
    publicOpen?: boolean;
    multiplier?: string;
    priority?: number;
  }>;
}

async function seedEnterpriseCatalog(opts: SeedOptions) {
  const enterpriseId = randomUUID();
  await db
    .insertInto("enterprise")
    .values({
      id: enterpriseId,
      name: `Space Unified Test ${enterpriseId.slice(0, 8)}`,
      timezone: "Asia/Shanghai",
      employee_quota_monthly_from: opts.monthlyFrom === undefined ? null : opts.monthlyFrom,
    })
    .execute();

  let adminId: string | null = null;
  if (opts.withAdmin !== false) {
    adminId = randomUUID();
    await db
      .insertInto("admin_user")
      .values({
        id: adminId,
        enterprise_id: enterpriseId,
        username: `admin-${enterpriseId.slice(0, 8)}`,
        display_name: "Test Admin",
        password_hash: "unused",
        role_code: "SUPER_ADMIN",
        status: "ACTIVE",
      })
      .execute();
  }

  const providerIds = new Map<string, string>();
  const modelIds = new Map<string, string>();
  const ledger = new GatewayLedgerRepository(db);
  const candidates: RouteCandidateRow[] = [];

  for (const res of opts.resources) {
    let providerId = providerIds.get(res.providerCode);
    if (!providerId) {
      const insertedProvider = await db
        .insertInto("provider")
        .values({
          enterprise_id: enterpriseId,
          code: res.providerCode,
          name: res.providerCode,
          adapter_type: res.providerCode.toLowerCase() === "glm" ? "zhipu" : res.providerCode.toLowerCase(),
          status: "ACTIVE",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      providerId = insertedProvider.id;
      providerIds.set(res.providerCode, providerId);
    }

    let modelId = modelIds.get(res.modelAlias);
    if (!modelId) {
      const insertedModel = await db
        .insertInto("unified_model")
        .values({
          enterprise_id: enterpriseId,
          alias: res.modelAlias,
          display_name: res.modelAlias,
          status: "ACTIVE",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      modelId = insertedModel.id;
      modelIds.set(res.modelAlias, modelId);
    }

    const resource = await db
      .insertInto("provider_resource")
      .values({
        enterprise_id: enterpriseId,
        provider_id: providerId,
        name: `res-${res.providerCode}-${res.mode}-${randomUUID().slice(0, 6)}`,
        mode: res.mode,
        credential_type: "API_KEY",
        concurrency_limit: res.concurrencyLimit ?? 5,
        status: "ACTIVE",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const route = await db
      .insertInto("model_route")
      .values({
        enterprise_id: enterpriseId,
        unified_model_id: modelId,
        provider_resource_id: resource.id,
        upstream_model: res.upstreamModel,
        enabled: true,
        priority: res.priority ?? 100,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await ledger.createBillingRule({
      enterprise_id: enterpriseId,
      provider_resource_id: resource.id,
      upstream_model: res.upstreamModel,
      rule_type: res.mode === "API" ? "API_PRICE" : "MODEL_TIER",
      rule_version: "v1",
      effective_from: new Date(0),
      multiplier: res.mode === "CODING_PLAN" ? (res.multiplier ?? "3") : null,
      cache_hit_price: res.mode === "API" ? "0.0000002" : null,
      cache_miss_price: res.mode === "API" ? "0.000002" : null,
      output_price: res.mode === "API" ? "0.000008" : null,
      currency: "CNY",
    });

    if (res.isolated !== false) {
      const brandId = res.providerCode.toLowerCase() === "deepseek" ? "deepseek" : "zhipu";
      await db
        .insertInto("space_provider_isolation_policy")
        .values({
          enterprise_id: enterpriseId,
          provider_resource_id: resource.id,
          brand_id: brandId,
          isolation_tier: "DEDICATED_UPSTREAM_ACCOUNT",
          shared_boundary_evidence: "dedicated-test",
          enterprise_reserved_balance_floor: 0n,
          enterprise_reserved_plan_quota: 0n,
          enterprise_reserved_concurrency: 0,
          enterprise_reserved_rpm: 0,
          upstream_isolation_verified: res.isolationVerified ?? true,
          public_open: res.publicOpen ?? true,
        })
        .execute();
    }

    candidates.push({
      routeId: route.id,
      resourceId: resource.id,
      providerCode: res.providerCode,
      adapterType: res.providerCode.toLowerCase() === "glm" ? "zhipu" : res.providerCode.toLowerCase(),
      upstreamModel: res.upstreamModel,
      priority: res.priority ?? 100,
      weight: 1,
      mode: res.mode,
      status: "ACTIVE",
      probe: false,
      principalId: "",
      providerId,
      unifiedModelId: modelId,
      concurrencyLimit: res.concurrencyLimit ?? 5,
    });
  }

  return { enterpriseId, adminId, providerIds, modelIds, candidates, ledger };
}

describe("统一网关生产默认装配端到端验证（不传 spaceStore：R1/R2/R4/R5/R6 与企业无回归）", () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
  });

  function bootProductionGateway(opts: {
    enterpriseId: string;
    candidates: RouteCandidateRow[];
    envOverrides?: Record<string, string | undefined>;
    getConfig?: () => SpaceConfig;
    clockMsRef?: { current: number };
    introspectHandler?: (token: string) => Record<string, unknown>;
    outcomeFn?: (
      outcome: Outcome,
      attemptNo: number,
      resourceId: string,
      request: Parameters<Parameters<typeof createRealPipeline>[0]["caller"]>[1],
    ) => Promise<Outcome> | Outcome;
    maxAttempts?: number;
    capacityWaitMs?: number;
    capacityPollMs?: number;
  }) {
    const clockMsRef = opts.clockMsRef ?? { current: Date.now() };
    const env = makeEnv(opts.enterpriseId, opts.envOverrides);
    const stubCalls: Array<{ resourceId: string; upstreamModel: string; attemptNo: number }> = [];
    const stub = new StubUpstream({
      providerCode: "deepseek",
      default: { kind: "SUCCESS", usage: { input: 60, output: 40, cache: 0 } },
    });

    const dispatchRepo = new DispatchPolicyRepository(db);
    const ledgerRepo = new GatewayLedgerRepository(db);
    const poolRepo = new ResourcePoolRepository(db);
    const quotaRepo = new QuotaGateRepository(db);

    const pipeline = createRealPipeline({
      db,
      ledgerRepo,
      poolRepo,
      quotaRepo,
      dispatchRepo,
      now: () => clockMsRef.current,
      maxAttempts: opts.maxAttempts ?? 2,
      capacityWaitMs: opts.capacityWaitMs ?? 2_000,
      capacityPollMs: opts.capacityPollMs ?? 15,
      listCandidates: async (enterpriseId, model) => {
        const rows = await db
          .selectFrom("model_route as mr")
          .innerJoin("unified_model as um", "um.id", "mr.unified_model_id")
          .innerJoin("provider_resource as pr", "pr.id", "mr.provider_resource_id")
          .innerJoin("provider as pv", "pv.id", "pr.provider_id")
          .select([
            "mr.id as route_id",
            "pr.id as resource_id",
            "pr.provider_id",
            "um.id as unified_model_id",
            "pv.code as provider_code",
            "pv.adapter_type as adapter_type",
            "mr.upstream_model",
            "mr.priority",
            "mr.weight",
            "pr.mode",
            "pr.status",
            "pr.concurrency_limit",
          ])
          .where("mr.enterprise_id", "=", enterpriseId)
          .where("um.alias", "=", model)
          .where("mr.enabled", "=", true)
          .execute();
        return rows.map((r) => ({
          routeId: r.route_id,
          resourceId: r.resource_id,
          providerCode: r.provider_code,
          adapterType: r.adapter_type,
          upstreamModel: r.upstream_model,
          priority: r.priority,
          weight: r.weight,
          mode: r.mode as "API" | "CODING_PLAN",
          status: r.status,
          probe: false,
          principalId: "",
          providerId: r.provider_id,
          unifiedModelId: r.unified_model_id,
          concurrencyLimit: r.concurrency_limit ?? 5,
        }));
      },
      resolveDispatchInput: (ent, _pid, _m, resId, _mode, at, upstream) =>
        dispatchRepo.resolveResourceOperatingInput(ent, resId, at, upstream),
      caller: async (resource, request, attemptNo) => {
        stubCalls.push({
          resourceId: resource.resourceId,
          upstreamModel: resource.upstreamModel,
          attemptNo,
        });
        const base = await stub.invoke(resource, request, attemptNo);
        return opts.outcomeFn ? await opts.outcomeFn(base, attemptNo, resource.resourceId, request) : base;
      },
    });

    const spaceFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://space.test.local/internal/v1/oauth/introspect") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { token?: string };
        const token = parsed.token ?? "";
        const payload = opts.introspectHandler
          ? opts.introspectHandler(token)
          : {
              active: true,
              issuer: ISSUER,
              account_id: `acct_${token}`,
              device_session_id: `dev_${token}`,
              audience: "qianliu-zhisuan-personal",
              scope: "profile space:app",
              exp: new Date(clockMsRef.current + 600_000).toISOString(),
            };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    // 关键：绝不传 spaceStore，走生产默认统一路由装配！
    const app = buildGateway(db, PEPPER, pipeline, {
      env,
      spaceFetch,
      spaceNowFn: () => new Date(clockMsRef.current),
      ...(opts.getConfig ? { getSpaceConfig: opts.getConfig } : {}),
    });
    apps.push(app);
    return { app, stubCalls, clockMsRef };
  }

  it("R1：缺 poolBudget / 熔断 OPEN / 独立并发与 RPM 超限 / 仅有未隔离资源均零上游拒绝", async () => {
    const seeded = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: true,
        },
      ],
    });

    // 1. 缺少 poolBudget -> 503 零上游
    const noBudget = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
      envOverrides: {
        PERSONAL_DAILY_COST_CAP_CNY_MICRO: undefined,
        PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: undefined,
      },
    });
    await noBudget.app.ready();
    const resNoBudget = await noBudget.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_nobudget" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] },
    });
    expect(resNoBudget.statusCode).toBe(503);
    expect(resNoBudget.json().error.code).toBe("PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE");
    expect(noBudget.stubCalls).toHaveLength(0);

    // 2. 熔断 OPEN -> 503 零上游
    const breakerId = randomUUID();
    await db
      .insertInto("space_circuit_breaker")
      .values({
        id: breakerId,
        enterprise_id: seeded.enterpriseId,
        scope: "PERSONAL_GLOBAL_POOL_BREAKER",
        status: "OPEN",
        reason: "test-open-breaker",
        opened_by: "test-admin",
        opened_at: new Date(),
      })
      .execute();

    const withBreaker = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
    });
    await withBreaker.app.ready();
    const resBreaker = await withBreaker.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_breaker" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] },
    });
    expect(resBreaker.statusCode).toBe(503);
    expect(resBreaker.json().error.code).toBe("PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE");
    expect(withBreaker.stubCalls).toHaveLength(0);

    await db.updateTable("space_circuit_breaker").set({ status: "RESOLVED" }).where("id", "=", breakerId).execute();

    // 3. 独立并发 / RPM 超限 -> 429 PERSONAL_RATE_LIMITED 零上游
    const concLimitGw = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
      envOverrides: {
        PERSONAL_MAX_CONCURRENCY: "1",
        PERSONAL_RPM_LIMIT: "60",
      },
    });
    await concLimitGw.app.ready();
    const otherPersonalId = randomUUID();
    await db
      .insertInto("principal")
      .values({ id: otherPersonalId, enterprise_id: seeded.enterpriseId, type: "PERSONAL", name: "in-flight-personal" })
      .execute();
    const inflightReqId = randomUUID();
    await db
      .insertInto("ai_request")
      .values({
        id: inflightReqId,
        enterprise_id: seeded.enterpriseId,
        principal_id: otherPersonalId,
        protocol: "chat",
        unified_model: "qianliu-deepseek",
        status: "IN_PROGRESS",
        started_at: new Date(Date.now() - 120_000),
      })
      .execute();
    const resConcLimited = await concLimitGw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_conc" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "conc" }] },
    });
    expect(resConcLimited.statusCode).toBe(429);
    expect(resConcLimited.json().error.code).toBe("PERSONAL_RATE_LIMITED");
    expect(concLimitGw.stubCalls).toHaveLength(0);
    await db.updateTable("ai_request").set({ status: "FAILED", finished_at: new Date() }).where("id", "=", inflightReqId).execute();
    // 3b. 独立 RPM 超限 -> 首次放行，第 2 次 429 PERSONAL_RATE_LIMITED 零上游
    const rpmSeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: true,
        },
      ],
    });
    const limitGateway = bootProductionGateway({
      enterpriseId: rpmSeed.enterpriseId,
      candidates: rpmSeed.candidates,
      envOverrides: {
        PERSONAL_MAX_CONCURRENCY: "1",
        PERSONAL_RPM_LIMIT: "1",
      },
    });
    await limitGateway.app.ready();
    // 第一次先成功消耗掉 1 次 RPM（并且验证 excludeRequestId 没有误拦自身！）
    const resFirstOk = await limitGateway.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_rpm" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "first" }] },
    });
    expect(resFirstOk.statusCode).toBe(200);
    expect(limitGateway.stubCalls).toHaveLength(1);

    // 同 1 分钟内第二次请求触发 RPM=1 限制 -> 429 零新上游
    const resRpmLimited = await limitGateway.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_rpm" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "second" }] },
    });
    expect(resRpmLimited.statusCode).toBe(429);
    expect(resRpmLimited.json().error.code).toBe("PERSONAL_RATE_LIMITED");
    expect(limitGateway.stubCalls).toHaveLength(1);

    // 4. 仅有企业未隔离资源 -> 503 零上游
    const unisolated = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: false,
        },
      ],
    });
    const unisolatedGw = bootProductionGateway({
      enterpriseId: unisolated.enterpriseId,
      candidates: unisolated.candidates,
    });
    await unisolatedGw.app.ready();
    const resUnisolated = await unisolatedGw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_unisolated" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] },
    });
    expect(resUnisolated.statusCode).toBe(503);
    expect(resUnisolated.json().error.code).toBe("PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE");
    expect(unisolatedGw.stubCalls).toHaveLength(0);

    // 5. 同模型同时存在「未隔离 CP」与「已隔离 API」时，绝不被未隔离 CP 误判为 PLAN_ONLY 阻断
    const mixedIso = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "CODING_PLAN",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: false,
          priority: 10,
        },
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: true,
          priority: 20,
        },
      ],
    });
    const mixedGw = bootProductionGateway({
      enterpriseId: mixedIso.enterpriseId,
      candidates: mixedIso.candidates,
    });
    await mixedGw.app.ready();
    const resMixed = await mixedGw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r1_mixed_iso" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] },
    });
    expect(resMixed.statusCode).toBe(200);
    expect(mixedGw.stubCalls).toHaveLength(1);
    expect(mixedGw.stubCalls[0]!.resourceId).toBe(mixedIso.candidates[1]!.resourceId);
  });

  it("R2：employee_quota_monthly_from=null / 未来时间 / 额度耗尽，绝不走 LEGACY API 放行且账本一致", async () => {
    // 1. employee_quota_monthly_from = null 时正常请求仍进入 MONTHLY 周期并真实扣减（非 LEGACY 免费放行）
    const nullFromSeed = await seedEnterpriseCatalog({
      monthlyFrom: null,
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });
    const gwNull = bootProductionGateway({
      enterpriseId: nullFromSeed.enterpriseId,
      candidates: nullFromSeed.candidates,
    });
    await gwNull.app.ready();
    const okRes = await gwNull.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r2_null_from" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hello" }] },
    });
    expect(okRes.statusCode).toBe(200);
    expect(gwNull.stubCalls).toHaveLength(1);

    const bindingNull = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", nullFromSeed.enterpriseId)
      .executeTakeFirstOrThrow();
    const periodsAfterOk = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", bindingNull.principal_id)
      .execute();
    expect(periodsAfterOk).toHaveLength(1);
    expect(periodsAfterOk[0]!.quota_basis).toBe("RAW_TOKEN");
    expect(periodsAfterOk[0]!.used_value).toBe("100");
    expect(periodsAfterOk[0]!.reserved_value).toBe("0");

    // 2. 无有效 Grant 时（即便 employee_quota_monthly_from=null）-> 403 principal_grant_required 零上游
    await db
      .updateTable("principal_grant")
      .set({ status: "DISABLED" })
      .where("principal_id", "=", bindingNull.principal_id)
      .execute();
    const noGrantRes = await gwNull.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r2_null_from" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hello" }] },
    });
    expect(noGrantRes.statusCode).toBe(403);
    expect(noGrantRes.json().error.code).toBe("principal_grant_required");
    expect(gwNull.stubCalls).toHaveLength(1);

    // 3. employee_quota_monthly_from 为未来时间且额度耗尽 -> 429 provider_quota_exhausted 零上游且账本一致
    const futureSeed = await seedEnterpriseCatalog({
      monthlyFrom: new Date("2099-01-01T00:00:00Z"),
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });
    const gwFuture = bootProductionGateway({
      enterpriseId: futureSeed.enterpriseId,
      candidates: futureSeed.candidates,
    });
    await gwFuture.app.ready();
    // 先通过 /space/v1/models 触发主体绑定与默认模板初始化
    const modelsRes = await gwFuture.app.inject({
      method: "GET",
      url: "/space/v1/models",
      headers: { authorization: "Bearer r2_future_user" },
    });
    expect(modelsRes.statusCode).toBe(200);
    const futureBinding = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", futureSeed.enterpriseId)
      .executeTakeFirstOrThrow();

    // 把 Grant 与当前月度周期额度调为 100 且预置为已耗尽（limit=100, used=100）
    await db
      .updateTable("principal_grant")
      .set({ quota_value: 100n, allow_overage: false })
      .where("principal_id", "=", futureBinding.principal_id)
      .execute();
    await db
      .updateTable("principal_quota_period")
      .set({
        limit_value: 100n,
        used_value: 100n,
        reserved_value: 0n,
        allow_overage: false,
      })
      .where("principal_id", "=", futureBinding.principal_id)
      .where("provider", "=", "deepseek")
      .execute();

    const exhaustedRes = await gwFuture.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r2_future_user" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "blocked" }] },
    });
    expect(exhaustedRes.statusCode).toBe(429);
    expect(exhaustedRes.json().error.code).toBe("provider_quota_exhausted");
    expect(gwFuture.stubCalls).toHaveLength(0);

    const periodAfterExhaust = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", futureBinding.principal_id)
      .executeTakeFirstOrThrow();
    expect(periodAfterExhaust.used_value).toBe("100");
    expect(periodAfterExhaust.reserved_value).toBe("0");
    const reqAfterExhaust = await db
      .selectFrom("ai_request")
      .selectAll()
      .where("principal_id", "=", futureBinding.principal_id)
      .executeTakeFirstOrThrow();
    expect(reqAfterExhaust.status).toBe("FAILED");
    expect(reqAfterExhaust.error_code).toBe("provider_quota_exhausted");

    // 4. 网关层 R2 纵深防御：即便 reserveEmployeeQuota 意外返回 LEGACY，PERSONAL 也绝不走 LEGACY+API 放行
    const legacySpy = vi
      .spyOn(EmployeeQuotaRepository.prototype, "reserveEmployeeQuota")
      .mockResolvedValueOnce({
        mode: "LEGACY",
        decision: "REJECT_NO_GRANT",
        grantId: null,
        reservedEstimate: 0n,
        gate: {
          decision: "REJECT_NO_GRANT",
          remaining: 0n,
          projectedRemaining: 0n,
        },
      });
    try {
      const defenseRes = await gwNull.app.inject({
        method: "POST",
        url: "/space/v1/chat/completions",
        headers: { authorization: "Bearer r2_legacy_defense" },
        payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "defense" }] },
      });
      expect(defenseRes.statusCode).toBe(403);
      expect(defenseRes.json().error.code).toBe("principal_grant_required");
      expect(gwNull.stubCalls).toHaveLength(1);
    } finally {
      legacySpy.mockRestore();
    }
  });

  it("R4：可控时钟模拟并发等待后及重试前 OAuth 撤权超过 15 秒 → 零新上游、释放预占并落盘零消费证据", async () => {
    // 场景 A：等待 CODING_PLAN 并发租约期间时钟推进 > 15s 且设备会话被撤权
    const cpSeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "zhipu",
          mode: "CODING_PLAN",
          modelAlias: "ql-glm-5.2",
          upstreamModel: "glm-5.2",
          concurrencyLimit: 1,
        },
      ],
    });
    const clockA = { current: Date.parse("2026-12-10T04:00:00Z") };
    let revokedA = false;
    const gwA = bootProductionGateway({
      enterpriseId: cpSeed.enterpriseId,
      candidates: cpSeed.candidates,
      clockMsRef: clockA,
      capacityWaitMs: 3_000,
      capacityPollMs: 20,
      introspectHandler: () =>
        revokedA
          ? { active: false, inactive_reason: "DEVICE_SESSION_REVOKED" }
          : {
              active: true,
              issuer: ISSUER,
              account_id: "acct_r4_wait",
              device_session_id: "dev_r4_wait",
              audience: "qianliu-zhisuan-personal",
              scope: "profile space:app",
              exp: new Date(clockA.current + 600_000).toISOString(),
            },
    });
    await gwA.app.ready();

    // 先通过 /space/v1/models 完成主体初始化
    expect(
      (
        await gwA.app.inject({
          method: "GET",
          url: "/space/v1/models",
          headers: { authorization: "Bearer r4_wait_tok" },
        })
      ).statusCode,
    ).toBe(200);

    // 占满并发租约（concurrencyLimit = 1）
    const blockerReqId = randomUUID();
    const otherPrincipalId = randomUUID();
    await db
      .insertInto("principal")
      .values({ id: otherPrincipalId, enterprise_id: cpSeed.enterpriseId, type: "EMPLOYEE", name: "blocker" })
      .execute();
    await db
      .insertInto("ai_request")
      .values({
        id: blockerReqId,
        enterprise_id: cpSeed.enterpriseId,
        principal_id: otherPrincipalId,
        protocol: "chat",
        unified_model: "ql-glm-5.2",
        status: "IN_PROGRESS",
      })
      .execute();
    const blockingLease = await db
      .insertInto("concurrency_lease")
      .values({
        enterprise_id: cpSeed.enterpriseId,
        provider_resource_id: cpSeed.candidates[0]!.resourceId,
        ai_request_id: blockerReqId,
        expires_at: new Date(Date.now() + 60_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // 在等待租约释放的 80ms 后推进可控时钟 +16_000ms (>15s)，并撤权 + 释放阻塞租约
    setTimeout(() => {
      clockA.current += 16_000;
      revokedA = true;
      void db
        .updateTable("concurrency_lease")
        .set({ released_at: new Date() })
        .where("id", "=", blockingLease.id)
        .execute();
    }, 80);

    const waitRes = await gwA.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r4_wait_tok" },
      payload: { model: "ql-glm-5.2", messages: [{ role: "user", content: "wait then revoke" }] },
    });
    expect(waitRes.statusCode).toBe(401);
    expect(waitRes.json().error.code).toBe("DEVICE_SESSION_REVOKED");
    expect(gwA.stubCalls).toHaveLength(0);

    const bindingA = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", cpSeed.enterpriseId)
      .executeTakeFirstOrThrow();
    const periodA = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", bindingA.principal_id)
      .executeTakeFirstOrThrow();
    expect(periodA.used_value).toBe("0");
    expect(periodA.reserved_value).toBe("0");
    const usageA = await db
      .selectFrom("principal_quota_usage")
      .selectAll()
      .where("enterprise_id", "=", cpSeed.enterpriseId)
      .executeTakeFirstOrThrow();
    expect(usageA.status).toBe("RELEASED");
    expect(usageA.actual).toBe("0");
    const reqA = await db
      .selectFrom("ai_request")
      .selectAll()
      .where("principal_id", "=", bindingA.principal_id)
      .executeTakeFirstOrThrow();
    expect(reqA.status).toBe("FAILED");
    expect(reqA.error_code).toBe("DEVICE_SESSION_REVOKED");
    const leasesA = await db
      .selectFrom("concurrency_lease")
      .selectAll()
      .where("ai_request_id", "=", reqA.id)
      .execute();
    expect(leasesA).toHaveLength(1);
    expect(leasesA[0]!.released_at).toBeInstanceOf(Date);
    const linesA = await cpSeed.ledger.listLedgerLines(reqA.id);
    expect(linesA).toHaveLength(1);
    expect(linesA[0]!.raw_input_tokens).toBe("0");
    expect(linesA[0]!.raw_output_tokens).toBe("0");

    // 场景 B：Attempt 1 失败后准备重试 Attempt 2 前，时钟推进 > 15s 且 Token 被撤销 -> 零新上游、落盘零消费证据
    const retrySeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          priority: 10,
        },
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          priority: 20,
        },
      ],
    });
    const clockB = { current: Date.parse("2026-12-10T05:00:00Z") };
    let revokedB = false;
    const gwB = bootProductionGateway({
      enterpriseId: retrySeed.enterpriseId,
      candidates: retrySeed.candidates,
      clockMsRef: clockB,
      maxAttempts: 2,
      introspectHandler: () =>
        revokedB
          ? { active: false, inactive_reason: "ACCESS_TOKEN_REVOKED" }
          : {
              active: true,
              issuer: ISSUER,
              account_id: "acct_r4_retry",
              device_session_id: "dev_r4_retry",
              audience: "qianliu-zhisuan-personal",
              scope: "profile space:app",
              exp: new Date(clockB.current + 600_000).toISOString(),
            },
      outcomeFn: (_outcome, attemptNo) => {
        if (attemptNo === 1) {
          clockB.current += 16_000;
          revokedB = true;
          return {
            status: 502,
            committed: false,
            error: "upstream_temporary",
            failureLayer: "UPSTREAM_HTTP",
            usage: { input: 20, output: 10, cache: 0, quality: "PROVIDER_REPORTED" },
          };
        }
        throw new Error("Attempt 2 must never invoke upstream after OAuth revocation");
      },
    });
    await gwB.app.ready();

    const retryRes = await gwB.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r4_retry_tok" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "retry revoke" }] },
    });
    expect(retryRes.statusCode).toBe(401);
    expect(retryRes.json().error.code).toBe("ACCESS_TOKEN_REVOKED");
    expect(gwB.stubCalls).toHaveLength(1);

    const bindingB = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", retrySeed.enterpriseId)
      .executeTakeFirstOrThrow();
    const reqB = await db
      .selectFrom("ai_request")
      .selectAll()
      .where("principal_id", "=", bindingB.principal_id)
      .executeTakeFirstOrThrow();
    expect(reqB.status).toBe("FAILED");
    expect(reqB.error_code).toBe("ACCESS_TOKEN_REVOKED");
    const periodB = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", bindingB.principal_id)
      .executeTakeFirstOrThrow();
    expect(periodB.reserved_value).toBe("0");
    expect(periodB.used_value).toBe("30");
    const usagesB = await db
      .selectFrom("principal_quota_usage")
      .selectAll()
      .where("period_id", "=", periodB.id)
      .orderBy("attempt_no", "asc")
      .execute();
    expect(usagesB.map((u) => [u.attempt_no, u.status, u.actual])).toEqual([
      [1, "SETTLED", "30"],
      [2, "RELEASED", "0"],
    ]);
    const linesB = await retrySeed.ledger.listLedgerLines(reqB.id);
    expect(linesB).toHaveLength(2);
    expect(linesB[1]!.api_cost_status).toBe("CONFIRMED_ZERO_NO_UPSTREAM");
    expect(linesB[1]!.api_cost).toBe("0.00000000");

    // 场景 C：重试前消费总开关关闭 -> 503 PERSONAL_SERVICE_DISABLED 且零新上游
    const killSwitchSeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          priority: 10,
        },
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          priority: 20,
        },
      ],
    });
    let consumptionEnabled = true;
    const baseCfg = readSpaceConfig(makeEnv(killSwitchSeed.enterpriseId));
    const gwC = bootProductionGateway({
      enterpriseId: killSwitchSeed.enterpriseId,
      candidates: killSwitchSeed.candidates,
      getConfig: () => ({ ...baseCfg, spaceConsumptionEnabled: consumptionEnabled }),
      outcomeFn: (_outcome, attemptNo) => {
        if (attemptNo === 1) {
          consumptionEnabled = false;
          return {
            status: 502,
            committed: false,
            error: "upstream_temporary",
            failureLayer: "UPSTREAM_HTTP",
            usage: { input: 0, output: 0, cache: 0, quality: "UNKNOWN" },
          };
        }
        throw new Error("Attempt 2 must not run when spaceConsumptionEnabled=false");
      },
    });
    await gwC.app.ready();
    const switchRes = await gwC.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r4_killswitch_tok" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "killswitch" }] },
    });
    expect(switchRes.statusCode).toBe(503);
    expect(switchRes.json().error.code).toBe("PERSONAL_SERVICE_DISABLED");
    expect(gwC.stubCalls).toHaveLength(1);
  });

  it("R5 + R6：混合目录倍率非 1 套餐与 API 精确按 RAW_TOKEN 扣 100，上游账本按倍率独立计价，且 R6 待初始化状态自动补偿", async () => {
    const mixedSeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "GLM",
          mode: "CODING_PLAN",
          modelAlias: "ql-glm-5.2",
          upstreamModel: "glm-5.2",
          multiplier: "3",
        },
        {
          providerCode: "DeepSeek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });

    const gw = bootProductionGateway({
      enterpriseId: mixedSeed.enterpriseId,
      candidates: mixedSeed.candidates,
      outcomeFn: (outcome) => ({
        ...outcome,
        usage: { input: 70, output: 30, cache: 0, quality: "PROVIDER_REPORTED" },
      }),
    });
    await gw.app.ready();

    // 1. 首次调用倍率=3 的 CODING_PLAN 模型（输入70+输出30=100）：
    // 个人月度配额必须按 RAW_TOKEN 扣 100，而非 300；上游 ledger_line.deducted_quota 按倍率算 300！
    const cpRes = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r5_user_tok" },
      payload: { model: "ql-glm-5.2", messages: [{ role: "user", content: "r5 coding plan" }] },
    });
    expect(cpRes.statusCode).toBe(200);

    const binding = await db
      .selectFrom("space_principal_binding")
      .selectAll()
      .where("enterprise_id", "=", mixedSeed.enterpriseId)
      .executeTakeFirstOrThrow();
    expect(binding.default_access_init_status).toBe("APPLIED");

    const glmGrant = await db
      .selectFrom("principal_grant")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .where("provider", "=", "GLM")
      .executeTakeFirstOrThrow();
    expect(glmGrant.quota_basis).toBe("RAW_TOKEN");
    expect(glmGrant.quota_value).toBe("100000000");

    const glmPeriod = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .where("provider", "=", "GLM")
      .executeTakeFirstOrThrow();
    expect(glmPeriod.quota_basis).toBe("RAW_TOKEN");
    expect(glmPeriod.used_value).toBe("100");
    expect(glmPeriod.reserved_value).toBe("0");

    const glmLine = await db
      .selectFrom("ledger_line")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .executeTakeFirstOrThrow();
    expect(glmLine.resource_mode).toBe("CODING_PLAN");
    expect(glmLine.raw_input_tokens).toBe("70");
    expect(glmLine.raw_output_tokens).toBe("30");
    expect(glmLine.deducted_quota).toBe("300");

    // 2. 同一混合目录下调用 DeepSeek API（输入70+输出30=100）：
    // 个人月度配额按 RAW_TOKEN 扣 100，API ledger_line 独立计价 PRICED_USAGE！
    const apiRes = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer r5_user_tok" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "r5 api" }] },
    });
    expect(apiRes.statusCode).toBe(200);

    const dsPeriod = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .where("provider", "=", "DeepSeek")
      .executeTakeFirstOrThrow();
    expect(dsPeriod.quota_basis).toBe("RAW_TOKEN");
    expect(dsPeriod.used_value).toBe("100");

    const lines = await db
      .selectFrom("ledger_line")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .orderBy("created_at", "asc")
      .execute();
    expect(lines).toHaveLength(2);
    expect(lines[1]!.resource_mode).toBe("API");
    expect(lines[1]!.api_cost_status).toBe("PRICED_USAGE");

    // 3. R6：模拟之前初始化未完成（PENDING + 空 allowed_model_ids），通过网关再次访问时自动幂等补偿
    const pendingPrincipalId = randomUUID();
    const pendingKey = generateApiKey();
    await db
      .insertInto("principal")
      .values({
        id: pendingPrincipalId,
        enterprise_id: mixedSeed.enterpriseId,
        type: "PERSONAL",
        name: "pending-user",
        status: "ACTIVE",
      })
      .execute();
    await db
      .insertInto("space_principal_binding")
      .values({
        enterprise_id: mixedSeed.enterpriseId,
        principal_id: pendingPrincipalId,
        issuer: ISSUER,
        account_id: "acct_r6_pending_tok",
        display_label: "pending-user",
        account_status: "active",
        default_access_init_status: "PENDING",
        default_access_init_error: "no_active_admin",
      })
      .execute();
    await db
      .insertInto("principal_key")
      .values({
        enterprise_id: mixedSeed.enterpriseId,
        principal_id: pendingPrincipalId,
        key_prefix: apiKeyPrefix(pendingKey),
        key_digest: digestApiKey(pendingKey, PEPPER),
        allowed_model_ids: JSON.stringify([]) as unknown as string[],
        status: "ACTIVE",
      })
      .execute();

    const r6ModelsRes = await gw.app.inject({
      method: "GET",
      url: "/space/v1/models",
      headers: { authorization: "Bearer r6_pending_tok" },
    });
    expect(r6ModelsRes.statusCode).toBe(200);
    const modelIds = (r6ModelsRes.json() as { data: Array<{ id: string }> }).data.map((m) => m.id);
    expect(modelIds).toContain("ql-glm-5.2");
    expect(modelIds).toContain("qianliu-deepseek");
    const compensatedBinding = await db
      .selectFrom("space_principal_binding")
      .select(["default_access_init_status", "default_access_init_error"])
      .where("principal_id", "=", pendingPrincipalId)
      .executeTakeFirstOrThrow();
    expect(compensatedBinding.default_access_init_status).toBe("APPLIED");
    expect(compensatedBinding.default_access_init_error).toBeNull();
  });

  it("回归保护：企业 EMPLOYEE 在统一网关下原有 CODING_PLAN 倍率计费与 LEGACY API 兼容路径不受影响", async () => {
    const entSeed = await seedEnterpriseCatalog({
      monthlyFrom: new Date("2026-11-30T16:00:00Z"),
      resources: [
        {
          providerCode: "GLM",
          mode: "CODING_PLAN",
          modelAlias: "ql-glm-5.2",
          upstreamModel: "glm-5.2",
          multiplier: "3",
          isolated: false, // 故意不配 Space 隔离策略，验证 EMPLOYEE 不受 Space 隔离限制
        },
      ],
    });
    const empPrincipalId = randomUUID();
    const empKey = generateApiKey();
    await db
      .insertInto("principal")
      .values({
        id: empPrincipalId,
        enterprise_id: entSeed.enterpriseId,
        type: "EMPLOYEE",
        name: "emp-regression",
        status: "ACTIVE",
      })
      .execute();
    await db
      .insertInto("principal_key")
      .values({
        enterprise_id: entSeed.enterpriseId,
        principal_id: empPrincipalId,
        key_prefix: apiKeyPrefix(empKey),
        key_digest: digestApiKey(empKey, PEPPER),
        allowed_model_ids: JSON.stringify([entSeed.modelIds.get("ql-glm-5.2")!]) as unknown as string[],
        status: "ACTIVE",
      })
      .execute();
    const empGrant = await db
      .insertInto("principal_grant")
      .values({
        enterprise_id: entSeed.enterpriseId,
        principal_id: empPrincipalId,
        provider: "GLM",
        model_alias: "*",
        pool_model_alias: "*",
        quota_basis: "PLAN_QUOTA",
        quota_value: 10_000n,
        allow_overage: false,
        valid_from: new Date(0),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db.insertInto("quota_counter").values({ grant_id: empGrant.id }).execute();

    const gw = bootProductionGateway({
      enterpriseId: entSeed.enterpriseId,
      candidates: entSeed.candidates,
      outcomeFn: (outcome) => ({
        ...outcome,
        usage: { input: 70, output: 30, cache: 0, quality: "PROVIDER_REPORTED" },
      }),
    });
    await gw.app.ready();

    const empRes = await gw.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${empKey}` },
      payload: { model: "ql-glm-5.2", messages: [{ role: "user", content: "employee check" }] },
    });
    expect(empRes.statusCode).toBe(200);
    const empPeriod = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", empPrincipalId)
      .executeTakeFirstOrThrow();
    expect(empPeriod.quota_basis).toBe("PLAN_QUOTA");
    // EMPLOYEE 仍按倍率 3 扣减 300，而非 PERSONAL 的 100
    expect(empPeriod.used_value).toBe("300");

    // EMPLOYEE 在 employee_quota_monthly_from=null 时仍保持既有 LEGACY + API 放行行为不受误伤
    const entLegacySeed = await seedEnterpriseCatalog({
      monthlyFrom: null,
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          isolated: false,
        },
      ],
    });
    const legacyEmpId = randomUUID();
    const legacyEmpKey = generateApiKey();
    await db
      .insertInto("principal")
      .values({
        id: legacyEmpId,
        enterprise_id: entLegacySeed.enterpriseId,
        type: "EMPLOYEE",
        name: "emp-legacy-api",
        status: "ACTIVE",
      })
      .execute();
    await db
      .insertInto("principal_key")
      .values({
        enterprise_id: entLegacySeed.enterpriseId,
        principal_id: legacyEmpId,
        key_prefix: apiKeyPrefix(legacyEmpKey),
        key_digest: digestApiKey(legacyEmpKey, PEPPER),
        allowed_model_ids: JSON.stringify([entLegacySeed.modelIds.get("qianliu-deepseek")!]) as unknown as string[],
        status: "ACTIVE",
      })
      .execute();
    const legacyGrant = await db
      .insertInto("principal_grant")
      .values({
        enterprise_id: entLegacySeed.enterpriseId,
        principal_id: legacyEmpId,
        provider: "deepseek",
        model_alias: "*",
        pool_model_alias: "*",
        quota_basis: "RAW_TOKEN",
        quota_value: 10_000n,
        allow_overage: false,
        valid_from: new Date(0),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db.insertInto("quota_counter").values({ grant_id: legacyGrant.id }).execute();
    const legacyGw = bootProductionGateway({
      enterpriseId: entLegacySeed.enterpriseId,
      candidates: entLegacySeed.candidates,
    });
    await legacyGw.app.ready();
    const legacyRes = await legacyGw.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${legacyEmpKey}` },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "legacy api" }] },
    });
    expect(legacyRes.statusCode).toBe(200);
    expect(legacyGw.stubCalls).toHaveLength(1);
    expect(
      await db
        .selectFrom("principal_quota_period")
        .select("id")
        .where("principal_id", "=", legacyEmpId)
        .execute(),
    ).toHaveLength(0);
  });

  it("F1（反转）：总预算仅够 1 次请求时并发仅放行 1 个进入 caller，且 UNKNOWN_HELD 继续占预算", async () => {
    const seeded = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
          concurrencyLimit: 10,
        },
      ],
    });

    // max_tokens=100, inputUpperBound~40 -> 单次保守估算约 880 微元；总预算设为 1200 微元（仅够 1 次，不够 2 次）
    let releaseBarrier!: () => void;
    let enteredFirst = false;
    let firstEnteredResolve!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      firstEnteredResolve = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const gw = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
      envOverrides: {
        PERSONAL_DAILY_COST_CAP_CNY_MICRO: "1200",
        PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "1200",
        PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "1200",
        PERSONAL_MAX_CONCURRENCY: "10",
        PERSONAL_RPM_LIMIT: "60",
      },
      outcomeFn: async (outcome) => {
        if (!enteredFirst) {
          enteredFirst = true;
          firstEnteredResolve();
          await barrier;
        }
        return {
          ...outcome,
          usage: { input: 20, output: 10, cache: 0, quality: "PROVIDER_REPORTED" },
        };
      },
    });
    await gw.app.ready();

    // 预热初始化主体与默认模型授权（不消耗现金预算）
    expect(
      (
        await gw.app.inject({
          method: "GET",
          url: "/space/v1/models",
          headers: { authorization: "Bearer f1_concurrent_tok" },
        })
      ).statusCode,
    ).toBe(200);

    const p1 = gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer f1_concurrent_tok",
        "idempotency-key": "f1-concurrent-key-0001",
      },
      payload: {
        model: "qianliu-deepseek",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    await firstEntered;

    const p2 = gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer f1_concurrent_tok",
        "idempotency-key": "f1-concurrent-key-0002",
      },
      payload: {
        model: "qianliu-deepseek",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    const res2 = await p2;
    releaseBarrier();
    const res1 = await p1;

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(503);
    expect(res2.json().error.code).toBe("PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE");
    expect(gw.stubCalls).toHaveLength(1);

    const reservations1 = await db
      .selectFrom("space_unified_budget_reservation")
      .selectAll()
      .where("enterprise_id", "=", seeded.enterpriseId)
      .execute();
    expect(reservations1).toHaveLength(1);
    expect(reservations1[0]!.status).toBe("SETTLED");

    // 1b. UNKNOWN usage 保留 UNKNOWN_HELD 保守占位，阻止超预算新请求
    const unknownSeed = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });
    const gwUnknown = bootProductionGateway({
      enterpriseId: unknownSeed.enterpriseId,
      candidates: unknownSeed.candidates,
      envOverrides: {
        PERSONAL_DAILY_COST_CAP_CNY_MICRO: "1200",
        PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "1200",
        PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "1200",
        PERSONAL_MAX_CONCURRENCY: "10",
        PERSONAL_RPM_LIMIT: "60",
      },
      outcomeFn: () => ({
        status: 502,
        committed: false,
        error: "upstream_temporary",
        failureLayer: "UPSTREAM_HTTP",
        usage: { input: 0, output: 0, cache: 0, quality: "UNKNOWN" },
      }),
    });
    await gwUnknown.app.ready();
    const resFailUnknown = await gwUnknown.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer f1_unknown_tok",
        "idempotency-key": "f1-unknown-key-0001",
      },
      payload: {
        model: "qianliu-deepseek",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(resFailUnknown.statusCode).toBe(502);
    expect(gwUnknown.stubCalls).toHaveLength(1);

    const unknownResRows = await db
      .selectFrom("space_unified_budget_reservation")
      .selectAll()
      .where("enterprise_id", "=", unknownSeed.enterpriseId)
      .execute();
    expect(unknownResRows).toHaveLength(1);
    expect(unknownResRows[0]!.status).toBe("UNKNOWN_HELD");

    const blockedAfterUnknown = await gwUnknown.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer f1_unknown_tok",
        "idempotency-key": "f1-unknown-key-0002",
      },
      payload: {
        model: "qianliu-deepseek",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(blockedAfterUnknown.statusCode).toBe(503);
    expect(blockedAfterUnknown.json().error.code).toBe("PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE");
    expect(gwUnknown.stubCalls).toHaveLength(1);
  });

  it("F2（反转）：剩余额度 500 时 max_tokens=1000 被拒绝、省略 max_tokens 被裁减、长 tools 拒绝、并发绝不超额", async () => {
    const seeded = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });
    const sentMaxTokens: Array<number | undefined> = [];
    const gw = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
      outcomeFn: (outcome, _attemptNo, _resourceId, request) => {
        const body = request.body as { max_tokens?: number };
        sentMaxTokens.push(body.max_tokens);
        const cap = body.max_tokens ?? 1000;
        return {
          ...outcome,
          usage: { input: 40, output: Math.min(cap, 450), cache: 0, quality: "PROVIDER_REPORTED" },
        };
      },
    });
    await gw.app.ready();

    // 初始化主体
    expect(
      (
        await gw.app.inject({
          method: "GET",
          url: "/space/v1/models",
          headers: { authorization: "Bearer f2_quota_tok" },
        })
      ).statusCode,
    ).toBe(200);

    const binding = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", seeded.enterpriseId)
      .executeTakeFirstOrThrow();

    await db
      .updateTable("principal_grant")
      .set({ quota_value: 500n, allow_overage: false })
      .where("principal_id", "=", binding.principal_id)
      .execute();
    await db
      .updateTable("principal_quota_period")
      .set({ limit_value: 500n, used_value: 0n, reserved_value: 0n, allow_overage: false })
      .where("principal_id", "=", binding.principal_id)
      .execute();

    // 2a. 显式 max_tokens=1000 > 500 - inputUpperBound -> 发出前拒绝，0 caller
    const resTooLarge = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer f2_quota_tok" },
      payload: {
        model: "qianliu-deepseek",
        max_tokens: 1000,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(resTooLarge.statusCode).toBe(429);
    expect(resTooLarge.json().error.code).toBe("provider_quota_exhausted");
    expect(gw.stubCalls).toHaveLength(0);

    // 2b. 长 tools 定义导致 inputUpperBound > 500 -> 发出前拒绝，0 caller
    const longDesc = "x".repeat(600);
    const resLongTools = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer f2_quota_tok" },
      payload: {
        model: "qianliu-deepseek",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: { name: "search", description: longDesc, parameters: { type: "object" } },
          },
        ],
      },
    });
    expect(resLongTools.statusCode).toBe(429);
    expect(gw.stubCalls).toHaveLength(0);

    // 2c. 省略 max_tokens 时，裁减并注入 max_tokens <= 500 - inputUpperBound，并发发第 2 个请求不得超额
    const [rOmit1, rOmit2] = await Promise.all([
      gw.app.inject({
        method: "POST",
        url: "/space/v1/chat/completions",
        headers: { authorization: "Bearer f2_quota_tok" },
        payload: {
          model: "qianliu-deepseek",
          messages: [{ role: "user", content: "hi" }],
        },
      }),
      gw.app.inject({
        method: "POST",
        url: "/space/v1/chat/completions",
        headers: { authorization: "Bearer f2_quota_tok" },
        payload: {
          model: "qianliu-deepseek",
          messages: [{ role: "user", content: "hi" }],
        },
      }),
    ]);

    const statuses = [rOmit1.statusCode, rOmit2.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);
    expect(gw.stubCalls).toHaveLength(1);
    expect(sentMaxTokens[0]).toBeDefined();
    expect(sentMaxTokens[0]!).toBeLessThanOrEqual(500 - 40);

    const periodAfter = await db
      .selectFrom("principal_quota_period")
      .selectAll()
      .where("principal_id", "=", binding.principal_id)
      .executeTakeFirstOrThrow();
    expect(BigInt(periodAfter.used_value)).toBeLessThanOrEqual(500n);
    expect(periodAfter.reserved_value).toBe("0");
  });

  it("F3（反转）：同月旧账耗尽 + 原生默认配置 → 展示可用=0 且 /space/v1/chat/completions 零上游拒绝，旧账原样保留", async () => {
    const seeded = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "deepseek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
      ],
    });
    const gw = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
    });
    await gw.app.ready();

    // 首次接入初始化原生配置
    expect(
      (
        await gw.app.inject({
          method: "GET",
          url: "/space/v1/models",
          headers: { authorization: "Bearer f3_exhausted_tok" },
        })
      ).statusCode,
    ).toBe(200);

    const binding = await db
      .selectFrom("space_principal_binding")
      .select("principal_id")
      .where("enterprise_id", "=", seeded.enterpriseId)
      .executeTakeFirstOrThrow();
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, "0");
    // 按 Asia/Shanghai 计算当月 period_month
    const shanghaiParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(now);
    const periodMonth = `${shanghaiParts.find((p) => p.type === "year")?.value ?? y}-${shanghaiParts.find((p) => p.type === "month")?.value ?? m}`;

    // 在同月旧表 space_entitlement_period 写入已领取 1 亿、已扣减 1 亿的历史消耗
    await db
      .insertInto("space_entitlement_period")
      .values({
        enterprise_id: seeded.enterpriseId,
        principal_id: binding.principal_id,
        issuer: ISSUER,
        account_id: "acct_f3_exhausted_tok",
        campaign_id: "space_monthly_free_v1",
        brand_id: "deepseek",
        period_month: periodMonth,
        period_start: new Date("2026-01-01T00:00:00Z"),
        period_end: new Date("2099-01-01T00:00:00Z"),
        granted_tokens: 100_000_000n,
        confirmed_actual_tokens: 100_000_000n,
        actual_deducted_tokens: 100_000_000n,
        estimated_writeoff_deducted_tokens: 0n,
        adjustments_tokens: 0n,
        active_reserved_tokens: 0n,
        period_quality: "COMPLETE",
        policy_version: "2026-12-v1",
        claimed_at: now,
      })
      .execute();

    // 1. 统一权益查询（/internal/space/entitlements 底层）必须返回 available=0, status=exhausted
    const spaceStore = new PostgresSpaceStore(db);
    const cfg = readSpaceConfig(makeEnv(seeded.enterpriseId));
    const snapshot = await spaceStore.getEntitlementsSnapshot({
      enterpriseId: seeded.enterpriseId,
      issuer: ISSUER,
      accountId: "acct_f3_exhausted_tok",
      openConfig: {
        spaceConsumptionEnabled: true,
        spaceEntitlementOpen: true,
        grayscaleMode: "all",
        capAccounts: 1000,
        policyVersion: "2026-12-v1",
      },
      poolBudgetReady: cfg.poolBudget !== null,
      now,
    });
    const dsCard = snapshot.brands.find((b) => b.brand_id === "deepseek");
    expect(dsCard?.available_tokens).toBe("0");
    expect(dsCard?.status).toBe("exhausted");

    // 2. 紧接着调用 /space/v1/chat/completions 必须被拒绝且 0 caller 调用
    const chatRes = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: { authorization: "Bearer f3_exhausted_tok" },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] },
    });
    expect(chatRes.statusCode).toBe(429);
    expect(chatRes.json().error.code).toBe("provider_quota_exhausted");
    expect(gw.stubCalls).toHaveLength(0);

    // 3. 旧表记录保持不变，原生周期同步导入 1 亿无双算
    const oldPeriod = await db
      .selectFrom("space_entitlement_period")
      .select(["granted_tokens", "actual_deducted_tokens"])
      .where("principal_id", "=", binding.principal_id)
      .executeTakeFirstOrThrow();
    expect(oldPeriod.granted_tokens).toBe("100000000");
    expect(oldPeriod.actual_deducted_tokens).toBe("100000000");

    const nativePeriod = await db
      .selectFrom("principal_quota_period")
      .select(["used_value", "legacy_imported_tokens"])
      .where("principal_id", "=", binding.principal_id)
      .where("provider", "=", "deepseek")
      .executeTakeFirstOrThrow();
    expect(nativePeriod.used_value).toBe("100000000");
    expect(nativePeriod.legacy_imported_tokens).toBe("100000000");

    // 再次查询权益快照，确认绝不双算
    const snapshotAfter = await spaceStore.getEntitlementsSnapshot({
      enterpriseId: seeded.enterpriseId,
      issuer: ISSUER,
      accountId: "acct_f3_exhausted_tok",
      openConfig: {
        spaceConsumptionEnabled: true,
        spaceEntitlementOpen: true,
        grayscaleMode: "all",
        capAccounts: 1000,
        policyVersion: "2026-12-v1",
      },
      poolBudgetReady: cfg.poolBudget !== null,
      now,
    });
    const dsCardAfter = snapshotAfter.brands.find((b) => b.brand_id === "deepseek");
    expect(dsCardAfter?.available_tokens).toBe("0");
    expect(dsCardAfter?.net_deducted_tokens).toBe("100000000");
  });

  it("F3：估算导入保持证据分类，晚到冲正幂等返还，并发预占不覆盖原生消费", async () => {
    const seed = await seedEnterpriseCatalog({
      resources: [{ providerCode: "deepseek", mode: "API", modelAlias: "qianliu-deepseek", upstreamModel: "deepseek-chat" }],
    });
    const gw = bootProductionGateway({ enterpriseId: seed.enterpriseId, candidates: seed.candidates });
    await gw.app.ready();
    const response = await gw.app.inject({
      method: "GET", url: "/space/v1/models", headers: { authorization: "Bearer f3_correction" },
    });
    expect(response.statusCode).toBe(200);
    const binding = await db.selectFrom("space_principal_binding").selectAll()
      .where("enterprise_id", "=", seed.enterpriseId).executeTakeFirstOrThrow();
    await db.updateTable("principal_grant").set({ quota_value: 1000n })
      .where("principal_id", "=", binding.principal_id).execute();
    await db.updateTable("principal_quota_period").set({ limit_value: 1000n })
      .where("principal_id", "=", binding.principal_id).execute();
    const now = new Date();
    const month = resolveSpaceMonth(now);
    const legacy = await db.insertInto("space_entitlement_period").values({
      enterprise_id: seed.enterpriseId, principal_id: binding.principal_id,
      issuer: ISSUER, account_id: binding.account_id, campaign_id: "space_monthly_free_v1",
      brand_id: "deepseek", period_month: month.periodMonth,
      period_start: month.periodStart, period_end: month.periodEnd, policy_version: "f3-correction",
      granted_tokens: 1000n, confirmed_actual_tokens: 0n, actual_deducted_tokens: 0n,
      estimated_writeoff_deducted_tokens: 1000n, period_quality: "PARTIAL_WRITTEN_OFF", claimed_at: now,
    }).returning("id").executeTakeFirstOrThrow();
    const scope = { enterpriseId: seed.enterpriseId, principalId: binding.principal_id, provider: "deepseek", now };
    const readBrand = async () => {
      const snapshot = await getEntitlementsSnapshotUnifiedPg(db, {
        enterpriseId: seed.enterpriseId, issuer: ISSUER, accountId: binding.account_id, now,
        poolBudgetReady: true, estimatedWriteoffEnabled: true,
        openConfig: { spaceConsumptionEnabled: true, entitlementOpen: true, grayscaleMode: "all", capAccounts: 1000, policyVersion: "f3-correction" },
      });
      return snapshot.brands.find((b) => b.brand_id === "deepseek")!;
    };
    expect((await getPersonalQuotaAvailabilityPg(db, scope))?.availableTokens).toBe(0n);
    expect(await readBrand()).toMatchObject({
      confirmed_actual_tokens: "0", actual_deducted_tokens: "0",
      estimated_writeoff_deducted_tokens: "1000", adjustments_tokens: "0", available_tokens: "0",
    });

    // 与旧账晚到证据路径相同的字段转换：保留估算证据，增加实测和冲正。
    await db.updateTable("space_entitlement_period").set({
      confirmed_actual_tokens: 100n, actual_deducted_tokens: 100n, adjustments_tokens: 1000n,
    }).where("id", "=", legacy.id).execute();
    const corrected = await Promise.all(Array.from({ length: 4 }, () => getPersonalQuotaAvailabilityPg(db, scope)));
    for (const result of corrected) {
      expect(result?.availableTokens).toBe(900n);
      expect(BigInt(result!.period!.used_value)).toBe(100n);
      expect(BigInt(result!.period!.legacy_imported_tokens)).toBe(100n);
    }
    expect(await readBrand()).toMatchObject({
      confirmed_actual_tokens: "100", actual_deducted_tokens: "100",
      estimated_writeoff_deducted_tokens: "1000", adjustments_tokens: "1000", available_tokens: "900",
    });

    // 加入已有原生消费 200，再将旧账真实消耗从 100 冲正为 50。
    await db.updateTable("principal_quota_period").set({ used_value: 300n })
      .where("id", "=", corrected[0]!.period!.id).execute();
    await db.updateTable("space_entitlement_period").set({ adjustments_tokens: 1050n })
      .where("id", "=", legacy.id).execute();
    const requests = [randomUUID(), randomUUID()];
    await db.insertInto("ai_request").values(requests.map((id) => ({
      id, enterprise_id: seed.enterpriseId, principal_id: binding.principal_id,
      protocol: "chat" as const, unified_model: "qianliu-deepseek", status: "IN_PROGRESS" as const, started_at: now,
    }))).execute();
    const quota = new EmployeeQuotaRepository(db);
    const results = await Promise.all(requests.map((requestId) => quota.reserveEmployeeQuota({
      ...scope, requestId, attemptNo: 1, basis: "RAW_TOKEN", modelAlias: "qianliu-deepseek", estimatedCost: 200n,
    })));
    expect(results.map((r) => r.reservedEstimate)).toEqual([200n, 200n]);
    const final = await getPersonalQuotaAvailabilityPg(db, scope);
    expect(final?.availableTokens).toBe(350n);
    expect(BigInt(final!.period!.used_value)).toBe(250n);
    expect(BigInt(final!.period!.legacy_imported_tokens)).toBe(50n);
    expect(BigInt(final!.period!.reserved_value)).toBe(400n);
    expect(await readBrand()).toMatchObject({
      confirmed_actual_tokens: "300", actual_deducted_tokens: "300",
      estimated_writeoff_deducted_tokens: "1000", adjustments_tokens: "1050", available_tokens: "350",
    });
    // 重放相同预占与同步，既不重复退款也不重复预占。
    await quota.reserveEmployeeQuota({ ...scope, requestId: requests[0]!, attemptNo: 1, basis: "RAW_TOKEN", modelAlias: "qianliu-deepseek", estimatedCost: 200n });
    expect((await getPersonalQuotaAvailabilityPg(db, scope))?.availableTokens).toBe(350n);
    const retained = await db.selectFrom("space_entitlement_period").selectAll()
      .where("id", "=", legacy.id).executeTakeFirstOrThrow();
    expect(retained.estimated_writeoff_deducted_tokens).toBe("1000");
    expect(retained.adjustments_tokens).toBe("1050");
  });

  it("F4（反转）：首次仅 DeepSeek 就绪 → 仅建 DeepSeek 且保持 PENDING → 管理员调低额度后恢复 GLM → 自动补齐 GLM 且保留人工修改", async () => {
    const seeded = await seedEnterpriseCatalog({
      resources: [
        {
          providerCode: "DeepSeek",
          mode: "API",
          modelAlias: "qianliu-deepseek",
          upstreamModel: "deepseek-chat",
        },
        {
          providerCode: "GLM",
          mode: "CODING_PLAN",
          modelAlias: "ql-glm-5.2",
          upstreamModel: "glm-5.2",
          multiplier: "2",
        },
      ],
    });
    const glmResourceId = seeded.candidates[1]!.resourceId;
    // 首次让 GLM 资源暂不可用
    await db
      .updateTable("provider_resource")
      .set({ status: "UNAVAILABLE" })
      .where("id", "=", glmResourceId)
      .execute();

    const gw = bootProductionGateway({
      enterpriseId: seeded.enterpriseId,
      candidates: seeded.candidates,
    });
    await gw.app.ready();

    // 1. 首次调用 /space/v1/models：只建 DeepSeek，整体保持 PENDING
    const modelsRes1 = await gw.app.inject({
      method: "GET",
      url: "/space/v1/models",
      headers: { authorization: "Bearer f4_partial_tok" },
    });
    expect(modelsRes1.statusCode).toBe(200);
    const list1 = (modelsRes1.json() as { data: Array<{ id: string }> }).data.map((m) => m.id);
    expect(list1).toEqual(["qianliu-deepseek"]);

    const binding1 = await db
      .selectFrom("space_principal_binding")
      .selectAll()
      .where("enterprise_id", "=", seeded.enterpriseId)
      .executeTakeFirstOrThrow();
    expect(binding1.default_access_init_status).toBe("PENDING");
    expect(binding1.default_access_brand_states).toMatchObject({
      deepseek: { provider_code: "DeepSeek", status: "APPLIED" },
      zhipu: { provider_code: "GLM", status: "PENDING" },
    });

    // 2. 管理员介入调低 DeepSeek 额度为 50000000
    const accessRepo = new PrincipalAccessConfigRepository(db);
    const currentAccess = await accessRepo.read(seeded.enterpriseId, binding1.principal_id);
    const dsModelId = seeded.modelIds.get("qianliu-deepseek")!;
    await accessRepo.put({
      enterpriseId: seeded.enterpriseId,
      principalId: binding1.principal_id,
      adminUserId: seeded.adminId!,
      expectedVersion: currentAccess.config_version,
      idempotencyKey: "admin-adjust-ds-only",
      pools: [
        {
          provider_code: "DeepSeek",
          quota_value: 50_000_000n,
          allow_overage: false,
          valid_until: null,
          enabled_model_ids: [dsModelId],
        },
      ],
    });

    // 3. 恢复 GLM 资源，再次调用 /space/v1/models：自动补齐 GLM，保留管理员调低后的 DeepSeek=50000000，状态变 APPLIED
    await db
      .updateTable("provider_resource")
      .set({ status: "ACTIVE" })
      .where("id", "=", glmResourceId)
      .execute();

    const modelsRes2 = await gw.app.inject({
      method: "GET",
      url: "/space/v1/models",
      headers: { authorization: "Bearer f4_partial_tok" },
    });
    expect(modelsRes2.statusCode).toBe(200);
    const list2 = (modelsRes2.json() as { data: Array<{ id: string }> }).data.map((m) => m.id);
    expect(list2).toContain("qianliu-deepseek");
    expect(list2).toContain("ql-glm-5.2");

    const binding2 = await db
      .selectFrom("space_principal_binding")
      .selectAll()
      .where("enterprise_id", "=", seeded.enterpriseId)
      .executeTakeFirstOrThrow();
    expect(binding2.default_access_init_status).toBe("APPLIED");

    const dsGrant = await db
      .selectFrom("principal_grant")
      .select(["quota_value", "quota_basis"])
      .where("principal_id", "=", binding1.principal_id)
      .where("provider", "=", "DeepSeek")
      .where("status", "=", "ACTIVE")
      .executeTakeFirstOrThrow();
    expect(dsGrant.quota_value).toBe("50000000");
    expect(dsGrant.quota_basis).toBe("RAW_TOKEN");

    const glmGrant = await db
      .selectFrom("principal_grant")
      .select(["quota_value", "quota_basis"])
      .where("principal_id", "=", binding1.principal_id)
      .where("provider", "=", "GLM")
      .where("status", "=", "ACTIVE")
      .executeTakeFirstOrThrow();
    expect(glmGrant.quota_value).toBe("100000000");
    expect(glmGrant.quota_basis).toBe("RAW_TOKEN");
  });
});
