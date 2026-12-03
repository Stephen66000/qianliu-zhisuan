/**
 * 迁移 0100 —— Space 交付审核整改：核心账本个人请求桥接与真实计价规则冻结（F05 / F06）。
 *
 * 1. 允许 ai_request.principal_key_id 为空，以支持无企业 API Key 的 Space PERSONAL 主体
 *    直接进入原资源管线（ai_request / upstream_attempt / usage_event / ledger_line / ledger_transaction），
 *    并为其补充 (enterprise_id, principal_id, idempotency_key) 部分唯一索引。
 * 2. space_usage_attempt 增加计价规则冻结列与确认实付成本列，并关联 upstream_attempt_id。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    ALTER TABLE ai_request
      ALTER COLUMN principal_key_id DROP NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS ai_request_space_principal_idempotency_uq
      ON ai_request (enterprise_id, principal_id, idempotency_key)
      WHERE principal_key_id IS NULL AND idempotency_key IS NOT NULL;

    ALTER TABLE space_usage_attempt
      ADD COLUMN IF NOT EXISTS billing_rule_id uuid REFERENCES billing_rule(id),
      ADD COLUMN IF NOT EXISTS billing_rule_version varchar(32),
      ADD COLUMN IF NOT EXISTS billing_rule_snapshot jsonb,
      ADD COLUMN IF NOT EXISTS actual_api_cost numeric,
      ADD COLUMN IF NOT EXISTS actual_api_cost_currency varchar(8),
      ADD COLUMN IF NOT EXISTS upstream_attempt_id uuid REFERENCES upstream_attempt(id);
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM ai_request WHERE principal_key_id IS NULL) THEN
        RAISE EXCEPTION '0100 rollback blocked: space ai_request rows with NULL principal_key_id exist'
          USING ERRCODE = '55000';
      END IF;
    END $$;

    ALTER TABLE space_usage_attempt
      DROP COLUMN IF EXISTS upstream_attempt_id,
      DROP COLUMN IF EXISTS actual_api_cost_currency,
      DROP COLUMN IF EXISTS actual_api_cost,
      DROP COLUMN IF EXISTS billing_rule_snapshot,
      DROP COLUMN IF EXISTS billing_rule_version,
      DROP COLUMN IF EXISTS billing_rule_id;

    DROP INDEX IF EXISTS ai_request_space_principal_idempotency_uq;

    ALTER TABLE ai_request
      ALTER COLUMN principal_key_id SET NOT NULL;
  `.execute(db);
}
