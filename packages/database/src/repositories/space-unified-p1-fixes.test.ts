import { describe, expect, it, vi } from "vitest";
import {
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Kysely,
  type QueryId,
  type Transaction,
} from "kysely";
import type { Database, SpaceDefaultAccessBrandState } from "../kysely.js";
import { EmployeeQuotaRepository } from "./employee-quota-repository.js";
import {
  currentScope,
  ensureCurrentQuotaPeriod,
  getPersonalQuotaAvailabilityPg,
  syncLegacySpaceEntitlementsForPeriod,
} from "./employee-quota-period-repository.js";
import { writePrincipalProviderPools } from "./principal-access-pool-writer.js";
import {
  PrincipalAccessConfigError,
  PrincipalAccessConfigRepository,
} from "./principal-access-config-repository.js";
import {
  applyDefaultSpaceAccessTemplate,
  ensureSpaceManagedPrincipalKey,
} from "./space-managed-key.js";
import {
  ensurePersonalDefaultAccessPg,
  ensurePersonalPrincipalPg,
} from "../space/postgres-admin.js";
import {
  checkPersonalPoolGuardPg,
  filterIsolatedResourcesForPersonalPg,
  reservePersonalPoolBudgetPg,
  resolveSpaceBrandFromProvider,
  settlePersonalPoolBudgetPg,
} from "../space/postgres-unified-guard.js";
import type { SpaceStorePoolBudget } from "../space/types.js";
import type { PrincipalAccessModelRow } from "./principal-access-read-model.js";
import type { LockedPrincipalGrant } from "./principal-access-locks.js";

function attachExecutor<T extends Record<string, unknown>>(
  dbObj: T,
  onExecuteSql: (compiled: CompiledQuery) => Promise<{ rows: unknown[] }>,
): T {
  const compiler = new PostgresQueryCompiler();
  const executor = {
    adapter: new PostgresAdapter(),
    compileQuery: (
      node: Parameters<PostgresQueryCompiler["compileQuery"]>[0],
      queryId: QueryId,
    ) => compiler.compileQuery(node, queryId),
    executeQuery: onExecuteSql,
    transformQuery: <N>(node: N) => node,
    withPlugin: () => executor,
    withPlugins: () => executor,
    withoutPlugins: () => executor,
    provideConnection: async <R>(fn: (conn: unknown) => Promise<R>) =>
      fn({ executeQuery: onExecuteSql, streamQuery: async function* () {} }),
  };
  Object.assign(dbObj, {
    getExecutor: () => executor,
    isTransaction: false,
    withPlugin: () => dbObj,
    withTables: () => dbObj,
    introspection: new PostgresIntrospector(dbObj as unknown as Kysely<unknown>),
  });
  return dbObj;
}

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const PRI_ID = "00000000-0000-4000-8000-000000000020";
const ADM_ID = "00000000-0000-4000-8000-000000000030";
const REQ_ID = "00000000-0000-4000-8000-000000000040";
const RES_DEDICATED = "00000000-0000-4000-8000-000000000101";
const RES_SHARED = "00000000-0000-4000-8000-000000000102";

function makeBudget(overrides: Partial<SpaceStorePoolBudget> = {}): SpaceStorePoolBudget {
  return {
    dailyCostCapCnyMicro: 1_000_000n,
    monthlyCostCapCnyMicro: 10_000_000n,
    deepseekDailyCapCnyMicro: 500_000n,
    zhipuDailyCapCnyMicro: 500_000n,
    zhipuDailyPlanQuotaCap: 1_000n,
    maxConcurrency: 5,
    rpmLimit: 20,
    maxQueueDepth: 2,
    ...overrides,
  };
}

describe("R2: PERSONAL 不依赖企业 employee_quota_monthly_from 始终走 MONTHLY", () => {
  function makeQuotaMockDb(opts: {
    principalType: "PERSONAL" | "EMPLOYEE";
    monthlyFrom: Date | null;
    grantBasis?: "RAW_TOKEN" | "PLAN_QUOTA" | null;
    limitValue?: bigint;
    usedValue?: bigint;
    reservedValue?: bigint;
    hasExistingPeriod?: boolean;
  }) {
    const insertedPeriods: Array<Record<string, unknown>> = [];
    const insertedUsages: Array<Record<string, unknown>> = [];
    let currentPeriod = opts.hasExistingPeriod
      ? {
          id: "period-1",
          enterprise_id: ENT_ID,
          principal_id: PRI_ID,
          provider: "zhipu",
          period_key: "2026-12",
          period_start: new Date("2026-11-30T16:00:00.000Z"),
          period_end: new Date("2026-12-31T16:00:00.000Z"),
          timezone: "Asia/Shanghai",
          quota_basis: opts.grantBasis ?? "RAW_TOKEN",
          limit_value: opts.limitValue ?? 1000n,
          used_value: opts.usedValue ?? 0n,
          reserved_value: opts.reservedValue ?? 0n,
          allow_overage: false,
          open_grant_version: 1,
          quality: "COMPLETE",
          limit_updated_at: new Date("2026-12-01T00:00:00.000Z"),
          created_at: new Date("2026-12-01T00:00:00.000Z"),
          updated_at: new Date("2026-12-01T00:00:00.000Z"),
        }
      : undefined;

    function chainFor(table: string) {
      const state = { hasPeriodKeyWhere: false };
      const chain = {
        select: () => chain,
        selectAll: () => chain,
        innerJoin: () => chain,
        where: (col: unknown) => {
          if (col === "period_key") state.hasPeriodKeyWhere = true;
          return chain;
        },
        orderBy: () => chain,
        limit: () => chain,
        forUpdate: () => chain,
        async execute() {
          if (table === "principal_grant") {
            return [
              {
                id: "grant-1",
                enterprise_id: ENT_ID,
                principal_id: PRI_ID,
                provider: "zhipu",
                pool_model_alias: "*",
                status: "ACTIVE",
                quota_value: opts.limitValue ?? 1000n,
                quota_basis: opts.grantBasis ?? "RAW_TOKEN",
                allow_overage: false,
                version: 1,
              },
            ];
          }
          return [];
        },
        async executeTakeFirst() {
          if (table === "principal") {
            return { type: opts.principalType, status: "ACTIVE", archived_at: null };
          }
          if (table === "principal_quota_period") {
            return currentPeriod;
          }
          if (table === "principal_quota_usage" || table === "principal_provider_disabled_model") {
            return undefined;
          }
          return undefined;
        },
        async executeTakeFirstOrThrow() {
          if (table === "enterprise") {
            return { timezone: "Asia/Shanghai", employee_quota_monthly_from: opts.monthlyFrom };
          }
          if (table === "ai_request") {
            return { principal_id: PRI_ID, status: "IN_PROGRESS" };
          }
          if (table === "principal_quota_period") {
            if (!currentPeriod) throw new Error("missing period");
            return currentPeriod;
          }
          return {};
        },
      };
      return chain;
    }

    const dbObj = {
      selectFrom: (table: string) => chainFor(table),
      insertInto: (table: string) => ({
        values: (vals: Record<string, unknown>) => {
          const op = {
            onConflict: () => op,
            returningAll: () => op,
            async execute() {
              if (table === "principal_quota_period") {
                insertedPeriods.push(vals);
                if (!currentPeriod) {
                  currentPeriod = {
                    id: "period-new",
                    enterprise_id: ENT_ID,
                    principal_id: PRI_ID,
                    provider: "zhipu",
                    period_key: String(vals.period_key),
                    period_start: vals.period_start as Date,
                    period_end: vals.period_end as Date,
                    timezone: String(vals.timezone),
                    quota_basis: vals.quota_basis as "RAW_TOKEN" | "PLAN_QUOTA",
                    limit_value: BigInt(vals.limit_value as bigint),
                    used_value: 0n,
                    reserved_value: 0n,
                    allow_overage: Boolean(vals.allow_overage),
                    open_grant_version: Number(vals.open_grant_version ?? 1),
                    quality: "COMPLETE",
                    limit_updated_at: vals.limit_updated_at as Date,
                    created_at: vals.created_at as Date,
                    updated_at: vals.updated_at as Date,
                  };
                }
              }
              return [];
            },
            async executeTakeFirstOrThrow() {
              if (table === "principal_quota_usage") {
                insertedUsages.push(vals);
                return { id: "usage-1", ...vals };
              }
              return { id: "row-1", ...vals };
            },
          };
          return op;
        },
      }),
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => {
          const op = {
            where: () => op,
            returningAll: () => op,
            async execute() {
              if (table === "principal_quota_period" && currentPeriod) {
                currentPeriod = { ...currentPeriod, ...vals };
              }
              return [];
            },
            async executeTakeFirstOrThrow() {
              if (table === "principal_quota_period" && currentPeriod) {
                currentPeriod = { ...currentPeriod, ...vals };
                return currentPeriod;
              }
              return {};
            },
          };
          return op;
        },
      }),
      transaction: () => ({
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(dbObj as unknown as Transaction<Database>),
      }),
    };

    return {
      db: dbObj as unknown as Kysely<Database>,
      insertedPeriods,
      insertedUsages,
      getCurrentPeriod: () => currentPeriod,
    };
  }

  it("employee_quota_monthly_from = null 时，PERSONAL 仍返回 MONTHLY 并扣除额度，耗尽后拒绝", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    const fx = makeQuotaMockDb({
      principalType: "PERSONAL",
      monthlyFrom: null,
      limitValue: 500n,
      usedValue: 400n,
    });

    const scope = await currentScope(fx.db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      now,
    });
    expect(scope).not.toBeNull();
    expect(scope?.month.periodKey).toBe("2026-12");

    const repo = new EmployeeQuotaRepository(fx.db);
    const okOutcome = await repo.reserveEmployeeQuota({
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      modelAlias: "ql-glm-5.2",
      requestId: REQ_ID,
      attemptNo: 1,
      basis: "RAW_TOKEN",
      estimatedCost: 100n,
      now,
    });
    expect(okOutcome.mode).toBe("MONTHLY");
    expect(okOutcome.decision).toBe("ALLOW");
    expect(okOutcome.reservedEstimate).toBe(100n);
    expect(fx.insertedPeriods).toHaveLength(1);
    expect(fx.insertedPeriods[0]?.quota_basis).toBe("RAW_TOKEN");
    expect(fx.insertedUsages).toHaveLength(1);

    // 额度耗尽时返回 REJECT_EXHAUSTED（依然是 MONTHLY 模式）
    const fxExhausted = makeQuotaMockDb({
      principalType: "PERSONAL",
      monthlyFrom: null,
      hasExistingPeriod: true,
      limitValue: 500n,
      usedValue: 450n,
      reservedValue: 0n,
    });
    const exhaustedOutcome = await new EmployeeQuotaRepository(fxExhausted.db).reserveEmployeeQuota({
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      modelAlias: "ql-glm-5.2",
      requestId: REQ_ID,
      attemptNo: 1,
      basis: "RAW_TOKEN",
      estimatedCost: 100n,
      now,
    });
    expect(exhaustedOutcome.mode).toBe("MONTHLY");
    expect(exhaustedOutcome.decision).toBe("REJECT_EXHAUSTED");
    expect(exhaustedOutcome.reservedEstimate).toBe(0n);
  });

  it("employee_quota_monthly_from 为未来非月初时间时，PERSONAL 不抛错且返回 MONTHLY；EMPLOYEE 保持 LEGACY/校验", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    const futureNonMonthStart = new Date("2027-01-15T08:00:00Z");

    const personalFx = makeQuotaMockDb({
      principalType: "PERSONAL",
      monthlyFrom: futureNonMonthStart,
      limitValue: 1000n,
    });
    const outcome = await new EmployeeQuotaRepository(personalFx.db).reserveEmployeeQuota({
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      modelAlias: "ql-glm-5.2",
      requestId: REQ_ID,
      attemptNo: 1,
      basis: "RAW_TOKEN",
      estimatedCost: 50n,
      now,
    });
    expect(outcome.mode).toBe("MONTHLY");
    expect(outcome.decision).toBe("ALLOW");

    // EMPLOYEE 在相同未来时间下仍返回 LEGACY（scope 为 null）
    const empFx = makeQuotaMockDb({
      principalType: "EMPLOYEE",
      monthlyFrom: futureNonMonthStart,
    });
    const empOutcome = await new EmployeeQuotaRepository(empFx.db).reserveEmployeeQuota({
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      modelAlias: "ql-glm-5.2",
      requestId: REQ_ID,
      attemptNo: 1,
      basis: "RAW_TOKEN",
      estimatedCost: 50n,
      now,
    });
    expect(empOutcome.mode).toBe("LEGACY");

    // EMPLOYEE 若启用日不是月初，仍应抛 quota_activation_not_month_start
    const empBadStart = makeQuotaMockDb({
      principalType: "EMPLOYEE",
      monthlyFrom: new Date("2026-12-05T00:00:00Z"),
    });
    await expect(
      currentScope(empBadStart.db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        provider: "zhipu",
        now,
      }),
    ).rejects.toThrow("quota_activation_not_month_start");
  });

  it("ensureCurrentQuotaPeriod 对 PERSONAL 旧 PLAN_QUOTA 周期自动纠正为 RAW_TOKEN", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    const fx = makeQuotaMockDb({
      principalType: "PERSONAL",
      monthlyFrom: null,
      grantBasis: "PLAN_QUOTA",
      hasExistingPeriod: true,
    });
    const period = await ensureCurrentQuotaPeriod(fx.db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "zhipu",
      now,
    });
    expect(period?.quota_basis).toBe("RAW_TOKEN");
  });
});

describe("R5: PERSONAL 主体权益始终强制 RAW_TOKEN 并允许混合目录", () => {
  it("writePrincipalProviderPools 对 PERSONAL 混合模型池（CODING_PLAN + API）强制写 RAW_TOKEN", async () => {
    const insertedGrants: Array<Record<string, unknown>> = [];
    const updatedGrants: Array<Record<string, unknown>> = [];
    const insertedPeriods: Array<Record<string, unknown>> = [];

    const trx = {
      selectFrom: (table: string) => {
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          forUpdate: () => chain,
          execute: async () => [],
          executeTakeFirst: async () => {
            if (table === "principal") {
              return { type: "PERSONAL", status: "ACTIVE", archived_at: null };
            }
            return undefined;
          },
          executeTakeFirstOrThrow: async () => {
            if (table === "enterprise") {
              return { timezone: "Asia/Shanghai", employee_quota_monthly_from: null };
            }
            return {};
          },
        };
        return chain;
      },
      insertInto: (table: string) => ({
        values: (vals: Record<string, unknown>) => {
          const op = {
            onConflict: () => op,
            returning: () => op,
            execute: async () => {
              if (table === "principal_quota_period") insertedPeriods.push(vals);
              return [];
            },
            executeTakeFirstOrThrow: async () => {
              if (table === "principal_grant") insertedGrants.push(vals);
              return { id: "grant-new-1" };
            },
          };
          return op;
        },
      }),
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => {
          const op = {
            where: () => op,
            execute: async () => {
              if (table === "principal_grant") updatedGrants.push(vals);
              return [];
            },
          };
          return op;
        },
      }),
    } as unknown as Transaction<Database>;

    const modelById = new Map<string, PrincipalAccessModelRow>([
      [
        "um-cp",
        {
          unified_model_id: "um-cp",
          display_name: "GLM Coding Plan",
          alias: "ql-glm-5.2",
          provider_code: "GLM",
          provider_name: "智谱",
          provider_resource_id: "res-cp",
          resource_name: "套餐资源",
          mode: "CODING_PLAN",
          resource_status: "ACTIVE",
          model_status: "ACTIVE",
          route_enabled: true,
          ready: true,
          unavailable_reasons: [],
        },
      ],
      [
        "um-api",
        {
          unified_model_id: "um-api",
          display_name: "GLM API",
          alias: "glm-4",
          provider_code: "GLM",
          provider_name: "智谱",
          provider_resource_id: "res-api",
          resource_name: "API资源",
          mode: "API",
          resource_status: "ACTIVE",
          model_status: "ACTIVE",
          route_enabled: true,
          ready: true,
          unavailable_reasons: [],
        },
      ],
    ]);

    await writePrincipalProviderPools(
      trx,
      {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        adminUserId: ADM_ID,
        expectedVersion: 1,
        idempotencyKey: "k-1",
        pools: [
          {
            provider_code: "GLM",
            quota_value: 100_000_000n,
            allow_overage: false,
            valid_until: null,
            enabled_model_ids: ["um-cp", "um-api"],
          },
        ],
      },
      new Map(),
      modelById,
      "rule-ver-1",
      null,
      true,
      "PERSONAL",
    );

    expect(insertedGrants).toHaveLength(1);
    expect(insertedGrants[0]?.quota_basis).toBe("RAW_TOKEN");
    expect(insertedGrants[0]?.quota_value).toBe(100_000_000n);

    // 对已存在的 PLAN_QUOTA 池更新时，同样强制转为 RAW_TOKEN
    const existingGrant = {
      id: "grant-existing",
      enterprise_id: ENT_ID,
      principal_id: PRI_ID,
      provider: "GLM",
      quota_value: 100_000_000n,
      allow_overage: false,
      status: "ACTIVE",
      version: 1,
      quota_basis: "PLAN_QUOTA",
    } as unknown as LockedPrincipalGrant;

    await writePrincipalProviderPools(
      trx,
      {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        adminUserId: ADM_ID,
        expectedVersion: 2,
        idempotencyKey: "k-2",
        pools: [
          {
            provider_code: "GLM",
            quota_value: 200_000_000n,
            allow_overage: false,
            valid_until: null,
            enabled_model_ids: ["um-cp"],
          },
        ],
      },
      new Map([["GLM", existingGrant]]),
      modelById,
      "rule-ver-1",
      new Date("2026-01-01T00:00:00Z"),
      true,
      "PERSONAL",
    );
    expect(updatedGrants[0]?.quota_basis).toBe("RAW_TOKEN");
  });

  it("PrincipalAccessConfigRepository.read 读取旧 PLAN_QUOTA 配置时同步规范为 RAW_TOKEN", async () => {
    const updatedGrantCalls: Array<Record<string, unknown>> = [];
    const mockDb = {
      selectFrom: (table: string) => {
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          forUpdate: () => chain,
          execute: async () => {
            if (table === "principal_grant") {
              return [
                {
                  id: "g-old-plan",
                  enterprise_id: ENT_ID,
                  principal_id: PRI_ID,
                  provider: "GLM",
                  pool_model_alias: "*",
                  status: "ACTIVE",
                  quota_value: 100_000_000n,
                  allow_overage: false,
                  valid_until: null,
                  quota_basis: "PLAN_QUOTA",
                  authorization_rule_version_id: null,
                  used_value: 0n,
                  version: 1,
                },
              ];
            }
            if (table === "model_route") {
              return [
                {
                  unified_model_id: "um-cp",
                  alias: "ql-glm-5.2",
                  display_name: "GLM 5.2",
                  model_status: "ACTIVE",
                  route_id: "route-1",
                  upstream_model: "glm-5.2",
                  route_enabled: true,
                  provider_resource_id: "res-cp",
                  resource_name: "套餐资源",
                  mode: "CODING_PLAN",
                  resource_status: "ACTIVE",
                  provider_code: "GLM",
                  provider_name: "智谱",
                  provider_status: "ACTIVE",
                },
              ];
            }
            return [];
          },
          executeTakeFirst: async () => {
            if (table === "principal") {
              return {
                id: PRI_ID,
                type: "PERSONAL",
                name: "space-user",
                status: "ACTIVE",
                department_label: null,
                archived_at: null,
              };
            }
            if (table === "principal_key") {
              return {
                id: "key-1",
                key_prefix: "ql-space-sys",
                status: "ACTIVE",
                created_at: new Date("2026-12-01T00:00:00Z"),
                allowed_model_ids: ["um-cp"],
              };
            }
            if (table === "principal_quota_period") {
              return {
                id: "period-old",
                enterprise_id: ENT_ID,
                principal_id: PRI_ID,
                provider: "GLM",
                period_key: "2026-12",
                period_start: new Date("2026-11-30T16:00:00.000Z"),
                period_end: new Date("2026-12-31T16:00:00.000Z"),
                timezone: "Asia/Shanghai",
                quota_basis: "PLAN_QUOTA",
                limit_value: 100_000_000n,
                used_value: 0n,
                reserved_value: 0n,
                allow_overage: false,
                open_grant_version: 1,
                quality: "COMPLETE",
                limit_updated_at: new Date("2026-12-01T00:00:00Z"),
                created_at: new Date("2026-12-01T00:00:00Z"),
                updated_at: new Date("2026-12-01T00:00:00Z"),
              };
            }
            return undefined;
          },
          executeTakeFirstOrThrow: async () => {
            if (table === "enterprise") {
              return { timezone: "Asia/Shanghai", employee_quota_monthly_from: null };
            }
            if (table === "principal_quota_period") {
              return {
                id: "period-old",
                enterprise_id: ENT_ID,
                principal_id: PRI_ID,
                provider: "GLM",
                period_key: "2026-12",
                period_start: new Date("2026-11-30T16:00:00.000Z"),
                period_end: new Date("2026-12-31T16:00:00.000Z"),
                timezone: "Asia/Shanghai",
                quota_basis: "RAW_TOKEN",
                limit_value: 100_000_000n,
                used_value: 0n,
                reserved_value: 0n,
                allow_overage: false,
                open_grant_version: 1,
                quality: "COMPLETE",
                limit_updated_at: new Date("2026-12-01T00:00:00Z"),
                created_at: new Date("2026-12-01T00:00:00Z"),
                updated_at: new Date("2026-12-01T00:00:00Z"),
              };
            }
            return {};
          },
        };
        return chain;
      },
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => {
          const op = {
            where: () => op,
            returningAll: () => op,
            execute: async () => {
              if (table === "principal_grant") updatedGrantCalls.push(vals);
              return [];
            },
            executeTakeFirstOrThrow: async () => ({
              id: "period-old",
              enterprise_id: ENT_ID,
              principal_id: PRI_ID,
              provider: "GLM",
              period_key: "2026-12",
              period_start: new Date("2026-11-30T16:00:00.000Z"),
              period_end: new Date("2026-12-31T16:00:00.000Z"),
              timezone: "Asia/Shanghai",
              quota_basis: "RAW_TOKEN",
              limit_value: 100_000_000n,
              used_value: 0n,
              reserved_value: 0n,
              allow_overage: false,
              open_grant_version: 1,
              quality: "COMPLETE",
              limit_updated_at: new Date("2026-12-01T00:00:00Z"),
              created_at: new Date("2026-12-01T00:00:00Z"),
              updated_at: new Date("2026-12-01T00:00:00Z"),
              ...vals,
            }),
          };
          return op;
        },
      }),
      transaction: () => ({
        setIsolationLevel: () => ({
          execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
            fn(mockDb as unknown as Transaction<Database>),
        }),
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(mockDb as unknown as Transaction<Database>),
      }),
    } as unknown as Kysely<Database>;

    const snapshot = await new PrincipalAccessConfigRepository(mockDb).read(ENT_ID, PRI_ID);
    expect(updatedGrantCalls).toContainEqual({ quota_basis: "RAW_TOKEN" });
    const glm = snapshot.providers.find((p) => p.provider_code === "GLM");
    expect(glm?.pool?.quota?.quota_basis).toBe("RAW_TOKEN");
  });

  it("ensureSpaceManagedPrincipalKey 以 JSON 字符串 '[]' 写入 jsonb，且 read 容忍历史 {} 值不崩溃", async () => {
    const insertedValues: Array<Record<string, unknown>> = [];
    const keyMockDb = {
      selectFrom: (table: string) => {
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          execute: async () => [],
          executeTakeFirst: async () => {
            if (table === "principal") {
              return {
                id: PRI_ID,
                type: "PERSONAL",
                name: "space-user",
                status: "ACTIVE",
                department_label: null,
                archived_at: null,
              };
            }
            if (table === "principal_key") {
              return {
                id: "key-legacy-obj",
                key_prefix: "ql-space-sys",
                status: "ACTIVE",
                created_at: new Date("2026-12-01T00:00:00Z"),
                allowed_model_ids: {} as unknown as string[],
              };
            }
            return undefined;
          },
          executeTakeFirstOrThrow: async () => ({
            timezone: "Asia/Shanghai",
            employee_quota_monthly_from: null,
          }),
        };
        return chain;
      },
      insertInto: () => ({
        values: (vals: Record<string, unknown>) => {
          insertedValues.push(vals);
          return {
            returning: () => ({
              executeTakeFirstOrThrow: async () => ({ id: "new-key-id" }),
            }),
          };
        },
      }),
      transaction: () => ({
        setIsolationLevel: () => ({
          execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
            fn(keyMockDb as unknown as Transaction<Database>),
        }),
      }),
    } as unknown as Kysely<Database>;

    // read 遇到历史 {} 不崩溃
    const snap = await new PrincipalAccessConfigRepository(keyMockDb).read(ENT_ID, PRI_ID);
    expect(snap.principal.id).toBe(PRI_ID);

    // ensureSpaceManagedPrincipalKey 在未找到现有 Key 时写入 JSON.stringify([])
    const insertOnlyDb = {
      selectFrom: () => {
        const chain = {
          select: () => chain,
          where: () => chain,
          executeTakeFirst: async () => undefined,
        };
        return chain;
      },
      insertInto: () => ({
        values: (vals: Record<string, unknown>) => {
          insertedValues.push(vals);
          return {
            returning: () => ({
              executeTakeFirstOrThrow: async () => ({ id: "created-key-id" }),
            }),
          };
        },
      }),
    } as unknown as Kysely<Database>;
    const keyId = await ensureSpaceManagedPrincipalKey(insertOnlyDb, ENT_ID, PRI_ID);
    expect(keyId).toBe("created-key-id");
    expect(insertedValues[0]?.allowed_model_ids).toBe("[]");
  });

  it("EMPLOYEE 混合 API 与 CODING_PLAN 仍拒绝 QUOTA_BASIS_CONFLICT", async () => {
    const mockDb = {
      selectFrom: (table: string) => {
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          forUpdate: () => chain,
          execute: async () => {
            if (table === "principal_key") return [{ id: "key-emp" }];
            if (table === "model_route") {
              return [
                {
                  unified_model_id: "um-cp",
                  alias: "ql-glm-5.2",
                  display_name: "GLM CP",
                  model_status: "ACTIVE",
                  route_id: "r1",
                  upstream_model: "glm-5.2",
                  route_enabled: true,
                  provider_resource_id: "res-cp",
                  resource_name: "CP",
                  mode: "CODING_PLAN",
                  resource_status: "ACTIVE",
                  provider_code: "GLM",
                  provider_name: "智谱",
                  provider_status: "ACTIVE",
                },
                {
                  unified_model_id: "um-api",
                  alias: "glm-4",
                  display_name: "GLM API",
                  model_status: "ACTIVE",
                  route_id: "r2",
                  upstream_model: "glm-4",
                  route_enabled: true,
                  provider_resource_id: "res-api",
                  resource_name: "API",
                  mode: "API",
                  resource_status: "ACTIVE",
                  provider_code: "GLM",
                  provider_name: "智谱",
                  provider_status: "ACTIVE",
                },
              ];
            }
            return [];
          },
          executeTakeFirst: async () => {
            if (table === "principal") {
              return { id: PRI_ID, type: "EMPLOYEE", name: "Emp", status: "ACTIVE", archived_at: null };
            }
            if (table === "enterprise") {
              return { employee_quota_monthly_from: new Date("2026-01-01T00:00:00Z") };
            }
            if (table === "principal_access_idempotency") return undefined;
            if (table === "principal_key") return { allowed_model_ids: [] };
            return undefined;
          },
          executeTakeFirstOrThrow: async () => ({ config_version: 1 }),
        };
        return chain;
      },
      insertInto: () => {
        const op = {
          values: () => op,
          onConflict: () => op,
          execute: async () => [],
        };
        return op;
      },
      updateTable: () => {
        const op = {
          set: () => op,
          where: () => op,
          execute: async () => [],
        };
        return op;
      },
      transaction: () => ({
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(mockDb as unknown as Transaction<Database>),
      }),
    } as unknown as Kysely<Database>;

    await expect(
      new PrincipalAccessConfigRepository(mockDb).put({
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        adminUserId: ADM_ID,
        expectedVersion: 1,
        idempotencyKey: "emp-mix-1",
        pools: [
          {
            provider_code: "GLM",
            quota_value: 1000n,
            allow_overage: false,
            valid_until: null,
            enabled_model_ids: ["um-cp", "um-api"],
          },
        ],
      }),
    ).rejects.toBeInstanceOf(PrincipalAccessConfigError);
  });
});

describe("R5 + R6: applyDefaultSpaceAccessTemplate 与 ensurePersonalPrincipalPg/ensurePersonalDefaultAccessPg", () => {
  function makeLifecycleMockDb(opts: {
    hasBindingInitially?: boolean;
    hasActiveAdmin?: boolean;
    readyModels?: Array<{
      unified_model_id: string;
      alias: string;
      provider_code: string;
      mode: "API" | "CODING_PLAN";
      ready: boolean;
    }>;
    configVersion?: number;
    hasDisabledModel?: boolean;
    existingGrant?: boolean;
    failPutError?: Error | null;
  }) {
    let binding:
      | {
          enterprise_id: string;
          principal_id: string;
          issuer: string;
          account_id: string;
          account_status: "active" | "disabled";
          default_access_init_status: "PENDING" | "APPLIED" | "SKIPPED_ADMIN_CONFIGURED";
          default_access_init_error: string | null;
          default_access_initialized_at: Date | null;
          default_access_brand_states: Record<string, SpaceDefaultAccessBrandState>;
        }
      | undefined = opts.hasBindingInitially
      ? {
          enterprise_id: ENT_ID,
          principal_id: PRI_ID,
          issuer: "https://space.test",
          account_id: "acc-1",
          account_status: "active",
          default_access_init_status: "PENDING",
          default_access_init_error: null,
          default_access_initialized_at: null,
          default_access_brand_states: {},
        }
      : undefined;

    let hasActiveAdmin = opts.hasActiveAdmin ?? true;
    let readyModels = opts.readyModels ?? [];
    let configVersion = opts.configVersion ?? 1;
    let hasStateRow = configVersion > 1;
    let hasDisabledModel = opts.hasDisabledModel ?? false;
    let existingGrant = opts.existingGrant ?? false;
    let failPutError = opts.failPutError ?? null;
    const putCalls: Array<Record<string, unknown>> = [];

    const dbObj = {
      selectFrom: (table: string) => {
        const cleanTable = table.split(/\s+/)[0]!;
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          forUpdate: () => chain,
          execute: async () => {
            if (cleanTable === "model_route") {
              return readyModels.map((m, idx) => ({
                unified_model_id: m.unified_model_id,
                alias: m.alias,
                display_name: m.alias,
                model_status: m.ready ? "ACTIVE" : "PENDING_CONFIG",
                route_id: `r-${idx}`,
                upstream_model: m.alias,
                route_enabled: m.ready,
                provider_resource_id: `res-${idx}`,
                resource_name: `Res ${idx}`,
                mode: m.mode,
                resource_status: m.ready ? "ACTIVE" : "DISABLED",
                provider_code: m.provider_code,
                provider_name: m.provider_code,
                provider_status: "ACTIVE",
              }));
            }
            if (cleanTable === "principal_grant" && existingGrant) {
              return [
                {
                  id: "g-admin-1",
                  provider: "DeepSeek",
                  quota_value: 500n,
                  allow_overage: false,
                  valid_until: null,
                  quota_basis: "RAW_TOKEN",
                  authorization_rule_version_id: null,
                  used_value: 0n,
                },
              ];
            }
            if (cleanTable === "principal_provider_disabled_model" && hasDisabledModel) {
              return [{ provider: "GLM", unified_model_id: "um-glm-1" }];
            }
            if (cleanTable === "billing_rule") {
              return readyModels
                .filter((m) => m.ready)
                .map((m, idx) => ({
                  id: `br-${idx}`,
                  rule_type: m.mode === "CODING_PLAN" ? "MODEL_TIER" : "API_PRICE",
                  rule_version: "v1",
                  provider_resource_id: `res-${idx}`,
                  upstream_model: m.alias,
                  effective_from: new Date("2026-01-01T00:00:00Z"),
                  effective_to: null,
                  timezone: null,
                  days_of_week: null,
                  start_time: null,
                  end_time: null,
                  time_windows: null,
                  multiplier: m.mode === "CODING_PLAN" ? "3" : null,
                  cache_hit_price: m.mode === "API" ? "0.0000002" : null,
                  cache_miss_price: m.mode === "API" ? "0.000002" : null,
                  output_price: m.mode === "API" ? "0.000008" : null,
                  currency: "CNY",
                  priority: 100,
                  pricing_mode: m.mode === "CODING_PLAN" ? "MULTIPLIER" : "ABSOLUTE",
                }));
            }
            if (cleanTable === "principal_key") {
              return [{ id: "key-1" }];
            }
            return [];
          },
          executeTakeFirst: async () => {
            if (cleanTable === "space_principal_binding") {
              return binding
                ? {
                    ...binding,
                    type: "PERSONAL",
                    status: "ACTIVE",
                    archived_at: null,
                  }
                : undefined;
            }
            if (cleanTable === "admin_user") {
              return hasActiveAdmin ? { id: ADM_ID } : undefined;
            }
            if (cleanTable === "principal") {
              return {
                id: PRI_ID,
                type: "PERSONAL",
                name: "User",
                status: "ACTIVE",
                department_label: null,
                archived_at: null,
              };
            }
            if (cleanTable === "principal_key") {
              return {
                id: "key-1",
                key_prefix: "ql-space-sys",
                status: "ACTIVE",
                created_at: new Date("2026-12-01T00:00:00Z"),
                allowed_model_ids: [],
              };
            }
            if (cleanTable === "principal_access_config_state") {
              return hasStateRow ? { config_version: configVersion } : undefined;
            }
            if (cleanTable === "principal_grant") {
              return existingGrant ? { id: "g-admin-1" } : undefined;
            }
            if (cleanTable === "principal_provider_disabled_model") {
              return hasDisabledModel ? { unified_model_id: "um-glm-1" } : undefined;
            }
            if (cleanTable === "principal_model_manual_authorization") return undefined;
            if (cleanTable === "principal_access_idempotency") return undefined;
            if (cleanTable === "employee_model_rule_version") return { id: "rv-1", rule_id: "rule-1" };
            if (cleanTable === "enterprise") return { employee_quota_monthly_from: null };
            return undefined;
          },
          executeTakeFirstOrThrow: async () => {
            if (cleanTable === "enterprise") {
              return { timezone: "Asia/Shanghai", employee_quota_monthly_from: null };
            }
            if (cleanTable === "principal_access_config_state") {
              return { config_version: configVersion };
            }
            if (cleanTable === "employee_model_rule_version") {
              return { id: "rv-1", rule_id: "rule-1" };
            }
            return { id: "row-1" };
          },
        };
        return chain;
      },
      insertInto: (table: string) => ({
        values: (vals: Record<string, unknown>) => {
          const op = {
            onConflict: () => op,
            returning: () => op,
            returningAll: () => op,
            execute: async () => {
              if (table === "space_principal_binding") {
                binding = {
                  enterprise_id: String(vals.enterprise_id),
                  principal_id: String(vals.principal_id),
                  issuer: String(vals.issuer),
                  account_id: String(vals.account_id),
                  account_status: (vals.account_status as "active" | "disabled") ?? "active",
                  default_access_init_status:
                    (vals.default_access_init_status as "PENDING" | "APPLIED" | "SKIPPED_ADMIN_CONFIGURED") ??
                    "PENDING",
                  default_access_init_error: (vals.default_access_init_error as string | null) ?? null,
                  default_access_initialized_at:
                    (vals.default_access_initialized_at as Date | null) ?? null,
                  default_access_brand_states:
                    typeof vals.default_access_brand_states === "string"
                      ? (JSON.parse(vals.default_access_brand_states) as Record<
                          string,
                          SpaceDefaultAccessBrandState
                        >)
                      : ((vals.default_access_brand_states as Record<
                          string,
                          SpaceDefaultAccessBrandState
                        >) ?? {}),
                };
              }
              if (table === "principal_access_idempotency") {
                if (failPutError) throw failPutError;
                putCalls.push(vals);
              }
              return [];
            },
            executeTakeFirstOrThrow: async () => {
              if (table === "principal") {
                return { id: PRI_ID, status: "ACTIVE", archived_at: null };
              }
              if (table === "principal_grant") {
                if (failPutError) throw failPutError;
                existingGrant = true;
                putCalls.push(vals);
                return { id: "grant-created-1" };
              }
              return { id: "created-1" };
            },
          };
          return op;
        },
      }),
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => {
          const op = {
            where: () => op,
            execute: async () => {
              if (table === "space_principal_binding" && binding) {
                binding = {
                  ...binding,
                  ...(vals.default_access_init_status !== undefined
                    ? {
                        default_access_init_status: vals.default_access_init_status as
                          | "PENDING"
                          | "APPLIED"
                          | "SKIPPED_ADMIN_CONFIGURED",
                      }
                    : {}),
                  ...(vals.default_access_init_error !== undefined
                    ? { default_access_init_error: vals.default_access_init_error as string | null }
                    : {}),
                  ...(vals.default_access_initialized_at !== undefined
                    ? { default_access_initialized_at: vals.default_access_initialized_at as Date | null }
                    : {}),
                  ...(vals.default_access_brand_states !== undefined
                    ? {
                        default_access_brand_states:
                          typeof vals.default_access_brand_states === "string"
                            ? (JSON.parse(vals.default_access_brand_states) as Record<
                                string,
                                SpaceDefaultAccessBrandState
                              >)
                            : (vals.default_access_brand_states as Record<
                                string,
                                SpaceDefaultAccessBrandState
                              >),
                      }
                    : {}),
                };
              }
              if (table === "principal_access_config_state" && typeof vals.config_version === "number") {
                hasStateRow = true;
                configVersion = vals.config_version;
              }
              return [];
            },
          };
          return op;
        },
      }),
      deleteFrom: () => ({
        where: () => ({
          where: () => ({
            executeTakeFirst: async () => ({ numDeletedRows: 0n }),
            execute: async () => [],
          }),
        }),
      }),
      transaction: () => ({
        setIsolationLevel: () => ({
          execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
            fn(dbObj as unknown as Transaction<Database>),
        }),
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(dbObj as unknown as Transaction<Database>),
      }),
    };
    attachExecutor(dbObj, async () => ({ rows: [] }));

    return {
      db: dbObj as unknown as Kysely<Database>,
      getBinding: () => binding,
      putCalls,
      setHasActiveAdmin: (v: boolean) => {
        hasActiveAdmin = v;
      },
      setReadyModels: (m: typeof readyModels) => {
        readyModels = m;
      },
      setFailPutError: (e: Error | null) => {
        failPutError = e;
      },
      setAdminConfigured: (flags: { configVersion?: number; disabledModel?: boolean; grant?: boolean }) => {
        if (flags.configVersion !== undefined) {
          configVersion = flags.configVersion;
          hasStateRow = configVersion > 1;
        }
        if (flags.disabledModel !== undefined) hasDisabledModel = flags.disabledModel;
        if (flags.grant !== undefined) existingGrant = flags.grant;
      },
    };
  }

  it("R5: 首个就绪模型为 CODING_PLAN 且混合 API 时，applyDefaultSpaceAccessTemplate 启用所有就绪模型且写入 1 亿 RAW_TOKEN", async () => {
    const fx = makeLifecycleMockDb({
      hasBindingInitially: true,
      readyModels: [
        { unified_model_id: "um-glm-cp", alias: "ql-glm-5.2", provider_code: "GLM", mode: "CODING_PLAN", ready: true },
        { unified_model_id: "um-glm-api", alias: "glm-4", provider_code: "GLM", mode: "API", ready: true },
      ],
    });
    const spyPut = vi.spyOn(PrincipalAccessConfigRepository.prototype, "put").mockResolvedValue({
      config_version: 2,
      changes: { pools_added: ["GLM"], pools_updated: [], pools_closed: [] },
      takeover: { cleared_manual: 0 },
    });

    try {
      const res = await applyDefaultSpaceAccessTemplate(fx.db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        env: { SPACE_DEFAULT_ACCESS_POOLS_JSON: JSON.stringify([{ provider_code: "GLM", quota_value: "100000000" }]) },
      });
      expect(res).toMatchObject({ status: "APPLIED", applied: true, error: null });
      expect(res.brandStates.zhipu?.status).toBe("APPLIED");
      expect(spyPut).toHaveBeenCalledTimes(1);
      expect(spyPut.mock.calls[0]?.[0]?.pools).toEqual([
        {
          provider_code: "GLM",
          quota_value: 100_000_000n,
          allow_overage: false,
          valid_until: null,
          enabled_model_ids: ["um-glm-cp", "um-glm-api"],
        },
      ]);
    } finally {
      spyPut.mockRestore();
    }
  });

  it("R6: 首次无就绪模型或抛 DB 异常时保持 PENDING 并持久化错误（不吞错），恢复后幂等补偿成功", async () => {
    const fx = makeLifecycleMockDb({
      hasBindingInitially: false,
      readyModels: [],
    });

    // 1. 首次创建主体但无就绪模型 -> PENDING + 记录原因
    const first = await ensurePersonalPrincipalPg(fx.db, {
      enterpriseId: ENT_ID,
      issuer: "https://space.test",
      accountId: "acc-1",
      displayLabel: "u***@test.com",
      accountStatus: "active",
    });
    expect(first.created).toBe(true);
    expect(first.default_access_init_status).toBe("PENDING");
    expect(first.default_access_init_error).toBe("no_ready_models");
    expect(fx.getBinding()?.default_access_init_status).toBe("PENDING");
    expect(fx.getBinding()?.default_access_init_error).toBe("no_ready_models");

    // 2. 模型就绪但 put 抛 DB 故障 -> 不吞异常，持久化错误并保持 PENDING
    fx.setReadyModels([
      { unified_model_id: "um-ds", alias: "qianliu-deepseek", provider_code: "DeepSeek", mode: "API", ready: true },
      { unified_model_id: "um-glm", alias: "ql-glm-5.2", provider_code: "GLM", mode: "CODING_PLAN", ready: true },
    ]);
    const spyPut = vi
      .spyOn(PrincipalAccessConfigRepository.prototype, "put")
      .mockRejectedValueOnce(new Error("db connection lost"))
      .mockResolvedValueOnce({
        config_version: 2,
        changes: { pools_added: ["DeepSeek", "GLM"], pools_updated: [], pools_closed: [] },
        takeover: { cleared_manual: 0 },
      });

    try {
      await expect(
        ensurePersonalDefaultAccessPg(fx.db, {
          enterpriseId: ENT_ID,
          principalId: PRI_ID,
        }),
      ).rejects.toThrow("db connection lost");
      expect(fx.getBinding()?.default_access_init_status).toBe("PENDING");
      expect(fx.getBinding()?.default_access_init_error).toBe("db connection lost");

      // 3. 恢复后再次调用 ensurePersonalPrincipalPg（created=false）完成幂等补偿
      const retry = await ensurePersonalPrincipalPg(fx.db, {
        enterpriseId: ENT_ID,
        issuer: "https://space.test",
        accountId: "acc-1",
        displayLabel: "u***@test.com",
        accountStatus: "active",
      });
      expect(retry.created).toBe(false);
      expect(retry.default_access_init_status).toBe("APPLIED");
      expect(retry.default_access_init_error).toBeNull();
      expect(fx.getBinding()?.default_access_init_status).toBe("APPLIED");
      expect(fx.getBinding()?.default_access_initialized_at).not.toBeNull();

      // 4. 已 APPLIED 后再次调用补偿幂等返回，不再重复调用 put()
      const idem = await ensurePersonalDefaultAccessPg(fx.db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
      });
      expect(idem).toMatchObject({
        status: "APPLIED",
        applied: false,
        reason: "already_initialized",
        error: null,
      });
      expect(spyPut).toHaveBeenCalledTimes(2);
    } finally {
      spyPut.mockRestore();
    }
  });

  it("R6: 管理员已人工配置（config_version>1 或存在禁用模型/池）时标记 SKIPPED_ADMIN_CONFIGURED 且不覆盖", async () => {
    const fx = makeLifecycleMockDb({
      hasBindingInitially: true,
      readyModels: [
        { unified_model_id: "um-ds-1", alias: "qianliu-deepseek", provider_code: "DeepSeek", mode: "API", ready: true },
        { unified_model_id: "um-glm-1", alias: "ql-glm-5.2", provider_code: "GLM", mode: "CODING_PLAN", ready: true },
      ],
      configVersion: 2,
      hasDisabledModel: true,
    });
    const spyPut = vi.spyOn(PrincipalAccessConfigRepository.prototype, "put");

    try {
      const res = await ensurePersonalDefaultAccessPg(fx.db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
      });
      expect(res).toMatchObject({
        status: "SKIPPED_ADMIN_CONFIGURED",
        applied: false,
        reason: "admin_configured",
        error: null,
      });
      expect(fx.getBinding()?.default_access_init_status).toBe("SKIPPED_ADMIN_CONFIGURED");
      expect(fx.getBinding()?.default_access_init_error).toBeNull();
      expect(spyPut).not.toHaveBeenCalled();
    } finally {
      spyPut.mockRestore();
    }
  });

  it("F4: 双品牌部分初始化保持 PENDING，管理员调额与禁用模型后补齐缺失品牌且不覆盖管理员改动", async () => {
    const fx = makeLifecycleMockDb({
      hasBindingInitially: true,
      readyModels: [
        { unified_model_id: "um-ds-chat", alias: "qianliu-deepseek", provider_code: "DeepSeek", mode: "API", ready: true },
        { unified_model_id: "um-ds-reasoner", alias: "deepseek-reasoner", provider_code: "DeepSeek", mode: "API", ready: true },
      ],
    });

    const spyPut = vi
      .spyOn(PrincipalAccessConfigRepository.prototype, "put")
      .mockResolvedValue({
        config_version: 2,
        changes: { pools_added: ["DeepSeek"], pools_updated: [], pools_closed: [] },
        takeover: { cleared_manual: 0 },
      });

    try {
      // 1. 仅 DeepSeek 就绪，GLM 未就绪 -> DeepSeek APPLIED，GLM PENDING，整体仍为 PENDING
      const first = await ensurePersonalDefaultAccessPg(fx.db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
      });
      expect(first.status).toBe("PENDING");
      expect(first.applied).toBe(true);
      expect(first.brandStates?.deepseek?.status).toBe("APPLIED");
      expect(first.brandStates?.zhipu?.status).toBe("PENDING");
      expect(fx.getBinding()?.default_access_init_status).toBe("PENDING");

      // 2. 模拟管理员将 DeepSeek 调低到 5000万并禁用 deepseek-reasoner（保留 deepseek-chat）
      const adminReadSpy = vi
        .spyOn(PrincipalAccessConfigRepository.prototype, "read")
        .mockResolvedValue({
          principal: { id: PRI_ID, name: "User", status: "ACTIVE", department_label: null },
          key: {
            key_prefix: "ql-space-sys",
            status: "ACTIVE",
            created_at: new Date(),
            authorization_status: "AUTHORIZED",
          },
          providers: [
            {
              provider_code: "DeepSeek",
              provider_name: "DeepSeek",
              pool: {
                grant_id: "g-ds",
                quota_value: "50000000",
                quota_used: "0",
                allow_overage: false,
                valid_until: null,
                source: "MANAGED_SINGLE",
                over_limit: false,
              },
              models: [
                {
                  unified_model_id: "um-ds-chat",
                  display_name: "DeepSeek Chat",
                  alias: "qianliu-deepseek",
                  provider_resource_id: "res-0",
                  resource_name: "DS Res",
                  resource_mode: "API",
                  ready: true,
                  unavailable_reasons: [],
                  enabled: true,
                },
                {
                  unified_model_id: "um-ds-reasoner",
                  display_name: "DeepSeek Reasoner",
                  alias: "deepseek-reasoner",
                  provider_resource_id: "res-0",
                  resource_name: "DS Res",
                  resource_mode: "API",
                  ready: true,
                  unavailable_reasons: [],
                  enabled: false, // 管理员已禁用
                },
              ],
            },
            {
              provider_code: "GLM",
              provider_name: "GLM",
              pool: null,
              models: [
                {
                  unified_model_id: "um-glm-cp",
                  display_name: "GLM 5.2",
                  alias: "ql-glm-5.2",
                  provider_resource_id: "res-2",
                  resource_name: "GLM Res",
                  resource_mode: "CODING_PLAN",
                  ready: true,
                  unavailable_reasons: [],
                  enabled: false,
                },
              ],
            },
          ],
          summary: { total_quota: null, quota_aggregation: "PER_PROVIDER", provider_count: 1, model_count: 1 },
          manual_pending_takeover: [],
          config_version: 3,
        });

      try {
        // GLM 恢复就绪后再次补偿 -> 仅补齐 GLM，完整保留 DeepSeek 的 5000万 与禁用开关，整体变为 APPLIED
        const second = await ensurePersonalDefaultAccessPg(fx.db, {
          enterpriseId: ENT_ID,
          principalId: PRI_ID,
        });
        expect(second.status).toBe("APPLIED");
        expect(second.applied).toBe(true);
        expect(second.brandStates?.zhipu?.status).toBe("APPLIED");
        expect(fx.getBinding()?.default_access_init_status).toBe("APPLIED");
        expect(spyPut).toHaveBeenCalledTimes(2);
        expect(spyPut.mock.calls[1]?.[0]).toMatchObject({
          expectedVersion: 3,
          idempotencyKey: `space-init:${PRI_ID}:v3:zhipu`,
          pools: [
            {
              provider_code: "DeepSeek",
              quota_value: 50_000_000n,
              enabled_model_ids: ["um-ds-chat"], // um-ds-reasoner 绝不被重新打开
            },
            {
              provider_code: "GLM",
              quota_value: 100_000_000n,
              enabled_model_ids: ["um-glm-cp"],
            },
          ],
        });

        // 3. 再次调用幂等早退
        const third = await ensurePersonalDefaultAccessPg(fx.db, {
          enterpriseId: ENT_ID,
          principalId: PRI_ID,
        });
        expect(third.status).toBe("APPLIED");
        expect(third.applied).toBe(false);
        expect(spyPut).toHaveBeenCalledTimes(2);
      } finally {
        adminReadSpy.mockRestore();
      }
    } finally {
      spyPut.mockRestore();
    }
  });
});

describe("R1: checkPersonalPoolGuardPg 与 filterIsolatedResourcesForPersonalPg", () => {
  function makeGuardMockDb(opts: {
    breakers?: Array<Record<string, unknown>>;
    inflightCnt?: string;
    rpmCnt?: string;
    dailySettledCny?: string;
    monthlySettledCny?: string;
    brandDailySettledCny?: string;
    brandDailySettledPlan?: string;
    legacyUnresolvedCny?: string;
    legacyBrandUnresolvedCny?: string;
    legacyBrandUnresolvedPlan?: string;
    policies?: Array<Record<string, unknown>>;
    snapshots?: Record<string, { collected_at: Date; balance_updated_at: Date | null; current_balance: string | null; remaining_quota: string | null }>;
    leasesByResource?: Record<string, string>;
    rpmByResource?: Record<string, string>;
    entConsumeByResource?: Record<string, { ent_cny: string; ent_plan: string; has_uncertain_api: boolean }>;
    billingRules?: Array<Record<string, unknown>>;
  }) {
    const dbObj = {
      selectFrom: (table: string) => {
        const cleanTable = table.split(/\s+/)[0]!;
        let targetResourceId = "";
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          where: (col: unknown, _op: unknown, val: unknown) => {
            if (col === "provider_resource_id" && typeof val === "string") {
              targetResourceId = val;
            }
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          execute: async () => {
            if (cleanTable === "space_circuit_breaker") return opts.breakers ?? [];
            if (cleanTable === "space_provider_isolation_policy") return opts.policies ?? [];
            if (cleanTable === "billing_rule") return opts.billingRules ?? [];
            return [];
          },
          executeTakeFirst: async () => {
            if (cleanTable === "provider_resource_operating_snapshot") {
              return opts.snapshots?.[targetResourceId];
            }
            return undefined;
          },
        };
        return chain;
      },
      executeQuery: async (compiled: CompiledQuery) => {
        const querySql = compiled.sql;
        if (querySql.includes("FROM ai_request r")) {
          return {
            rows: [
              {
                inflight_cnt: opts.inflightCnt ?? "0",
                rpm_cnt: opts.rpmCnt ?? "0",
              },
            ],
          };
        }
        if (querySql.includes("FROM ledger_line ll") && querySql.includes("daily_settled_cny")) {
          return {
            rows: [
              {
                daily_settled_cny: opts.dailySettledCny ?? "0",
                monthly_settled_cny: opts.monthlySettledCny ?? "0",
                brand_daily_settled_cny: opts.brandDailySettledCny ?? "0",
                brand_daily_settled_plan: opts.brandDailySettledPlan ?? "0",
              },
            ],
          };
        }
        if (querySql.includes("FROM space_usage_attempt sua")) {
          return {
            rows: [
              {
                legacy_inflight_cnt: "0",
                legacy_rpm_cnt: "0",
                unresolved_cny: opts.legacyUnresolvedCny ?? "0",
                brand_unresolved_cny: opts.legacyBrandUnresolvedCny ?? "0",
                brand_unresolved_plan: opts.legacyBrandUnresolvedPlan ?? "0",
                legacy_daily_settled_cny: "0",
                legacy_monthly_settled_cny: "0",
                legacy_brand_daily_settled_cny: "0",
                legacy_brand_daily_settled_plan: "0",
              },
            ],
          };
        }
        if (querySql.includes("FROM concurrency_lease")) {
          const rid = compiled.parameters.find((p) => typeof p === "string" && p !== ENT_ID) as string;
          return { rows: [{ cnt: opts.leasesByResource?.[rid] ?? "0" }] };
        }
        if (querySql.includes("FROM upstream_attempt")) {
          const rid = compiled.parameters.find((p) => typeof p === "string" && p !== ENT_ID) as string;
          return { rows: [{ cnt: opts.rpmByResource?.[rid] ?? "0" }] };
        }
        if (querySql.includes("FROM space_usage_attempt") && !querySql.includes("legacy_inflight_cnt")) {
          return { rows: [{ cnt: "0", risk_cny: "0", risk_plan: "0" }] };
        }
        if (querySql.includes("p.type = 'PERSONAL'") && querySql.includes("p_cny")) {
          return { rows: [{ p_cny: "0", p_plan: "0" }] };
        }
        if (querySql.includes("p.type <> 'PERSONAL'")) {
          const rid = compiled.parameters.find((p) => typeof p === "string" && p !== ENT_ID) as string;
          return {
            rows: [
              opts.entConsumeByResource?.[rid] ?? {
                ent_cny: "0",
                ent_plan: "0",
                has_uncertain_api: false,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    attachExecutor(dbObj, dbObj.executeQuery);
    return dbObj as unknown as Kysely<Database>;
  }

  it("resolveSpaceBrandFromProvider 正确映射 DeepSeek / GLM / Zhipu", () => {
    expect(resolveSpaceBrandFromProvider("DeepSeek")).toBe("deepseek");
    expect(resolveSpaceBrandFromProvider("GLM")).toBe("zhipu");
    expect(resolveSpaceBrandFromProvider("zhipu")).toBe("zhipu");
    expect(resolveSpaceBrandFromProvider("kimi")).toBeNull();
  });

  it("checkPersonalPoolGuardPg 拦截空预算、熔断、并发/RPM 超限及预算上限", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    await expect(
      checkPersonalPoolGuardPg(makeGuardMockDb({}), {
        enterpriseId: ENT_ID,
        providerCode: "DeepSeek",
        poolBudget: null,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 全局熔断
    await expect(
      checkPersonalPoolGuardPg(
        makeGuardMockDb({
          breakers: [{ id: "brk-1", scope: "PERSONAL_GLOBAL_POOL_BREAKER", brand_id: null, principal_id: null }],
        }),
        { enterpriseId: ENT_ID, providerCode: "DeepSeek", poolBudget: makeBudget(), now },
      ),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 品牌熔断仅阻断对应品牌
    const brandBreakerDb = makeGuardMockDb({
      breakers: [{ id: "brk-2", scope: "CHANNEL_OR_BRAND_POOL_BREAKER", brand_id: "deepseek", principal_id: null }],
    });
    await expect(
      checkPersonalPoolGuardPg(brandBreakerDb, {
        enterpriseId: ENT_ID,
        providerCode: "DeepSeek",
        poolBudget: makeBudget(),
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });
    await expect(
      checkPersonalPoolGuardPg(brandBreakerDb, {
        enterpriseId: ENT_ID,
        providerCode: "GLM",
        poolBudget: makeBudget(),
        now,
      }),
    ).resolves.toBeUndefined();

    // 并发/RPM 超限
    await expect(
      checkPersonalPoolGuardPg(makeGuardMockDb({ inflightCnt: "5" }), {
        enterpriseId: ENT_ID,
        providerCode: "DeepSeek",
        poolBudget: makeBudget({ maxConcurrency: 5 }),
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 429, code: "PERSONAL_RATE_LIMITED" });

    // 品牌日计划配额超限
    await expect(
      checkPersonalPoolGuardPg(makeGuardMockDb({ brandDailySettledPlan: "950" }), {
        enterpriseId: ENT_ID,
        providerCode: "GLM",
        poolBudget: makeBudget({ zhipuDailyPlanQuotaCap: 1000n }),
        estimatedPlanQuota: 51n,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 正常预算放行
    await expect(
      checkPersonalPoolGuardPg(makeGuardMockDb({ dailySettledCny: "100000" }), {
        enterpriseId: ENT_ID,
        providerCode: "DeepSeek",
        poolBudget: makeBudget(),
        estimatedCostCnyMicro: 1000n,
        now,
      }),
    ).resolves.toBeUndefined();
  });

  it("filterIsolatedResourcesForPersonalPg 严格过滤未隔离/过期/触底资源，放行合格隔离资源", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    // 无任何隔离策略（如纯企业共享资源）返回空集合
    const empty = await filterIsolatedResourcesForPersonalPg(makeGuardMockDb({ policies: [] }), {
      enterpriseId: ENT_ID,
      candidateResourceIds: ["res-enterprise-only"],
      providerCode: "DeepSeek",
      now,
    });
    expect(empty.size).toBe(0);

    // 混合 DEDICATED 与 SHARED_UPSTREAM_POOL（其中 SHARED 因快照余额扣除企业保留底线后不足而被过滤）
    const filteredBlocked = await filterIsolatedResourcesForPersonalPg(
      makeGuardMockDb({
        policies: [
          {
            provider_resource_id: RES_DEDICATED,
            brand_id: "deepseek",
            resource_mode: "API",
            concurrency_limit: 10,
            isolation_tier: "DEDICATED_UPSTREAM_ACCOUNT",
            enterprise_reserved_balance_floor: 0n,
            enterprise_reserved_plan_quota: 0n,
            enterprise_reserved_concurrency: 0,
            enterprise_reserved_rpm: 0,
          },
          {
            provider_resource_id: RES_SHARED,
            brand_id: "deepseek",
            resource_mode: "API",
            concurrency_limit: 10,
            isolation_tier: "SHARED_UPSTREAM_POOL",
            enterprise_reserved_balance_floor: 100_000_000n, // 100 CNY floor
            enterprise_reserved_plan_quota: 0n,
            enterprise_reserved_concurrency: 2,
            enterprise_reserved_rpm: 5,
          },
        ],
        snapshots: {
          [RES_SHARED]: {
            collected_at: new Date(now.getTime() - 60_000),
            balance_updated_at: new Date(now.getTime() - 60_000),
            current_balance: "100.000000", // exact floor -> blocked
            remaining_quota: null,
          },
        },
      }),
      {
        enterpriseId: ENT_ID,
        candidateResourceIds: [RES_DEDICATED, RES_SHARED],
        providerCode: "DeepSeek",
        poolBudget: makeBudget(),
        now,
      },
    );
    expect([...filteredBlocked]).toEqual([RES_DEDICATED]);

    // SHARED 水位充足时两者皆通过
    const filteredPassed = await filterIsolatedResourcesForPersonalPg(
      makeGuardMockDb({
        policies: [
          {
            provider_resource_id: RES_DEDICATED,
            brand_id: "deepseek",
            resource_mode: "API",
            concurrency_limit: 10,
            isolation_tier: "DEDICATED_UPSTREAM_ACCOUNT",
            enterprise_reserved_balance_floor: 0n,
            enterprise_reserved_plan_quota: 0n,
            enterprise_reserved_concurrency: 0,
            enterprise_reserved_rpm: 0,
          },
          {
            provider_resource_id: RES_SHARED,
            brand_id: "deepseek",
            resource_mode: "API",
            concurrency_limit: 10,
            isolation_tier: "SHARED_UPSTREAM_POOL",
            enterprise_reserved_balance_floor: 100_000_000n,
            enterprise_reserved_plan_quota: 0n,
            enterprise_reserved_concurrency: 2,
            enterprise_reserved_rpm: 5,
          },
        ],
        snapshots: {
          [RES_SHARED]: {
            collected_at: new Date(now.getTime() - 60_000),
            balance_updated_at: new Date(now.getTime() - 60_000),
            current_balance: "150.000000",
            remaining_quota: null,
          },
        },
      }),
      {
        enterpriseId: ENT_ID,
        candidateResourceIds: [RES_DEDICATED, RES_SHARED],
        providerCode: "DeepSeek",
        poolBudget: makeBudget(),
        now,
      },
    );
    expect([...filteredPassed]).toEqual([RES_DEDICATED, RES_SHARED]);
  });
});

describe("F1: reservePersonalPoolBudgetPg / settlePersonalPoolBudgetPg 原子总盘预占与 UNKNOWN_HELD 风险留存", () => {
  it("并发总预算仅容 1 笔时，原子预占放行第 1 笔并拒绝第 2 笔；UNKNOWN_HELD 持续占位；RELEASED 释放后恢复", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    type ResRow = {
      id: string;
      enterprise_id: string;
      principal_id: string;
      ai_request_id: string;
      attempt_no: number;
      upstream_attempt_id: string | null;
      brand_id: "deepseek" | "zhipu" | null;
      provider_code: string;
      resource_mode: "API" | "CODING_PLAN";
      reserved_cost_cny_micro: bigint;
      reserved_plan_quota: bigint;
      status: "HELD" | "SETTLED" | "RELEASED" | "UNKNOWN_HELD";
    };
    const rows: ResRow[] = [];
    let advisoryLocked = 0;

    const dbObj = {
      selectFrom: (table: string) => {
        const cleanTable = table.split(/\s+/)[0]!;
        const wheres: Array<{ col: unknown; val: unknown }> = [];
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          where: (col: unknown, _op: unknown, val: unknown) => {
            wheres.push({ col, val });
            return chain;
          },
          forUpdate: () => chain,
          execute: async () => [],
          executeTakeFirst: async () => {
            if (cleanTable === "space_unified_budget_reservation") {
              const idFilter = wheres.find((w) => w.col === "id")?.val;
              if (idFilter) return rows.find((r) => r.id === idFilter);
              const reqFilter = wheres.find((w) => w.col === "ai_request_id")?.val;
              const attFilter = wheres.find((w) => w.col === "attempt_no")?.val;
              return rows.find((r) => r.ai_request_id === reqFilter && r.attempt_no === attFilter);
            }
            return undefined;
          },
        };
        return chain;
      },
      insertInto: (table: string) => ({
        values: (vals: Record<string, unknown>) => ({
          returningAll: () => ({
            executeTakeFirstOrThrow: async () => {
              if (table === "space_unified_budget_reservation") {
                const created: ResRow = {
                  id: `resv-${rows.length + 1}`,
                  enterprise_id: String(vals.enterprise_id),
                  principal_id: String(vals.principal_id),
                  ai_request_id: String(vals.ai_request_id),
                  attempt_no: Number(vals.attempt_no),
                  upstream_attempt_id: (vals.upstream_attempt_id as string | null) ?? null,
                  brand_id: (vals.brand_id as "deepseek" | "zhipu" | null) ?? null,
                  provider_code: String(vals.provider_code),
                  resource_mode: vals.resource_mode as "API" | "CODING_PLAN",
                  reserved_cost_cny_micro: BigInt(vals.reserved_cost_cny_micro as bigint),
                  reserved_plan_quota: BigInt((vals.reserved_plan_quota as bigint | undefined) ?? 0n),
                  status: vals.status as ResRow["status"],
                };
                rows.push(created);
                return created;
              }
              return {};
            },
          }),
        }),
      }),
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => ({
          where: (_col: unknown, _op: unknown, idVal: unknown) => ({
            execute: async () => {
              if (table === "space_unified_budget_reservation") {
                const target = rows.find((r) => r.id === idVal);
                if (target) {
                  if (vals.status) target.status = vals.status as ResRow["status"];
                  if (vals.upstream_attempt_id !== undefined) {
                    target.upstream_attempt_id = vals.upstream_attempt_id as string | null;
                  }
                }
              }
              return [];
            },
          }),
        }),
      }),
      transaction: () => ({
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(dbObj as unknown as Transaction<Database>),
      }),
    };

    attachExecutor(dbObj, async (compiled: CompiledQuery) => {
      if (compiled.sql.includes("pg_advisory_xact_lock")) {
        advisoryLocked += 1;
        return { rows: [{ pg_advisory_xact_lock: "" }] };
      }
      if (compiled.sql.includes("FROM space_unified_budget_reservation subr")) {
        // 若传入排除自身的参数，过滤对应 HELD 行
        const activeRows = rows.filter((r) => r.status === "HELD" || r.status === "UNKNOWN_HELD");
        const heldCny = activeRows.reduce((s, r) => s + r.reserved_cost_cny_micro, 0n);
        const heldPlan = activeRows.reduce((s, r) => s + r.reserved_plan_quota, 0n);
        return {
          rows: [
            {
              res_inflight_cnt: String(rows.filter((r) => r.status === "HELD").length),
              res_unresolved_cny: String(heldCny),
              res_brand_unresolved_cny: String(heldCny),
              res_brand_unresolved_plan: String(heldPlan),
            },
          ],
        };
      }
      if (compiled.sql.includes("FROM ai_request r")) {
        return { rows: [{ inflight_cnt: "0", rpm_cnt: "0" }] };
      }
      if (compiled.sql.includes("FROM ledger_line ll")) {
        return {
          rows: [
            {
              daily_settled_cny: "0",
              monthly_settled_cny: "0",
              brand_daily_settled_cny: "0",
              brand_daily_settled_plan: "0",
            },
          ],
        };
      }
      if (compiled.sql.includes("FROM space_usage_attempt sua")) {
        return {
          rows: [
            {
              legacy_inflight_cnt: "0",
              legacy_rpm_cnt: "0",
              unresolved_cny: "0",
              brand_unresolved_cny: "0",
              brand_unresolved_plan: "0",
              legacy_daily_settled_cny: "0",
              legacy_monthly_settled_cny: "0",
              legacy_brand_daily_settled_cny: "0",
              legacy_brand_daily_settled_plan: "0",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const db = dbObj as unknown as Kysely<Database>;
    const budget = makeBudget({
      dailyCostCapCnyMicro: 8_094n,
      monthlyCostCapCnyMicro: 100_000n,
      deepseekDailyCapCnyMicro: 8_094n,
    });

    // 1. 第 1 笔预占 8094 成功
    const r1 = await reservePersonalPoolBudgetPg(db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      aiRequestId: "00000000-0000-4000-8000-000000000201",
      attemptNo: 1,
      providerCode: "DeepSeek",
      resourceMode: "API",
      poolBudget: budget,
      estimatedCostCnyMicro: 8_094n,
      estimatedPlanQuota: 0n,
      now,
    });
    expect(advisoryLocked).toBe(1);
    expect(r1.reservedCostCnyMicro).toBe(8_094n);

    // 2. 第 2 笔不同 request_id 在第 1 笔 HELD 期间尝试预占 8094 -> 必须 503 拒绝
    await expect(
      reservePersonalPoolBudgetPg(db, {
        enterpriseId: ENT_ID,
        principalId: PRI_ID,
        aiRequestId: "00000000-0000-4000-8000-000000000202",
        attemptNo: 1,
        providerCode: "DeepSeek",
        resourceMode: "API",
        poolBudget: budget,
        estimatedCostCnyMicro: 8_094n,
        estimatedPlanQuota: 0n,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 3. 第 1 笔转为 UNKNOWN_HELD 后，仍保留保守风险并阻止第 2 笔超额进入
    const unknownRes = await settlePersonalPoolBudgetPg(db, {
      reservationId: r1.reservationId,
      outcome: "UNKNOWN_HELD",
      upstreamAttemptId: "ua-1",
      now,
    });
    expect(unknownRes).toEqual({ updated: true, status: "UNKNOWN_HELD" });
    await expect(
      checkPersonalPoolGuardPg(db, {
        enterpriseId: ENT_ID,
        providerCode: "DeepSeek",
        poolBudget: budget,
        estimatedCostCnyMicro: 1n,
        now,
      }),
    ).rejects.toMatchObject({ httpStatus: 503, code: "PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE" });

    // 4. 新开一笔并 RELEASED 后，释放额度
    const r3 = await reservePersonalPoolBudgetPg(db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      aiRequestId: "00000000-0000-4000-8000-000000000203",
      attemptNo: 1,
      providerCode: "DeepSeek",
      resourceMode: "API",
      poolBudget: makeBudget({ dailyCostCapCnyMicro: 20_000n, deepseekDailyCapCnyMicro: 20_000n }),
      estimatedCostCnyMicro: 5_000n,
      estimatedPlanQuota: 0n,
      now,
    });
    const released = await settlePersonalPoolBudgetPg(db, {
      reservationId: r3.reservationId,
      outcome: "RELEASED",
      now,
    });
    expect(released).toEqual({ updated: true, status: "RELEASED" });
    // 终态不被覆盖
    const noOverwrite = await settlePersonalPoolBudgetPg(db, {
      reservationId: r3.reservationId,
      outcome: "SETTLED",
      now,
    });
    expect(noOverwrite).toEqual({ updated: false, status: "RELEASED" });
  });
});

describe("F3: PERSONAL 同月旧账 space_entitlement_period 幂等导入与共享剩余额度", () => {
  it("同月旧账已用 1 亿或含 active_reserved_tokens 时，ensureCurrentQuotaPeriod / getPersonalQuotaAvailabilityPg / reserveEmployeeQuota 协同扣减且不双算", async () => {
    const now = new Date("2026-12-10T10:00:00+08:00");
    let periodRow = {
      id: "period-f3",
      enterprise_id: ENT_ID,
      principal_id: PRI_ID,
      provider: "DeepSeek",
      period_key: "2026-12",
      period_start: new Date("2026-11-30T16:00:00.000Z"),
      period_end: new Date("2026-12-31T16:00:00.000Z"),
      timezone: "Asia/Shanghai",
      quota_basis: "RAW_TOKEN" as const,
      limit_value: 100_000_000n,
      used_value: 0n,
      reserved_value: 0n,
      legacy_imported_tokens: 0n,
      allow_overage: false,
      open_grant_version: 1,
      quality: "COMPLETE" as const,
      limit_updated_at: now,
      created_at: now,
      updated_at: now,
    };
    const legacyRow = {
      actual_deducted_tokens: 90_000_000n,
      estimated_writeoff_deducted_tokens: 0n,
      adjustments_tokens: 0n,
      active_reserved_tokens: 10_000_000n,
    };

    const dbObj = {
      selectFrom: (table: string) => {
        const chain = {
          select: () => chain,
          selectAll: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          forUpdate: () => chain,
          execute: async () => {
            if (table === "principal_grant") {
              return [
                {
                  id: "grant-f3",
                  enterprise_id: ENT_ID,
                  principal_id: PRI_ID,
                  provider: "DeepSeek",
                  pool_model_alias: "*",
                  status: "ACTIVE",
                  quota_value: 100_000_000n,
                  quota_basis: "RAW_TOKEN",
                  allow_overage: false,
                  version: 1,
                },
              ];
            }
            return [];
          },
          executeTakeFirst: async () => {
            if (table === "principal") {
              return { type: "PERSONAL", status: "ACTIVE", archived_at: null };
            }
            if (table === "principal_quota_period") return periodRow;
            if (table === "space_entitlement_period") return legacyRow;
            return undefined;
          },
          executeTakeFirstOrThrow: async () => {
            if (table === "enterprise") {
              return { timezone: "Asia/Shanghai", employee_quota_monthly_from: null };
            }
            if (table === "ai_request") return { principal_id: PRI_ID, status: "IN_PROGRESS" };
            if (table === "principal_quota_period") return periodRow;
            return {};
          },
        };
        return chain;
      },
      updateTable: (table: string) => ({
        set: (vals: Record<string, unknown>) => {
          const op = {
            where: () => op,
            returningAll: () => op,
            executeTakeFirstOrThrow: async () => {
              if (table === "principal_quota_period") {
                periodRow = { ...periodRow, ...vals };
              }
              return periodRow;
            },
          };
          return op;
        },
      }),
      transaction: () => ({
        execute: async <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
          fn(dbObj as unknown as Transaction<Database>),
      }),
    };
    const db = dbObj as unknown as Kysely<Database>;

    // 1. 首次同步：90M 旧实际扣减被幂等导入 used_value，legacy_imported_tokens=90M，10M 旧在途预占使可用余额为 0
    const avail1 = await getPersonalQuotaAvailabilityPg(db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "DeepSeek",
      now,
    });
    expect(avail1?.availableTokens).toBe(0n);
    expect(avail1?.legacyActiveReservedTokens).toBe(10_000_000n);
    expect(periodRow.used_value).toBe(90_000_000n);
    expect(periodRow.legacy_imported_tokens).toBe(90_000_000n);

    // 2. 幂等再次同步：绝不重复累加 used_value
    const synced2 = await syncLegacySpaceEntitlementsForPeriod(db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "DeepSeek",
      period: periodRow,
      now,
    });
    expect(synced2.period.used_value).toBe(90_000_000n);

    // 3. reserveEmployeeQuota 必须因 90M + 10M >= 100M 而拒绝
    const reserved = await new EmployeeQuotaRepository(db).reserveEmployeeQuota({
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "DeepSeek",
      modelAlias: "qianliu-deepseek",
      requestId: REQ_ID,
      attemptNo: 1,
      basis: "RAW_TOKEN",
      estimatedCost: 1n,
      now,
    });
    expect(reserved.mode).toBe("MONTHLY");
    expect(reserved.decision).toBe("REJECT_EXHAUSTED");

    // 4. 若旧账 active_reserved_tokens 释放为 0（仅剩 90M 已用），可用额度恢复为 10M
    legacyRow.active_reserved_tokens = 0n;
    const avail2 = await getPersonalQuotaAvailabilityPg(db, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "DeepSeek",
      now,
    });
    expect(avail2?.availableTokens).toBe(10_000_000n);

    // 5. EMPLOYEE 主体完全不受 space_entitlement_period 影响
    const empDbObj = {
      ...dbObj,
      selectFrom: (table: string) => {
        const empChain = {
          select: () => empChain,
          selectAll: () => empChain,
          innerJoin: () => empChain,
          where: () => empChain,
          orderBy: () => empChain,
          limit: () => empChain,
          forUpdate: () => empChain,
          execute: () => dbObj.selectFrom(table).execute(),
          executeTakeFirst: async () => {
            if (table === "principal") {
              return { type: "EMPLOYEE", status: "ACTIVE", archived_at: null };
            }
            if (table === "principal_quota_period") {
              return {
                ...periodRow,
                used_value: 100n,
                legacy_imported_tokens: 0n,
              };
            }
            return dbObj.selectFrom(table).executeTakeFirst();
          },
          executeTakeFirstOrThrow: async () => {
            if (table === "enterprise") {
              return {
                timezone: "Asia/Shanghai",
                employee_quota_monthly_from: new Date("2026-12-01T00:00:00+08:00"),
              };
            }
            return dbObj.selectFrom(table).executeTakeFirstOrThrow();
          },
        };
        return empChain;
      },
    } as unknown as Kysely<Database>;
    const empPeriod = await ensureCurrentQuotaPeriod(empDbObj, {
      enterpriseId: ENT_ID,
      principalId: PRI_ID,
      provider: "DeepSeek",
      now,
    });
    expect(empPeriod?.used_value).toBe(100n);
  });
});
