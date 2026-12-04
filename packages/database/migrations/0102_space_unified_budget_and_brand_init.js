/**
 * 迁移 0102 —— 统一网关个人总预算原子预占表、按品牌默认授权状态及旧账导入水位（F1 / F3 / F4）。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    CREATE TABLE IF NOT EXISTS space_unified_budget_reservation (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      ai_request_id uuid NOT NULL,
      attempt_no integer NOT NULL CHECK (attempt_no > 0),
      upstream_attempt_id uuid,
      brand_id varchar(32),
      provider_code varchar(64) NOT NULL,
      resource_mode varchar(32) NOT NULL CHECK (resource_mode IN ('API', 'CODING_PLAN')),
      reserved_cost_cny_micro bigint NOT NULL CHECK (reserved_cost_cny_micro >= 0),
      reserved_plan_quota bigint NOT NULL DEFAULT 0 CHECK (reserved_plan_quota >= 0),
      status varchar(32) NOT NULL CHECK (status IN ('HELD', 'SETTLED', 'RELEASED', 'UNKNOWN_HELD')),
      created_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz,
      UNIQUE (ai_request_id, attempt_no)
    );

    CREATE INDEX IF NOT EXISTS space_unified_budget_reservation_ent_status_idx
      ON space_unified_budget_reservation(enterprise_id, status, created_at);

    ALTER TABLE space_principal_binding
      ADD COLUMN IF NOT EXISTS default_access_brand_states jsonb NOT NULL DEFAULT '{}'::jsonb;

    ALTER TABLE principal_quota_period
      ADD COLUMN IF NOT EXISTS legacy_imported_tokens bigint NOT NULL DEFAULT 0 CHECK (legacy_imported_tokens >= 0);
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    ALTER TABLE principal_quota_period
      DROP COLUMN IF EXISTS legacy_imported_tokens;

    ALTER TABLE space_principal_binding
      DROP COLUMN IF EXISTS default_access_brand_states;

    DROP TABLE IF EXISTS space_unified_budget_reservation;
  `.execute(db);
}
