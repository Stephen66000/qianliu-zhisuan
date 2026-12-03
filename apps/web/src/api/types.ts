/**
 * W18 前端 API 类型契约 —— 管理 API 响应类型。
 *
 * 与后端对齐（W18 后端 commit 41e6eb8）：
 *   - /dashboard、/usage：camelCase（仓储手动映射），类型镜像
 *     packages/database/src/repositories/{dashboard,usage}-repository.ts；
 *   - /billing-rules、/supply-forecasts：snake_case 直传（repository 原样返回，项目惯例）；
 *   - /dispatch-policies：camelCase（仅 PUBLISHED 状态）。
 *
 * 金额/额度/token 字段为字符串（十进制或 BigInt 文本），前端只做展示格式化，
 * 不做账本/额度/节省重算（硬约束：详细开发计划行 146）。
 */

/** 后端业务错误体（扁平两字段，非嵌套）。 */
export interface ApiErrorBody {
  error: string;
  message: string;
  detail?: unknown;
}

export type * from "./reporting-types";
export type * from "./provider-finance-types";
export type * from "./employee-rule-types";
export type * from "./access-config-types";
import type { ResourceFinanceView } from "./provider-finance-types";

export type * from "./quota-types";

// ---------- /supply-forecasts（snake_case 直传，全部快照未去重） ----------

export interface SupplyForecast {
  id: string;
  provider_resource_id: string;
  resource_name: string;
  rate_1h: string | null;
  rate_24h: string | null;
  rate_7d: string | null;
  forecast_exhaust_at: string | null;
  next_recover_at: string | null;
  coverage_hours: string | null;
  remaining_quota: string | null;
  confidence: string;
  data_points: number;
  not_calculable_reason: string | null;
  snapshot_at: string;
}

export interface SupplyForecastsResult {
  forecasts: SupplyForecast[];
}

// ---------- /auth ----------

export type FeatureFlagName =
  | "FEATURE_DIRECTORY_IMPORT"
  | "FEATURE_USAGE_OVERVIEW_V2"
  | "FEATURE_DEPARTMENT_COST"
  | "FEATURE_RESOURCE_UTILIZATION_V2"
  | "FEATURE_PROCUREMENT_REVIEW";

export type FeatureFlags = Record<FeatureFlagName, boolean>;
export type ProviderFinanceMode = "OFF" | "DARK" | "ACTIVE";

import type { AdminRoleCode, AdminPermissions } from "@qianliu/contracts";
export interface AdminSession {
  roleCode?: AdminRoleCode;
  roleName?: string;
  permissions?: AdminPermissions;
  adminUserId: string;
  enterpriseId: string;
  username: string;
  displayName: string;
  mustChangePassword: boolean;
}

export interface LoginResponse {
  admin: {
    id: string;
    username: string;
    display_name: string;
    enterprise_id: string;
    must_change_password: boolean;
  };
  featureFlags: FeatureFlags;
  providerFinanceMode: ProviderFinanceMode;
}

export interface AdminAccount {
  last_login_at?: string | null;
  role_code?: "SUPER_ADMIN" | "CUSTOM";
  archived_at?: string | null;
  id: string;
  enterprise_id: string;
  username: string;
  display_name: string;
  status: "ACTIVE" | "DISABLED";
  must_change_password: boolean;
  version: number;
  created_at: string;
  updated_at: string;
}

// ---------- W19 写操作（snake_case 直传为主，镜像后端 schema） ----------

/** GET /principals 响应元素（snake_case）。 */
export interface Principal {
  id: string;
  enterprise_id: string;
  type: "EMPLOYEE" | "PROJECT" | "PERSONAL";
  name: string;
  department_label: string | null;
  status: "ACTIVE" | "DISABLED";
  archived_at: string | null;
  person_id?: string | null;
  owner_person_id?: string | null;
  employee_number?: string | null;
  mobile?: string | null;
  /** 主体行级乐观并发版本；后端 principal 表始终回传（selectAll）。 */
  version: number;
  created_at: string;
  updated_at: string;
}

export interface PrincipalsResult {
  principals: Principal[];
}

export interface PrincipalCleanupPreview {
  keyCount: number;
  activeKeyCount: number;
  grantCount: number;
  activeGrantCount: number;
  requestCount: number;
  usageCount: number;
  ledgerCount: number;
  employeeLoginCount: number;
  authorizationRuleAssignmentCount?: number;
  accountingAssignmentCount?: number;
  canDelete: boolean;
}

/** WP3 C2：官方余额状态（GET /provider-resources `official_balance` 字段；形状对齐
 * packages/database OfficialBalanceState，Date 序列化为 ISO 字符串；OAB-05 无任何合计字段）。 */
export interface ProviderOfficialBalanceState {
  provider_resource_id: string;
  supported: boolean;
  status: "UNSUPPORTED" | "NEVER_SYNCED" | "OK" | "FAILED" | "EXPIRED" | "SYNCING";
  /** OAB-04 叠加：最新成功快照超过时效阈值（P2，判定在后端）。 */
  expired: boolean;
  /** OAB-04 叠加：最新 attempt（任意 outcome）为 FAILED。 */
  last_attempt_failed: boolean;
  total_balance: string | null;
  currency: string | null;
  composition: { granted: string | null; topped: string | null } | null;
  available: boolean | null;
  /** 最新成功（PROVIDER_SYNC）快照采集时间；无成功快照 → null。 */
  last_success_at: string | null;
  last_attempt: {
    at: string;
    outcome: "SUCCESS" | "FAILED" | "NOT_SUPPORTED";
    reason: string | null;
  } | null;
  /** 冷却/在途到期时间；为空表示立即可刷（前端不推算 P3）。 */
  next_refresh_at: string | null;
}

/** WP3 task 3.2 / OAB-03：POST /provider-resources/:id/official-balance/refresh 三态响应
 * （200：ACCEPTED 附 result；IN_PROGRESS / COOLDOWN 附 retry_after_seconds，一律消费后端值）。 */
export interface OfficialBalanceRefreshResult {
  state: "ACCEPTED" | "IN_PROGRESS" | "COOLDOWN";
  retry_after_seconds?: number;
  result?: {
    outcome: "SUCCEEDED" | "FAILED";
    collected_at?: string;
    error_code?: string;
    balance?: {
      currency: string;
      total_balance: string;
      granted_balance: string;
      topped_up_balance: string;
      available: boolean;
    };
  };
}

/** GET /provider-resources 列表元素（后端已裁剪为公开视图，无密文）。 */
export interface ProviderResourceItem {
  id: string;
  provider_id: string;
  archived_at?: string | null;
  name: string;
  mode: "API" | "CODING_PLAN";
  credential_type: "API_KEY" | "OAUTH" | "SUBSCRIPTION_SESSION";
  credential_fingerprint: string | null;
  credential_version: number | null;
  status: string;
  /** POOL-031：资源健康详情字段（脱敏运行元数据）。 */
  consecutive_failures: number;
  cooldown_until: string | null;
  last_probe_at: string | null;
  credential_refresh_status: string;
  refresh_error_classification: string | null;
  credential_expires_at: string | null;
  resource_pool_id: string | null;
  upstream_models: string[] | null;
  /** Display projection only; upstream_models retains the original resource declaration. */
  display_upstream_models?: string[] | null;
  concurrency_limit: number | null;
  version: number;
  monthly_budget_amount?: string | null;
  monthly_budget_currency?: string | null;
  created_at: string;
  updated_at: string;
  operating_snapshot: ProviderResourceOperatingSnapshot | null;
  /** WP3 C2：官方余额状态（official-balance-states.ts 同源；旧后端/旧快照缺省为 undefined）。 */
  official_balance?: ProviderOfficialBalanceState | null;
  finance?: ResourceFinanceView | null;
  allocated_quota?: string | null;
  operating_sync?: {
    balance_status: "SUCCESS" | "FAILED" | "NOT_SUPPORTED";
    cost_status: "SUCCESS" | "FAILED" | "NOT_SUPPORTED";
    data_status: "FRESH" | "STALE";
    provider_data_at: string | null;
    last_success_data_at: string | null;
    completed_at: string | null;
    next_sync_at: string | null;
    error_code: string | null;
    failure_reason: string | null;
    adapter_version: string | null;
  };
}

export interface ProviderResourcesResult {
  resources: ProviderResourceItem[];
}

export interface ResourceRouteItem {
  id: string;
  enterprise_id: string;
  unified_model_id: string;
  provider_resource_id: string;
  upstream_model: string;
  priority: number;
  weight: number;
  enabled: boolean;
  version: number;
  archived_at: string | null;
  model_alias: string;
  status: "ACTIVE" | "DISABLED" | "ARCHIVED";
  unified_model_alias?: string;
  unified_model_display_name?: string;
  unified_model_status?: string;
  unified_model_archived_at?: string | null;
  has_active_billing_rule: boolean;
  unified_model_name?: string;
  model_type?: string;
  capabilities?: string[];
  protocol_type?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ResourceRoutesResult {
  routes: ResourceRouteItem[];
}

export interface RetireResourceRouteResult {
  route_id: string;
  unified_model_id: string;
  unified_model_archived: boolean;
  archived_billing_rules: number;
  disabled_assignments: number;
}

export interface RestoreResourceRouteResult {
  result: {
    routeId: string;
    upstreamModel: string;
    unifiedModelId: string;
    unifiedModelRestored: boolean;
  };
}

export interface ProviderResourceOperatingSnapshot {
  id: string;
  provider_resource_id: string;
  subscription_period_id?: string | null;
  version: number;
  source: "ADMIN" | "PROVIDER_SYNC" | "BILL_RECONCILIATION";
  collected_at: string;
  currency: string | null;
  recharge_amount: string | null;
  current_balance: string | null;
  granted_balance?: string | null;
  topped_up_balance?: string | null;
  provider_balance_available?: boolean | null;
  balance_source?: "ADMIN" | "PROVIDER_API" | "BILL_RECONCILIATION" | null;
  cost_source?: "ADMIN" | "LOCAL_LEDGER" | "BILL_RECONCILIATION" | "NOT_SUPPORTED" | null;
  cumulative_cost: string | null;
  current_period_cost: string | null;
  cost_period_start: string | null;
  cost_period_end: string | null;
  balance_updated_at: string | null;
  package_name: string | null;
  package_cost: string | null;
  total_quota: string | null;
  quota_unit: string | null;
  used_quota: string | null;
  remaining_quota: string | null;
  effective_from: string | null;
  effective_until: string | null;
  reset_cycle: string | null;
  reset_anchor_at: string | null;
  reset_timezone: string | null;
  usage_calculation: "MANUAL_SNAPSHOT" | "SYSTEM_LEDGER";
  next_reset_at: string | null;
  quota_period_start?: string | null;
  quota_period_end?: string | null;
  calculated_at?: string;
}

/** POOL-032：厂商 Coding Plan 额度窗口快照（GET /provider-resources/:id/quota-windows）。
 * 与 operating_snapshot 的 token 口径独立——这里承载厂商返回的百分比/额度点（100 制）。
 * 日期字段由后端序列化为 ISO 字符串；数值字段为 numeric 字符串或 null。 */
export interface ProviderQuotaWindow {
  id: string;
  provider_resource_id: string;
  window_type: "FIVE_HOUR" | "WEEKLY";
  limit_value: string | null;
  used_value: string | null;
  remaining_value: string | null;
  unit: "PERCENT" | "POINT" | null;
  /** used/limit 比率（0-1 小数文本），便于进度条；可空。 */
  ratio: string | null;
  reset_at: string | null;
  provider_data_at: string | null;
  collected_at: string;
  source: "PROVIDER_SYNC" | "MANUAL_SYNC";
  adapter_version: string;
  sync_status: "SUCCESS" | "STALE" | "FAILED" | "UNSUPPORTED";
  sync_error_code: string | null;
  last_success_at: string | null;
}

export interface ProviderQuotaWindowsResult {
  windows: ProviderQuotaWindow[];
}

/** POOL-031：资源健康详情（服务端聚合，不要求前端解析日志）。 */
export interface ResourceHealth {
  resource_id: string;
  resource_name: string;
  status: string;
  status_label: string;
  available: boolean;
  probe: boolean;
  reason_code: string | null;
  reason_label: string | null;
  error_classification: string | null;
  consecutive_failures: number;
  first_occurred_at: string | null;
  last_occurred_at: string | null;
  last_success_at: string | null;
  last_quota_sync_at: string | null;
  status_event_time_reliable: boolean;
  cooldown_until: string | null;
  last_probe_at: string | null;
  credential_refresh_status: string;
  refresh_error_classification: string | null;
  credential_expires_at: string | null;
  dispatch_impact: string;
  recovery_guide: string;
  can_recover: boolean;
}

/** GET /providers 响应元素（snake_case）。 */
export interface Provider {
  id: string;
  enterprise_id: string;
  code: string;
  name: string;
  adapter_type: string;
  supported_protocols: string[] | null;
  capability_set: Record<string, unknown> | null;
  status: string;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProvidersResult {
  providers: Provider[];
}

export interface PrincipalGrantItem {
  id: string;
  principal_id: string;
  provider: string;
  model_alias: string;
  quota_unit: string;
  quota_value: string;
  allow_overage: boolean;
  valid_until: string | null;
  status: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface GrantsResult {
  grants: PrincipalGrantItem[];
}

export interface PrincipalKeyItem {
  id: string;
  key_prefix: string;
  status: "ACTIVE" | "REVOKED";
  /** null 仅用于兼容历史“全部模型”Key；新 Key 始终为显式数组。 */
  allowed_model_ids: string[] | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  expires_at: string | null;
}

export interface PrincipalKeysResult {
  keys: PrincipalKeyItem[];
}

export * from "./diagnostic-types";
export type { SpaceAdminEntitlementsResponse } from "@qianliu/contracts";
