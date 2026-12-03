/**
 * F03 & F07 整改验证 + 原 compute-review.ts 探针反例复验：
 * 1. createProductionGateway 与 buildGateway 真实装配生产 Space 上游解析路径（Db -> CREDENTIAL_KEK 解密 -> HttpSpaceUpstreamCaller），
 *    凭据绝不泄露至响应或日志，缺失/停用/归档配置明确拒绝。
 * 2. F07：HTTP 5xx 与无明确未消费证据错误进入 unknown 保留风险；白名单前置拒绝 JSON 错误或显式 usage=0 释放；
 *    含正 usage 的错误响应按实扣费。
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { SPACE_AUDIENCE, SPACE_REQUIRED_SCOPES } from "@qianliu/contracts";
import type { SpaceConfig } from "@qianliu/config";
import type { BillingRule } from "@qianliu/domain";
import { InMemorySpaceStore, selectPersonalIsolationCandidate, type Database } from "@qianliu/database";
import { encryptCredential } from "@qianliu/provider-adapters";
import { createProductionGateway } from "../../production-gateway.js";
import { buildGateway } from "../../server.js";
import type { GatewayPipelineHandler } from "../../pipeline/types.js";
import { HttpSpaceUpstreamCaller } from "../upstream-caller.js";

const ENT_ID = "00000000-0000-4000-8000-000000000001";
const RES_ACTIVE_ID = "00000000-0000-4000-8000-000000000101";
const RES_DISABLED_ID = "00000000-0000-4000-8000-000000000102";
const RES_MISSING_ID = "00000000-0000-4000-8000-000000000103";
const ISSUER = "https://space.example.test";
const KEK = Buffer.alloc(32, 0x1a);
const KEK_B64 = KEK.toString("base64");
const SECRET_PLAINTEXT = "sk-personal-secret-never-leak-999";
const SECRET_CIPHERTEXT = JSON.stringify(encryptCredential(SECRET_PLAINTEXT, KEK));

const SPACE_RULE: BillingRule = {
  id: "rule-f03-ds",
  ruleType: "API_PRICE",
  ruleVersion: "v1",
  providerResourceId: RES_ACTIVE_ID,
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

interface FakeResourceRow {
  id: string;
  mode: "API" | "CODING_PLAN";
  status: string;
  archived_at: Date | null;
  credential_ciphertext: string | null;
  provider_code: string;
  provider_status: string;
  provider_archived_at: Date | null;
  capability_set: unknown;
}

function createFakeResolverDb(rowsById: Map<string, FakeResourceRow>): Kysely<Database> {
  return {
    selectFrom() {
      let targetId = "";
      const chain = {
        innerJoin() {
          return chain;
        },
        select() {
          return chain;
        },
        where(_col: string, _op: string, val: string) {
          targetId = val;
          return chain;
        },
        async executeTakeFirst() {
          return rowsById.get(targetId);
        },
      };
      return chain;
    },
  } as unknown as Kysely<Database>;
}

function makeSpaceEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgres://unused:unused@127.0.0.1:5432/unused",
    GATEWAY_KEY_PEPPER: "test-pepper-value",
    CREDENTIAL_KEK: KEK_B64,
    SPACE_PUBLIC_ORIGIN: ISSUER,
    SPACE_INTROSPECT_URL: "https://space.example.test/introspect",
    SPACE_INTERNAL_SHARED_SECRET: "shared-secret-f03",
    SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
    SPACE_CONSUMPTION_ENABLED: "true",
    SPACE_ENTITLEMENT_OPEN: "true",
    SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
    SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "1000",
    ESTIMATED_WRITEOFF_ENABLED: "false",
    PERSONAL_DAILY_COST_CAP_CNY_MICRO: "100000000",
    PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "1000000000",
    PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "50000000",
    PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO: "50000000",
    PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP: "100000",
    PERSONAL_MAX_CONCURRENCY: "50",
    PERSONAL_RPM_LIMIT: "500",
    PERSONAL_MAX_QUEUE_DEPTH: "5",
  };
}

function makeSpaceConfig(): SpaceConfig {
  return {
    spaceConsumptionEnabled: true,
    spaceEntitlementOpen: true,
    spaceEntitlementGrayscaleMode: "all",
    spaceMonthlyClaimAccountCap: 1000,
    spaceOperatingEnterpriseId: ENT_ID,
    spacePublicOrigin: ISSUER,
    spaceIntrospectUrl: "https://space.example.test/introspect",
    spaceInternalSharedSecret: "shared-secret-f03",
    estimatedWriteoffEnabled: false,
    poolBudget: {
      dailyCostCapCnyMicro: 100_000_000n,
      monthlyCostCapCnyMicro: 1_000_000_000n,
      deepseekDailyCapCnyMicro: 50_000_000n,
      zhipuDailyCapCnyMicro: 50_000_000n,
      zhipuDailyPlanQuotaCap: 100_000n,
      maxConcurrency: 50,
      rpmLimit: 500,
      maxQueueDepth: 5,
    },
  };
}

async function seedSpaceAccount(store: InMemorySpaceStore, resourceId: string, now: Date) {
  store.setBillingRules(ENT_ID, [{ ...SPACE_RULE, providerResourceId: resourceId }]);
  await store.ensurePersonalPrincipal({
    enterpriseId: ENT_ID,
    issuer: ISSUER,
    accountId: "acc-f03",
    displayLabel: "acc-f03",
    accountStatus: "active",
    now,
  });
  await store.upsertIsolationPolicy({
    id: `pol-${resourceId}`,
    enterpriseId: ENT_ID,
    providerResourceId: resourceId,
    brandId: "deepseek",
    resourceMode: "API",
    upstreamModel: "deepseek-chat",
    isolationTier: "DEDICATED_UPSTREAM_ACCOUNT",
    sharedBoundaryEvidence: "dedicated-f03",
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
    issuer: ISSUER,
    accountId: "acc-f03",
    idempotencyKey: `claim-${randomUUID()}`,
    openConfig: {
      spaceConsumptionEnabled: true,
      spaceEntitlementOpen: true,
      grayscaleMode: "all",
      capAccounts: 1000,
      policyVersion: "2026-12-v1",
    },
    poolBudgetReady: true,
    now,
  });
}

function makeSpaceFetch(upstreamHandler: (url: string, init?: RequestInit) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://space.example.test/introspect") {
      return new Response(
        JSON.stringify({
          active: true,
          issuer: ISSUER,
          account_id: "acc-f03",
          device_session_id: "dev-1",
          audience: SPACE_AUDIENCE,
          scope: SPACE_REQUIRED_SCOPES.join(" "),
          exp: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return upstreamHandler(url, init);
  }) as typeof fetch;
}

describe("F03 & F07 整改 + compute-review.ts 探针反例复验", () => {
  it("原 compute-review.ts 探针前后对照：SHARED_UPSTREAM_POOL 缺余额拒入 & HTTP 500 无 usage 判 unknown", async () => {
    expect(() =>
      selectPersonalIsolationCandidate({
        candidates: [
          {
            id: "pol-shared",
            enterpriseId: ENT_ID,
            providerResourceId: "res-shared",
            brandId: "deepseek",
            resourceMode: "API",
            upstreamModel: "deepseek-chat",
            isolationTier: "SHARED_UPSTREAM_POOL",
            sharedBoundaryEvidence: "shared-pool",
            enterpriseReservedBalanceFloor: 100n,
            enterpriseReservedPlanQuota: 0n,
            enterpriseReservedConcurrency: 0,
            enterpriseReservedRpm: 0,
            publicOpen: true,
            upstreamIsolationVerified: true,
            currentBalance: undefined,
            currentPlanQuotaRemaining: undefined,
            snapshotCollectedAt: undefined,
            currentRequestCostCnyMicro: 10n,
          },
        ],
        brandId: "deepseek",
        poolBudget: {
          dailyCostCapCnyMicro: 1_000_000n,
          monthlyCostCapCnyMicro: 1_000_000n,
          deepseekDailyCapCnyMicro: 1_000_000n,
          zhipuDailyCapCnyMicro: 1_000_000n,
          zhipuDailyPlanQuotaCap: 1000n,
          maxConcurrency: 10,
          rpmLimit: 100,
          maxQueueDepth: 5,
        },
        personalInflightCount: 0,
        personalRpmCount: 0,
        now: new Date(),
      }),
    ).toThrow(/个人/);

    const caller = new HttpSpaceUpstreamCaller(
      new Map([["res-shared", { baseUrl: "https://mock.upstream.local", apiKey: "sk-test" }]]),
      (async () => new Response("Internal Server Error", { status: 500 })) as typeof fetch,
    );
    const out500 = await caller.invoke({
      requestId: "req-1",
      attemptId: "att-1",
      brandId: "deepseek",
      modelAlias: "qianliu-deepseek",
      upstreamModel: "deepseek-chat",
      resource: {
        id: "pol-shared",
        enterpriseId: ENT_ID,
        providerResourceId: "res-shared",
        brandId: "deepseek",
        resourceMode: "API",
        upstreamModel: "deepseek-chat",
        isolationTier: "SHARED_UPSTREAM_POOL",
        sharedBoundaryEvidence: "shared-pool",
        enterpriseReservedBalanceFloor: 100n,
        enterpriseReservedPlanQuota: 0n,
        enterpriseReservedConcurrency: 0,
        enterpriseReservedRpm: 0,
        publicOpen: true,
        upstreamIsolationVerified: true,
      },
      effectiveMaxTokens: 256n,
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });
    expect(out500.kind).toBe("unknown");
  });

  it("F03：createProductionGateway 经数据库+KEK解析个人渠道凭据并调用上游，且绝不泄露凭据", async () => {
    const now = new Date();
    const store = new InMemorySpaceStore({ requireBillingRules: true });
    await seedSpaceAccount(store, RES_ACTIVE_ID, now);

    const rows = new Map<string, FakeResourceRow>([
      [
        RES_ACTIVE_ID,
        {
          id: RES_ACTIVE_ID,
          mode: "API",
          status: "ACTIVE",
          archived_at: null,
          credential_ciphertext: SECRET_CIPHERTEXT,
          provider_code: "deepseek",
          provider_status: "ACTIVE",
          provider_archived_at: null,
          capability_set: { base_url: "https://upstream.deepseek.test/v1" },
        },
      ],
    ]);

    let capturedAuth = "";
    let capturedUrl = "";
    const gw = createProductionGateway({
      env: makeSpaceEnv(),
      db: createFakeResolverDb(rows),
      spaceStore: store,
      spaceConfig: makeSpaceConfig(),
      spaceFetch: makeSpaceFetch((url, init) => {
        capturedUrl = url;
        const h = new Headers(init?.headers);
        capturedAuth = h.get("authorization") ?? "";
        return new Response(
          JSON.stringify({
            id: "chatcmpl-f03",
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const resp = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer user-access-token",
        "idempotency-key": "idem-f03-ok-000001",
        "content-type": "application/json",
      },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "ping" }], max_tokens: 64 },
    });

    expect(resp.statusCode).toBe(200);
    expect(capturedUrl).toBe("https://upstream.deepseek.test/v1/chat/completions");
    expect(capturedAuth).toBe(`Bearer ${SECRET_PLAINTEXT}`);
    expect(resp.body).not.toContain(SECRET_PLAINTEXT);
    expect(resp.body).not.toContain(SECRET_CIPHERTEXT);
    await gw.close();
  });

  it("F03：buildGateway 遇停用/缺失端点配置明确拒绝为 not_dispatched 503 且释放预占、不泄露凭据", async () => {
    const now = new Date();
    const store = new InMemorySpaceStore({ requireBillingRules: true });
    await seedSpaceAccount(store, RES_DISABLED_ID, now);

    const rows = new Map<string, FakeResourceRow>([
      [
        RES_DISABLED_ID,
        {
          id: RES_DISABLED_ID,
          mode: "API",
          status: "DISABLED",
          archived_at: null,
          credential_ciphertext: SECRET_CIPHERTEXT,
          provider_code: "deepseek",
          provider_status: "ACTIVE",
          provider_archived_at: null,
          capability_set: { base_url: "https://upstream.deepseek.test/v1" },
        },
      ],
    ]);

    let upstreamCalled = false;
    const noopEnterpriseHandler: GatewayPipelineHandler = async (_req, reply) => {
      reply.code(501).send({ error: "not_used" });
    };
    const app = buildGateway(createFakeResolverDb(rows), "pepper-test", noopEnterpriseHandler, {
      credentialKek: KEK,
      env: makeSpaceEnv(),
      spaceConfig: makeSpaceConfig(),
      spaceStore: store,
      spaceFetch: makeSpaceFetch(() => {
        upstreamCalled = true;
        return new Response("unexpected", { status: 200 });
      }),
    });

    const resp = await app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer user-access-token",
        "idempotency-key": "idem-f03-disabled-001",
        "content-type": "application/json",
      },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "ping" }], max_tokens: 64 },
    });

    expect(resp.statusCode).toBe(503);
    expect(upstreamCalled).toBe(false);
    expect(resp.json().error.code).toBe("UPSTREAM_ENDPOINT_UNCONFIGURED");
    expect(resp.body).not.toContain(SECRET_PLAINTEXT);
    expect(resp.body).not.toContain(SECRET_CIPHERTEXT);

    const attempts = [...store.state.attemptsById.values()];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.usageEvidenceStatus).toBe("proven_not_dispatched");
    expect(attempts[0]!.reservationDisposition).toBe("released_unreached");
    await app.close();
  });

  it("F03：createProductionGateway 遇数据库缺资源记录同样拒绝且不外呼", async () => {
    const now = new Date();
    const store = new InMemorySpaceStore({ requireBillingRules: true });
    await seedSpaceAccount(store, RES_MISSING_ID, now);

    let upstreamCalled = false;
    const gw = createProductionGateway({
      env: makeSpaceEnv(),
      db: createFakeResolverDb(new Map()),
      spaceStore: store,
      spaceConfig: makeSpaceConfig(),
      spaceFetch: makeSpaceFetch(() => {
        upstreamCalled = true;
        return new Response("unexpected", { status: 200 });
      }),
    });

    const resp = await gw.app.inject({
      method: "POST",
      url: "/space/v1/chat/completions",
      headers: {
        authorization: "Bearer user-access-token",
        "idempotency-key": "idem-f03-missing-001",
        "content-type": "application/json",
      },
      payload: { model: "qianliu-deepseek", messages: [{ role: "user", content: "ping" }], max_tokens: 64 },
    });

    expect(resp.statusCode).toBe(503);
    expect(upstreamCalled).toBe(false);
    expect(resp.json().error.code).toBe("UPSTREAM_ENDPOINT_UNCONFIGURED");
    await gw.close();
  });

  it("F07：5xx/代理错误进 unknown；400/401/403/404/413/422 JSON 错误或显式 usage=0 判 zero_failure；含正 usage 错误按实扣", async () => {
    const resource = {
      id: "pol-active",
      enterpriseId: ENT_ID,
      providerResourceId: RES_ACTIVE_ID,
      brandId: "deepseek" as const,
      resourceMode: "API" as const,
      upstreamModel: "deepseek-chat",
      isolationTier: "DEDICATED_UPSTREAM_ACCOUNT" as const,
      sharedBoundaryEvidence: "dedicated",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 0n,
      enterpriseReservedConcurrency: 0,
      enterpriseReservedRpm: 0,
      publicOpen: true,
      upstreamIsolationVerified: true,
    };

    const callWithResponse = async (res: Response) => {
      const caller = new HttpSpaceUpstreamCaller(
        new Map([[RES_ACTIVE_ID, { baseUrl: "https://upstream.local/v1", apiKey: "sk-1" }]]),
        (async () => res) as typeof fetch,
      );
      return caller.invoke({
        requestId: randomUUID(),
        attemptId: randomUUID(),
        brandId: "deepseek",
        modelAlias: "qianliu-deepseek",
        upstreamModel: "deepseek-chat",
        resource,
        effectiveMaxTokens: 100n,
        body: { messages: [{ role: "user", content: "hi" }] },
        stream: false,
      });
    };

    for (const status of [500, 502, 503, 504]) {
      const out = await callWithResponse(
        new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
      expect(out.kind).toBe("unknown");
    }

    const htmlProxy403 = await callWithResponse(
      new Response("<html><body>WAF Blocked</body></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    );
    expect(htmlProxy403.kind).toBe("unknown");

    for (const status of [400, 401, 403, 404, 413, 422]) {
      const out = await callWithResponse(
        new Response(JSON.stringify({ error: { code: "invalid_request", message: "bad input" } }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
      expect(out.kind).toBe("zero_failure");
    }

    const explicitZeroOn500 = await callWithResponse(
      new Response(
        JSON.stringify({
          error: { code: "upstream_failed", message: "failed before metering" },
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      ),
    );
    expect(explicitZeroOn500.kind).toBe("zero_failure");

    const errorWithPositiveUsage = await callWithResponse(
      new Response(
        JSON.stringify({
          error: { code: "rate_limit", message: "partial" },
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );
    expect(errorWithPositiveUsage.kind).toBe("completed");
    if (errorWithPositiveUsage.kind === "completed") {
      expect(errorWithPositiveUsage.usage).toEqual({ input: 120, output: 30, cache: 0, reasoning: 0 });
    }
  });
});
