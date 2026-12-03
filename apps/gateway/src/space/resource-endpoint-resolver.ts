import type { Kysely } from "kysely";
import type { Database } from "@qianliu/database";
import {
  capabilityConfiguredEndpoints,
  resolveProviderEndpoint,
  resolveProviderSecret,
  type ProviderCode,
} from "@qianliu/provider-adapters";

export type SpaceEndpointResolution =
  | { ok: true; baseUrl: string; apiKey: string }
  | { ok: false; code: string; message: string };

export type SpaceEndpointResolver = (resourceId: string) => Promise<SpaceEndpointResolution>;

export function createDatabaseSpaceEndpointResolver(options: {
  db: Kysely<Database>;
  credentialKek?: Buffer;
  env?: NodeJS.ProcessEnv;
}): SpaceEndpointResolver {
  const env = options.env ?? process.env;
  return async (resourceId: string): Promise<SpaceEndpointResolution> => {
    const row = await options.db
      .selectFrom("provider_resource as pr")
      .innerJoin("provider as pv", "pv.id", "pr.provider_id")
      .select([
        "pr.id",
        "pr.mode",
        "pr.status",
        "pr.archived_at",
        "pr.credential_ciphertext",
        "pv.code as provider_code",
        "pv.status as provider_status",
        "pv.archived_at as provider_archived_at",
        "pv.capability_set",
      ])
      .where("pr.id", "=", resourceId)
      .executeTakeFirst();

    if (
      !row ||
      row.archived_at !== null ||
      row.provider_archived_at !== null ||
      (row.status !== "ACTIVE" && row.status !== "DEGRADED") ||
      row.provider_status !== "ACTIVE"
    ) {
      return {
        ok: false,
        code: "UPSTREAM_ENDPOINT_UNCONFIGURED",
        message: "个人渠道上游资源不可用或已停用归档",
      };
    }

    const configured = capabilityConfiguredEndpoints(row.capability_set);
    const resolvedEndpoint = resolveProviderEndpoint({
      providerCode: row.provider_code,
      resourceMode: row.mode,
      operation: "CHAT_COMPLETIONS",
      configuredEndpoints: configured,
      env,
    });
    if (!resolvedEndpoint.ok || !resolvedEndpoint.url.trim()) {
      return {
        ok: false,
        code: "UPSTREAM_ENDPOINT_UNCONFIGURED",
        message: "个人渠道上游端点未配置",
      };
    }

    if (row.credential_ciphertext && !options.credentialKek) {
      return {
        ok: false,
        code: "UPSTREAM_ENDPOINT_UNCONFIGURED",
        message: "个人渠道凭据解密密钥缺失",
      };
    }

    const secret = resolveProviderSecret({
      providerCode: row.provider_code as ProviderCode,
      credentialCiphertext: row.credential_ciphertext,
      credentialKek: options.credentialKek ?? Buffer.alloc(0),
      env,
    });
    const apiKey = secret.reveal().trim();
    if (!apiKey) {
      return {
        ok: false,
        code: "UPSTREAM_ENDPOINT_UNCONFIGURED",
        message: "个人渠道上游凭据缺失或解密失败",
      };
    }

    return {
      ok: true,
      baseUrl: resolvedEndpoint.url,
      apiKey,
    };
  };
}
