/**
 * 迁移 0099 —— Space 个人计量 attempt、双状态 UNKNOWN 核销、调整冲正、分层熔断、入站幂等与撤销屏障（C1/C3 任务 9.4, 11.x）。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    CREATE TABLE IF NOT EXISTS space_gateway_idempotency (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      idempotency_key text NOT NULL,
      request_hash text NOT NULL,
      request_id uuid NOT NULL,
      brand_id text NOT NULL CHECK (brand_id IN ('deepseek', 'zhipu')),
      model_alias text NOT NULL,
      status text NOT NULL CHECK (status IN ('IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'UNKNOWN')),
      http_status integer,
      response_snapshot jsonb,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (principal_id, idempotency_key),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE INDEX IF NOT EXISTS space_gateway_idempotency_expires_idx
      ON space_gateway_idempotency(expires_at);

    CREATE TABLE IF NOT EXISTS space_usage_attempt (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      period_id uuid NOT NULL REFERENCES space_entitlement_period(id),
      period_month text NOT NULL CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$'),
      brand_id text NOT NULL CHECK (brand_id IN ('deepseek', 'zhipu')),
      model_alias text NOT NULL,
      provider_resource_id uuid,
      resource_mode text NOT NULL CHECK (resource_mode IN ('API', 'CODING_PLAN')),
      request_id uuid NOT NULL,
      attempt_no integer NOT NULL CHECK (attempt_no > 0),
      reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0),
      input_upper_bound bigint NOT NULL CHECK (input_upper_bound >= 0),
      effective_max_tokens bigint NOT NULL CHECK (effective_max_tokens >= 0),
      reserved_cost_cny_micro bigint NOT NULL DEFAULT 0 CHECK (reserved_cost_cny_micro >= 0),
      reserved_plan_quota bigint NOT NULL DEFAULT 0 CHECK (reserved_plan_quota >= 0),
      usage_evidence_status text NOT NULL DEFAULT 'pending'
        CHECK (usage_evidence_status IN ('pending', 'confirmed_actual', 'proven_not_dispatched', 'unverifiable_unknown')),
      reservation_disposition text NOT NULL DEFAULT 'held'
        CHECK (reservation_disposition IN ('held', 'settled_actual', 'released_unreached', 'written_off_operator_absorbed', 'written_off_estimated')),
      actual_input_tokens bigint CHECK (actual_input_tokens IS NULL OR actual_input_tokens >= 0),
      actual_output_tokens bigint CHECK (actual_output_tokens IS NULL OR actual_output_tokens >= 0),
      actual_cache_tokens bigint CHECK (actual_cache_tokens IS NULL OR actual_cache_tokens >= 0),
      actual_reasoning_tokens bigint CHECK (actual_reasoning_tokens IS NULL OR actual_reasoning_tokens >= 0),
      actual_raw_tokens bigint CHECK (actual_raw_tokens IS NULL OR actual_raw_tokens >= 0),
      actual_cost_cny_micro bigint CHECK (actual_cost_cny_micro IS NULL OR actual_cost_cny_micro >= 0),
      actual_plan_quota bigint CHECK (actual_plan_quota IS NULL OR actual_plan_quota >= 0),
      estimated_writeoff_tokens bigint NOT NULL DEFAULT 0 CHECK (estimated_writeoff_tokens >= 0),
      investigation_attempts integer NOT NULL DEFAULT 0 CHECK (investigation_attempts >= 0),
      auto_investigation_deadline_at timestamptz NOT NULL,
      manual_resolution_deadline_at timestamptz NOT NULL,
      resolved_by text,
      resolution_reason text,
      evidence_ref text,
      created_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      resolved_at timestamptz,
      UNIQUE (request_id, attempt_no),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE INDEX IF NOT EXISTS space_usage_attempt_period_idx
      ON space_usage_attempt(principal_id, period_month, created_at DESC);
    CREATE INDEX IF NOT EXISTS space_usage_attempt_held_idx
      ON space_usage_attempt(reservation_disposition, manual_resolution_deadline_at)
      WHERE reservation_disposition = 'held';

    CREATE TABLE IF NOT EXISTS space_entitlement_adjustment (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      period_id uuid NOT NULL REFERENCES space_entitlement_period(id),
      original_attempt_id uuid NOT NULL REFERENCES space_usage_attempt(id),
      evidence_source text NOT NULL,
      evidence_digest text NOT NULL,
      adjustment_tokens bigint NOT NULL,
      reason text NOT NULL,
      evidence_ref text NOT NULL,
      actor_or_rule_version text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (original_attempt_id, evidence_source, evidence_digest),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE TABLE IF NOT EXISTS space_circuit_breaker (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      scope text NOT NULL CHECK (scope IN (
        'ACCOUNT_BRAND_MONTHLY_EXHAUSTED',
        'ACCOUNT_BRAND_LEDGER_ANOMALY',
        'CHANNEL_OR_BRAND_POOL_BREAKER',
        'PERSONAL_GLOBAL_POOL_BREAKER'
      )),
      principal_id uuid,
      brand_id text CHECK (brand_id IS NULL OR brand_id IN ('deepseek', 'zhipu')),
      provider_resource_id uuid,
      period_month text,
      status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
      reason text NOT NULL,
      evidence_json jsonb,
      opened_by text NOT NULL,
      opened_at timestamptz NOT NULL DEFAULT now(),
      resolved_by_admin_id uuid,
      resolve_reason text,
      resolved_at timestamptz
    );

    CREATE INDEX IF NOT EXISTS space_circuit_breaker_open_idx
      ON space_circuit_breaker(enterprise_id, status, scope, principal_id, brand_id);

    CREATE TABLE IF NOT EXISTS space_auth_invalidation_barrier (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      issuer text NOT NULL,
      target_type text NOT NULL CHECK (target_type IN ('ACCOUNT', 'DEVICE_SESSION', 'GLOBAL_TERMS')),
      target_id text NOT NULL,
      reason text NOT NULL,
      invalidated_after timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (issuer, target_type, target_id)
    );
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    DROP TABLE IF EXISTS space_auth_invalidation_barrier;
    DROP TABLE IF EXISTS space_circuit_breaker;
    DROP TABLE IF EXISTS space_entitlement_adjustment;
    DROP TABLE IF EXISTS space_usage_attempt;
    DROP TABLE IF EXISTS space_gateway_idempotency;
  `.execute(db);
}
