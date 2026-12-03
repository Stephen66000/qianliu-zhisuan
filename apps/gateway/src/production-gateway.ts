/**
 * 生产 Gateway 装配工厂（可被 main.ts 直接启动，也可在隔离测试中注入假配置/假 DB/假 fetch）。
 */
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import {
  createKysely,
  DispatchPolicyRepository,
  GatewayLedgerRepository,
  QuotaGateRepository,
  ResourcePoolRepository,
  RuntimeAssuranceRepository,
  type Database,
  type SpaceStore,
} from "@qianliu/database";
import { capabilityConfiguredEndpoints, decodeKek, resolveProviderSecret } from "@qianliu/provider-adapters";
import { buildGateway } from "./server.js";
import { createRealPipeline, type RouteCandidateRow } from "./pipeline/real-pipeline.js";
import { readTruncationConfig } from "./pipeline/history-truncation.js";
import { createProductionUpstreamRuntime } from "./upstream-caller-factory.js";
import type { SpaceAuthVerifier, SpaceEndpointResolver } from "./space/index.js";

export interface ProductionGatewayOptions {
  env?: NodeJS.ProcessEnv;
  db?: Kysely<Database>;
  spaceStore?: SpaceStore;
  spaceAuthVerifier?: SpaceAuthVerifier;
  spaceEndpointResolver?: SpaceEndpointResolver;
  spaceFetch?: typeof fetch;
  spaceConfig?: SpaceConfig;
}

export interface ProductionGatewayInstance {
  app: FastifyInstance;
  db: Kysely<Database>;
  port: number;
  host: string;
  close: () => Promise<void>;
}

/** F-02：敏感环境变量缺失即启动失败（不提供 dev fallback）。 */
function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const val = env[name];
  if (!val) {
    throw new Error(`必需环境变量 ${name} 未设置（不提供 dev fallback；见 F-02 整改）`);
  }
  return val;
}

function runtimeMode(value: string | undefined): "OFF" | "OBSERVE" | "ENFORCE" {
  const mode = value ?? "OBSERVE";
  if (mode !== "OFF" && mode !== "OBSERVE" && mode !== "ENFORCE") {
    throw new Error("RUNTIME_ASSURANCE_MODE 必须是 OFF、OBSERVE 或 ENFORCE");
  }
  return mode;
}

export function createProductionGateway(options: ProductionGatewayOptions = {}): ProductionGatewayInstance {
  const env = options.env ?? process.env;
  const port = Number(env.GATEWAY_PORT ?? 8787);
  const host = env.GATEWAY_HOST ?? "127.0.0.1";
  const ownsDb = !options.db;
  const db = options.db ?? createKysely(env.DATABASE_URL);
  const pepper = requireEnv(env, "GATEWAY_KEY_PEPPER");
  const credentialKek = decodeKek(requireEnv(env, "CREDENTIAL_KEK"));

  const ledgerRepo = new GatewayLedgerRepository(db);
  const poolRepo = new ResourcePoolRepository(db);
  const dispatchRepo = new DispatchPolicyRepository(db);
  const quotaRepo = new QuotaGateRepository(db);
  const runtimeAssuranceRepo = new RuntimeAssuranceRepository(db);

  const upstreamRuntime = createProductionUpstreamRuntime(env);
  const caller = upstreamRuntime.caller;

  const listCandidates = async (enterpriseId: string, model: string): Promise<RouteCandidateRow[]> => {
    const routes = await db
      .selectFrom("model_route")
      .innerJoin("unified_model", "unified_model.id", "model_route.unified_model_id")
      .innerJoin("provider_resource", "provider_resource.id", "model_route.provider_resource_id")
      .innerJoin("provider", "provider.id", "provider_resource.provider_id")
      .select([
        "model_route.id as route_id",
        "provider_resource.id as resource_id",
        "provider_resource.provider_id",
        "unified_model.id as unified_model_id",
        "provider.code as provider_code",
        "provider.adapter_type as provider_adapter_type",
        "provider.capability_set as provider_capability_set",
        "model_route.upstream_model",
        "model_route.priority",
        "model_route.weight",
        "provider_resource.mode",
        "provider_resource.status",
        "provider_resource.credential_ciphertext",
        "provider_resource.concurrency_limit",
      ])
      .where("model_route.enterprise_id", "=", enterpriseId)
      .where("unified_model.enterprise_id", "=", enterpriseId)
      .where("provider_resource.enterprise_id", "=", enterpriseId)
      .where("provider.enterprise_id", "=", enterpriseId)
      .where("unified_model.alias", "=", model)
      .where("model_route.enabled", "=", true)
      .where("provider.status", "=", "ACTIVE")
      .where("provider.archived_at", "is", null)
      .where("provider_resource.archived_at", "is", null)
      .execute();
    return routes.map((r) => {
      const configured = capabilityConfiguredEndpoints(r.provider_capability_set);
      return {
        routeId: r.route_id,
        resourceId: r.resource_id,
        providerCode: r.provider_code,
        adapterType: r.provider_adapter_type,
        upstreamModel: r.upstream_model,
        priority: r.priority,
        weight: r.weight,
        mode: r.mode as "API" | "CODING_PLAN",
        status: r.status,
        probe: false,
        principalId: "",
        providerId: r.provider_id,
        unifiedModelId: r.unified_model_id,
        baseUrl: configured.base_url ?? undefined,
        endpoints: configured.endpoints ?? undefined,
        secret: resolveProviderSecret({
          providerCode: r.provider_code as "deepseek" | "zhipu" | "kimi",
          credentialCiphertext: r.credential_ciphertext,
          credentialKek,
          env,
        }),
        concurrencyLimit: r.concurrency_limit ?? 0,
      };
    });
  };

  const pipeline = createRealPipeline({
    db,
    ledgerRepo,
    caller,
    poolRepo,
    dispatchRepo,
    quotaRepo,
    runtimeAssuranceRepo,
    runtimeAssuranceMode: runtimeMode(env.RUNTIME_ASSURANCE_MODE),
    runtimeAssuranceWecomNotify: env.RUNTIME_ASSURANCE_WECOM_NOTIFY === "true",
    listCandidates,
    resolveDispatchInput: (
      enterpriseId,
      _principalId,
      _unifiedModel,
      winnerResourceId,
      _winnerMode,
      now,
      upstreamModel,
    ) => dispatchRepo.resolveResourceOperatingInput(enterpriseId, winnerResourceId, now, upstreamModel),
    maxAttempts: 2,
    halfOpenProbeLeaseMs: upstreamRuntime.halfOpenProbeLeaseMs,
    concurrencyLeaseTtlMs: upstreamRuntime.concurrencyLeaseTtlMs,
    truncationConfig: readTruncationConfig(env),
  });

  const spaceConfig = options.spaceConfig ?? readSpaceConfig(env);
  const app = buildGateway(db, pepper, pipeline, {
    port,
    host,
    credentialKek,
    env,
    spaceConfig,
    spaceStore: options.spaceStore,
    spaceAuthVerifier: options.spaceAuthVerifier,
    spaceEndpointResolver: options.spaceEndpointResolver,
    spaceFetch: options.spaceFetch,
  });

  return {
    app,
    db,
    port,
    host,
    close: async () => {
      await app.close();
      if (ownsDb) {
        await db.destroy();
      }
    },
  };
}
