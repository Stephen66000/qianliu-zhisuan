import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal, SpaceAdminEntitlementsResponse } from "../api/types";
import { PrincipalsPage } from "./Principals";

vi.mock("./EmployeeModelRules", () => ({
  EmployeeModelRulesPage: () => <div>批量授权</div>,
}));

const usePrincipalsMock = vi.fn();
const useSpaceEntitlementsMock = vi.fn();
const postMock = vi.fn();
const patchMock = vi.fn();
const invalidateMock = vi.fn();

vi.mock("../api/hooks", () => ({
  usePrincipals: (...args: unknown[]) => usePrincipalsMock(...args),
  usePrincipalSpaceEntitlements: (...args: unknown[]) => useSpaceEntitlementsMock(...args),
  usePrincipalKeys: () => ({ isLoading: false, error: null, data: { keys: [] }, refetch: vi.fn() }),
  useGrants: () => ({ isLoading: false, error: null, data: { grants: [] }, refetch: vi.fn() }),
  useAccessConfiguration: () => ({ isLoading: false, error: null, data: null, refetch: vi.fn() }),
  usePrincipalAgentUsage: () => ({ isLoading: false, error: null, data: { expectedAgentFamilies: [], agents: [] } }),
  useUnifiedModels: () => ({ isLoading: false, error: null, data: { models: [] }, refetch: vi.fn() }),
  QUERY_KEYS: {
    principals: ["principals"],
    spaceEntitlements: (id: string, month?: string) => ["principals", id, "space-entitlements", month ?? "current"],
    principalKeys: (id: string) => ["principals", id, "keys"],
    grants: (id: string) => ["principals", id, "grants"],
    accessConfiguration: (id: string) => ["principals", id, "access-configuration"],
    principalAgentUsage: (id: string) => ["principals", id, "agent-usage"],
  },
}));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    post: (...args: unknown[]) => postMock(...args),
    patch: (...args: unknown[]) => patchMock(...args),
    get: vi.fn(),
    del: vi.fn(),
  };
});

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual("@tanstack/react-query");
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: invalidateMock }),
    useMutation: (options: {
      mutationFn: (v: unknown) => Promise<unknown>;
      onSuccess?: (result: unknown, variables: unknown) => void;
    }) => ({
      mutate: async (vars: unknown) => {
        const result = await options.mutationFn(vars);
        options.onSuccess?.(result, vars);
      },
      isPending: false,
      error: null,
    }),
  };
});

function personalPrincipal(overrides: Partial<Principal> = {}): Principal {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    enterprise_id: "e1",
    type: "PERSONAL",
    name: "sp***@qianliu.com",
    department_label: null,
    status: "ACTIVE",
    archived_at: null,
    version: 1,
    created_at: "2026-12-02T00:00:00.000Z",
    updated_at: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}

function spaceData(): SpaceAdminEntitlementsResponse {
  return {
    principal: {
      id: "10000000-0000-4000-8000-000000000001",
      name: "sp***@qianliu.com",
      type: "PERSONAL",
      status: "ACTIVE",
      archived_at: null,
      issuer: "https://space.qianliukeji.com.cn",
      account_id: "acc_space_1",
      display_label: "sp***@qianliu.com",
    },
    current_period_month: "2026-12",
    periods: [
      {
        brand_id: "deepseek",
        period_month: "2026-12",
        period_start: "2026-12-01T00:00:00+08:00",
        period_end: "2027-01-01T00:00:00+08:00",
        timezone: "Asia/Shanghai",
        quota_basis: "RAW_TOKEN",
        status: "active",
        claimed_at: "2026-12-02T01:00:00.000Z",
        policy_version: "2026-12-v1",
        granted_tokens: "100000000",
        confirmed_actual_tokens: "1500",
        actual_deducted_tokens: "1500",
        estimated_writeoff_deducted_tokens: "0",
        adjustments_tokens: "0",
        active_reserved_tokens: "500",
        net_deducted_tokens: "1500",
        net_balance_tokens: "99998000",
        available_tokens: "99998000",
        actual_overage_tokens: "0",
        budget_overcommit_tokens: "0",
        period_quality: "COMPLETE",
        active_breaker_id: null,
        active_breaker_scope: null,
        allowed_models: ["qianliu-deepseek"],
        snapshot_watermark_at: "2026-12-02T02:00:00.000Z",
      },
      {
        brand_id: "zhipu",
        period_month: "2026-12",
        period_start: "2026-12-01T00:00:00+08:00",
        period_end: "2027-01-01T00:00:00+08:00",
        timezone: "Asia/Shanghai",
        quota_basis: "RAW_TOKEN",
        status: "active",
        claimed_at: "2026-12-02T01:00:00.000Z",
        policy_version: "2026-12-v1",
        granted_tokens: "100000000",
        confirmed_actual_tokens: "0",
        actual_deducted_tokens: "0",
        estimated_writeoff_deducted_tokens: "0",
        adjustments_tokens: "0",
        active_reserved_tokens: "0",
        net_deducted_tokens: "0",
        net_balance_tokens: "100000000",
        available_tokens: "100000000",
        actual_overage_tokens: "0",
        budget_overcommit_tokens: "0",
        period_quality: "COMPLETE",
        active_breaker_id: null,
        active_breaker_scope: null,
        allowed_models: ["ql-glm-5.2", "qianliu-zhipu"],
        snapshot_watermark_at: "2026-12-02T02:00:00.000Z",
      },
    ],
    breakers: [],
  };
}

vi.mock("../components/principals/PrincipalAccessConfigPanel", () => ({
  PrincipalAccessConfigPanel: ({ principalId }: { principalId: string }) => (
    <div data-testid={`mock-access-config-${principalId}`}>原生接入配置面板</div>
  ),
}));

vi.mock("../components/principals/AgentUsagePanel", () => ({
  AgentUsagePanel: () => <div data-testid="mock-agent-usage">用量统计</div>,
}));

describe("12.3 智算管理端 仟流 Agent 接入板块、统一接入配置与停用恢复", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePrincipalsMock.mockReturnValue({
      isLoading: false,
      error: null,
      data: { principals: [personalPrincipal()] },
      refetch: vi.fn(),
    });
    useSpaceEntitlementsMock.mockReturnValue({
      isLoading: false,
      error: null,
      data: spaceData(),
      refetch: vi.fn(),
    });
    patchMock.mockResolvedValue({ principal: personalPrincipal({ status: "DISABLED" }) });
    postMock.mockResolvedValue({ breaker: { id: "b1", status: "RESOLVED" } });
  });

  it("在「仟流 Agent 接入」板块独立展示人员，支持标准接入配置（免静态 Key）、编辑、停用与清理", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <PrincipalsPage />
      </MemoryRouter>,
    );

    // 默认「使用主体」页签不展示 PERSONAL，也不会出现「Space 个人」筛选选项
    expect(screen.queryByRole("option", { name: "Space 个人" })).not.toBeInTheDocument();
    expect(screen.queryByText("sp***@qianliu.com")).not.toBeInTheDocument();

    // 切换到「仟流 Agent 接入」独立板块
    await user.click(screen.getByRole("button", { name: "仟流 Agent 接入" }));
    expect(usePrincipalsMock).toHaveBeenLastCalledWith("exclude", "ACTIVE", "PERSONAL");

    expect(screen.getAllByText("仟流 Agent").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("sp***@qianliu.com")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建主体" })).not.toBeInTheDocument();

    // 完整具备与原有员工一致的操作：接入配置 / 编辑 / 停用 / 清理
    expect(screen.getByRole("button", { name: "编辑" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清理" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "接入配置" }));
    expect(screen.getByText("OAuth 免 Key 接入")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成 Key" })).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-access-config-10000000-0000-4000-8000-000000000001")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "停用" }));
    expect(screen.getByText(/其全部有效凭证将被同步撤销/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认停用" }));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        "/principals/10000000-0000-4000-8000-000000000001",
        { status: "DISABLED" },
      );
    });
  });
});
