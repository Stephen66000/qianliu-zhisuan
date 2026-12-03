/**
 * gateway 运行入口。测试不 import 此文件；装配逻辑由 production-gateway.ts 导出供测试复用。
 */
import { installGracefulShutdown } from "@qianliu/observability";
import { createProductionGateway } from "./production-gateway.js";

async function start(): Promise<void> {
  const gateway = createProductionGateway({ env: process.env });
  const shutdown = installGracefulShutdown({
    serviceName: "gateway",
    close: gateway.close,
    log: (message, error) => gateway.app.log.info({ error }, message),
  });
  try {
    await gateway.app.listen({ port: gateway.port, host: gateway.host });
  } catch (error) {
    shutdown.uninstall();
    await gateway.close().catch(() => undefined);
    throw error;
  }
  gateway.app.log.info(
    { port: gateway.port, host: gateway.host },
    "gateway listening (real-pipeline; caller=openai-compatible-http; space-endpoint-resolver=db)",
  );
}

start().catch((err) => {
  console.error("gateway 启动失败:", err);
  process.exitCode = 1;
});
