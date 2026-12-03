import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import { InMemorySpaceStore } from "@qianliu/database";
import { buildSpaceControlApiApp } from "../../../../control-api/src/space/index.js";
import {
  SpaceAuthVerifier,
  buildSpaceGatewayApp,
  type SpaceUpstreamCaller,
  type SpaceUpstreamInvokeInput,
  type SpaceUpstreamOutcome,
} from "../index.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const ISSUER = "https://space.qianliukeji.com.cn";
const INTERNAL_SECRET = "test-space-internal-shared-secret-32chars!!";

function makeConfig(introspectUrl: string, overrides: Partial<SpaceConfig> = {}): SpaceConfig {
  return {
    ...readSpaceConfig({
      SPACE_CONSUMPTION_ENABLED: "true",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "100",
      SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
      SPACE_PUBLIC_ORIGIN: ISSUER,
      SPACE_INTROSPECT_URL: introspectUrl,
      SPACE_INTERNAL_SHARED_SECRET: INTERNAL_SECRET,
      ESTIMATED_WRITEOFF_ENABLED: "false",
      PERSONAL_DAILY_COST_CAP_CNY_MICRO: "500000000",
      PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "5000000000",
      PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP: "100",
      PERSONAL_MAX_CONCURRENCY: "10",
      PERSONAL_RPM_LIMIT: "60",
    }),
    ...overrides,
  };
}

describe("Space Gateway & Control-API 真实 HTTP 闭环 (C1/C2/C3)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
  });

  async function bootPair(opts?: {
    introspectHandler?: (body: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
    upstreamHandler?: (input: SpaceUpstreamInvokeInput) => Promise<SpaceUpstreamOutcome> | SpaceUpstreamOutcome;
    initialNow?: Date;
  }) {
    let now = opts?.initialNow ?? new Date("2026-12-15T10:00:00+08:00");
    const introspectCalls: Array<Record<string, unknown>> = [];
    const upstreamCalls: SpaceUpstreamInvokeInput[] = [];

    const spaceMock = Fastify();
    spaceMock.post("/internal/v1/oauth/introspect", async (req, reply) => {
      const body = req.body as Record<string, unknown>;
      introspectCalls.push(body);
      if (opts?.introspectHandler) {
        const res = opts.introspectHandler(body);
        return reply.code(res.status).send(res.body);
      }
      const token = String(body.token ?? "");
      if (token === "tok_terms_blocked") {
        return {
          active: false,
          inactive_reason: "TERMS_CONSENT_REQUIRED",
          account_id: "acc_http_1",
          device_session_id: "dev_1",
          account_status: "active",
          device_status: "active",
          terms_status: {
            enforcement_mode: "required_from",
            terms_consent_required: true,
            effective_from: "2026-12-01T00:00:00.000Z",
            required_terms: { policy_id: "pol_2", terms_version: "2026-12", privacy_version: "2026-12" },
          },
        };
      }
      if (token.startsWith("tok_dev2")) {
        return {
          active: true,
          issuer: ISSUER,
          account_id: "acc_http_1",
          device_session_id: "dev_2",
          audience: "qianliu-zhisuan-personal",
          scope: "profile space:app",
          account_status: "active",
          device_status: "active",
          exp: new Date(now.getTime() + 600_000).toISOString(),
        };
      }
      return {
        active: true,
        issuer: ISSUER,
        account_id: "acc_http_1",
        device_session_id: "dev_1",
        audience: "qianliu-zhisuan-personal",
        scope: "profile space:app",
        account_status: "active",
        device_status: "active",
        exp: new Date(now.getTime() + 600_000).toISOString(),
      };
    });
    await spaceMock.listen({ port: 0, host: "127.0.0.1" });
    const spaceAddr = spaceMock.server.address();
    const spacePort = typeof spaceAddr === "object" && spaceAddr ? spaceAddr.port : 0;
    closers.push(() => spaceMock.close());

    let cfg = makeConfig(`http://127.0.0.1:${spacePort}/internal/v1/oauth/introspect`);
    const store = new InMemorySpaceStore();
    await store.upsertIsolationPolicy({
      id: "iso-ds",
      enterpriseId: ENT_ID,
      providerResourceId: "res-ds",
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
    await store.upsertIsolationPolicy({
      id: "iso-zp",
      enterpriseId: ENT_ID,
      providerResourceId: "res-zp",
      brandId: "zhipu",
      resourceMode: "CODING_PLAN",
      upstreamModel: "glm-5.2",
      isolationTier: "SHARED_UPSTREAM_POOL",
      sharedBoundaryEvidence: "shared with enterprise floor",
      enterpriseReservedBalanceFloor: 0n,
      enterpriseReservedPlanQuota: 10n,
      enterpriseReservedConcurrency: 2,
      enterpriseReservedRpm: 10,
      upstreamIsolationVerified: true,
      publicOpen: true,
      currentPlanQuotaRemaining: 100n,
    });

    const authVerifier = new SpaceAuthVerifier({
      store,
      spacePublicOrigin: cfg.spacePublicOrigin,
      introspectUrl: cfg.spaceIntrospectUrl,
      internalSharedSecret: cfg.spaceInternalSharedSecret,
      nowFn: () => now,
    });
    const upstreamCaller: SpaceUpstreamCaller = {
      async invoke(input) {
        upstreamCalls.push(input);
        if (opts?.upstreamHandler) return opts.upstreamHandler(input);
        return {
          kind: "completed",
          httpStatus: 200,
          responseBody: {
            id: "cmpl-1",
            model: input.upstreamModel,
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
          },
          usage: { input: 120, output: 30, cache: 80, reasoning: 10 },
        };
      },
    };

    const { app: gatewayApp } = buildSpaceGatewayApp({
      store,
      authVerifier,
      upstreamCaller,
      getConfig: () => cfg,
      nowFn: () => now,
    });
    const controlApp = buildSpaceControlApiApp({
      store,
      inMemoryStore: store,
      getConfig: () => cfg,
      onAuthInvalidate: (req) => authVerifier.invalidate(req),
      nowFn: () => now,
    });
    await gatewayApp.listen({ port: 0, host: "127.0.0.1" });
    await controlApp.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => gatewayApp.close());
    closers.push(() => controlApp.close());

    const gwAddr = gatewayApp.server.address();
    const ctrlAddr = controlApp.server.address();
    const gwUrl = `http://127.0.0.1:${typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0}`;
    const ctrlUrl = `http://127.0.0.1:${typeof ctrlAddr === "object" && ctrlAddr ? ctrlAddr.port : 0}`;

    return {
      gwUrl,
      ctrlUrl,
      store,
      spaceMock,
      introspectCalls,
      upstreamCalls,
      setNow: (d: Date) => {
        now = d;
      },
      setConfig: (patch: Partial<SpaceConfig>) => {
        cfg = { ...cfg, ...patch };
      },
    };
  }

  it("完整闭环：ensure -> claim -> 两品牌调用（共享智谱额度、max_tokens 透传、同键重放与过期）", async () => {
    const env = await bootPair();

    // 1. ensure
    const ensRes = await fetch(`${env.ctrlUrl}/internal/space/principals/ensure`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        display_label: "st***@qianliu.com",
        account_status: "active",
      }),
    });
    expect(ensRes.status).toBe(200);

    // 2. claim
    const claimRes = await fetch(`${env.ctrlUrl}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        idempotency_key: "http-claim-key-00001",
      }),
    });
    expect(claimRes.status).toBe(201);

    // 3. 调用 qianliu-deepseek
    const dsRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-deepseek-0001",
      },
      body: JSON.stringify({
        model: "qianliu-deepseek",
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(dsRes.status).toBe(200);
    expect(env.upstreamCalls).toHaveLength(1);
    expect(env.upstreamCalls[0]!.effectiveMaxTokens).toBe(8192n);

    // 同键同载荷重放：不增加 upstream 调用
    const dsReplay = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-deepseek-0001",
      },
      body: JSON.stringify({
        model: "qianliu-deepseek",
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(dsReplay.status).toBe(200);
    expect(env.upstreamCalls).toHaveLength(1);

    // 同键异载荷 -> 409 IDEMPOTENCY_CONFLICT
    const dsConflict = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-deepseek-0001",
      },
      body: JSON.stringify({
        model: "qianliu-deepseek",
        messages: [{ role: "user", content: "换句话" }],
      }),
    });
    expect(dsConflict.status).toBe(409);
    expect(((await dsConflict.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_CONFLICT");

    // 4. 调用 ql-glm-5.2 与 qianliu-zhipu，验证共享智谱一份 100M 额度（不双算 cache/reasoning）
    const zp1 = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-zhipu-00001",
      },
      body: JSON.stringify({ model: "ql-glm-5.2", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(zp1.status).toBe(200);

    const zp2 = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-zhipu-00002",
      },
      body: JSON.stringify({ model: "qianliu-zhipu", messages: [{ role: "user", content: "hi2" }] }),
    });
    expect(zp2.status).toBe(200);

    const usageRes = await fetch(
      `${env.ctrlUrl}/internal/space/usage?issuer=${encodeURIComponent(ISSUER)}&account_id=acc_http_1`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    const usageJson = (await usageRes.json()) as {
      brands: Array<{ brand_id: string; confirmed_actual_tokens: string }>;
    };
    const dsBrand = usageJson.brands.find((b) => b.brand_id === "deepseek")!;
    const zpBrand = usageJson.brands.find((b) => b.brand_id === "zhipu")!;
    expect(dsBrand.confirmed_actual_tokens).toBe("150"); // 120 + 30 (不双算 80 cache / 10 reasoning)
    expect(zpBrand.confirmed_actual_tokens).toBe("300"); // 150 + 150 共用智谱品牌

    // 5. 超过 24 小时后用旧幂等键重放 -> 409 IDEMPOTENCY_KEY_EXPIRED，严禁免费重发上游
    env.setNow(new Date("2026-12-16T11:00:00+08:00"));
    const expiredRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1_ok",
        "idempotency-key": "gw-idem-deepseek-0001",
      },
      body: JSON.stringify({
        model: "qianliu-deepseek",
        messages: [{ role: "user", content: "你好" }],
      }),
    });
    expect(expiredRes.status).toBe(409);
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_EXPIRED");
    expect(env.upstreamCalls).toHaveLength(3);
  });

  it("9.4 C-AUTH: 主动撤销、另一设备保留、D10 强制条款及 15s 缓存过期不可核验 Fail-Closed", async () => {
    let dev1Revoked = false;
    const env = await bootPair({
      introspectHandler: (body) => {
        const token = String(body.token ?? "");
        if (token === "tok_terms_blocked") {
          return {
            status: 200,
            body: {
              active: false,
              inactive_reason: "TERMS_CONSENT_REQUIRED",
              account_id: "acc_http_1",
              device_session_id: "dev_1",
              account_status: "active",
              device_status: "active",
              terms_status: {
                enforcement_mode: "required_from",
                terms_consent_required: true,
                effective_from: "2026-12-01T00:00:00.000Z",
                required_terms: { policy_id: "pol_2", terms_version: "2026-12", privacy_version: "2026-12" },
              },
            },
          };
        }
        if (token === "tok_dev1" && dev1Revoked) {
          return { status: 200, body: { active: false, inactive_reason: "DEVICE_SESSION_REVOKED" } };
        }
        return {
          status: 200,
          body: {
            active: true,
            issuer: ISSUER,
            account_id: "acc_http_1",
            device_session_id: token === "tok_dev2" ? "dev_2" : "dev_1",
            audience: "qianliu-zhisuan-personal",
            scope: "profile space:app",
            account_status: "active",
            device_status: "active",
            exp: "2026-12-20T00:00:00.000Z",
          },
        };
      },
    });

    await fetch(`${env.ctrlUrl}/internal/space/principals/ensure`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        display_label: "st***@qianliu.com",
        account_status: "active",
      }),
    });
    await fetch(`${env.ctrlUrl}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        idempotency_key: "claim-auth-key-0001",
      }),
    });

    // 预热 dev1 缓存
    const ok1 = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1",
        "idempotency-key": "auth-dev1-req-0001",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "1" }] }),
    });
    expect(ok1.status).toBe(200);

    // D10 强制条款阻断
    const termsRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_terms_blocked",
        "idempotency-key": "auth-terms-req-0001",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "1" }] }),
    });
    expect(termsRes.status).toBe(403);
    expect(((await termsRes.json()) as { error: { code: string } }).error.code).toBe("TERMS_CONSENT_REQUIRED");

    // 主动撤销 dev_1
    dev1Revoked = true;
    await fetch(`${env.ctrlUrl}/internal/space/auth/invalidate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        reason: "device_revoked",
        account_id: "acc_http_1",
        device_session_id: "dev_1",
        invalidated_at: new Date("2026-12-15T10:00:05+08:00").toISOString(),
      }),
    });

    const dev1Rejected = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1",
        "idempotency-key": "auth-dev1-req-0002",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "2" }] }),
    });
    expect(dev1Rejected.status).toBe(401);
    expect(((await dev1Rejected.json()) as { error: { code: string } }).error.code).toBe("DEVICE_SESSION_REVOKED");

    // dev_2 依然可用
    const dev2Ok = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev2",
        "idempotency-key": "auth-dev2-req-0001",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "3" }] }),
    });
    expect(dev2Ok.status).toBe(200);

    // 超过 15s 缓存上限且 Space 离线 -> 503 AUTH_STATUS_UNVERIFIABLE Fail-Closed
    await env.spaceMock.close();
    env.setNow(new Date("2026-12-15T10:00:25+08:00"));
    const failClosed = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev2",
        "idempotency-key": "auth-dev2-req-0002",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "4" }] }),
    });
    expect(failClosed.status).toBe(503);
    expect(((await failClosed.json()) as { error: { code: string } }).error.code).toBe("AUTH_STATUS_UNVERIFIABLE");
  });

  it("C-DISPATCH & C-SETTLE: 发出前跨月拦截释放 0 扣、流中断转 UNKNOWN 保留预占", async () => {
    let returnUnknown = false;
    const env = await bootPair({
      initialNow: new Date("2026-12-31T23:59:59+08:00"),
      upstreamHandler: () => {
        if (returnUnknown) {
          return {
            kind: "unknown",
            httpStatus: 502,
            errorCode: "UPSTREAM_INCOMPLETE_STREAM",
            message: "stream dropped before usage",
            committed: true,
          };
        }
        return {
          kind: "completed",
          httpStatus: 200,
          responseBody: { ok: true },
          usage: { input: 50, output: 20, cache: 0, reasoning: 0 },
        };
      },
    });

    await fetch(`${env.ctrlUrl}/internal/space/principals/ensure`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        display_label: "st***@qianliu.com",
        account_status: "active",
      }),
    });
    await fetch(`${env.ctrlUrl}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        idempotency_key: "claim-dispatch-0001",
      }),
    });

    // 流式断流转 UNKNOWN，绝不写 0
    returnUnknown = true;
    const unkRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1",
        "idempotency-key": "dispatch-unk-key-0001",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(unkRes.status).toBe(502);

    const entAfterUnk = await fetch(
      `${env.ctrlUrl}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=acc_http_1`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    const entJson = (await entAfterUnk.json()) as {
      brands: Array<{ brand_id: string; active_reserved_tokens: string; period_quality: string }>;
    };
    const ds = entJson.brands.find((b) => b.brand_id === "deepseek")!;
    expect(BigInt(ds.active_reserved_tokens)).toBeGreaterThan(0n);
    expect(ds.period_quality).toBe("UNKNOWN");
  });

  it("C-DISPATCH: 预占后发出前遇跨月或开关关闭 -> 零触达上游且全额释放预占", async () => {
    const env = await bootPair({
      initialNow: new Date("2026-12-31T23:59:59+08:00"),
      introspectHandler: (body) => {
        if (String(body.token) === "tok_cross_month_during_dispatch") {
          // 首次 introspect 时仍在 12 月，完成预占后我们切到 1 月再触发第二次 verifyForDispatch
          env.setNow(new Date("2027-01-01T00:00:01+08:00"));
        }
        return {
          status: 200,
          body: {
            active: true,
            issuer: ISSUER,
            account_id: "acc_http_1",
            device_session_id: "dev_1",
            audience: "qianliu-zhisuan-personal",
            scope: "profile space:app",
            account_status: "active",
            device_status: "active",
            exp: "2027-02-01T00:00:00.000Z",
          },
        };
      },
    });

    await fetch(`${env.ctrlUrl}/internal/space/principals/ensure`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        display_label: "st***@qianliu.com",
        account_status: "active",
      }),
    });
    await fetch(`${env.ctrlUrl}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        idempotency_key: "claim-dispatch-0002",
      }),
    });

    const crossRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_cross_month_during_dispatch",
        "idempotency-key": "dispatch-cross-month-01",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(crossRes.status).toBe(409);
    expect(((await crossRes.json()) as { error: { code: string } }).error.code).toBe("ENTITLEMENT_PERIOD_MISMATCH");
    expect(env.upstreamCalls).toHaveLength(0);

    const decUsage = await fetch(
      `${env.ctrlUrl}/internal/space/usage?issuer=${encodeURIComponent(ISSUER)}&account_id=acc_http_1&period_month=2026-12`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    const decJson = (await decUsage.json()) as {
      brands: Array<{ brand_id: string; active_reserved_tokens: string; available_tokens: string }>;
      items: Array<{ usage_evidence_status: string; reservation_disposition: string }>;
    };
    const ds = decJson.brands.find((b) => b.brand_id === "deepseek")!;
    expect(ds.active_reserved_tokens).toBe("0");
    expect(decJson.items[0]!.usage_evidence_status).toBe("proven_not_dispatched");
    expect(decJson.items[0]!.reservation_disposition).toBe("released_unreached");
  });

  it("支持通过环境变量覆盖 DeepSeek 与智谱实际 upstream_model", async () => {
    const env = await bootPair();
    const customCfg = readSpaceConfig({
      SPACE_CONSUMPTION_ENABLED: "true",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "100",
      SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
      SPACE_PUBLIC_ORIGIN: ISSUER,
      SPACE_INTROSPECT_URL: "http://127.0.0.1:1/unused",
      SPACE_INTERNAL_SHARED_SECRET: INTERNAL_SECRET,
      ESTIMATED_WRITEOFF_ENABLED: "false",
      SPACE_DEEPSEEK_UPSTREAM_MODEL: "deepseek-flash",
      SPACE_ZHIPU_UPSTREAM_MODEL: "glm-5.3",
      PERSONAL_DAILY_COST_CAP_CNY_MICRO: "500000000",
      PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "5000000000",
      PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP: "100",
      PERSONAL_MAX_CONCURRENCY: "10",
      PERSONAL_RPM_LIMIT: "60",
    });
    expect(customCfg.spaceDeepseekUpstreamModel).toBe("deepseek-flash");
    expect(customCfg.spaceZhipuUpstreamModel).toBe("glm-5.3");
    env.setConfig({
      spaceDeepseekUpstreamModel: customCfg.spaceDeepseekUpstreamModel,
      spaceZhipuUpstreamModel: customCfg.spaceZhipuUpstreamModel,
    });

    await fetch(`${env.ctrlUrl}/internal/space/principals/ensure`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        display_label: "cu***@qianliu.com",
        account_status: "active",
      }),
    });
    await fetch(`${env.ctrlUrl}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: "acc_http_1",
        idempotency_key: "claim-custom-model-01",
      }),
    });

    const dsRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1",
        "idempotency-key": "invoke-custom-ds-01",
      },
      body: JSON.stringify({ model: "qianliu-deepseek", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(dsRes.status).toBe(200);

    const zpRes = await fetch(`${env.gwUrl}/space/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_dev1",
        "idempotency-key": "invoke-custom-zp-01",
      },
      body: JSON.stringify({ model: "ql-glm-5.2", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(zpRes.status).toBe(200);

    expect(env.upstreamCalls.map((c) => c.upstreamModel)).toEqual(["deepseek-flash", "glm-5.3"]);
    expect(env.upstreamCalls.map((c) => c.resource.providerResourceId)).toEqual(["res-ds", "res-zp"]);
  });
});
