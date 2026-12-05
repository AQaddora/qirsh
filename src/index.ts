import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { buildApp } from "./server.js";

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  const { app, watcher, webhooks, projects, users } = await buildApp({ config, db });

  watcher.start();
  webhooks.start();
  await app.listen({ port: config.port, host: config.host });
  const active = projects.list().filter((p) => p.status === "active");
  app.log.info({ projects: active.length }, `TronGate is running with ${active.length} active project(s). Dashboard: ${config.publicUrl}/admin`);
  if (!users.hasAdmin()) {
    app.log.warn("No admin account yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, or run: npm run admin -- create-admin you@example.com");
  }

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
