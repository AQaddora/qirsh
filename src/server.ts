import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { InvoiceService } from "./invoices.js";
import { ProjectService } from "./projects.js";
import { requireApiKey } from "./routes/auth.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { installErrorHandler, projectRoutes } from "./routes/project-api.js";
import { publicRoutes } from "./routes/public.js";
import { TronGridClient, type TransferSource } from "./tron/trongrid.js";
import { UserService } from "./users.js";
import { PaymentWatcher } from "./watcher.js";
import { WebhookDispatcher } from "./webhooks.js";

export interface AppOptions {
  config: Config;
  db: DB;
  /** Override the chain data source for every network (tests, alternative providers). */
  transferSource?: TransferSource;
  /** Override fetch used for webhook delivery (tests). */
  webhookFetch?: typeof fetch;
  now?: () => number;
  logger?: boolean;
}

export async function buildApp(opts: AppOptions) {
  const { config, db } = opts;
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: 64 * 1024,
  });

  const projects = new ProjectService(db, config, opts.now);
  const users = new UserService(db, config.sessionTtlMs, opts.now);
  const invoices = new InvoiceService(db, config, opts.now);
  const webhooks = new WebhookDispatcher(db, config, projects, app.log, opts.webhookFetch, opts.now);
  invoices.onEvent((invoice, event) => webhooks.enqueue(invoice, event));

  // Single-store installs keep working from env vars; the first admin comes from ADMIN_EMAIL/ADMIN_PASSWORD.
  projects.syncLegacyProject();
  if (config.admin && !users.hasAdmin() && !users.getByEmail(config.admin.email)) {
    await users.create({ email: config.admin.email, password: config.admin.password, role: "admin", name: "Admin" });
  }

  const clients = new Map<Network, TransferSource>();
  const sourceFor = (network: Network): TransferSource => {
    if (opts.transferSource) return opts.transferSource;
    let client = clients.get(network);
    if (!client) {
      // TronGrid keys are issued for mainnet; testnets are queried without one.
      client = new TronGridClient(config.networks[network].apiUrl, network === "mainnet" ? config.tronGridApiKey : undefined);
      clients.set(network, client);
    }
    return client;
  };
  const watcher = new PaymentWatcher(db, config, invoices, projects, sourceFor, app.log, opts.now);

  const deps = { config, db, invoices, webhooks, watcher, projects, users };
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(publicRoutes, deps);
  await app.register(
    async (api) => {
      api.addHook("onRequest", requireApiKey(projects));
      installErrorHandler(api);
      await api.register(projectRoutes, deps);
    },
    { prefix: "/api/v1" },
  );
  await app.register(dashboardRoutes, { prefix: "/dashboard/api", ...deps });

  return { app, invoices, webhooks, watcher, projects, users };
}
