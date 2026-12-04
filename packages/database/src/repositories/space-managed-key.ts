import { createHash, randomBytes } from "node:crypto";
import type { Kysely, Transaction } from "kysely";
import type {
  Database,
  SpaceDefaultAccessBrandState,
  SpaceDefaultAccessInitStatus,
} from "../kysely.js";
import { PrincipalAccessConfigRepository, type PoolSpec } from "./principal-access-config-repository.js";

export type PrincipalTypeValue = "EMPLOYEE" | "PROJECT" | "PERSONAL";

export function isIndividualQuotaPrincipalType(type: PrincipalTypeValue): boolean {
  return type === "EMPLOYEE" || type === "PERSONAL";
}

export function resolveTemplateBrandKey(providerCode: string): string {
  const normalized = providerCode.trim().toLowerCase();
  if (normalized === "glm" || normalized === "zhipu") return "zhipu";
  if (normalized === "deepseek") return "deepseek";
  return normalized;
}

/**
 * 为 Space（`PERSONAL`）主体自动签发/确保存在一把内部托管 `principal_key`（不返回明文），
 * 使其能够直接走智算原生 `principal_grant`、`principal_access_config` 与 Gateway 额度/模型鉴权管道。
 */
export async function ensureSpaceManagedPrincipalKey(
  dbOrTrx: Kysely<Database> | Transaction<Database>,
  enterpriseId: string,
  principalId: string,
): Promise<string> {
  const existing = await dbOrTrx
    .selectFrom("principal_key")
    .select("id")
    .where("enterprise_id", "=", enterpriseId)
    .where("principal_id", "=", principalId)
    .where("status", "=", "ACTIVE")
    .executeTakeFirst();
  if (existing) return existing.id;

  const digest = createHash("sha256").update(randomBytes(32)).digest("hex");
  const inserted = await dbOrTrx
    .insertInto("principal_key")
    .values({
      enterprise_id: enterpriseId,
      principal_id: principalId,
      key_prefix: "ql-space-sys",
      key_digest: digest,
      allowed_model_ids: JSON.stringify([]) as unknown as string[],
      status: "ACTIVE",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export interface DefaultSpacePoolTemplateEntry {
  provider_code: string;
  quota_value: string;
}

const DEFAULT_SPACE_POOLS: DefaultSpacePoolTemplateEntry[] = [
  { provider_code: "DeepSeek", quota_value: "100000000" },
  { provider_code: "GLM", quota_value: "100000000" },
];

function parseDefaultSpacePools(env: NodeJS.ProcessEnv): DefaultSpacePoolTemplateEntry[] {
  const raw = env.SPACE_DEFAULT_ACCESS_POOLS_JSON?.trim();
  if (!raw) return DEFAULT_SPACE_POOLS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_SPACE_POOLS;
    return parsed.filter(
      (item): item is DefaultSpacePoolTemplateEntry =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { provider_code?: unknown }).provider_code === "string" &&
        typeof (item as { quota_value?: unknown }).quota_value === "string",
    );
  } catch {
    return DEFAULT_SPACE_POOLS;
  }
}

function matchProviderEntry<T extends { provider_code: string }>(
  providers: readonly T[],
  targetCode: string,
): T | undefined {
  const normalized = targetCode.trim().toLowerCase();
  const exact = providers.find((p) => p.provider_code.toLowerCase() === normalized);
  if (exact) return exact;
  if (normalized === "zhipu" || normalized === "glm") {
    return providers.find(
      (p) => p.provider_code.toLowerCase() === "glm" || p.provider_code.toLowerCase() === "zhipu",
    );
  }
  return undefined;
}

export interface ApplyDefaultSpaceAccessResult {
  status: SpaceDefaultAccessInitStatus;
  applied: boolean;
  reason?: string;
  error: string | null;
  brandStates: Record<string, SpaceDefaultAccessBrandState>;
}

function normalizeBrandStatesRecord(
  raw: unknown,
): Record<string, SpaceDefaultAccessBrandState> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return { ...(raw as Record<string, SpaceDefaultAccessBrandState>) };
}

function summarizeBrandStates(
  templates: readonly DefaultSpacePoolTemplateEntry[],
  brandStates: Record<string, SpaceDefaultAccessBrandState>,
): { status: SpaceDefaultAccessInitStatus; error: string | null } {
  const templateStates = templates.map((spec) => brandStates[resolveTemplateBrandKey(spec.provider_code)]);
  const firstPending = templateStates.find((s) => !s || s.status === "PENDING");
  if (firstPending !== undefined || templateStates.some((s) => !s)) {
    const pendingError =
      templateStates.find((s) => s?.status === "PENDING" && s.error)?.error ?? "init_pending";
    return { status: "PENDING", error: pendingError };
  }
  const hasApplied = templateStates.some((s) => s?.status === "APPLIED");
  return {
    status: hasApplied ? "APPLIED" : "SKIPPED_ADMIN_CONFIGURED",
    error: null,
  };
}

async function loadExistingBrandEvidence(
  db: Kysely<Database>,
  enterpriseId: string,
  principalId: string,
  explicitBrandStates?: Record<string, SpaceDefaultAccessBrandState>,
) {
  const [bindingRow, existingGrants, existingDisabled, existingManual, keyRow] = await Promise.all([
    explicitBrandStates === undefined
      ? db
          .selectFrom("space_principal_binding")
          .select("default_access_brand_states")
          .where("enterprise_id", "=", enterpriseId)
          .where("principal_id", "=", principalId)
          .executeTakeFirst()
      : Promise.resolve(undefined),
    db
      .selectFrom("principal_grant")
      .select(["provider", "status"])
      .where("enterprise_id", "=", enterpriseId)
      .where("principal_id", "=", principalId)
      .execute(),
    db
      .selectFrom("principal_provider_disabled_model")
      .select("provider")
      .where("enterprise_id", "=", enterpriseId)
      .where("principal_id", "=", principalId)
      .execute(),
    db
      .selectFrom("principal_model_manual_authorization")
      .select("unified_model_id")
      .where("enterprise_id", "=", enterpriseId)
      .where("principal_id", "=", principalId)
      .execute(),
    db
      .selectFrom("principal_key")
      .select("allowed_model_ids")
      .where("enterprise_id", "=", enterpriseId)
      .where("principal_id", "=", principalId)
      .where("status", "=", "ACTIVE")
      .executeTakeFirst(),
  ]);

  return {
    brandStates: normalizeBrandStatesRecord(
      explicitBrandStates ?? bindingRow?.default_access_brand_states,
    ),
    grantBrandKeys: new Set(existingGrants.map((g) => resolveTemplateBrandKey(g.provider))),
    disabledBrandKeys: new Set(existingDisabled.map((d) => resolveTemplateBrandKey(d.provider))),
    manualModelIds: new Set(existingManual.map((m) => m.unified_model_id)),
    keyAllowedModelIds: Array.isArray(keyRow?.allowed_model_ids) ? keyRow.allowed_model_ids : [],
  };
}

function buildPreservedPoolsFromConfig(
  providers: Awaited<ReturnType<PrincipalAccessConfigRepository["read"]>>["providers"],
): PoolSpec[] {
  const preserved: PoolSpec[] = [];
  for (const prov of providers) {
    if (!prov.pool) continue;
    const enabledIds = [
      ...new Set(prov.models.filter((m) => m.enabled).map((m) => m.unified_model_id)),
    ];
    if (enabledIds.length === 0) continue;
    preserved.push({
      provider_code: prov.provider_code,
      quota_value: BigInt(prov.pool.quota_value),
      allow_overage: prov.pool.allow_overage,
      valid_until: prov.pool.valid_until,
      enabled_model_ids: enabledIds,
    });
  }
  return preserved;
}

type ReadSnapshotResult = Awaited<ReturnType<PrincipalAccessConfigRepository["read"]>>;

function classifyTemplatePendingBrands(params: {
  templates: readonly DefaultSpacePoolTemplateEntry[];
  providers: ReadSnapshotResult["providers"];
  evidence: Awaited<ReturnType<typeof loadExistingBrandEvidence>>;
  nextBrandStates: Record<string, SpaceDefaultAccessBrandState>;
  nowIso: string;
}) {
  const modelBrandMap = new Map<string, string>();
  for (const prov of params.providers) {
    const bKey = resolveTemplateBrandKey(prov.provider_code);
    for (const m of prov.models) modelBrandMap.set(m.unified_model_id, bKey);
  }

  const pendingSpecs: Array<{
    spec: DefaultSpacePoolTemplateEntry;
    brandKey: string;
    provider: ReadSnapshotResult["providers"][number] | undefined;
  }> = [];

  for (const spec of params.templates) {
    const brandKey = resolveTemplateBrandKey(spec.provider_code);
    const prev = params.nextBrandStates[brandKey];
    const provider = matchProviderEntry(params.providers, spec.provider_code);
    if (prev?.status === "APPLIED" || prev?.status === "SKIPPED_ADMIN_CONFIGURED") {
      continue;
    }
    const brandTouchedManually =
      (provider !== undefined && provider.pool !== null) ||
      params.evidence.grantBrandKeys.has(brandKey) ||
      params.evidence.disabledBrandKeys.has(brandKey) ||
      [...params.evidence.manualModelIds].some((id) => modelBrandMap.get(id) === brandKey) ||
      (prev === undefined &&
        params.evidence.keyAllowedModelIds.some((id) => modelBrandMap.get(id) === brandKey));

    if (brandTouchedManually) {
      params.nextBrandStates[brandKey] = {
        status: "SKIPPED_ADMIN_CONFIGURED",
        provider_code: provider?.provider_code ?? spec.provider_code,
        updated_at: params.nowIso,
        error: null,
      };
      continue;
    }
    pendingSpecs.push({ spec, brandKey, provider });
  }
  return pendingSpecs;
}

function resolveReadyPendingPools(params: {
  pendingSpecs: ReturnType<typeof classifyTemplatePendingBrands>;
  nextBrandStates: Record<string, SpaceDefaultAccessBrandState>;
  nowIso: string;
}): Array<{ brandKey: string; pool: PoolSpec }> {
  const readyToApply: Array<{ brandKey: string; pool: PoolSpec }> = [];
  for (const { spec, brandKey, provider } of params.pendingSpecs) {
    if (!provider) {
      params.nextBrandStates[brandKey] = {
        status: "PENDING",
        provider_code: spec.provider_code,
        updated_at: params.nowIso,
        error: "no_ready_models",
      };
      continue;
    }
    const readyModelIds = [
      ...new Set(provider.models.filter((m) => m.ready).map((m) => m.unified_model_id)),
    ];
    let quotaValue = 0n;
    try {
      quotaValue = BigInt(spec.quota_value);
    } catch {
      quotaValue = 0n;
    }
    if (readyModelIds.length === 0 || quotaValue <= 0n) {
      params.nextBrandStates[brandKey] = {
        status: "PENDING",
        provider_code: provider.provider_code,
        updated_at: params.nowIso,
        error: "no_ready_models",
      };
      continue;
    }
    readyToApply.push({
      brandKey,
      pool: {
        provider_code: provider.provider_code,
        quota_value: quotaValue,
        allow_overage: false,
        valid_until: null,
        enabled_model_ids: readyModelIds,
      },
    });
  }
  return readyToApply;
}

/**
 * 首次绑定新建 `PERSONAL` 主体及后续补偿时，按品牌逐一追踪 `default_access_brand_states` 并套用默认初始额度模板。
 *
 * R5：PERSONAL 主体计量口径始终为 `RAW_TOKEN`，允许启用厂商下所有就绪模型（含 API 与 CODING_PLAN）。
 * R6 & F4：仅补齐仍为 `PENDING` 的品牌，合并保留管理员已配置/调额/禁用的品牌，绝不覆盖人工修改。
 */
export async function applyDefaultSpaceAccessTemplate(
  db: Kysely<Database>,
  input: {
    enterpriseId: string;
    principalId: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    existingBrandStates?: Record<string, SpaceDefaultAccessBrandState>;
  },
): Promise<ApplyDefaultSpaceAccessResult> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const templates = parseDefaultSpacePools(input.env ?? process.env);
  const initialStates = normalizeBrandStatesRecord(input.existingBrandStates);
  if (templates.length === 0) {
    return {
      status: "PENDING",
      applied: false,
      reason: "empty_template",
      error: "empty_template",
      brandStates: initialStates,
    };
  }

  const repo = new PrincipalAccessConfigRepository(db);
  const config = await repo.read(input.enterpriseId, input.principalId);
  const evidence = await loadExistingBrandEvidence(
    db,
    input.enterpriseId,
    input.principalId,
    input.existingBrandStates,
  );
  const nextBrandStates = evidence.brandStates;

  // 若尚无任何模板初始化痕迹，但 config_version > 1，说明管理员已抢先保存过（即使置空了全部池）
  if (Object.keys(nextBrandStates).length === 0 && config.config_version > 1) {
    for (const spec of templates) {
      nextBrandStates[resolveTemplateBrandKey(spec.provider_code)] = {
        status: "SKIPPED_ADMIN_CONFIGURED",
        provider_code: spec.provider_code,
        updated_at: nowIso,
        error: null,
      };
    }
    return {
      status: "SKIPPED_ADMIN_CONFIGURED",
      applied: false,
      reason: "admin_configured",
      error: null,
      brandStates: nextBrandStates,
    };
  }

  const pendingSpecs = classifyTemplatePendingBrands({
    templates,
    providers: config.providers,
    evidence,
    nextBrandStates,
    nowIso,
  });

  if (pendingSpecs.length === 0) {
    const summary = summarizeBrandStates(templates, nextBrandStates);
    return {
      status: summary.status,
      applied: false,
      reason: summary.status === "SKIPPED_ADMIN_CONFIGURED" ? "admin_configured" : "already_initialized",
      error: summary.error,
      brandStates: nextBrandStates,
    };
  }

  const admin = await db
    .selectFrom("admin_user")
    .select("id")
    .where("enterprise_id", "=", input.enterpriseId)
    .where("status", "=", "ACTIVE")
    .where("archived_at", "is", null)
    .orderBy("created_at", "asc")
    .executeTakeFirst();
  if (!admin) {
    for (const item of pendingSpecs) {
      nextBrandStates[item.brandKey] = {
        status: "PENDING",
        provider_code: item.provider?.provider_code ?? item.spec.provider_code,
        updated_at: nowIso,
        error: "no_active_admin",
      };
    }
    return {
      status: "PENDING",
      applied: false,
      reason: "no_active_admin",
      error: "no_active_admin",
      brandStates: nextBrandStates,
    };
  }

  const readyToApply = resolveReadyPendingPools({ pendingSpecs, nextBrandStates, nowIso });
  if (readyToApply.length === 0) {
    return {
      status: "PENDING",
      applied: false,
      reason: "no_ready_models",
      error: "no_ready_models",
      brandStates: nextBrandStates,
    };
  }

  const mergedPools = buildPreservedPoolsFromConfig(config.providers);
  const existingProviderCodes = new Set(mergedPools.map((p) => p.provider_code));
  const appliedBrandKeys: string[] = [];
  for (const item of readyToApply) {
    if (existingProviderCodes.has(item.pool.provider_code)) continue;
    mergedPools.push(item.pool);
    appliedBrandKeys.push(item.brandKey);
  }

  if (appliedBrandKeys.length > 0) {
    await repo.put({
      enterpriseId: input.enterpriseId,
      principalId: input.principalId,
      adminUserId: admin.id,
      expectedVersion: config.config_version,
      idempotencyKey: `space-init:${input.principalId}:v${config.config_version}:${[...appliedBrandKeys].sort().join(",")}`,
      pools: mergedPools,
    });
    for (const item of readyToApply) {
      if (appliedBrandKeys.includes(item.brandKey)) {
        nextBrandStates[item.brandKey] = {
          status: "APPLIED",
          provider_code: item.pool.provider_code,
          updated_at: nowIso,
          error: null,
        };
      }
    }
  }

  const summary = summarizeBrandStates(templates, nextBrandStates);
  return {
    status: summary.status,
    applied: appliedBrandKeys.length > 0,
    ...(summary.status === "PENDING" ? { reason: summary.error ?? "partial_pending" } : {}),
    error: summary.error,
    brandStates: nextBrandStates,
  };
}
