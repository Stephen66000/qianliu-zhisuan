/**
 * 迁移 0097 —— Space 个人主体（PERSONAL）扩展与唯一个人映射表（C1 任务 9.1）。
 *
 * 1. 扩展 principal.type 枚举：EMPLOYEE | PROJECT | PERSONAL。
 * 2. 新建 space_principal_binding：以 UNIQUE(issuer, account_id) 与 UNIQUE(enterprise_id, principal_id)
 *    保证并发开户仅建唯一主体，且一个 PERSONAL 主体只对应唯一 Space 账号。
 */
import { sql } from "kysely";

/** @param {import('kysely').Kysely} db */
export async function up(db) {
  await sql`
    ALTER TABLE principal DROP CONSTRAINT IF EXISTS principal_type_check;
    ALTER TABLE principal ADD CONSTRAINT principal_type_check
      CHECK (type IN ('EMPLOYEE', 'PROJECT', 'PERSONAL'));

    CREATE TABLE IF NOT EXISTS space_principal_binding (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      enterprise_id uuid NOT NULL,
      principal_id uuid NOT NULL,
      issuer text NOT NULL,
      account_id text NOT NULL,
      display_label text NOT NULL,
      account_status varchar(16) NOT NULL DEFAULT 'active'
        CHECK (account_status IN ('active', 'disabled')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (issuer, account_id),
      UNIQUE (enterprise_id, principal_id),
      FOREIGN KEY (enterprise_id, principal_id) REFERENCES principal(enterprise_id, id)
    );

    CREATE INDEX IF NOT EXISTS space_principal_binding_enterprise_idx
      ON space_principal_binding(enterprise_id, created_at DESC);
  `.execute(db);
}

/** @param {import('kysely').Kysely} db */
export async function down(db) {
  await sql`
    DROP TABLE IF EXISTS space_principal_binding;
    ALTER TABLE principal DROP CONSTRAINT IF EXISTS principal_type_check;
    ALTER TABLE principal ADD CONSTRAINT principal_type_check
      CHECK (type IN ('EMPLOYEE', 'PROJECT'));
  `.execute(db);
}
