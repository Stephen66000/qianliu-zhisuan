import { readSpaceConfig } from "@qianliu/config";
import { PostgresSpaceStore, type SpaceStore } from "@qianliu/database";
import type { Kysely } from "kysely";
import type { Database } from "@qianliu/database";

export async function runSpaceReconciliationTick(
  store: SpaceStore,
  options: { estimatedWriteoffEnabled?: boolean; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const estimatedWriteoffEnabled = options.estimatedWriteoffEnabled ?? false;
  const investigation = await store.runUnknownInvestigationTick(now);
  const expiry = await store.runUnknownExpiryJob({ estimatedWriteoffEnabled, now });
  return { investigation, expiry };
}

export async function runSpaceReconciliationOnce(
  db: Kysely<Database>,
  now = new Date(),
  options: { store?: SpaceStore; env?: NodeJS.ProcessEnv } = {},
) {
  const cfg = readSpaceConfig(options.env ?? process.env);
  const store = options.store ?? new PostgresSpaceStore(db);
  const res = await runSpaceReconciliationTick(store, {
    estimatedWriteoffEnabled: cfg.estimatedWriteoffEnabled,
    now,
  });
  return { skipped: false as const, ...res };
}
