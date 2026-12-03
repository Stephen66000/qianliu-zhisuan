import { afterEach, describe, expect, it } from "vitest";
import { readSpaceConfig } from "@qianliu/config";
import { InMemorySpaceStore } from "@qianliu/database";
import { buildSpaceControlApiApp } from "../space/index.js";

const ENT_ID = "00000000-0000-4000-8000-000000000010";
const ISSUER = "https://space.qianliukeji.com.cn";

describe("Space 管理端与 C-ADMIN / C-ENTERPRISE 权限与操作审计 (任务 9.3, 9.5)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  async function bootAdminApp() {
    const store = new InMemorySpaceStore();
    const cfg = readSpaceConfig({
      SPACE_CONSUMPTION_ENABLED: "true",
      SPACE_ENTITLEMENT_OPEN: "true",
      SPACE_ENTITLEMENT_GRAYSCALE_MODE: "all",
      SPACE_MONTHLY_CLAIM_ACCOUNT_CAP: "100",
      SPACE_OPERATING_ENTERPRISE_ID: ENT_ID,
      SPACE_PUBLIC_ORIGIN: ISSUER,
      SPACE_INTERNAL_SHARED_SECRET: "test-space-internal-shared-secret-32chars!!",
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
      inMemoryStore: store,
      config: cfg,
      resolveAdminContext: ({ headers }) => {
        const role = headers["x-test-role"];
        if (role === "SUPER_ADMIN") {
          return {
            roleCode: "SUPER_ADMIN",
            adminUserId: "00000000-0000-4000-8000-000000000099",
            enterpriseId: ENT_ID,
            username: "admin",
            displayName: "管理员",
            mustChangePassword: false,
          };
        }
        if (role === "CUSTOM_READONLY") {
          return {
            roleCode: "CUSTOM",
            permissions: { principals: { view: true, operate: false } },
            adminUserId: "00000000-0000-4000-8000-000000000098",
            enterpriseId: ENT_ID,
            username: "viewer",
            displayName: "只读",
            mustChangePassword: false,
          };
        }
        if (role === "CUSTOM_NO_PERM") {
          return {
            roleCode: "CUSTOM",
            permissions: { dashboard: { view: true, operate: false } },
            adminUserId: "00000000-0000-4000-8000-000000000097",
            enterpriseId: ENT_ID,
            username: "other",
            displayName: "无权",
            mustChangePassword: false,
          };
        }
        return null;
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const addr = app.server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    return { url, store };
  }

  it("9.5 C-ADMIN: RBAC 越权拒绝、个人列表/用量查看、停用恢复审计及不解账务熔断", async () => {
    const { url, store } = await bootAdminApp();
    const ens = await store.ensurePersonalPrincipal({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_admin_1",
      displayLabel: "sp***@qianliu.com",
      accountStatus: "active",
    });
    await store.claimMonthlyEntitlements({
      enterpriseId: ENT_ID,
      issuer: ISSUER,
      accountId: "acc_admin_1",
      idempotencyKey: "claim-admin-test-001",
      openConfig: {
        spaceConsumptionEnabled: true,
        spaceEntitlementOpen: true,
        grayscaleMode: "all",
        capAccounts: 100,
        policyVersion: "2026-12-v1",
      },
      poolBudgetReady: true,
    });
    const breaker = await store.openCircuitBreaker({
      enterpriseId: ENT_ID,
      scope: "ACCOUNT_BRAND_LEDGER_ANOMALY",
      principalId: ens.principal_id,
      brandId: "deepseek",
      reason: "test anomaly",
      openedBy: "system:test",
    });

    // 未登录 / 公众会话 -> 401
    const unauth = await fetch(`${url}/principals/${ens.principal_id}/space-entitlements`);
    expect(unauth.status).toBe(401);

    // 无 principals 权限 -> 403
    const noPerm = await fetch(`${url}/principals/${ens.principal_id}/space-entitlements`, {
      headers: { "x-test-role": "CUSTOM_NO_PERM" },
    });
    expect(noPerm.status).toBe(403);

    // 只读角色可看用量但不能停用/解除熔断
    const viewOk = await fetch(`${url}/principals/${ens.principal_id}/space-entitlements`, {
      headers: { "x-test-role": "CUSTOM_READONLY" },
    });
    expect(viewOk.status).toBe(200);
    const viewBody = (await viewOk.json()) as { periods: Array<{ brand_id: string }> };
    expect(viewBody.periods).toHaveLength(2);

    const readOnlyDisable = await fetch(`${url}/principals/${ens.principal_id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "CUSTOM_READONLY" },
      body: JSON.stringify({ status: "DISABLED" }),
    });
    expect(readOnlyDisable.status).toBe(403);

    // SUPER_ADMIN 停用并恢复：保留主体 ID、保留账本、写审计、不自动解除 L2 熔断
    const disableRes = await fetch(`${url}/principals/${ens.principal_id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "SUPER_ADMIN" },
      body: JSON.stringify({ status: "DISABLED", reason: "风控人工核查" }),
    });
    expect(disableRes.status).toBe(200);

    const reactivateRes = await fetch(`${url}/principals/${ens.principal_id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "SUPER_ADMIN" },
      body: JSON.stringify({ status: "ACTIVE", reason: "核查通过恢复" }),
    });
    expect(reactivateRes.status).toBe(200);
    expect(store.state.breakersById.get(breaker.id)!.status).toBe("OPEN");
    expect(store.state.auditLogs.map((l) => l.action)).toEqual([
      "principal.disable",
      "principal.reactivate",
    ]);

    // 显式解除熔断
    const resolveRes = await fetch(
      `${url}/principals/${ens.principal_id}/space-breakers/${breaker.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-role": "SUPER_ADMIN" },
        body: JSON.stringify({ reason: "已完成核账" }),
      },
    );
    expect(resolveRes.status).toBe(200);
    expect(store.state.breakersById.get(breaker.id)!.status).toBe("RESOLVED");
  });
});
