import Fastify from "fastify";
import type { Kysely } from "kysely";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import { InMemorySpaceStore, type Database } from "@qianliu/database";
import { registerRequestId } from "../../plugins/request-id.js";
import { SpaceAuthVerifier } from "../auth-verifier.js";
import { createSpacePrincipalAuth } from "../space-principal-auth.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const PRINCIPAL_ID = "00000000-0000-4000-8000-000000000020";
const KEY_ID = "00000000-0000-4000-8000-000000000030";
const ISSUER = "https://space.qianliukeji.com.cn";

function makeConfig(overrides: Partial<SpaceConfig> = {}): SpaceConfig {
  return {
    ...readSpaceConfig({
      SPACE_CONSUMPTION_ENABLED: "true",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "100",
      SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
      SPACE_PUBLIC_ORIGIN: ISSUER,
      SPACE_INTROSPECT_URL: "http://127.0.0.1:3101/internal/v1/oauth/introspect",
      SPACE_INTERNAL_SHARED_SECRET: "test-space-internal-shared-secret-32chars!!",
    }),
    ...overrides,
  };
}

function makeMockDb(opts: {
  binding?: {
    principal_id: string;
    enterprise_id: string;
    principal_status: string;
    archived_at: Date | null;
    account_status: string;
  } | undefined;
  key?: {
    id: string;
    status: string;
    expires_at: Date | null;
    allowed_model_ids: string[] | null;
    ip_allowlist: string[] | null;
    quota_limit: bigint | null;
    concurrency_limit: number | null;
  } | undefined;
}): Kysely<Database> {
  return {
    selectFrom(table: string) {
      const chain = {
        innerJoin: () => chain,
        select: () => chain,
        where: () => chain,
        async executeTakeFirst() {
          if (table.startsWith("space_principal_binding")) return opts.binding;
          if (table === "principal_key") return opts.key;
          return undefined;
        },
      };
      return chain;
    },
  } as unknown as Kysely<Database>;
}

describe("createSpacePrincipalAuth 统一「仟流 Agent 接入」网关鉴权", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  async function bootServer(opts: {
    config?: SpaceConfig;
    binding?: Parameters<typeof makeMockDb>[0]["binding"];
    key?: Parameters<typeof makeMockDb>[0]["key"];
    verifyError?: Error;
    onEnsure?: () => void;
  }) {
    const store = new InMemorySpaceStore();
    const verifier = new SpaceAuthVerifier({
      store,
      spacePublicOrigin: ISSUER,
      introspectUrl: "http://127.0.0.1:3101/internal/v1/oauth/introspect",
      internalSharedSecret: "test-space-internal-shared-secret-32chars!!",
    });
    vi.spyOn(verifier, "verifyAccessToken").mockImplementation(async () => {
      if (opts.verifyError) throw opts.verifyError;
      return {
        issuer: ISSUER,
        accountId: "acct_unified_1",
        deviceSessionId: "dses_1",
        audience: "qianliu-zhisuan-personal",
        scope: "profile space:app",
        expMs: Date.now() + 600_000,
        verifiedAtMs: Date.now(),
      };
    });

    const spyStore = {
      ensurePersonalPrincipal: vi.fn(async () => {
        opts.onEnsure?.();
        return { principal_id: PRINCIPAL_ID, status: "ACTIVE", archived: false, created: true };
      }),
    };

    const db = makeMockDb({ binding: opts.binding, key: opts.key });
    const app = Fastify();
    await registerRequestId(app);
    const spaceAuth = createSpacePrincipalAuth({
      db,
      spaceStore: spyStore as unknown as InMemorySpaceStore,
      authVerifier: verifier,
      getConfig: () => opts.config ?? makeConfig(),
    });
    app.get("/space/v1/test", { preHandler: [spaceAuth] }, async (req) => ({
      principal: {
        ...req.principal,
        quotaLimit: req.principal?.quotaLimit?.toString() ?? null,
      },
    }));
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const addr = app.server.address();
    return {
      url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`,
      spyStore,
    };
  }

  it("有效 Space Token 解析 PERSONAL 主体与内部托管 principal_key 并注入 req.principal", async () => {
    const { url } = await bootServer({
      binding: {
        principal_id: PRINCIPAL_ID,
        enterprise_id: ENT_ID,
        principal_status: "ACTIVE",
        archived_at: null,
        account_status: "active",
      },
      key: {
        id: KEY_ID,
        status: "ACTIVE",
        expires_at: null,
        allowed_model_ids: ["um_ds", "um_glm"],
        ip_allowlist: null,
        quota_limit: null,
        concurrency_limit: null,
      },
    });

    const res = await fetch(`${url}/space/v1/test`, {
      headers: { authorization: "Bearer space_tok_ok" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { principal: { principalId: string; keyId: string; allowedModelIds: string[] } };
    expect(json.principal).toMatchObject({
      principalId: PRINCIPAL_ID,
      enterpriseId: ENT_ID,
      keyId: KEY_ID,
      allowedModelIds: ["um_ds", "um_glm"],
    });
  });

  it("缺少 Bearer / 已停用主体 / SPACE_CONSUMPTION_ENABLED=false 均严格拦截", async () => {
    const missingRes = await bootServer({ binding: undefined });
    const r401 = await fetch(`${missingRes.url}/space/v1/test`);
    expect(r401.status).toBe(401);

    const disabledRes = await bootServer({
      binding: {
        principal_id: PRINCIPAL_ID,
        enterprise_id: ENT_ID,
        principal_status: "DISABLED",
        archived_at: null,
        account_status: "disabled",
      },
    });
    const rDisabled = await fetch(`${disabledRes.url}/space/v1/test`, {
      headers: { authorization: "Bearer space_tok_disabled" },
    });
    expect(rDisabled.status).toBe(401);
    const disabledBody = (await rDisabled.json()) as { error: { code: string } };
    expect(disabledBody.error.code).toBe("principal_disabled");

    const closedRes = await bootServer({
      config: makeConfig({ spaceConsumptionEnabled: false }),
      binding: undefined,
    });
    const r503 = await fetch(`${closedRes.url}/space/v1/test`, {
      headers: { authorization: "Bearer space_tok_closed" },
    });
    expect(r503.status).toBe(503);
  });
});
