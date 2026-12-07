import { hasFeePayer, loadConfig, sharedFeeKeyWarning, type Network } from "./config.js";
import { openDatabase } from "./db.js";
import { buildApp } from "./server.js";

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  const { app, watcher, webhooks, projects, users, sweeper, forwarders, wallet } = await buildApp({ config, db });

  // Verify configured forwarder factories in the background; the sweeper retries every 5 minutes while one is missing.
  void forwarders.refresh();
  watcher.start();
  webhooks.start();
  sweeper.start();
  wallet.start();
  await app.listen({ port: config.port, host: config.host });
  const active = projects.list().filter((p) => p.status === "active");
  app.log.info({ projects: active.length }, `Qirsh is running with ${active.length} active project(s). Dashboard: ${config.publicUrl}/admin`);
  if (hasFeePayer(config)) {
    const feePayers = Object.fromEntries(Object.entries(config.forwarder.feePayers).map(([n, p]) => [n, p.address]));
    app.log.info({ feePayers }, "fee payer configured for forwarder sweeps (it can only pay gas)");
  }
  for (const n of Object.keys(config.networks) as Network[]) {
    const collector = config.networks[n].feeCollector;
    if (collector) app.log.info({ network: n, collector, defaultFee: config.forwarder.sweepFeeDefault }, "sweep fees are collected on this network");
  }
  if (config.wallet.enabled) app.log.info({ withdrawFee: config.wallet.withdrawFee }, `payer wallet is on: overpayments become store credit (${config.publicUrl}/wallet)`);
  const sharedKey = sharedFeeKeyWarning(config);
  if (sharedKey) app.log.warn(sharedKey);
  if (!users.hasAdmin()) {
    app.log.warn("No admin account yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, or run: npm run admin -- create-admin you@example.com");
  }

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    watcher.stop();
    webhooks.stop();
    sweeper.stop();
    wallet.stop();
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
