import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresAdapter, PostgresQueryCompiler, type Kysely, type Transaction } from "kysely";
import { readSpaceConfig } from "@qianliu/config";
import {
  PostgresSpaceStore,
  getPersonalQuotaAvailabilityPg,
  type Database,
} from "@qianliu/database";
import { buildSpaceControlApiApp } from "../space/index.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const ADMIN_ID = "00000000-0000-4000-8000-000000000099";
const ISSUER = "https://space.qianliukeji.com.cn";
const INTERNAL_SECRET = "test-space-internal-shared-secret-32chars!!";

type Row = Record<string, unknown>;

interface MemoryPgTables {
  enterprise: Row[];
  admin_user: Row[];
  principal: Row[];
  space_principal_binding: Row[];
  principal_key: Row[];
  principal_grant: Row[];
  principal_access_config_state: Row[];
  principal_provider_disabled_model: Row[];
  principal_quota_period: Row[];
  principal_quota_usage: Row[];
  provider: Row[];
  provider_resource: Row[];
  unified_model: Row[];
  model_route: Row[];
  billing_rule: Row[];
  ai_request: Row[];
  upstream_attempt: Row[];
  ledger_line: Row[];
  space_entitlement_period: Row[];
  space_usage_attempt: Row[];
  space_entitlement_claim_idempotency: Row[];
  space_campaign_period_cap: Row[];
  space_rollout_allowlist: Row[];
  space_circuit_breaker: Row[];
}

function createEmptyTables(): MemoryPgTables {
  return {
    enterprise: [{ id: ENT_ID, timezone: "Asia/Shanghai", employee_quota_monthly_from: null }],
    admin_user: [],
    principal: [],
    space_principal_binding: [],
    principal_key: [],
    principal_grant: [],
    principal_access_config_state: [],
    principal_provider_disabled_model: [],
    principal_quota_period: [],
    principal_quota_usage: [],
    provider: [],
    provider_resource: [],
    unified_model: [],
    model_route: [],
    billing_rule: [],
    ai_request: [],
    upstream_attempt: [],
    ledger_line: [],
    space_entitlement_period: [],
    space_usage_attempt: [],
    space_entitlement_claim_idempotency: [],
    space_campaign_period_cap: [],
    space_rollout_allowlist: [],
    space_circuit_breaker: [],
  };
}

function parseTableSpec(spec: string): { table: keyof MemoryPgTables; alias: string } {
  const parts = spec.split(/\s+as\s+/iu);
  const table = parts[0]!.trim() as keyof MemoryPgTables;
  const alias = (parts[1] ?? parts[0]!).trim();
  return { table, alias };
}

function getField(joinedRow: Record<string, Row>, colRef: string): unknown {
  if (colRef.includes(".")) {
    const [alias, col] = colRef.split(".");
    return joinedRow[alias!]?.[col!];
  }
  for (const alias of Object.keys(joinedRow)) {
    if (colRef in joinedRow[alias]!) return joinedRow[alias]![colRef];
  }
  return undefined;
}

function compareValues(left: unknown, op: string, right: unknown): boolean {
  const norm = (v: unknown) => (v instanceof Date ? v.getTime() : v);
  const l = norm(left);
  const r = norm(right);
  switch (op) {
    case "=":
      return l === r;
    case "!=":
      return l !== r;
    case "<=":
      return (l as number | string) <= (r as number | string);
    case ">":
      return (l as number | string) > (r as number | string);
    case "<":
      return (l as number | string) < (r as number | string);
    case ">=":
      return (l as number | string) >= (r as number | string);
    case "is":
      return r === null ? left === null || left === undefined : left === right;
    case "is not":
      return r === null ? left !== null && left !== undefined : left !== right;
    case "in":
      return Array.isArray(right) && right.includes(left);
    default:
      return true;
  }
}

function createInMemoryKysely(tables: MemoryPgTables): Kysely<Database> {
  const compiler = new PostgresQueryCompiler();
  const adapter = new PostgresAdapter();

  const executor = {
    adapter,
    compileQuery: (node: unknown) => compiler.compileQuery(node as never),
    executeQuery: async (compiled: { sql: string; parameters: readonly unknown[] }) => {
      if (compiled.sql.includes("INSERT INTO space_campaign_period_cap")) {
        const [campaignId, periodMonth, capAccounts, claimedAccounts] = compiled.parameters;
        const exists = tables.space_campaign_period_cap.some(
          (r) => r.campaign_id === campaignId && r.period_month === periodMonth,
        );
        if (!exists) {
          tables.space_campaign_period_cap.push({
            id: randomUUID(),
            campaign_id: campaignId,
            period_month: periodMonth,
            cap_accounts: capAccounts,
            claimed_accounts: claimedAccounts ?? 0,
            updated_at: new Date(),
          });
        }
      }
      return { rows: [] };
    },
    transformQuery: (node: unknown) => node,
    withPlugin: () => executor,
    withPlugins: () => executor,
    withoutPlugins: () => executor,
  };

  function makeSelectBuilder(spec: string) {
    const base = parseTableSpec(spec);
    const joins: Array<{
      kind: "inner" | "left";
      spec: { table: keyof MemoryPgTables; alias: string };
      onPredicates: Array<
        | { kind: "ref"; left: string; op: string; right: string }
        | { kind: "val"; left: string; op: string; right: unknown }
      >;
    }> = [];
    const predicates: Array<(ctx: Record<string, Row>) => boolean> = [];
    let selectedCols: string[] | null = null;
    let limitN: number | null = null;
    const orderCols: Array<{ col: string; dir: "asc" | "desc" }> = [];

    const makeEb = () => {
      const eb = Object.assign(
        (col: string, op: string, val: unknown) => (ctx: Record<string, Row>) =>
          compareValues(getField(ctx, col), op, val),
        {
          or: (fns: Array<(ctx: Record<string, Row>) => boolean>) => (ctx: Record<string, Row>) =>
            fns.some((fn) => fn(ctx)),
          and: (fns: Array<(ctx: Record<string, Row>) => boolean>) => (ctx: Record<string, Row>) =>
            fns.every((fn) => fn(ctx)),
        },
      );
      return eb;
    };

    const projectRow = (ctx: Record<string, Row>): Row => {
      if (!selectedCols) {
        return { ...ctx[base.alias] };
      }
      const out: Row = {};
      for (const sel of selectedCols) {
        const asMatch = sel.match(/^(.+)\s+as\s+([A-Za-z0-9_]+)$/iu);
        const colRef = asMatch ? asMatch[1]!.trim() : sel.trim();
        const outKey = asMatch ? asMatch[2]!.trim() : (colRef.includes(".") ? colRef.split(".")[1]! : colRef);
        out[outKey] = getField(ctx, colRef);
      }
      return out;
    };

    const evaluate = (): Row[] => {
      let contexts: Array<Record<string, Row>> = tables[base.table].map((r) => ({ [base.alias]: r }));
      for (const j of joins) {
        const next: Array<Record<string, Row>> = [];
        for (const ctx of contexts) {
          const matches = tables[j.spec.table].filter((candidate) => {
            const candidateCtx = { ...ctx, [j.spec.alias]: candidate };
            return j.onPredicates.every((p) =>
              p.kind === "ref"
                ? compareValues(getField(candidateCtx, p.left), p.op, getField(candidateCtx, p.right))
                : compareValues(getField(candidateCtx, p.left), p.op, p.right),
            );
          });
          if (matches.length > 0) {
            for (const m of matches) next.push({ ...ctx, [j.spec.alias]: m });
          } else if (j.kind === "left") {
            next.push({ ...ctx, [j.spec.alias]: {} });
          }
        }
        contexts = next;
      }
      const filtered = contexts.filter((ctx) => predicates.every((p) => p(ctx)));
      if (orderCols.length > 0) {
        filtered.sort((a, b) => {
          for (const o of orderCols) {
            const av = getField(a, o.col);
            const bv = getField(b, o.col);
            const an = av instanceof Date ? av.getTime() : String(av ?? "");
            const bn = bv instanceof Date ? bv.getTime() : String(bv ?? "");
            if (an !== bn) {
              const cmp = an < bn ? -1 : 1;
              return o.dir === "desc" ? -cmp : cmp;
            }
          }
          return 0;
        });
      }
      const sliced = limitN !== null ? filtered.slice(0, limitN) : filtered;
      return sliced.map(projectRow);
    };

    const builder = {
      innerJoin(targetSpec: string, cbOrLeft: string | ((j: unknown) => unknown), right?: string) {
        const specObj = parseTableSpec(targetSpec);
        const onPredicates: (typeof joins)[number]["onPredicates"] = [];
        const joinApi = {
          onRef: (left: string, op: string, r: string) => {
            onPredicates.push({ kind: "ref", left, op, right: r });
            return joinApi;
          },
          on: (left: string, op: string, r: unknown) => {
            onPredicates.push({ kind: "val", left, op, right: r });
            return joinApi;
          },
        };
        if (typeof cbOrLeft === "function") {
          cbOrLeft(joinApi);
        } else {
          onPredicates.push({ kind: "ref", left: cbOrLeft, op: "=", right: right! });
        }
        joins.push({ kind: "inner", spec: specObj, onPredicates });
        return builder;
      },
      leftJoin(targetSpec: string, cbOrLeft: string | ((j: unknown) => unknown), right?: string) {
        const specObj = parseTableSpec(targetSpec);
        const onPredicates: (typeof joins)[number]["onPredicates"] = [];
        const joinApi = {
          onRef: (left: string, op: string, r: string) => {
            onPredicates.push({ kind: "ref", left, op, right: r });
            return joinApi;
          },
          on: (left: string, op: string, r: unknown) => {
            onPredicates.push({ kind: "val", left, op, right: r });
            return joinApi;
          },
        };
        if (typeof cbOrLeft === "function") {
          cbOrLeft(joinApi);
        } else {
          onPredicates.push({ kind: "ref", left: cbOrLeft, op: "=", right: right! });
        }
        joins.push({ kind: "left", spec: specObj, onPredicates });
        return builder;
      },
      select(cols: string | string[]) {
        selectedCols = Array.isArray(cols) ? cols : [cols];
        return builder;
      },
      selectAll() {
        selectedCols = null;
        return builder;
      },
      where(colOrFn: unknown, op?: string, val?: unknown) {
        if (typeof colOrFn === "function") {
          predicates.push((colOrFn as (eb: unknown) => (ctx: Record<string, Row>) => boolean)(makeEb()));
        } else {
          predicates.push((ctx) => compareValues(getField(ctx, String(colOrFn)), op!, val));
        }
        return builder;
      },
      orderBy(col: string, dir: "asc" | "desc" = "asc") {
        orderCols.push({ col, dir });
        return builder;
      },
      limit(n: number) {
        limitN = n;
        return builder;
      },
      forUpdate() {
        return builder;
      },
      async execute() {
        return evaluate();
      },
      async executeTakeFirst() {
        return evaluate()[0];
      },
      async executeTakeFirstOrThrow() {
        const rows = evaluate();
        if (!rows[0]) throw new Error(`no rows for ${spec}`);
        return rows[0];
      },
    };
    return builder;
  }

  function makeInsertBuilder(table: keyof MemoryPgTables) {
    let pending: Row[] = [];
    let returningCols: string[] | null = null;
    let ignoreConflict = false;
    const builder = {
      values(v: Row | Row[]) {
        pending = (Array.isArray(v) ? v : [v]).map((item) => ({
          id: item.id ?? randomUUID(),
          created_at: item.created_at ?? new Date(),
          updated_at: item.updated_at ?? new Date(),
          ...(table === "principal_quota_period"
            ? { used_value: 0n, reserved_value: 0n, legacy_imported_tokens: 0n, quality: "COMPLETE" }
            : {}),
          ...item,
        }));
        return builder;
      },
      onConflict(
        cb: (oc: {
          doNothing: () => unknown;
          column: () => { doNothing: () => unknown };
          columns: () => { doNothing: () => unknown };
        }) => unknown,
      ) {
        ignoreConflict = true;
        cb({
          doNothing: () => undefined,
          column: () => ({ doNothing: () => undefined }),
          columns: () => ({ doNothing: () => undefined }),
        });
        return builder;
      },
      returning(cols: string | string[]) {
        returningCols = Array.isArray(cols) ? cols : [cols];
        return builder;
      },
      async execute() {
        for (const row of pending) {
          if (ignoreConflict && table === "principal_access_config_state") {
            const exists = tables[table].some(
              (r) => r.enterprise_id === row.enterprise_id && r.principal_id === row.principal_id,
            );
            if (exists) continue;
          }
          if (ignoreConflict && table === "principal_quota_period") {
            const exists = tables[table].some(
              (r) =>
                r.enterprise_id === row.enterprise_id &&
                r.principal_id === row.principal_id &&
                r.provider === row.provider &&
                r.period_key === row.period_key,
            );
            if (exists) continue;
          }
          tables[table].push(row);
        }
        if (!returningCols) return [];
        return pending.map((r) => {
          const out: Row = {};
          for (const c of returningCols!) out[c] = r[c];
          return out;
        });
      },
      async executeTakeFirst() {
        const res = await builder.execute();
        return res[0];
      },
      async executeTakeFirstOrThrow() {
        const res = await builder.execute();
        if (!res[0]) throw new Error(`insert failed for ${table}`);
        return res[0];
      },
    };
    return builder;
  }

  function makeUpdateBuilder(table: keyof MemoryPgTables) {
    let patch: Row = {};
    let returnAll = false;
    const filters: Array<{ col: string; op: string; val: unknown }> = [];
    const builder = {
      set(v: Row) {
        patch = v;
        return builder;
      },
      where(col: string, op: string, val: unknown) {
        filters.push({ col, op, val });
        return builder;
      },
      returningAll() {
        returnAll = true;
        return builder;
      },
      async execute() {
        const updated: Row[] = [];
        for (const row of tables[table]) {
          if (filters.every((f) => compareValues(row[f.col], f.op, f.val))) {
            Object.assign(row, patch);
            if (returnAll) updated.push({ ...row });
          }
        }
        return updated;
      },
      async executeTakeFirstOrThrow() {
        const res = await builder.execute();
        if (!res[0]) throw new Error(`update failed for ${table}`);
        return res[0];
      },
    };
    return builder;
  }

  function makeDeleteBuilder(table: keyof MemoryPgTables) {
    const filters: Array<{ col: string; op: string; val: unknown }> = [];
    const builder = {
      where(col: string, op: string, val: unknown) {
        filters.push({ col, op, val });
        return builder;
      },
      async execute() {
        const before = tables[table].length;
        tables[table] = tables[table].filter(
          (row) => !filters.every((f) => compareValues(row[f.col], f.op, f.val)),
        );
        return [{ numDeletedRows: BigInt(before - tables[table].length) }];
      },
      async executeTakeFirst() {
        const res = await builder.execute();
        return res[0];
      },
    };
    return builder;
  }

  const dbObj = {
    selectFrom: (spec: string) => makeSelectBuilder(spec),
    insertInto: (table: keyof MemoryPgTables) => makeInsertBuilder(table),
    updateTable: (table: keyof MemoryPgTables) => makeUpdateBuilder(table),
    deleteFrom: (table: keyof MemoryPgTables) => makeDeleteBuilder(table),
    getExecutor: () => executor,
    transaction: () => ({
      setIsolationLevel: () => ({
        execute: async (fn: (trx: Transaction<Database>) => unknown) =>
          fn(dbObj as unknown as Transaction<Database>),
      }),
      execute: async (fn: (trx: Transaction<Database>) => unknown) =>
        fn(dbObj as unknown as Transaction<Database>),
    }),
  };

  return dbObj as unknown as Kysely<Database>;
}

function seedCatalogFixtures(tables: MemoryPgTables, now: Date) {
  const dsProvId = randomUUID();
  const zpProvId = randomUUID();
  const oaiProvId = randomUUID();
  const dsResId = randomUUID();
  const zpResId = randomUUID();
  const oaiResId = randomUUID();
  const dsModelId = randomUUID();
  const zpModel1Id = randomUUID();
  const zpModel2Id = randomUUID();
  const oaiModelId = randomUUID();

  tables.admin_user.push({
    id: ADMIN_ID,
    enterprise_id: ENT_ID,
    username: "admin",
    status: "ACTIVE",
    archived_at: null,
    created_at: now,
  });

  tables.provider.push(
    { id: dsProvId, enterprise_id: ENT_ID, code: "DeepSeek", name: "DeepSeek", status: "ACTIVE" },
    { id: zpProvId, enterprise_id: ENT_ID, code: "GLM", name: "智谱 GLM", status: "ACTIVE" },
    { id: oaiProvId, enterprise_id: ENT_ID, code: "openai", name: "OpenAI", status: "ACTIVE" },
  );

  tables.provider_resource.push(
    { id: dsResId, enterprise_id: ENT_ID, provider_id: dsProvId, name: "ds-res", mode: "API", status: "ACTIVE" },
    { id: zpResId, enterprise_id: ENT_ID, provider_id: zpProvId, name: "zp-res", mode: "CODING_PLAN", status: "ACTIVE" },
    { id: oaiResId, enterprise_id: ENT_ID, provider_id: oaiProvId, name: "oai-res", mode: "API", status: "ACTIVE" },
  );

  tables.unified_model.push(
    { id: dsModelId, enterprise_id: ENT_ID, alias: "qianliu-deepseek", display_name: "DeepSeek", status: "ACTIVE", archived_at: null },
    { id: zpModel1Id, enterprise_id: ENT_ID, alias: "ql-glm-5.2", display_name: "GLM 5.2", status: "ACTIVE", archived_at: null },
    { id: zpModel2Id, enterprise_id: ENT_ID, alias: "qianliu-zhipu", display_name: "智谱 GLM", status: "ACTIVE", archived_at: null },
    { id: oaiModelId, enterprise_id: ENT_ID, alias: "gpt-5", display_name: "GPT-5", status: "ACTIVE", archived_at: null },
  );

  tables.model_route.push(
    { id: randomUUID(), enterprise_id: ENT_ID, unified_model_id: dsModelId, provider_resource_id: dsResId, upstream_model: "deepseek-chat", enabled: true, archived_at: null },
    { id: randomUUID(), enterprise_id: ENT_ID, unified_model_id: zpModel1Id, provider_resource_id: zpResId, upstream_model: "glm-5.2", enabled: true, archived_at: null },
    { id: randomUUID(), enterprise_id: ENT_ID, unified_model_id: zpModel2Id, provider_resource_id: zpResId, upstream_model: "glm-5.2", enabled: true, archived_at: null },
    { id: randomUUID(), enterprise_id: ENT_ID, unified_model_id: oaiModelId, provider_resource_id: oaiResId, upstream_model: "gpt-5", enabled: true, archived_at: null },
  );

  tables.billing_rule.push(
    {
      id: randomUUID(),
      enterprise_id: ENT_ID,
      provider_resource_id: dsResId,
      upstream_model: "deepseek-chat",
      rule_type: "API_PRICE",
      rule_version: "v1",
      effective_from: new Date("2026-01-01T00:00:00Z"),
      effective_to: null,
      timezone: null,
      days_of_week: null,
      start_time: null,
      end_time: null,
      time_windows: null,
      multiplier: null,
      cache_hit_price: "0.0000002",
      cache_miss_price: "0.000002",
      output_price: "0.000008",
      currency: "CNY",
      priority: 100,
      pricing_mode: "ABSOLUTE",
      enabled: true,
      archived_at: null,
    },
    {
      id: randomUUID(),
      enterprise_id: ENT_ID,
      provider_resource_id: zpResId,
      upstream_model: "glm-5.2",
      rule_type: "MODEL_TIER",
      rule_version: "v1",
      effective_from: new Date("2026-01-01T00:00:00Z"),
      effective_to: null,
      timezone: null,
      days_of_week: null,
      start_time: null,
      end_time: null,
      time_windows: null,
      multiplier: "3",
      cache_hit_price: null,
      cache_miss_price: null,
      output_price: null,
      currency: "CNY",
      priority: 100,
      pricing_mode: "MULTIPLIER",
      enabled: true,
      archived_at: null,
    },
    {
      id: randomUUID(),
      enterprise_id: ENT_ID,
      provider_resource_id: oaiResId,
      upstream_model: "gpt-5",
      rule_type: "API_PRICE",
      rule_version: "v1",
      effective_from: new Date("2026-01-01T00:00:00Z"),
      effective_to: null,
      timezone: null,
      days_of_week: null,
      start_time: null,
      end_time: null,
      time_windows: null,
      multiplier: null,
      cache_hit_price: "0.000001",
      cache_miss_price: "0.000005",
      output_price: "0.000015",
      currency: "CNY",
      priority: 100,
      pricing_mode: "ABSOLUTE",
      enabled: true,
      archived_at: null,
    },
  );

  return { dsProvId, zpProvId, oaiProvId, dsResId, zpResId, oaiResId, dsModelId, zpModel1Id, zpModel2Id, oaiModelId };
}

describe("R3 统一权益与用量权威账源 (PostgresSpaceStore + control-api internal/admin)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    delete process.env.SPACE_UNIFIED_PRINCIPAL_MODE;
    while (closers.length > 0) await closers.pop()!();
  });

  async function bootUnifiedControlApp(now: Date, unifiedPrincipalMode?: boolean) {
    const tables = createEmptyTables();
    const ids = seedCatalogFixtures(tables, now);
    const db = createInMemoryKysely(tables);
    const store = new PostgresSpaceStore(
      db,
      unifiedPrincipalMode !== undefined ? { unifiedPrincipalMode } : undefined,
    );
    const cfg = readSpaceConfig({
      SPACE_CONSUMPTION_ENABLED: "true",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "100",
      SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
      SPACE_PUBLIC_ORIGIN: ISSUER,
      SPACE_INTERNAL_SHARED_SECRET: INTERNAL_SECRET,
      PERSONAL_DAILY_COST_CAP_CNY_MICRO: "500000000",
      PERSONAL_MONTHLY_COST_CAP_CNY_MICRO: "5000000000",
      PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO: "200000000",
      PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP: "100",
      PERSONAL_MAX_CONCURRENCY: "10",
      PERSONAL_RPM_LIMIT: "60",
    });

    const app = buildSpaceControlApiApp({
      store,
      config: cfg,
      nowFn: () => now,
      resolveAdminContext: () => ({
        roleCode: "SUPER_ADMIN",
        adminUserId: ADMIN_ID,
        enterpriseId: ENT_ID,
        username: "admin",
        displayName: "管理员",
        mustChangePassword: false,
      }),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const addr = app.server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    return { url, tables, store, ids };
  }

  it("统一模式全链路：初始化/领取 → 后台接入配置调额/开关模型/动态品牌 → 调用扣减 → 耗尽拒绝三端对账", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    const { url, tables, ids } = await bootUnifiedControlApp(now);
    const principalId = randomUUID();
    const accountId = "acc_unified_r3_1";

    tables.principal.push({
      id: principalId,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "u1***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      issuer: ISSUER,
      account_id: accountId,
      display_label: "u1***@qianliu.com",
      account_status: "active",
      default_access_init_status: "APPLIED",
      default_access_init_error: null,
      default_access_initialized_at: now,
      created_at: now,
      updated_at: now,
    });
    tables.principal_key.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      key_prefix: "ql-space-sys",
      key_digest: "digest",
      allowed_model_ids: [ids.dsModelId, ids.zpModel1Id, ids.zpModel2Id],
      status: "ACTIVE",
      created_at: now,
    });

    // Step 1: 模拟首次初始化（或 R6 补偿）写入原生 principal_grant（不写割裂的 space_entitlement_period）
    const dsGrantId = randomUUID();
    const zpGrantId = randomUUID();
    tables.principal_grant.push(
      {
        id: dsGrantId,
        enterprise_id: ENT_ID,
        principal_id: principalId,
        provider: "DeepSeek",
        model_alias: "*",
        pool_model_alias: "*",
        quota_unit: "TOKEN",
        quota_value: 100_000_000n,
        quota_basis: "RAW_TOKEN",
        allow_overage: false,
        valid_from: new Date("2026-12-01T00:00:00+08:00"),
        valid_until: null,
        status: "ACTIVE",
        version: 1,
        created_at: now,
        updated_at: now,
      },
      {
        id: zpGrantId,
        enterprise_id: ENT_ID,
        principal_id: principalId,
        provider: "GLM",
        model_alias: "*",
        pool_model_alias: "*",
        quota_unit: "TOKEN",
        quota_value: 100_000_000n,
        quota_basis: "RAW_TOKEN",
        allow_overage: false,
        valid_from: new Date("2026-12-01T00:00:00+08:00"),
        valid_until: null,
        status: "ACTIVE",
        version: 1,
        created_at: now,
        updated_at: now,
      },
    );

    // 领取接口不写入 space_entitlement_period，且幂等返回统一账源快照
    const claimRes = await fetch(`${url}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: accountId,
        idempotency_key: "r3-claim-key-00001",
      }),
    });
    expect(claimRes.status, await claimRes.clone().text()).toBe(201);
    expect(tables.space_entitlement_period).toHaveLength(0);
    const claimBody = (await claimRes.json()) as {
      replayed: boolean;
      brands: Array<{ brand_id: string; granted_tokens: string; available_tokens: string; allowed_models: string[] }>;
    };
    expect(claimBody.replayed).toBe(false);
    expect(claimBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "100000000",
      available_tokens: "100000000",
      allowed_models: ["qianliu-deepseek"],
    });
    expect(claimBody.brands.find((b) => b.brand_id === "zhipu")).toMatchObject({
      granted_tokens: "100000000",
      available_tokens: "100000000",
      allowed_models: ["qianliu-zhipu", "ql-glm-5.2"],
    });

    // 同 idempotency_key 重放返回 200 replayed: true
    const replayRes = await fetch(`${url}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: accountId,
        idempotency_key: "r3-claim-key-00001",
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { replayed: boolean };
    expect(replayBody.replayed).toBe(true);

    // Step 2: 管理员在「接入配置」调额（DeepSeek 调为 500）、禁用 GLM 下 ql-glm-5.2、新增开放 openai 品牌
    tables.principal_grant[0]!.quota_value = 500n;
    tables.principal_grant[0]!.updated_at = new Date(now.getTime() + 1000);
    tables.principal_provider_disabled_model.push({
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "GLM",
      unified_model_id: ids.zpModel1Id,
      disabled_at: now,
    });
    const oaiGrantId = randomUUID();
    tables.principal_grant.push({
      id: oaiGrantId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "openai",
      model_alias: "*",
      pool_model_alias: "*",
      quota_unit: "TOKEN",
      quota_value: 2000n,
      quota_basis: "RAW_TOKEN",
      allow_overage: false,
      valid_from: new Date("2026-12-01T00:00:00+08:00"),
      valid_until: null,
      status: "ACTIVE",
      version: 1,
      created_at: now,
      updated_at: now,
    });

    // 验证 /internal/space/entitlements 与后台 /principals/:id/space-entitlements 立即反映最新值
    const entRes = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accountId}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(entRes.status).toBe(200);
    const entBody = (await entRes.json()) as {
      brands: Array<{ brand_id: string; granted_tokens: string; available_tokens: string; allowed_models: string[] }>;
    };
    expect(entBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "500",
      available_tokens: "500",
      allowed_models: ["qianliu-deepseek"],
    });
    expect(entBody.brands.find((b) => b.brand_id === "zhipu")).toMatchObject({
      allowed_models: ["qianliu-zhipu"],
    });
    expect(entBody.brands.find((b) => b.brand_id === "openai")).toMatchObject({
      granted_tokens: "2000",
      available_tokens: "2000",
      allowed_models: ["gpt-5"],
    });

    // 用新 idempotency_key 再次调用 monthly-claim 也不会覆盖管理员调额，直接返回最新快照
    const claimAgainRes = await fetch(`${url}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: accountId,
        idempotency_key: "r3-claim-key-00002",
      }),
    });
    expect(claimAgainRes.status).toBe(200);
    const claimAgainBody = (await claimAgainRes.json()) as typeof claimBody;
    expect(claimAgainBody.brands.find((b) => b.brand_id === "deepseek")?.granted_tokens).toBe("500");

    // Step 3: 模拟一次真实调用扣减（120 input + 80 output = 200 RAW_TOKEN）+ 一笔在途预占（50）+ 一笔上游前拒绝释放（0）
    const dsPeriodId = randomUUID();
    tables.principal_quota_period.push({
      id: dsPeriodId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "DeepSeek",
      period_key: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      limit_value: 500n,
      allow_overage: false,
      used_value: 200n,
      reserved_value: 50n,
      quality: "COMPLETE",
      created_at: now,
      updated_at: new Date(now.getTime() + 5000),
    });

    const req1Id = randomUUID();
    const att1Id = randomUUID();
    tables.ai_request.push({
      id: req1Id,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      unified_model: "qianliu-deepseek",
      status: "SUCCEEDED",
      started_at: new Date(now.getTime() + 2000),
      finished_at: new Date(now.getTime() + 3000),
    });
    tables.upstream_attempt.push({
      id: att1Id,
      ai_request_id: req1Id,
      enterprise_id: ENT_ID,
      attempt_no: 1,
      provider_resource_id: ids.dsResId,
      upstream_model: "deepseek-chat",
      started_at: new Date(now.getTime() + 2000),
      finished_at: new Date(now.getTime() + 3000),
      error_classification: null,
    });
    tables.ledger_line.push({
      id: randomUUID(),
      ai_request_id: req1Id,
      enterprise_id: ENT_ID,
      upstream_attempt_id: att1Id,
      provider_resource_id: ids.dsResId,
      principal_id: principalId,
      resource_mode: "API",
      raw_input_tokens: 120n,
      raw_output_tokens: 80n,
      usage_quality: "PROVIDER_REPORTED",
      settled_at: new Date(now.getTime() + 3000),
    });
    tables.principal_quota_usage.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      request_id: req1Id,
      attempt_no: 1,
      upstream_attempt_id: att1Id,
      period_id: dsPeriodId,
      grant_id: dsGrantId,
      quota_basis: "RAW_TOKEN",
      estimate: 300n,
      actual: 200n,
      status: "SETTLED",
      created_at: new Date(now.getTime() + 2000),
      settled_at: new Date(now.getTime() + 3000),
    });

    const req2Id = randomUUID();
    tables.ai_request.push({
      id: req2Id,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      unified_model: "qianliu-deepseek",
      status: "FAILED",
      error_classification: "PRE_DISPATCH_REJECTED",
      started_at: new Date(now.getTime() + 4000),
    });
    tables.principal_quota_usage.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      request_id: req2Id,
      attempt_no: 1,
      upstream_attempt_id: null,
      period_id: dsPeriodId,
      grant_id: dsGrantId,
      quota_basis: "RAW_TOKEN",
      estimate: 100n,
      actual: 0n,
      status: "RELEASED",
      created_at: new Date(now.getTime() + 4000),
      settled_at: new Date(now.getTime() + 4100),
    });

    // 验证 /internal/space/usage 与后台 /principals/:id/space-entitlements 三端对账一致
    const usageRes = await fetch(
      `${url}/internal/space/usage?issuer=${encodeURIComponent(ISSUER)}&account_id=${accountId}&brand_id=deepseek`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(usageRes.status, await usageRes.clone().text()).toBe(200);
    const usageBody = (await usageRes.json()) as {
      brands: Array<{
        brand_id: string;
        granted_tokens: string;
        confirmed_actual_tokens: string;
        actual_deducted_tokens: string;
        active_reserved_tokens: string;
        available_tokens: string;
        status: string;
      }>;
      items: Array<{
        request_id: string;
        brand_id: string;
        usage_evidence_status: string;
        reservation_disposition: string;
        input_tokens: string | null;
        output_tokens: string | null;
        reserved_tokens: string;
        deducted_tokens: string;
      }>;
      pagination: { total: number };
    };
    expect(usageBody.pagination.total).toBe(2);
    expect(usageBody.items[0]).toMatchObject({
      request_id: req2Id,
      brand_id: "deepseek",
      usage_evidence_status: "proven_not_dispatched",
      reservation_disposition: "released_unreached",
      deducted_tokens: "0",
    });
    expect(usageBody.items[1]).toMatchObject({
      request_id: req1Id,
      brand_id: "deepseek",
      usage_evidence_status: "confirmed_actual",
      reservation_disposition: "settled_actual",
      input_tokens: "120",
      output_tokens: "80",
      reserved_tokens: "300",
      deducted_tokens: "200",
    });
    expect(usageBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "500",
      confirmed_actual_tokens: "200",
      actual_deducted_tokens: "200",
      active_reserved_tokens: "50",
      available_tokens: "250",
      status: "active",
    });

    const adminRes = await fetch(`${url}/principals/${principalId}/space-entitlements`);
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as {
      periods: typeof usageBody.brands;
    };
    expect(adminBody.periods.find((p) => p.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "500",
      confirmed_actual_tokens: "200",
      actual_deducted_tokens: "200",
      active_reserved_tokens: "50",
      available_tokens: "250",
      status: "active",
    });

    // Step 4: 耗尽至 0 后状态为 exhausted
    tables.principal_quota_period[0]!.used_value = 500n;
    tables.principal_quota_period[0]!.reserved_value = 0n;
    const exhaustedRes = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accountId}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(exhaustedRes.status).toBe(200);
    const exhaustedBody = (await exhaustedRes.json()) as typeof usageBody;
    expect(exhaustedBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "500",
      actual_deducted_tokens: "500",
      available_tokens: "0",
      status: "exhausted",
    });
  });

  it("同月存在历史 space_entitlement_period 与 space_usage_attempt 时保留历史基线、合并明细且不重复计数", async () => {
    const now = new Date("2026-12-12T10:00:00+08:00");
    const { url, tables, ids } = await bootUnifiedControlApp(now);
    const principalId = randomUUID();
    const accountId = "acc_hist_compat";

    tables.principal.push({
      id: principalId,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "hist***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      issuer: ISSUER,
      account_id: accountId,
      display_label: "hist***@qianliu.com",
      account_status: "active",
      default_access_init_status: "APPLIED",
      default_access_init_error: null,
      default_access_initialized_at: now,
      created_at: now,
      updated_at: now,
    });

    // 历史旧账期 + 已桥接的旧调用
    const legacyPeriodId = randomUUID();
    const legacyReqId = randomUUID();
    const legacyUaId = randomUUID();
    tables.space_entitlement_period.push({
      id: legacyPeriodId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      issuer: ISSUER,
      account_id: accountId,
      campaign_id: "space_monthly_free_v1",
      brand_id: "deepseek",
      period_month: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      policy_version: "2026-12-v1",
      granted_tokens: 1000n,
      confirmed_actual_tokens: 150n,
      actual_deducted_tokens: 150n,
      estimated_writeoff_deducted_tokens: 0n,
      adjustments_tokens: 0n,
      active_reserved_tokens: 0n,
      period_quality: "COMPLETE",
      claimed_at: now,
      snapshot_watermark_at: now,
    });
    tables.space_usage_attempt.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      period_id: legacyPeriodId,
      period_month: "2026-12",
      brand_id: "deepseek",
      model_alias: "qianliu-deepseek",
      request_id: legacyReqId,
      attempt_no: 1,
      upstream_attempt_id: legacyUaId,
      reserved_tokens: 200n,
      actual_input_tokens: 100n,
      actual_output_tokens: 50n,
      actual_raw_tokens: 150n,
      estimated_writeoff_tokens: 0n,
      usage_evidence_status: "confirmed_actual",
      reservation_disposition: "settled_actual",
      created_at: new Date(now.getTime() - 10_000),
      settled_at: new Date(now.getTime() - 9_000),
    });
    // 模拟桥接写入 core tables 的旧调用记录（不应被 listUsageHistoryPg 重复输出）
    tables.ai_request.push({
      id: legacyReqId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      unified_model: "qianliu-deepseek",
      status: "SUCCEEDED",
      started_at: new Date(now.getTime() - 10_000),
    });
    tables.upstream_attempt.push({
      id: legacyUaId,
      ai_request_id: legacyReqId,
      enterprise_id: ENT_ID,
      attempt_no: 1,
      provider_resource_id: ids.dsResId,
      upstream_model: "deepseek-chat",
      started_at: new Date(now.getTime() - 10_000),
      finished_at: new Date(now.getTime() - 9_000),
    });

    // 新统一账源同月新增授额与扣减
    const grantId = randomUUID();
    const periodId = randomUUID();
    tables.principal_grant.push({
      id: grantId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "DeepSeek",
      model_alias: "*",
      pool_model_alias: "*",
      quota_unit: "TOKEN",
      quota_value: 1000n,
      quota_basis: "RAW_TOKEN",
      allow_overage: false,
      valid_from: new Date("2026-12-01T00:00:00+08:00"),
      valid_until: null,
      status: "ACTIVE",
      version: 1,
      created_at: now,
      updated_at: now,
    });
    tables.principal_quota_period.push({
      id: periodId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "DeepSeek",
      period_key: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      limit_value: 1000n,
      allow_overage: false,
      used_value: 200n,
      reserved_value: 0n,
      quality: "COMPLETE",
      created_at: now,
      updated_at: now,
    });
    const newReqId = randomUUID();
    const newUaId = randomUUID();
    tables.ai_request.push({
      id: newReqId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      unified_model: "qianliu-deepseek",
      status: "SUCCEEDED",
      started_at: now,
    });
    tables.upstream_attempt.push({
      id: newUaId,
      ai_request_id: newReqId,
      enterprise_id: ENT_ID,
      attempt_no: 1,
      provider_resource_id: ids.dsResId,
      upstream_model: "deepseek-chat",
      started_at: now,
      finished_at: now,
    });
    tables.ledger_line.push({
      id: randomUUID(),
      ai_request_id: newReqId,
      enterprise_id: ENT_ID,
      upstream_attempt_id: newUaId,
      provider_resource_id: ids.dsResId,
      principal_id: principalId,
      resource_mode: "API",
      raw_input_tokens: 120n,
      raw_output_tokens: 80n,
      usage_quality: "PROVIDER_REPORTED",
      settled_at: now,
    });
    tables.principal_quota_usage.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      request_id: newReqId,
      attempt_no: 1,
      upstream_attempt_id: newUaId,
      period_id: periodId,
      grant_id: grantId,
      quota_basis: "RAW_TOKEN",
      estimate: 250n,
      actual: 200n,
      status: "SETTLED",
      created_at: now,
      settled_at: now,
    });

    const usageRes = await fetch(
      `${url}/internal/space/usage?issuer=${encodeURIComponent(ISSUER)}&account_id=${accountId}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(usageRes.status, await usageRes.clone().text()).toBe(200);
    const body = (await usageRes.json()) as {
      brands: Array<{
        brand_id: string;
        granted_tokens: string;
        confirmed_actual_tokens: string;
        actual_deducted_tokens: string;
        available_tokens: string;
      }>;
      items: Array<{ request_id: string; deducted_tokens: string }>;
      pagination: { total: number };
    };
    expect(body.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "1000",
      confirmed_actual_tokens: "350",
      actual_deducted_tokens: "350",
      available_tokens: "650",
    });
    expect(body.pagination.total).toBe(2);
    expect(body.items.map((i) => i.request_id)).toEqual([newReqId, legacyReqId]);
  });

  it("显式设置 SPACE_UNIFIED_PRINCIPAL_MODE='false' 时保持旧账期兼容路径", async () => {
    const now = new Date("2026-12-12T10:00:00+08:00");
    process.env.SPACE_UNIFIED_PRINCIPAL_MODE = "false";
    const { url, tables } = await bootUnifiedControlApp(now);
    const principalId = randomUUID();
    const accountId = "acc_legacy_mode";

    tables.principal.push({
      id: principalId,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "legacy***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      issuer: ISSUER,
      account_id: accountId,
      display_label: "legacy***@qianliu.com",
      account_status: "active",
      default_access_init_status: "PENDING",
      default_access_init_error: null,
      default_access_initialized_at: null,
      created_at: now,
      updated_at: now,
    });

    const claimRes = await fetch(`${url}/internal/space/entitlements/monthly-claim`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-space-internal-auth": INTERNAL_SECRET },
      body: JSON.stringify({
        issuer: ISSUER,
        account_id: accountId,
        idempotency_key: "legacy-claim-key-0001",
      }),
    });
    expect(claimRes.status, await claimRes.clone().text()).toBe(201);
    expect(tables.space_entitlement_period).toHaveLength(2);
  });

  it("统一模式触发 R6 补偿：未就绪时拒绝且不锁死幂等键，恢复后同键补偿成功；动态品牌查询准确", async () => {
    const now = new Date("2026-12-12T10:00:00+08:00");
    const tables = createEmptyTables();
    const ids = seedCatalogFixtures(tables, now);
    const db = createInMemoryKysely(tables);
    const store = new PostgresSpaceStore(db, { unifiedPrincipalMode: true });
    const principalId = randomUUID();
    const accountId = "acc_comp_retry";

    tables.principal.push({
      id: principalId,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "comp***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: principalId,
      issuer: ISSUER,
      account_id: accountId,
      display_label: "comp***@qianliu.com",
      account_status: "active",
      default_access_init_status: "PENDING",
      default_access_init_error: null,
      default_access_initialized_at: null,
      created_at: now,
      updated_at: now,
    });

    const openConfig = {
      spaceConsumptionEnabled: true,
      spaceEntitlementOpen: true,
      grayscaleMode: "all" as const,
      capAccounts: 100,
      policyVersion: "2026-12-v1",
    };

    // 1. 首次补偿未就绪 -> 503 且未写入 space_entitlement_claim_idempotency / space_entitlement_period
    await expect(
      store.claimMonthlyEntitlements({
        enterpriseId: ENT_ID,
        issuer: ISSUER,
        accountId,
        idempotencyKey: "comp-retry-idem-0001",
        openConfig,
        poolBudgetReady: true,
        compensateAccess: async () => ({
          status: "PENDING",
          applied: false,
          reason: "no_ready_models",
          error: "no_ready_models",
        }),
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503 });
    expect(tables.space_entitlement_claim_idempotency).toHaveLength(0);
    expect(tables.space_entitlement_period).toHaveLength(0);

    // 2. 恢复就绪后同 idempotencyKey 重试 -> 201 且返回统一账源 100M RAW_TOKEN，仍不写 space_entitlement_period
    const ok = await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId,
      idempotencyKey: "comp-retry-idem-0001",
      openConfig,
      poolBudgetReady: true,
      compensateAccess: async () => {
        tables.principal_grant.push({
          id: randomUUID(),
          enterprise_id: ENT_ID,
          principal_id: principalId,
          provider: "DeepSeek",
          model_alias: "*",
          pool_model_alias: "*",
          quota_unit: "TOKEN",
          quota_value: 100_000_000n,
          quota_basis: "RAW_TOKEN",
          allow_overage: false,
          valid_from: new Date("2026-12-01T00:00:00+08:00"),
          valid_until: null,
          status: "ACTIVE",
          version: 1,
          created_at: now,
          updated_at: now,
        });
        return { status: "APPLIED", applied: true, error: null };
      },
      now,
    });
    expect(ok.httpStatus).toBe(201);
    expect(tables.space_entitlement_period).toHaveLength(0);
    expect(ok.body.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "100000000",
      available_tokens: "100000000",
      status: "active",
    });

    // 3. 动态开放 openai 品牌并产生调用 -> getPersonalUsage 支持动态 brand_id 过滤
    const oaiGrantId = randomUUID();
    const oaiPeriodId = randomUUID();
    const oaiReqId = randomUUID();
    tables.principal_grant.push({
      id: oaiGrantId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "openai",
      model_alias: "*",
      pool_model_alias: "*",
      quota_unit: "TOKEN",
      quota_value: 1000n,
      quota_basis: "RAW_TOKEN",
      allow_overage: false,
      valid_from: new Date("2026-12-01T00:00:00+08:00"),
      valid_until: null,
      status: "ACTIVE",
      version: 1,
      created_at: now,
      updated_at: now,
    });
    tables.principal_quota_period.push({
      id: oaiPeriodId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      provider: "openai",
      period_key: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      limit_value: 1000n,
      allow_overage: false,
      used_value: 120n,
      reserved_value: 0n,
      quality: "COMPLETE",
      created_at: now,
      updated_at: now,
    });
    tables.ai_request.push({
      id: oaiReqId,
      enterprise_id: ENT_ID,
      principal_id: principalId,
      unified_model: "gpt-5",
      status: "SUCCEEDED",
      started_at: now,
    });
    const oaiUaId = randomUUID();
    tables.upstream_attempt.push({
      id: oaiUaId,
      ai_request_id: oaiReqId,
      enterprise_id: ENT_ID,
      attempt_no: 1,
      provider_resource_id: ids.oaiResId,
      upstream_model: "gpt-5",
      started_at: now,
      finished_at: now,
    });
    tables.ledger_line.push({
      id: randomUUID(),
      ai_request_id: oaiReqId,
      enterprise_id: ENT_ID,
      upstream_attempt_id: oaiUaId,
      provider_resource_id: ids.oaiResId,
      principal_id: principalId,
      resource_mode: "API",
      raw_input_tokens: 50n,
      raw_output_tokens: 70n,
      usage_quality: "PROVIDER_REPORTED",
      settled_at: now,
    });
    tables.principal_quota_usage.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      request_id: oaiReqId,
      attempt_no: 1,
      upstream_attempt_id: oaiUaId,
      period_id: oaiPeriodId,
      grant_id: oaiGrantId,
      quota_basis: "RAW_TOKEN",
      estimate: 200n,
      actual: 120n,
      status: "SETTLED",
      created_at: now,
      settled_at: now,
    });

    const oaiUsage = await store.getPersonalUsage({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId,
      brandId: "openai" as never,
      openConfig,
      poolBudgetReady: true,
      now,
    });
    expect(oaiUsage.pagination.total).toBe(1);
    expect(oaiUsage.items[0]).toMatchObject({
      request_id: oaiReqId,
      brand_id: "openai",
      model_alias: "gpt-5",
      deducted_tokens: "120",
    });
    expect(oaiUsage.brands.find((b) => (b.brand_id as string) === "openai")).toMatchObject({
      granted_tokens: "1000",
      actual_deducted_tokens: "120",
      available_tokens: "880",
    });
  });

  it("F3 & F4：同月旧账耗尽/部分消耗在 legacy_imported_tokens 未导入与已导入状态均与执行可用余额一致、无双算，且部分品牌恢复可补齐", async () => {
    const now = new Date("2026-12-15T10:00:00+08:00");
    const { url, tables } = await bootUnifiedControlApp(now);
    const db = createInMemoryKysely(tables);
    const store = new PostgresSpaceStore(db, { unifiedPrincipalMode: true });

    // Case 1: 同月旧账耗尽（1亿/1亿）+ 原生默认配置（1亿），验证未导入与已导入状态展示与执行一致且无双算
    const pidExhausted = randomUUID();
    const accExhausted = "acc_f3_exhausted";
    tables.principal.push({
      id: pidExhausted,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "exh***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidExhausted,
      issuer: ISSUER,
      account_id: accExhausted,
      display_label: "exh***@qianliu.com",
      account_status: "active",
      default_access_init_status: "APPLIED",
      default_access_init_error: null,
      default_access_initialized_at: now,
      created_at: now,
      updated_at: now,
    });
    tables.space_entitlement_period.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidExhausted,
      issuer: ISSUER,
      account_id: accExhausted,
      campaign_id: "space_monthly_free_v1",
      brand_id: "deepseek",
      period_month: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      policy_version: "2026-12-v1",
      granted_tokens: 100_000_000n,
      confirmed_actual_tokens: 100_000_000n,
      actual_deducted_tokens: 100_000_000n,
      estimated_writeoff_deducted_tokens: 0n,
      adjustments_tokens: 0n,
      active_reserved_tokens: 0n,
      period_quality: "COMPLETE",
      claimed_at: now,
      snapshot_watermark_at: now,
    });
    tables.principal_grant.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidExhausted,
      provider: "DeepSeek",
      model_alias: "*",
      pool_model_alias: "*",
      quota_unit: "TOKEN",
      quota_value: 100_000_000n,
      quota_basis: "RAW_TOKEN",
      allow_overage: false,
      valid_from: new Date("2026-12-01T00:00:00+08:00"),
      valid_until: null,
      status: "ACTIVE",
      version: 1,
      created_at: now,
      updated_at: now,
    });

    // 状态 A（legacy_imported_tokens 尚未导入，甚至 principal_quota_period 尚未创建）
    const entBeforeImport = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accExhausted}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(entBeforeImport.status).toBe(200);
    const bodyBefore = (await entBeforeImport.json()) as {
      brands: Array<{ brand_id: string; actual_deducted_tokens: string; available_tokens: string; status: string }>;
    };
    expect(bodyBefore.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      actual_deducted_tokens: "100000000",
      available_tokens: "0",
      status: "exhausted",
    });

    // 触发执行侧可用性导入（syncLegacySpaceEntitlementsForPeriod -> legacy_imported_tokens = 1亿）
    const availExhausted = await getPersonalQuotaAvailabilityPg(db, {
      enterpriseId: ENT_ID,
      principalId: pidExhausted,
      provider: "DeepSeek",
      now,
    });
    expect(availExhausted?.availableTokens).toBe(0n);

    // 状态 B（legacy_imported_tokens 已导入）：展示绝不双算为 2 亿，依然精确为 1 亿且 available=0
    const entAfterImport = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accExhausted}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    expect(entAfterImport.status).toBe(200);
    const bodyAfter = (await entAfterImport.json()) as typeof bodyBefore;
    expect(bodyAfter.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      actual_deducted_tokens: "100000000",
      available_tokens: "0",
      status: "exhausted",
    });

    // Case 2: 部分旧消耗（400 已用 + 50 在途）+ 原生授额 1000 + 原生已用 100 -> 展示与执行均为 450
    const pidPartial = randomUUID();
    const accPartial = "acc_f3_partial";
    tables.principal.push({
      id: pidPartial,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "part***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidPartial,
      issuer: ISSUER,
      account_id: accPartial,
      display_label: "part***@qianliu.com",
      account_status: "active",
      default_access_init_status: "APPLIED",
      default_access_init_error: null,
      default_access_initialized_at: now,
      created_at: now,
      updated_at: now,
    });
    tables.space_entitlement_period.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidPartial,
      issuer: ISSUER,
      account_id: accPartial,
      campaign_id: "space_monthly_free_v1",
      brand_id: "deepseek",
      period_month: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      policy_version: "2026-12-v1",
      granted_tokens: 1000n,
      confirmed_actual_tokens: 400n,
      actual_deducted_tokens: 400n,
      estimated_writeoff_deducted_tokens: 0n,
      adjustments_tokens: 0n,
      active_reserved_tokens: 50n,
      period_quality: "COMPLETE",
      claimed_at: now,
      snapshot_watermark_at: now,
    });
    tables.principal_grant.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidPartial,
      provider: "DeepSeek",
      model_alias: "*",
      pool_model_alias: "*",
      quota_unit: "TOKEN",
      quota_value: 1000n,
      quota_basis: "RAW_TOKEN",
      allow_overage: false,
      valid_from: new Date("2026-12-01T00:00:00+08:00"),
      valid_until: null,
      status: "ACTIVE",
      version: 1,
      created_at: now,
      updated_at: now,
    });
    tables.principal_quota_period.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidPartial,
      provider: "DeepSeek",
      period_key: "2026-12",
      period_start: new Date("2026-12-01T00:00:00+08:00"),
      period_end: new Date("2027-01-01T00:00:00+08:00"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN",
      limit_value: 1000n,
      allow_overage: false,
      used_value: 100n,
      reserved_value: 0n,
      legacy_imported_tokens: 0n,
      quality: "COMPLETE",
      created_at: now,
      updated_at: now,
    });

    const partialBefore = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accPartial}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    const partialBeforeBody = (await partialBefore.json()) as typeof bodyBefore;
    expect(partialBeforeBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      actual_deducted_tokens: "500",
      available_tokens: "450",
    });

    const availPartial = await getPersonalQuotaAvailabilityPg(db, {
      enterpriseId: ENT_ID,
      principalId: pidPartial,
      provider: "DeepSeek",
      now,
    });
    expect(availPartial?.availableTokens).toBe(450n);

    const partialAfter = await fetch(
      `${url}/internal/space/entitlements?issuer=${encodeURIComponent(ISSUER)}&account_id=${accPartial}`,
      { headers: { "x-space-internal-auth": INTERNAL_SECRET } },
    );
    const partialAfterBody = (await partialAfter.json()) as typeof bodyBefore;
    expect(partialAfterBody.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      actual_deducted_tokens: "500",
      available_tokens: "450",
    });

    // Case 3 (F4): 部分品牌初始化（仅 DeepSeek 就绪）后 GLM 恢复 -> 再次 claim 补齐 GLM 且保留 DeepSeek 人工调额
    const pidPartialBrand = randomUUID();
    const accPartialBrand = "acc_f4_partial_brand";
    tables.principal.push({
      id: pidPartialBrand,
      enterprise_id: ENT_ID,
      type: "PERSONAL",
      name: "f4***@qianliu.com",
      status: "ACTIVE",
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    tables.space_principal_binding.push({
      id: randomUUID(),
      enterprise_id: ENT_ID,
      principal_id: pidPartialBrand,
      issuer: ISSUER,
      account_id: accPartialBrand,
      display_label: "f4***@qianliu.com",
      account_status: "active",
      default_access_init_status: "PENDING",
      default_access_init_error: null,
      default_access_initialized_at: null,
      created_at: now,
      updated_at: now,
    });
    const openConfig = {
      spaceConsumptionEnabled: true,
      spaceEntitlementOpen: true,
      grayscaleMode: "all" as const,
      capAccounts: 100,
      policyVersion: "2026-12-v1",
    };

    const dsGrantIdF4 = randomUUID();
    const firstClaim = await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: accPartialBrand,
      idempotencyKey: "f4-claim-step1-00001",
      openConfig,
      poolBudgetReady: true,
      compensateAccess: async () => {
        tables.principal_grant.push({
          id: dsGrantIdF4,
          enterprise_id: ENT_ID,
          principal_id: pidPartialBrand,
          provider: "DeepSeek",
          model_alias: "*",
          pool_model_alias: "*",
          quota_unit: "TOKEN",
          quota_value: 100_000_000n,
          quota_basis: "RAW_TOKEN",
          allow_overage: false,
          valid_from: new Date("2026-12-01T00:00:00+08:00"),
          valid_until: null,
          status: "ACTIVE",
          version: 1,
          created_at: now,
          updated_at: now,
        });
        return { status: "PENDING", applied: true, reason: "partial_pending", error: "zhipu:no_ready_models" };
      },
      now,
    });
    expect(firstClaim.httpStatus).toBe(201);
    expect(firstClaim.body.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "100000000",
      status: "active",
    });
    expect(firstClaim.body.brands.find((b) => b.brand_id === "zhipu")).toMatchObject({
      granted_tokens: "0",
      status: "claimable",
    });

    // 管理员把 DeepSeek 调额为 800
    const dsGrantRow = tables.principal_grant.find((g) => g.id === dsGrantIdF4)!;
    dsGrantRow.quota_value = 800n;

    // GLM 恢复后再次 claim 触发按品牌补偿，仅补齐 GLM 1 亿且保留 DeepSeek=800
    const secondClaim = await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: accPartialBrand,
      idempotencyKey: "f4-claim-step2-00002",
      openConfig,
      poolBudgetReady: true,
      compensateAccess: async () => {
        tables.principal_grant.push({
          id: randomUUID(),
          enterprise_id: ENT_ID,
          principal_id: pidPartialBrand,
          provider: "GLM",
          model_alias: "*",
          pool_model_alias: "*",
          quota_unit: "TOKEN",
          quota_value: 100_000_000n,
          quota_basis: "RAW_TOKEN",
          allow_overage: false,
          valid_from: new Date("2026-12-01T00:00:00+08:00"),
          valid_until: null,
          status: "ACTIVE",
          version: 1,
          created_at: now,
          updated_at: now,
        });
        return { status: "APPLIED", applied: true, error: null };
      },
      now,
    });
    expect(secondClaim.httpStatus).toBe(200);
    expect(secondClaim.body.brands.find((b) => b.brand_id === "deepseek")).toMatchObject({
      granted_tokens: "800",
      available_tokens: "800",
      status: "active",
    });
    expect(secondClaim.body.brands.find((b) => b.brand_id === "zhipu")).toMatchObject({
      granted_tokens: "100000000",
      available_tokens: "100000000",
      status: "active",
    });
  });
});
