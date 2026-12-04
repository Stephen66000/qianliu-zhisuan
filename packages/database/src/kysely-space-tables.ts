import type { Generated } from "kysely";

export type SpaceDefaultAccessInitStatus =
  | "PENDING"
  | "APPLIED"
  | "SKIPPED_ADMIN_CONFIGURED";

export interface SpaceDefaultAccessBrandState {
  status: SpaceDefaultAccessInitStatus;
  provider_code?: string | null;
  updated_at?: string | null;
  error?: string | null;
}

export type SpaceUnifiedBudgetReservationStatus =
  | "HELD"
  | "SETTLED"
  | "RELEASED"
  | "UNKNOWN_HELD";

export interface SpaceUnifiedBudgetReservationTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  ai_request_id: string;
  attempt_no: number;
  upstream_attempt_id: Generated<string | null>;
  brand_id: Generated<"deepseek" | "zhipu" | null>;
  provider_code: string;
  resource_mode: "API" | "CODING_PLAN";
  reserved_cost_cny_micro: bigint;
  reserved_plan_quota: Generated<bigint>;
  status: SpaceUnifiedBudgetReservationStatus;
  created_at: Generated<Date>;
  settled_at: Generated<Date | null>;
}

export interface SpacePrincipalBindingTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  issuer: string;
  account_id: string;
  display_label: string;
  account_status: Generated<"active" | "disabled">;
  default_access_init_status: Generated<SpaceDefaultAccessInitStatus>;
  default_access_init_error: Generated<string | null>;
  default_access_initialized_at: Generated<Date | null>;
  default_access_brand_states: Generated<Record<string, SpaceDefaultAccessBrandState>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SpaceRolloutAllowlistTable {
  id: Generated<string>;
  issuer: string;
  account_id: string;
  enabled: Generated<boolean>;
  note: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SpaceCampaignPeriodCapTable {
  id: Generated<string>;
  campaign_id: string;
  period_month: string;
  cap_accounts: number;
  claimed_accounts: Generated<number>;
  updated_at: Generated<Date>;
}

export interface SpaceEntitlementClaimIdempotencyTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  campaign_id: string;
  idempotency_key: string;
  request_hash: string;
  accepted_period_month: string;
  response_snapshot: Record<string, unknown>;
  created_at: Generated<Date>;
}

export interface SpaceEntitlementPeriodTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  issuer: string;
  account_id: string;
  campaign_id: string;
  brand_id: "deepseek" | "zhipu";
  period_month: string;
  period_start: Date;
  period_end: Date;
  timezone: Generated<string>;
  quota_basis: Generated<"RAW_TOKEN">;
  policy_version: string;
  granted_tokens: bigint;
  confirmed_actual_tokens: Generated<bigint>;
  actual_deducted_tokens: Generated<bigint>;
  estimated_writeoff_deducted_tokens: Generated<bigint>;
  adjustments_tokens: Generated<bigint>;
  active_reserved_tokens: Generated<bigint>;
  period_quality: Generated<"COMPLETE" | "UNKNOWN" | "PARTIAL_WRITTEN_OFF">;
  claimed_at: Date;
  snapshot_watermark_at: Generated<Date>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SpaceOperatingBudgetPeriodTable {
  id: Generated<string>;
  enterprise_id: string;
  window_type: "DAY" | "MONTH";
  window_key: string;
  brand_id: "ALL" | "deepseek" | "zhipu";
  settled_actual_cost_cny_micro: Generated<bigint>;
  settled_actual_plan_quota: Generated<bigint>;
  active_reserved_cost_cny_micro: Generated<bigint>;
  active_reserved_plan_quota: Generated<bigint>;
  absorbed_writeoff_risk_cny_micro: Generated<bigint>;
  absorbed_writeoff_risk_plan_quota: Generated<bigint>;
  updated_at: Generated<Date>;
}

export interface SpaceProviderIsolationPolicyTable {
  id: Generated<string>;
  enterprise_id: string;
  provider_resource_id: string;
  brand_id: "deepseek" | "zhipu";
  isolation_tier: "DEDICATED_UPSTREAM_ACCOUNT" | "SHARED_UPSTREAM_POOL";
  shared_boundary_evidence: string;
  enterprise_reserved_balance_floor: Generated<bigint>;
  enterprise_reserved_plan_quota: Generated<bigint>;
  enterprise_reserved_concurrency: Generated<number>;
  enterprise_reserved_rpm: Generated<number>;
  upstream_isolation_verified: Generated<boolean>;
  public_open: Generated<boolean>;
  updated_at: Generated<Date>;
}

export interface SpaceGatewayIdempotencyTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  idempotency_key: string;
  request_hash: string;
  request_id: string;
  brand_id: "deepseek" | "zhipu";
  model_alias: string;
  status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  http_status: number | null;
  response_snapshot: Record<string, unknown> | null;
  expires_at: Date;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SpaceUsageAttemptTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  period_id: string;
  period_month: string;
  brand_id: "deepseek" | "zhipu";
  model_alias: string;
  provider_resource_id: string | null;
  resource_mode: "API" | "CODING_PLAN";
  request_id: string;
  attempt_no: number;
  reserved_tokens: bigint;
  input_upper_bound: bigint;
  effective_max_tokens: bigint;
  reserved_cost_cny_micro: Generated<bigint>;
  reserved_plan_quota: Generated<bigint>;
  usage_evidence_status: Generated<
    "pending" | "confirmed_actual" | "proven_not_dispatched" | "unverifiable_unknown"
  >;
  reservation_disposition: Generated<
    "held" | "settled_actual" | "released_unreached" | "written_off_operator_absorbed" | "written_off_estimated"
  >;
  actual_input_tokens: bigint | null;
  actual_output_tokens: bigint | null;
  actual_cache_tokens: bigint | null;
  actual_reasoning_tokens: bigint | null;
  actual_raw_tokens: bigint | null;
  actual_cost_cny_micro: bigint | null;
  actual_plan_quota: bigint | null;
  billing_rule_id: string | null;
  billing_rule_version: string | null;
  billing_rule_snapshot: Record<string, unknown> | null;
  actual_api_cost: string | null;
  actual_api_cost_currency: string | null;
  upstream_attempt_id: string | null;
  estimated_writeoff_tokens: Generated<bigint>;
  investigation_attempts: Generated<number>;
  auto_investigation_deadline_at: Date;
  manual_resolution_deadline_at: Date;
  resolved_by: string | null;
  resolution_reason: string | null;
  evidence_ref: string | null;
  created_at: Generated<Date>;
  settled_at: Date | null;
  resolved_at: Date | null;
}

export interface SpaceEntitlementAdjustmentTable {
  id: Generated<string>;
  enterprise_id: string;
  principal_id: string;
  period_id: string;
  original_attempt_id: string;
  evidence_source: string;
  evidence_digest: string;
  adjustment_tokens: bigint;
  reason: string;
  evidence_ref: string;
  actor_or_rule_version: string;
  created_at: Generated<Date>;
}

export interface SpaceCircuitBreakerTable {
  id: Generated<string>;
  enterprise_id: string;
  scope:
    | "ACCOUNT_BRAND_MONTHLY_EXHAUSTED"
    | "ACCOUNT_BRAND_LEDGER_ANOMALY"
    | "CHANNEL_OR_BRAND_POOL_BREAKER"
    | "PERSONAL_GLOBAL_POOL_BREAKER";
  principal_id: string | null;
  brand_id: "deepseek" | "zhipu" | null;
  provider_resource_id: string | null;
  period_month: string | null;
  status: Generated<"OPEN" | "RESOLVED">;
  reason: string;
  evidence_json: Record<string, unknown> | null;
  opened_by: string;
  opened_at: Generated<Date>;
  resolved_by_admin_id: string | null;
  resolve_reason: string | null;
  resolved_at: Date | null;
}

export interface SpaceAuthInvalidationBarrierTable {
  id: Generated<string>;
  issuer: string;
  target_type: "ACCOUNT" | "DEVICE_SESSION" | "GLOBAL_TERMS";
  target_id: string;
  reason: string;
  invalidated_after: Date;
  created_at: Generated<Date>;
}
