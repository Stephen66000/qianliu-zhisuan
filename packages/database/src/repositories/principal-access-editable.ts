import type { Kysely, Transaction } from "kysely";
import type { Database } from "../kysely.js";
import { isIndividualQuotaPrincipalType } from "./space-managed-key.js";

export interface EditablePrincipalLoaded {
  principal: {
    id: string;
    type: "EMPLOYEE" | "PROJECT" | "PERSONAL";
    name: string;
    status: "ACTIVE" | "DISABLED";
    archived_at: Date | null;
  };
  monthlyPolicy: { employee_quota_monthly_from: Date | null } | undefined;
}

export async function loadEditablePrincipalForAccess(
  trx: Transaction<Database>,
  enterpriseId: string,
  principalId: string,
  makeError: (code: "NOT_FOUND" | "INVALID_STATE", message: string) => Error,
): Promise<EditablePrincipalLoaded> {
  const principal = await trx.selectFrom("principal")
    .select(["id", "type", "name", "status", "archived_at"])
    .where("enterprise_id", "=", enterpriseId).where("id", "=", principalId)
    .executeTakeFirst();
  if (!principal) throw makeError("NOT_FOUND", "主体不存在");
  if (principal.status !== "ACTIVE" || principal.archived_at !== null) {
    throw makeError("INVALID_STATE", "主体已停用或归档，不能配置接入");
  }
  const monthlyPolicy = isIndividualQuotaPrincipalType(principal.type)
    ? await trx.selectFrom("enterprise").select("employee_quota_monthly_from")
      .where("id", "=", enterpriseId).executeTakeFirst()
    : undefined;
  return { principal, monthlyPolicy };
}

export async function loadSingleRuleVersionIds(
  db: Kysely<Database>,
  enterpriseId: string,
  principalId: string,
): Promise<string[]> {
  const rows = await db.selectFrom("employee_model_rule_version")
    .select("id")
    .where("enterprise_id", "=", enterpriseId)
    .where("owner_principal_id", "=", principalId)
    .execute();
  return rows.map((r) => r.id);
}
