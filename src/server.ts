import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { InvoiceService } from "./invoices.js";
import { apiRoutes } from "./routes/api.js";
import { publicRoutes } from "./routes/public.js";
import { TronGridClient, type TransferSource } from "./tron/trongrid.js";
import { PaymentWatcher } from "./watcher.js";
import { WebhookDispatcher } from "./webhooks.js";

export interface AppOptions {
  config: Config;
  db: DB;
  /** Override the chain data source (tests, alternative providers). */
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

  const invoices = new InvoiceService(db, config, opts.now);
  const webhooks = new WebhookDispatcher(db, config, app.log, opts.webhookFetch, opts.now);
  invoices.onEvent((invoice, event) => webhooks.enqueue(invoice, event));

  const source = opts.transferSource ?? new TronGridClient(config.tronGrid.apiUrl, config.tronGrid.apiKey);
  const watcher = new PaymentWatcher(db, config, invoices, source, app.log, opts.now);

  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(publicRoutes, { config, invoices, watcher });
  await app.register(apiRoutes, { prefix: "/api/v1", config, db, invoices, webhooks, watcher });

  return { app, invoices, webhooks, watcher };
}
