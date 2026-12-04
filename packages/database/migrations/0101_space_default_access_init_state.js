/**
 * 迁移 0101 —— 为 space_principal_binding 增加默认接入模板初始化状态、最后错误与完成时间（R6）。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    ALTER TABLE space_principal_binding
      ADD COLUMN IF NOT EXISTS default_access_init_status varchar(32) NOT NULL DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS default_access_init_error text,
      ADD COLUMN IF NOT EXISTS default_access_initialized_at timestamptz;

    ALTER TABLE space_principal_binding
      DROP CONSTRAINT IF EXISTS space_principal_binding_default_access_init_status_check;

    ALTER TABLE space_principal_binding
      ADD CONSTRAINT space_principal_binding_default_access_init_status_check
      CHECK (default_access_init_status IN ('PENDING', 'APPLIED', 'SKIPPED_ADMIN_CONFIGURED'));
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    ALTER TABLE space_principal_binding
      DROP CONSTRAINT IF EXISTS space_principal_binding_default_access_init_status_check,
      DROP COLUMN IF EXISTS default_access_initialized_at,
      DROP COLUMN IF EXISTS default_access_init_error,
      DROP COLUMN IF EXISTS default_access_init_status;
  `.execute(db);
}
