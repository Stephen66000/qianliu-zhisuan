/**
 * 迁移 0098 —— Space 个人月度权益、灰度开放门禁、总盘预算与企业保留容量策略（C2/C3 任务 10.x, 11.6）。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    CREATE TABLE IF NOT EXISTS space_rollout_allowlist (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      issuer text NOT NULL,
      account_id text NOT NULL,
      enabled boolean NOT NULL DEFAULT true,
      note text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (issuer, account_id)
    );

    CREATE TABLE IF NOT EXISTS space_campaign_period_cap (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campaign_id text NOT NULL,
      period_month text NOT NULL CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$'),
      cap_accounts integer NOT NULL CHECK (cap_accounts >= 0),
      claimed_accounts integer NOT NULL DEFAULT 0 CHECK (claimed_accounts >= 0),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (campaign_id, period_month)
    );

    CREATE TABLE IF NOT EXISTS space_entitlement_claim_idempotency (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      campaign_id text NOT NULL,
      idempotency_key text NOT NULL,
      request_hash text NOT NULL,
      accepted_period_month text NOT NULL CHECK (accepted_period_month ~ '^[0-9]{4}-[0-9]{2}$'),
      response_snapshot jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (principal_id, campaign_id, idempotency_key),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE TABLE IF NOT EXISTS space_entitlement_period (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      issuer text NOT NULL,
      account_id text NOT NULL,
      campaign_id text NOT NULL,
      brand_id text NOT NULL CHECK (brand_id IN ('deepseek', 'zhipu')),
      period_month text NOT NULL CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$'),
      period_start timestamptz NOT NULL,
      period_end timestamptz NOT NULL,
      timezone text NOT NULL DEFAULT 'Asia/Shanghai',
      quota_basis text NOT NULL DEFAULT 'RAW_TOKEN' CHECK (quota_basis = 'RAW_TOKEN'),
      policy_version text NOT NULL,
      granted_tokens bigint NOT NULL CHECK (granted_tokens >= 0),
      confirmed_actual_tokens bigint NOT NULL DEFAULT 0 CHECK (confirmed_actual_tokens >= 0),
      actual_deducted_tokens bigint NOT NULL DEFAULT 0 CHECK (actual_deducted_tokens >= 0),
      estimated_writeoff_deducted_tokens bigint NOT NULL DEFAULT 0 CHECK (estimated_writeoff_deducted_tokens >= 0),
      adjustments_tokens bigint NOT NULL DEFAULT 0,
      active_reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (active_reserved_tokens >= 0),
      period_quality text NOT NULL DEFAULT 'COMPLETE'
        CHECK (period_quality IN ('COMPLETE', 'UNKNOWN', 'PARTIAL_WRITTEN_OFF')),
      claimed_at timestamptz NOT NULL,
      snapshot_watermark_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (issuer, account_id, campaign_id, brand_id, period_month),
      UNIQUE (principal_id, campaign_id, brand_id, period_month),
      CHECK (period_end > period_start),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE INDEX IF NOT EXISTS space_entitlement_period_lookup_idx
      ON space_entitlement_period(enterprise_id, principal_id, period_month);

    CREATE TABLE IF NOT EXISTS space_operating_budget_period (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      window_type text NOT NULL CHECK (window_type IN ('DAY', 'MONTH')),
      window_key text NOT NULL,
      brand_id text NOT NULL CHECK (brand_id IN ('ALL', 'deepseek', 'zhipu')),
      settled_actual_cost_cny_micro bigint NOT NULL DEFAULT 0 CHECK (settled_actual_cost_cny_micro >= 0),
      settled_actual_plan_quota bigint NOT NULL DEFAULT 0 CHECK (settled_actual_plan_quota >= 0),
      active_reserved_cost_cny_micro bigint NOT NULL DEFAULT 0 CHECK (active_reserved_cost_cny_micro >= 0),
      active_reserved_plan_quota bigint NOT NULL DEFAULT 0 CHECK (active_reserved_plan_quota >= 0),
      absorbed_writeoff_risk_cny_micro bigint NOT NULL DEFAULT 0 CHECK (absorbed_writeoff_risk_cny_micro >= 0),
      absorbed_writeoff_risk_plan_quota bigint NOT NULL DEFAULT 0 CHECK (absorbed_writeoff_risk_plan_quota >= 0),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (enterprise_id, window_type, window_key, brand_id)
    );

    CREATE TABLE IF NOT EXISTS space_provider_isolation_policy (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      provider_resource_id uuid NOT NULL REFERENCES provider_resource(id),
      brand_id text NOT NULL CHECK (brand_id IN ('deepseek', 'zhipu')),
      isolation_tier text NOT NULL CHECK (isolation_tier IN ('DEDICATED_UPSTREAM_ACCOUNT', 'SHARED_UPSTREAM_POOL')),
      shared_boundary_evidence text NOT NULL,
      enterprise_reserved_balance_floor bigint NOT NULL DEFAULT 0 CHECK (enterprise_reserved_balance_floor >= 0),
      enterprise_reserved_plan_quota bigint NOT NULL DEFAULT 0 CHECK (enterprise_reserved_plan_quota >= 0),
      enterprise_reserved_concurrency integer NOT NULL DEFAULT 0 CHECK (enterprise_reserved_concurrency >= 0),
      enterprise_reserved_rpm integer NOT NULL DEFAULT 0 CHECK (enterprise_reserved_rpm >= 0),
      upstream_isolation_verified boolean NOT NULL DEFAULT false,
      public_open boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (enterprise_id, provider_resource_id),
      CHECK (NOT public_open OR upstream_isolation_verified)
    );
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    DROP TABLE IF EXISTS space_provider_isolation_policy;
    DROP TABLE IF EXISTS space_operating_budget_period;
    DROP TABLE IF EXISTS space_entitlement_period;
    DROP TABLE IF EXISTS space_entitlement_claim_idempotency;
    DROP TABLE IF EXISTS space_campaign_period_cap;
    DROP TABLE IF EXISTS space_rollout_allowlist;
  `.execute(db);
}
