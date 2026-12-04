import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Kysely, Transaction } from "kysely";
import type { Database } from "../kysely.js";
import { PrincipalAccountingError, savePrincipalAccountingInTransaction } from "./principal-accounting.js";
import { GrantRepository, MonthlyQuotaRequiresPoolConfigurationError } from "./grant-repository.js";
import { PrincipalAccessConfigRepository } from "./principal-access-config-repository.js";
import { currentScope } from "./employee-quota-period-repository.js";

function mockDbWithPrincipalType(
  type: "EMPLOYEE" | "PROJECT" | "PERSONAL",
  monthlyFrom: Date | null = new Date("2026-01-01T00:00:00Z"),
) {
  const queryResult = {
    id: "00000000-0000-4000-8000-000000000001",
    enterprise_id: "00000000-0000-4000-8000-000000000010",
    type,
    name: "sp***@qianliu.com",
    status: "ACTIVE",
    department_label: null,
    archived_at: null,
    timezone: "Asia/Shanghai",
    employee_quota_monthly_from: monthlyFrom,
  };
  const chain = {
    select: () => chain,
    selectAll: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    forUpdate: () => chain,
    forKeyShare: () => chain,
    executeTakeFirst: async () => queryResult,
    executeTakeFirstOrThrow: async () => queryResult,
    execute: async () => [queryResult],
  };
  const dbObj = {
    selectFrom: () => chain,
    transaction: () => ({
      setIsolationLevel: () => ({ execute: (fn: (trx: Transaction<Database>) => unknown) => fn(dbObj as unknown as Transaction<Database>) }),
      execute: (fn: (trx: Transaction<Database>) => unknown) => fn(dbObj as unknown as Transaction<Database>),
    }),
  };
  return dbObj as unknown as Kysely<Database>;
}

describe("9.3 C-ENTERPRISE: 显式排除 PERSONAL 参与员工/项目分摊与授权", () => {
  it("principal-accounting 拒绝 PERSONAL 主体（不落入 PROJECT 分支）", async () => {
    const trx = mockDbWithPrincipalType("PERSONAL") as unknown as Transaction<Database>;
    await expect(
      savePrincipalAccountingInTransaction(trx, {
        enterpriseId: "00000000-0000-4000-8000-000000000010",
        principalId: "00000000-0000-4000-8000-000000000001",
        adminId: "00000000-0000-4000-8000-000000000099",
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(PrincipalAccountingError);
  });

  it("grant-repository / employee-quota 对 PERSONAL 与 EMPLOYEE 一视同仁，走统一厂商池月度接入配置", async () => {
    const db = mockDbWithPrincipalType("PERSONAL");
    await expect(
      new GrantRepository(db).create({
        enterprise_id: "00000000-0000-4000-8000-000000000010",
        principal_id: "00000000-0000-4000-8000-000000000001",
        provider: "deepseek",
        model_alias: "qianliu-deepseek",
        quota_value: 1000n,
      }),
    ).rejects.toBeInstanceOf(MonthlyQuotaRequiresPoolConfigurationError);

    const personalScope = await currentScope(db, {
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      principalId: "00000000-0000-4000-8000-000000000001",
      provider: "deepseek",
    });
    expect(personalScope).not.toBeNull();
    expect(personalScope?.principal.type).toBe("PERSONAL");

    const projectScope = await currentScope(mockDbWithPrincipalType("PROJECT"), {
      enterpriseId: "00000000-0000-4000-8000-000000000010",
      principalId: "00000000-0000-4000-8000-000000000001",
      provider: "deepseek",
    });
    expect(projectScope).toBeNull();

    // R2：PERSONAL 不受企业 employee_quota_monthly_from 为 NULL 或未来时间约束，始终解析自然月周期
    const personalNullFromScope = await currentScope(
      mockDbWithPrincipalType("PERSONAL", null),
      {
        enterpriseId: "00000000-0000-4000-8000-000000000010",
        principalId: "00000000-0000-4000-8000-000000000001",
        provider: "deepseek",
        now: new Date("2026-12-10T10:00:00Z"),
      },
    );
    expect(personalNullFromScope).not.toBeNull();
    expect(personalNullFromScope?.principal.type).toBe("PERSONAL");

    const employeeNullFromScope = await currentScope(
      mockDbWithPrincipalType("EMPLOYEE", null),
      {
        enterpriseId: "00000000-0000-4000-8000-000000000010",
        principalId: "00000000-0000-4000-8000-000000000001",
        provider: "deepseek",
        now: new Date("2026-12-10T10:00:00Z"),
      },
    );
    expect(employeeNullFromScope).toBeNull();

    // PrincipalAccessConfigRepository 已不再硬拒 PERSONAL 主体
    const configRepoSrc = await readFile(
      path.join(path.resolve(import.meta.dirname), "principal-access-config-repository.ts"),
      "utf8",
    );
    expect(configRepoSrc).not.toContain("个人主体不由企业接入配置管理");
    expect(PrincipalAccessConfigRepository).toBeTypeOf("function");
  });

  it("SQL 查询显式排除 PERSONAL 进入部门/项目分摊，并在经营总账中保留 PERSONAL 辨识", async () => {
    const repoDir = path.resolve(import.meta.dirname);
    const [allocExec, deptRules, financeProj, overages] = await Promise.all([
      readFile(path.join(repoDir, "project-allocation-execution.ts"), "utf8"),
      readFile(path.join(repoDir, "operating-department-rules.ts"), "utf8"),
      readFile(path.join(repoDir, "operating-bill-finance-projection.ts"), "utf8"),
      readFile(path.join(repoDir, "dashboard-overages.ts"), "utf8"),
    ]);
    expect(allocExec).toContain("WHERE source_principal_type IN ('EMPLOYEE', 'PROJECT')");
    expect(deptRules).toContain("subject.type IN ('EMPLOYEE', 'PROJECT')");
    expect(financeProj).toContain("WHEN source.type='PERSONAL' THEN 'PERSONAL'");
    expect(overages).toContain('where("principal.type", "in", ["EMPLOYEE", "PROJECT"])');
  });
});
