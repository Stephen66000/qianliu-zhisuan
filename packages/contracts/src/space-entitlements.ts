/**
 * C0 跨三仓共享 DTO、常量、状态枚举与错误码合同。
 * 对齐 docs/space-c0/01-policy-and-models.md、02-auth-sync-and-admin-contract.md、03-pool-resolution-breaker-replay.md。
 */

export type SpaceBrandId = "deepseek" | "zhipu";

export type SpacePrincipalType = "EMPLOYEE" | "PROJECT" | "PERSONAL";

export type SpaceServiceStatus =
  | "open"
  | "not_open"
  | "rollout_excluded"
  | "cap_reached"
  | "pool_paused"
  | "disabled";

export type SpaceAccountSyncStatus = "ready" | "pending";

export type SpaceBrandEntitlementStatus =
  | "sync_pending"
  | "claimable"
  | "active"
  | "exhausted"
  | "expired"
  | "breaker_blocked"
  | "pool_paused"
  | "principal_disabled";

export type UsageEvidenceStatus =
  | "pending"
  | "confirmed_actual"
  | "proven_not_dispatched"
  | "unverifiable_unknown";

export type ReservationDisposition =
  | "held"
  | "settled_actual"
  | "released_unreached"
  | "written_off_operator_absorbed"
  | "written_off_estimated";

export type PeriodQuality = "COMPLETE" | "UNKNOWN" | "PARTIAL_WRITTEN_OFF";

export type SpaceBreakerScope =
  | "ACCOUNT_BRAND_MONTHLY_EXHAUSTED"
  | "ACCOUNT_BRAND_LEDGER_ANOMALY"
  | "CHANNEL_OR_BRAND_POOL_BREAKER"
  | "PERSONAL_GLOBAL_POOL_BREAKER";

export const SPACE_MONTHLY_BRAND_GRANT_TOKENS = 100_000_000n;
export const SPACE_CAMPAIGN_ID = "space_monthly_free_v1" as const;
export const SPACE_DEFAULT_POLICY_VERSION = "2026-12-v1" as const;
export const SPACE_TIMEZONE = "Asia/Shanghai" as const;

export const MAX_REVOCATION_PROPAGATION_MS = 15_000;
export const AUTO_INVESTIGATION_DEADLINE_MS = 300_000;
export const MAX_AUTO_INVESTIGATION_ATTEMPTS = 3;
export const MANUAL_RESOLUTION_DEADLINE_HOURS = 72;
export const GATEWAY_IDEMPOTENCY_TTL_SECONDS = 86_400;

export const SPACE_AUDIENCE = "qianliu-zhisuan-personal" as const;
export const SPACE_REQUIRED_SCOPES = ["profile", "space:app"] as const;
export const SPACE_IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{16,128}$/;

export const SPACE_BRAND_MODELS: Record<SpaceBrandId, readonly string[]> = {
  deepseek: ["qianliu-deepseek"],
  zhipu: ["ql-glm-5.2", "qianliu-zhipu"],
};

export const SPACE_MODEL_TO_BRAND: Record<string, SpaceBrandId> = {
  "qianliu-deepseek": "deepseek",
  "ql-glm-5.2": "zhipu",
  "qianliu-zhipu": "zhipu",
};

export const SPACE_MODEL_UPSTREAM_MAP: Record<string, { brandId: SpaceBrandId; providerCode: SpaceBrandId; upstreamModel: string }> = {
  "qianliu-deepseek": { brandId: "deepseek", providerCode: "deepseek", upstreamModel: "deepseek-chat" },
  "ql-glm-5.2": { brandId: "zhipu", providerCode: "zhipu", upstreamModel: "glm-5.2" },
  "qianliu-zhipu": { brandId: "zhipu", providerCode: "zhipu", upstreamModel: "glm-5.2" },
};

export const SPACE_DEFAULT_MAX_OUTPUT_TOKENS: Record<SpaceBrandId, number> = {
  deepseek: 8192,
  zhipu: 8192,
};

export const SPACE_MAX_ALLOWED_OUTPUT_TOKENS = 32_768;

export const SPACE_MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "qianliu-deepseek": 65_536,
  "ql-glm-5.2": 131_072,
  "qianliu-zhipu": 131_072,
};

export interface SpaceBrandEntitlementSnapshotDTO {
  brand_id: SpaceBrandId;
  period_month: string;
  period_start: string;
  period_end: string;
  timezone: "Asia/Shanghai";
  quota_basis: "RAW_TOKEN";
  status: SpaceBrandEntitlementStatus;
  claimed_at: string | null;
  policy_version: string | null;
  granted_tokens: string;
  confirmed_actual_tokens: string;
  actual_deducted_tokens: string;
  estimated_writeoff_deducted_tokens: string;
  adjustments_tokens: string;
  active_reserved_tokens: string;
  net_deducted_tokens: string;
  net_balance_tokens: string;
  available_tokens: string;
  actual_overage_tokens: string;
  budget_overcommit_tokens: string;
  period_quality: PeriodQuality;
  active_breaker_id: string | null;
  active_breaker_scope: SpaceBreakerScope | null;
  allowed_models: string[];
  snapshot_watermark_at: string;
}

export interface SpaceTermsRequiredInfo {
  policy_id: string;
  terms_version: string;
  privacy_version: string;
}

export interface SpaceTermsStatus {
  enforcement_mode: "required_on_next_auth" | "required_from";
  terms_consent_required: boolean;
  effective_from?: string | null;
  required_terms: SpaceTermsRequiredInfo | null;
}

export type SpaceIntrospectInactiveReason =
  | "ACCESS_TOKEN_INVALID"
  | "ACCESS_TOKEN_EXPIRED"
  | "ACCESS_TOKEN_REVOKED"
  | "DEVICE_SESSION_REVOKED"
  | "ACCOUNT_DISABLED"
  | "TERMS_CONSENT_REQUIRED"
  | "INVALID_AUDIENCE"
  | "INSUFFICIENT_SCOPE";

export interface SpaceIntrospectResponse {
  active: boolean;
  inactive_reason?: SpaceIntrospectInactiveReason;
  issuer?: string | null;
  account_id?: string | null;
  device_session_id?: string | null;
  audience?: string | null;
  scope?: string | null;
  account_status?: "active" | "disabled" | null;
  device_status?: "active" | "revoked" | null;
  terms_status?: SpaceTermsStatus | null;
  exp?: string | null;
}

export interface SpaceEnsurePrincipalRequest {
  issuer: string;
  account_id: string;
  display_label: string;
  account_status: "active" | "disabled";
}

export interface SpaceEnsurePrincipalResponse {
  principal_id: string;
  status: "ACTIVE" | "DISABLED";
  archived: boolean;
  created?: boolean;
}

export interface SpaceAuthInvalidateRequest {
  issuer: string;
  reason: "device_revoked" | "all_devices_revoked" | "account_disabled" | "mandatory_terms_effective";
  account_id?: string;
  device_session_id?: string;
  scope?: "all_devices";
  effective_from?: string;
  invalidated_at: string;
}

export interface SpaceAuthInvalidateResponse {
  ok: true;
  invalidated_at: string;
}

export interface SpaceEntitlementsResponse {
  account_sync_status: SpaceAccountSyncStatus;
  service_status: SpaceServiceStatus;
  period_month: string;
  has_prior_claims: boolean;
  is_first_claim: boolean;
  brands: SpaceBrandEntitlementSnapshotDTO[];
  snapshot_watermark_at: string;
}

export interface SpaceMonthlyClaimRequest {
  issuer: string;
  account_id: string;
  idempotency_key: string;
  expected_period_month?: string;
}

export interface SpaceMonthlyClaimResponse {
  replayed: boolean;
  service_status: SpaceServiceStatus;
  period_month: string;
  brands: SpaceBrandEntitlementSnapshotDTO[];
  snapshot_watermark_at: string;
}

export interface SpaceUsageItemDTO {
  attempt_id: string;
  request_id: string;
  brand_id: SpaceBrandId;
  model_alias: string;
  period_month: string;
  usage_evidence_status: UsageEvidenceStatus;
  reservation_disposition: ReservationDisposition;
  input_tokens: string | null;
  output_tokens: string | null;
  reserved_tokens: string;
  deducted_tokens: string;
  is_estimated_writeoff: boolean;
  created_at: string;
  settled_at: string | null;
}

export interface SpaceUsageResponse {
  period_month: string;
  brands: SpaceBrandEntitlementSnapshotDTO[];
  items: SpaceUsageItemDTO[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
  snapshot_watermark_at: string;
}

export interface SpaceBreakerDTO {
  id: string;
  scope: SpaceBreakerScope;
  principal_id: string | null;
  brand_id: SpaceBrandId | null;
  provider_resource_id: string | null;
  period_month: string | null;
  status: "OPEN" | "RESOLVED";
  reason: string;
  opened_by: string;
  opened_at: string;
  resolved_by_admin_id: string | null;
  resolve_reason: string | null;
  resolved_at: string | null;
}

export interface SpaceAdminEntitlementsResponse {
  principal: {
    id: string;
    name: string;
    type: SpacePrincipalType;
    status: "ACTIVE" | "DISABLED";
    archived_at: string | null;
    issuer: string | null;
    account_id: string | null;
    display_label: string | null;
  };
  current_period_month: string;
  periods: SpaceBrandEntitlementSnapshotDTO[];
  breakers: SpaceBreakerDTO[];
}

export interface SpaceErrorEnvelope {
  error: {
    code: string;
    message: string;
    retry_after: number | null;
    details: Record<string, unknown> | null;
    type?: string;
  };
  request_id: string;
}
