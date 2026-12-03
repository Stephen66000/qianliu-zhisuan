import Fastify, { type FastifyInstance } from "fastify";
import { readSpaceConfig, type SpaceConfig } from "@qianliu/config";
import type { SpaceStore } from "@qianliu/database";
import { SpaceAuthVerifier } from "./auth-verifier.js";
import { registerSpaceGatewayRoutes } from "./routes.js";
import { HttpSpaceUpstreamCaller, type SpaceUpstreamCaller } from "./upstream-caller.js";

export interface BuildSpaceGatewayAppOptions {
  store: SpaceStore;
  authVerifier?: SpaceAuthVerifier;
  upstreamCaller?: SpaceUpstreamCaller;
  config?: SpaceConfig;
  getConfig?: () => SpaceConfig;
  nowFn?: () => Date;
  logger?: boolean;
}

export function buildSpaceGatewayApp(opts: BuildSpaceGatewayAppOptions): {
  app: FastifyInstance;
  authVerifier: SpaceAuthVerifier;
} {
  const getConfig = opts.getConfig ?? (() => opts.config ?? readSpaceConfig(process.env));
  const initialConfig = getConfig();
  const authVerifier =
    opts.authVerifier ??
    new SpaceAuthVerifier({
      store: opts.store,
      spacePublicOrigin: initialConfig.spacePublicOrigin,
      introspectUrl: initialConfig.spaceIntrospectUrl,
      internalSharedSecret: initialConfig.spaceInternalSharedSecret,
      nowFn: opts.nowFn,
    });
  const upstreamCaller = opts.upstreamCaller ?? new HttpSpaceUpstreamCaller(new Map());

  const app = Fastify({ logger: opts.logger ?? false });
  app.get("/health", async () => ({ status: "ok", service: "gateway" }));
  registerSpaceGatewayRoutes(app, {
    store: opts.store,
    authVerifier,
    upstreamCaller,
    getConfig,
    nowFn: opts.nowFn,
  });

  return { app, authVerifier };
}
