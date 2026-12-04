import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { buildApp } from "./server.js";

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  const { app, watcher, webhooks } = await buildApp({ config, db });

  watcher.start();
  webhooks.start();
  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    { network: config.network, address: config.merchantAddress, token: config.token.contract },
    `TronGate is accepting ${config.token.symbol} on ${config.network}. Dashboard: ${config.publicUrl}/admin`,
  );

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    watcher.stop();
    webhooks.stop();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
