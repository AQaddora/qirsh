import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { AppAuthService } from "./app-auth.js";
import { AppReads } from "./app-reads.js";
import { AuditLog } from "./audit.js";
import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { ForwarderService } from "./forwarders.js";
import { InvoiceService } from "./invoices.js";
import { ProjectService } from "./projects.js";
import { ApnsSender, PushService, type PushSender } from "./push.js";
import { ReauthService } from "./reauth.js";
import { appApiRoutes } from "./routes/app-api.js";
import { requireApiKey } from "./routes/auth.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { installErrorHandler, projectRoutes } from "./routes/project-api.js";
import { publicRoutes } from "./routes/public.js";
import { appWalletRoutes } from "./routes/app-wallet.js";
import { walletRoutes } from "./routes/wallet.js";
import { Sweeper } from "./sweeper.js";
import { TronForwarderChain, type ForwarderChain } from "./tron/forwarder-chain.js";
import { TronGridClient, type TransferSource } from "./tron/trongrid.js";
import { TronWithdrawalChain, type WithdrawalChain } from "./tron/withdraw-chain.js";
import { UserService } from "./users.js";
import { WalletService } from "./wallet.js";
import { PaymentWatcher } from "./watcher.js";
import { WebhookDispatcher } from "./webhooks.js";

export interface AppOptions {
  config: Config;
  db: DB;
  /** Override the chain data source for every network (tests, alternative providers). */
  transferSource?: TransferSource;
  /** Override fetch used for webhook delivery (tests). */
  webhookFetch?: typeof fetch;
  /** Override the forwarder chain port (tests use FakeChain). Defaults to TronForwarderChain over TronGrid. */
  forwarderChain?: ForwarderChain;
  /** Override the chain port for payer-wallet withdrawals (tests). Defaults to TronWithdrawalChain over TronGrid. */
  withdrawalChain?: WithdrawalChain;
  /** Override fetch used by the default TronForwarderChain (tests). */
  rpcFetch?: typeof fetch;
  /** Override the APNs transport (tests). Defaults to ApnsSender when APNS_* is configured, else push is off. */
  pushSender?: PushSender;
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

  // Forwarder mode. The chain port always exists: payment detection on deposit addresses needs no key.
  let forwarders: ForwarderService | undefined;
  const forwarderChain: ForwarderChain =
    opts.forwarderChain ??
    new TronForwarderChain(config, {
      fetch: opts.rpcFetch,
      now: opts.now,
      // Signing is limited to factories of the current contract generation that passed verification.
      isKnownFactory: (network, address) => Boolean(forwarders?.current(network, address)),
    });
  forwarders = new ForwarderService(db, config, forwarderChain, app.log, opts.now);
  invoices.useForwarders(forwarders);

  // Single-store installs keep working from env vars; the first admin comes from ADMIN_EMAIL/ADMIN_PASSWORD.
  projects.syncLegacyProject();
  // The fee collector comes from the environment; refuse to start if it is some project's wallet.
  projects.assertCollectorsDistinct();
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
  const watcher = new PaymentWatcher(db, config, invoices, projects, sourceFor, app.log, opts.now, forwarderChain);
  const sweeper = new Sweeper(db, config, invoices, forwarders, forwarderChain, app.log, opts.now);
  invoices.onEvent((invoice, event) => {
    if (event === "invoice.paid" || event === "invoice.expired") sweeper.reconcile(invoice.id);
  });
  watcher.onDepositChange((invoiceId) => sweeper.reconcile(invoiceId));

  const audit = new AuditLog(db, opts.now);
  const reauth = new ReauthService(db, opts.now);
  // The payer wallet: overpayments become store credit. Withdrawals go through the node without any key here.
  const withdrawalChain = opts.withdrawalChain ?? new TronWithdrawalChain(config, { fetch: opts.rpcFetch, now: opts.now });
  const wallet = new WalletService(db, config, invoices, projects, withdrawalChain, app.log, opts.now);
  invoices.onEvent((invoice, event) => {
    if (event === "invoice.paid") wallet.creditOverpayment(invoice);
  });
  // The Qirsh iOS apps: device sign-in, merchant reads and push (off unless APNS_* is set).
  const appAuth = new AppAuthService(db, opts.now);
  const appReads = new AppReads(db, config, opts.now);
  const push = new PushService(db, config, opts.pushSender ?? ApnsSender.fromConfig(config), app.log, opts.now);
  invoices.onEvent((invoice, event) => push.onInvoiceEvent(invoice, event));
  watcher.onDepositChange((invoiceId) => {
    const inv = invoices.get(invoiceId);
    if (inv) push.onDepositChange(inv);
  });
  const deps = { config, db, invoices, webhooks, watcher, projects, users, sweeper, forwarders, forwarderChain, audit, reauth, wallet, appAuth, appReads, push };
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });
  await app.register(publicRoutes, deps);
  await app.register(walletRoutes, deps);
  await app.register(
    async (api) => {
      api.addHook("onRequest", requireApiKey(projects));
      installErrorHandler(api);
      await api.register(projectRoutes, deps);
    },
    { prefix: "/api/v1" },
  );
  await app.register(dashboardRoutes, { prefix: "/dashboard/api", ...deps });
  await app.register(appWalletRoutes, { prefix: "/app/v1", ...deps });
  await app.register(appApiRoutes, { prefix: "/app/v1", ...deps });

  return { app, invoices, webhooks, watcher, projects, users, sweeper, forwarders, forwarderChain, audit, reauth, wallet, appAuth, appReads, push };
}
