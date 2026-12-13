import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuditLog } from "../audit.js";
import { feePayerFor, hasFeePayer, type Network } from "../config.js";
import { EXCHANGE_NOTICE, type ForwarderService } from "../forwarders.js";
import { InvoiceError } from "../invoices.js";
import { AmountError, formatAmount, parseAmount, parseRate, sunToTokenUnits, type Rate } from "../money.js";
import { projectSweepFee, type ProjectInput, type ProjectRow, type ProjectService } from "../projects.js";
import { isValidTronAddress } from "../tron/address.js";
import type { FeeWalletResources, FeeWalletStatus, ForwarderChain } from "../tron/forwarder-chain.js";
import type { PayoutRow } from "../sweeper.js";
import { generatePassword, type UserService } from "../users.js";
import { CSRF_HEADER, readCookie, requireAdmin, requireSession, SESSION_COOKIE, sessionCookie } from "./auth.js";
import { httpUrlSchema, installErrorHandler, projectRoutes, projectToJson, type ProjectApiDeps } from "./project-api.js";
import type { ReauthService } from "../reauth.js";
import {
  adminSecurityRoutes,
  auditProjectChanges,
  dangerousProjectChanges,
  projectAuditRoutes,
  reauthRoutes,
  recordAudit,
  requireReauth,
} from "./security.js";

interface Deps extends ProjectApiDeps {
  projects: ProjectService;
  users: UserService;
  forwarders: ForwarderService;
  forwarderChain?: ForwarderChain;
  audit: AuditLog;
  reauth: ReauthService;
}

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must look like #007a3d");
const network = z.enum(["mainnet", "nile", "shasta"]);

/** Fields a project's own users may change. */
const MemberSettings = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  webhook_url: httpUrlSchema.nullable().optional(),
  brand_color: color.nullable().optional(),
  invoice_ttl_minutes: z.number().int().min(5).max(1440).nullable().optional(),
});
/** Admins can also move the wallet, switch networks, and enable or disable the project. */
const AdminSettings = MemberSettings.extend({
  merchant_address: tronAddress.optional(),
  network: network.optional(),
  allow_simulation: z.boolean().optional(),
  status: z.enum(["active", "disabled"]).optional(),
  deposit_mode: z.enum(["amount", "forwarder"]).optional(),
  /** Token units per forwarder invoice, e.g. "1.5". null follows SWEEP_FEE_DEFAULT again. */
  sweep_fee: z
    .string()
    .trim()
    .regex(/^(0|[1-9]\d*)(\.\d+)?$/, 'must be a decimal like "1.5"')
    .max(40)
    .nullable()
    .optional(),
  sweep_fee_payer: z.enum(["merchant", "customer"]).optional(),
  /** Forwarder mode: invoices created with customer_ref reuse that customer's deposit address. */
  customer_addresses: z.boolean().optional(),
  sweep_policy: z.enum(["immediate", "deferred"]).optional(),
  /** Token units, e.g. "500". null turns the amount threshold off. */
  auto_payout_amount: z
    .string()
    .trim()
    .regex(/^(0|[1-9]\d*)(\.\d+)?$/, 'must be a decimal like "500"')
    .max(40)
    .nullable()
    .optional(),
  auto_payout_addresses: z.number().int().min(1).max(10_000).nullable().optional(),
});
const ADMIN_ONLY = [
  "merchant_address",
  "network",
  "allow_simulation",
  "status",
  "deposit_mode",
  "sweep_fee",
  "sweep_fee_payer",
  "customer_addresses",
  "sweep_policy",
  "auto_payout_amount",
  "auto_payout_addresses",
] as const;
/** Operator-entered TRX price (token units per TRX) for the fee recommendation. Overrides TRX_USDT_RATE. */
const RATE_KEY = "settings.trx_usdt_rate";
const ENV_MANAGED = ["merchant_address", "network", "allow_simulation", "webhook_url", "deposit_mode"] as const;

const toInput = (b: z.infer<typeof AdminSettings>): ProjectInput => ({
  name: b.name,
  webhookUrl: b.webhook_url,
  brandColor: b.brand_color,
  invoiceTtlMinutes: b.invoice_ttl_minutes,
  merchantAddress: b.merchant_address,
  network: b.network,
  allowSimulation: b.allow_simulation,
  status: b.status,
  depositMode: b.deposit_mode,
  sweepFeePayer: b.sweep_fee_payer,
  customerAddresses: b.customer_addresses,
  sweepPolicy: b.sweep_policy,
  autoPayoutAddresses: b.auto_payout_addresses,
});

const Password = z.string().min(12, "must be at least 12 characters").max(200);

export async function dashboardRoutes(app: FastifyInstance, deps: Deps) {
  const { config, projects, users, invoices, watcher, sweeper, forwarders, audit, reauth } = deps;
  const security = { config, projects, audit, reauth };
  const secureCookie = config.publicUrl.startsWith("https://");
  installErrorHandler(app);

  app.post("/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (req.headers[CSRF_HEADER] !== "1") return reply.code(403).send({ error: { code: "csrf", message: "Missing CSRF header." } });
    const body = z.object({ email: z.string().trim().max(254), password: z.string().max(200) }).parse(req.body);
    const session = await users.login(body.email, body.password);
    if (!session) return reply.code(401).send({ error: { code: "invalid_credentials", message: "Wrong email or password." } });
    reply.header("set-cookie", sessionCookie(session.token, config.sessionTtlMs / 1000, secureCookie));
    return { user: users.toPublic(session.user) };
  });

  await app.register(async (authed) => {
    authed.addHook("onRequest", requireSession(users));
    await reauthRoutes(authed, security);

    authed.post("/logout", async (req, reply) => {
      users.logout(readCookie(req, SESSION_COOKIE));
      reply.header("set-cookie", sessionCookie("", 0, secureCookie));
      return { ok: true };
    });

    authed.get("/me", async (req) => {
      const user = req.user!;
      const list = user.role === "admin" ? projects.list() : projects.list(users.projectIds(user.id));
      return {
        user: users.toPublic(user),
        projects: list.map((p) => projectToJson(p, config)),
        networks: Object.fromEntries(Object.entries(config.networks).map(([k, n]) => [k, { token: n.token }])),
        // Members see whether payment detection is healthy, not other projects' errors or counts.
        watcher: user.role === "admin" ? watcher.health() : (({ ok, last_poll_at, catching_up }) => ({ ok, last_poll_at, catching_up }))(watcher.health()),
        // Operator-wide sweeper state (last error, other tenants' budgets, fee wallet balances) is for admins only.
        sweeper: user.role === "admin" ? sweeper.health() : sweeper.summaryFor(list.map((p) => p.id)),
      };
    });

    authed.post("/me/password", async (req) => {
      const body = z.object({ current_password: z.string().max(200), new_password: Password }).parse(req.body);
      const fresh = users.get(req.user!.id)!;
      const ok = await users.login(fresh.email, body.current_password);
      if (!ok) throw new InvoiceError("Current password is wrong.", 400, "invalid_credentials");
      users.logout(ok.token);
      await users.setPassword(fresh.id, body.new_password); // also signs out other sessions
      return { ok: true };
    });

    // ---------- one project (members of it, or any admin) ----------
    await authed.register(
      async (scope) => {
        scope.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
          const pid = (req.params as { pid?: string }).pid ?? "";
          const project = projects.get(pid);
          if (!project || !users.canAccess(req.user!, pid)) {
            return reply.code(404).send({ error: { code: "not_found", message: "Project not found." } });
          }
          req.project = project;
        });

        // Pass only the services: the options object Fastify gave us also carries this plugin's own `prefix`.
        await scope.register(projectRoutes, { config: deps.config, db: deps.db, invoices, webhooks: deps.webhooks, watcher, sweeper });
        await projectAuditRoutes(scope, security);

        scope.get("/settings", async (req) => {
          const p = req.project!;
          return {
            project: projectToJson(p, config),
            webhook_secret: p.webhook_secret,
            api_keys: projects.listApiKeys(p.id).map(keyToJson),
            members: users.listForProject(p.id).map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role })),
          };
        });

        scope.patch("/settings", async (req, reply) => {
          const isAdmin = req.user!.role === "admin";
          const body = (isAdmin ? AdminSettings : MemberSettings).strict().parse(req.body) as z.infer<typeof AdminSettings>;
          if (!isAdmin && ADMIN_ONLY.some((k) => k in body)) throw new InvoiceError("Only admins can change this.", 403, "forbidden");
          guardEnvManaged(req.project!, body);
          return saveSettings(req.project!, body, req, reply);
        });

        /**
         * Forwarder mode status for the settings card (members can read it). The checklist reads the chain, so it is
         * cached per project in ForwarderService and this route has its own rate limit; `?requirements=0` (the
         * invoice list's refresh loop) answers from the database only.
         */
        scope.get("/forwarder", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
          const p = req.project!;
          const { requirements: want } = z.object({ requirements: z.enum(["0", "1"]).optional() }).parse(req.query ?? {});
          const requirements = want === "0" ? undefined : await forwarders.requirements(p);
          const fw = sweeper.feeWalletStatus(p.network);
          return {
            deposit_mode: p.deposit_mode,
            factory: p.forwarder_factory ?? config.networks[p.network].forwarderFactory ?? null,
            requirements: requirements ? { ok: requirements.ok, checks: requirements.checks } : null,
            notice: EXCHANGE_NOTICE,
            fee_wallet: feePayerFor(config, p.network) ? { address: feePayerFor(config, p.network)!.address, level: fw?.level ?? null } : null,
            // What a new invoice of this project pays for its sweep (0 without a collector), and who bears it.
            sweep_fee: formatAmount(forwarders.feeTerms(p).fee, config.networks[p.network].token.decimals),
            sweep_fee_payer: p.sweep_fee_payer,
            fee_collector: config.networks[p.network].feeCollector ?? null,
            sweeps: sweeper.counts({ projectId: p.id }),
            budget_exhausted: sweeper.budgetExhausted(p.id),
            sweep_min_amount: config.forwarder.sweepMinAmount,
            sweep_stray_min_amount: config.forwarder.sweepStrayMinAmount,
            customer_addresses: Boolean(p.customer_addresses),
            sweep_policy: p.sweep_policy,
          };
        });

        /**
         * Payouts card: every address of the project that holds funds (per invoice or per customer), the held total, a
         * cost estimate from measured sweeps, the running payout and the recent ones. DB only.
         */
        scope.get("/held", async (req) => {
          const p = req.project!;
          const net = config.networks[p.network];
          const d = net.token.decimals;
          const held = sweeper.held(p.id);
          const eligible = held.filter((h) => h.eligible && h.sweep_status !== "queued" && h.sweep_status !== "broadcast");
          const costs = sweepCosts(p.network);
          const estimateSun =
            costs.deploy.avg_sun != null && costs.flush.avg_sun != null
              ? eligible.reduce((s, h) => s + (h.deployed ? costs.flush.avg_sun! : costs.deploy.avg_sun!), 0)
              : null;
          const rate = trxRate();
          const parsedRate = rate.trx_usdt_rate ? parseRate(rate.trx_usdt_rate) : undefined;
          return {
            currency: net.token.symbol,
            sweep_policy: p.sweep_policy,
            total_held: formatAmount(held.reduce((s, h) => s + h.held, 0), d),
            payout_total: formatAmount(eligible.reduce((s, h) => s + h.held, 0), d),
            payout_addresses: eligible.length,
            /** Sum of measured average costs: a first sweep (deploy + flush) or a flush-only sweep per address. */
            payout_estimate_trx: estimateSun == null ? null : formatAmount(estimateSun, 6),
            payout_estimate_value: estimateSun != null && parsedRate ? formatAmount(sunToTokenUnits(BigInt(estimateSun), parsedRate, d), d) : null,
            addresses: held.map((h) => ({
              kind: h.kind,
              id: h.id,
              address: h.address,
              destination: h.destination,
              /** Bound to a wallet the project no longer uses: a payout sends these funds there, not to the current wallet. */
              previous_wallet: h.destination !== p.merchant_address,
              customer_ref: h.customer_ref,
              invoice_id: h.invoice_id,
              held: formatAmount(h.held, d),
              sweep_status: h.sweep_status,
              sweep_error: h.sweep_error,
              deployed: h.deployed == null ? null : Boolean(h.deployed),
              eligible: h.eligible,
            })),
            running_payout: sweeper.runningPayout(p.id)?.id ?? null,
            payouts: sweeper.payouts(p.id).map((row) => payoutToJson(p.network, row, parsedRate, false)),
          };
        });

        /**
         * Payout: sweep every eligible held address now. A dangerous action: it spends the operator's TRX and moves the
         * project's funds (to the wallet bound in each address), so it needs a fresh password and writes an audit row.
         */
        scope.post("/payouts", async (req, reply) => {
          const p = req.project!;
          requireReauth(reauth, req);
          const payout = sweeper.startPayout(p.id, { trigger: "manual", actorEmail: req.user!.email });
          const net = config.networks[p.network];
          recordAudit(audit, req, {
            projectId: p.id,
            action: "project.payout_started",
            target: payout.id,
            new: `${payout.addresses} addresses, ${formatAmount(payout.amount_held, net.token.decimals)} ${net.token.symbol}`,
          });
          return reply.code(201).send(payoutToJson(p.network, payout, undefined, true));
        });

        scope.get<{ Params: { id: string } }>("/payouts/:id", async (req, reply) => {
          const payout = sweeper.payout(req.project!.id, req.params.id);
          if (!payout) return reply.code(404).send({ error: { code: "not_found", message: "Payout not found." } });
          const rate = trxRate();
          return payoutToJson(req.project!.network, payout, rate.trx_usdt_rate ? parseRate(rate.trx_usdt_rate) : undefined, true);
        });

        /** "Sweep now" for one customer address (its unmatched receipts, or ahead of a payout). force: admins only. */
        scope.post<{ Params: { id: string } }>("/deposit-addresses/:id/sweep", async (req, reply) => {
          const { force } = z.object({ force: z.boolean().optional() }).parse(req.body ?? {});
          if (force && req.user?.role !== "admin") {
            return reply.code(403).send({ error: { code: "forbidden", message: "Only an admin can force a sweep below the minimum." } });
          }
          sweeper.sweepAddressNow(req.project!.id, req.params.id, { force });
          return { ok: true };
        });

        scope.post("/webhook-secret/rotate", async (req) => {
          if (req.project!.env_managed && config.legacy?.webhookSecret) {
            throw new InvoiceError("This project's webhook secret comes from WEBHOOK_SECRET in the server environment.", 409, "env_managed");
          }
          requireReauth(reauth, req);
          const webhook_secret = projects.rotateWebhookSecret(req.project!.id);
          recordAudit(audit, req, { projectId: req.project!.id, action: "project.webhook_secret_rotated" });
          return { webhook_secret };
        });

        scope.get("/keys", async (req) => ({ object: "list", data: projects.listApiKeys(req.project!.id).map(keyToJson) }));

        scope.post("/keys", async (req, reply) => {
          const { label } = z.object({ label: z.string().trim().max(60).optional() }).parse(req.body ?? {});
          const { key, row } = projects.createApiKey(req.project!.id, label);
          return reply.code(201).send({ ...keyToJson(row), key });
        });

        scope.delete<{ Params: { kid: string } }>("/keys/:kid", async (req, reply) => {
          const active = projects.listApiKeys(req.project!.id).filter((k) => !k.revoked_at);
          const key = active.find((k) => k.id === req.params.kid);
          // Revoking the last working key takes the store offline: that needs a fresh password.
          if (key && active.length === 1) requireReauth(reauth, req);
          if (!projects.revokeApiKey(req.project!.id, req.params.kid)) {
            return reply.code(404).send({ error: { code: "not_found", message: "Key not found or already revoked." } });
          }
          recordAudit(audit, req, { projectId: req.project!.id, action: "project.api_key_revoked", target: key!.id, old: key!.prefix, new: active.length === 1 ? "no active keys" : null });
          return { ok: true };
        });
      },
      { prefix: "/projects/:pid" },
    );

    // ---------- admin ----------
    await authed.register(
      async (admin) => {
        admin.addHook("onRequest", requireAdmin());

        admin.get("/projects", async () => ({
          object: "list",
          data: projects.list().map((p) => ({
            ...projectToJson(p, config),
            stats: invoices.stats(p),
            members: users.listForProject(p.id).map((u) => ({ id: u.id, email: u.email, name: u.name })),
          })),
        }));

        admin.post("/projects", async (req, reply) => {
          const body = z
            .object({
              name: z.string().trim().min(1).max(80),
              network,
              merchant_address: tronAddress,
              webhook_url: httpUrlSchema.optional(),
              brand_color: color.optional(),
              invoice_ttl_minutes: z.number().int().min(5).max(1440).optional(),
              allow_simulation: z.boolean().optional(),
              owner_email: z.email().optional(),
              owner_name: z.string().trim().max(80).optional(),
              deposit_mode: z.enum(["amount", "forwarder"]).optional(),
            })
            .strict()
            .parse(req.body);

          let project = projects.create({
            name: body.name,
            network: body.network,
            merchantAddress: body.merchant_address,
            webhookUrl: body.webhook_url ?? null,
            brandColor: body.brand_color ?? null,
            invoiceTtlMinutes: body.invoice_ttl_minutes ?? null,
            allowSimulation: body.allow_simulation,
          });
          // A deposit address per invoice is the default wherever the server can run it, so customers pay the exact
          // amount. Without a fee wallet and a verified factory on this network the project keeps unique amounts.
          // deposit_mode "amount" opts out; "forwarder" is the same as leaving it out (it falls back when unavailable).
          const probe = body.deposit_mode === "amount" ? undefined : await forwarders.requirements(project, { fresh: true }).catch((err: unknown) => {
                  req.log.warn({ err, projectId: project.id }, "forwarder check failed at project creation; using unique amounts");
                  return undefined;
                });
          if (probe?.ok && probe.factory) project = projects.update(project.id, { depositMode: "forwarder", forwarderFactory: probe.factory });
          const { key } = projects.createApiKey(project.id, "Initial key");
          recordAudit(audit, req, { projectId: project.id, action: "project.created", new: `${project.network} ${project.merchant_address} ${project.deposit_mode}` });

          // Every project gets a user who runs its payments: reuse an existing account or create one.
          let owner: { user: ReturnType<UserService["toPublic"]>; password?: string } | undefined;
          if (body.owner_email) {
            const existing = users.getByEmail(body.owner_email);
            if (existing) {
              owner = { user: users.update(existing.id, { projectIds: [...users.projectIds(existing.id), project.id] }) };
            } else {
              const created = await users.create({ email: body.owner_email, name: body.owner_name, role: "member", projectIds: [project.id] });
              owner = { user: created.user, password: created.password };
            }
          }
          return reply.code(201).send({ project: projectToJson(project, config), api_key: key, webhook_secret: project.webhook_secret, owner });
        });

        admin.patch<{ Params: { pid: string } }>("/projects/:pid", async (req, reply) => {
          const project = projects.get(req.params.pid);
          if (!project) throw new InvoiceError("Project not found.", 404, "not_found");
          const body = AdminSettings.strict().parse(req.body);
          guardEnvManaged(project, body);
          return saveSettings(project, body, req, reply);
        });

        await adminSecurityRoutes(admin, { ...security, applySettings });

        /** Fee wallet card: the fee payer's address (never its key) and per-network status. */
        /** The operator's TRX price for the fee recommendation. null clears the dashboard value (TRX_USDT_RATE applies again). */
        admin.put("/settings", async (req) => {
          const body = z.object({ trx_usdt_rate: z.string().trim().max(40).nullable() }).strict().parse(req.body);
          if (body.trx_usdt_rate === null || body.trx_usdt_rate === "") {
            deps.db.prepare("DELETE FROM meta WHERE key = ?").run(RATE_KEY);
          } else {
            try {
              parseRate(body.trx_usdt_rate);
            } catch (err) {
              throw new InvoiceError(err instanceof AmountError ? err.message : "Invalid rate.", 400, "invalid_request");
            }
            deps.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(RATE_KEY, body.trx_usdt_rate);
          }
          return trxRate();
        });

        /** Fee wallet card: the fee payer's address (never its key), per-network status, and whether fees cover gas. */
        admin.get("/forwarder", async () => {
          const chain = deps.forwarderChain;
          const rate = trxRate();
          const parsedRate = rate.trx_usdt_rate ? parseRate(rate.trx_usdt_rate) : undefined;
          const networks: Record<string, unknown> = {};
          for (const n of Object.keys(config.networks) as Network[]) {
            const factory = config.networks[n].forwarderFactory ?? null;
            const used = (deps.db.prepare("SELECT 1 FROM invoices WHERE deposit_mode = 'forwarder' AND network = ? LIMIT 1").get(n) ?? null) !== null;
            if (!factory && !used) continue;
            let feeWallet: unknown = null;
            let energyPrice: number | null = null;
            if (feePayerFor(config, n) && chain) {
              try {
                const fw = await chain.feeWallet(n);
                energyPrice = fw.energyPriceSun;
                feeWallet = {
                  exists: fw.exists,
                  balance_trx: formatAmount(fw.balanceSun, 6),
                  energy_available: fw.energyAvailable,
                  token_balance: fw.tokenBalance.toString(),
                  level: fw.level,
                  resources: fw.resources ? resourcesToJson(fw.resources) : null,
                  effective_cost: effectiveCost(n, fw),
                };
              } catch (err) {
                feeWallet = { error: (err as Error).message };
              }
            }
            const decimals = config.networks[n].token.decimals;
            // Measured cost of one sweep: the last 20 confirmed sweeps of the payment token. Integers only.
            const avg = deps.db
              .prepare(
                `SELECT COALESCE(SUM(fee_sun), 0) AS total, COUNT(*) AS n FROM (
                   SELECT COALESCE(fee_sun, 0) AS fee_sun FROM sweep_txs WHERE network = ? AND status = 'success' AND reason <> 'recover'
                   ORDER BY created_at DESC LIMIT 20)`,
              )
              .get(n) as { total: number; n: number };
            const avgSun = avg.n > 0 ? ceilDiv(BigInt(avg.total), BigInt(avg.n)) : null;
            const recommended = avgSun != null && parsedRate ? sunToTokenUnits(avgSun, parsedRate, decimals) : null;
            networks[n] = {
              factory,
              verified: factory ? Boolean(forwarders.current(n, factory)) : false,
              energy_price_sun: energyPrice,
              fee_payer: feePayerFor(config, n)?.address ?? null,
              fee_wallet: feeWallet,
              sweeps: sweeper.counts({ network: n }),
              avg_fee_trx: avgSun == null ? null : formatAmount(avgSun, 6),
              avg_fee_sample: avg.n,
              /** Where sweep fees go on this network, or null (fees are off). */
              fee_collector: config.networks[n].feeCollector ?? null,
              sweep_fee_default: config.forwarder.sweepFeeDefault,
              /** Average TRX per sweep at the operator's TRX price, rounded up. null without sweeps or without a rate. */
              recommended_sweep_fee: recommended == null ? null : formatAmount(recommended, decimals),
              /** Measured averages of the last 20 sweeps of each kind: deploy + flush (first sweep) and flush only. */
              sweep_costs: sweepCosts(n),
              projects: feeReport(n, parsedRate),
            };
          }
          return {
            fee_payer: { configured: hasFeePayer(config), address: config.forwarder.feePayer?.address ?? Object.values(config.forwarder.feePayers)[0]?.address ?? null },
            ...rate,
            networks,
            sweeper: sweeper.health(),
          };
        });

        /** Recover TRX or another token sent to a deposit address by mistake. */
        admin.post<{ Params: { id: string } }>("/invoices/:id/recover", async (req) => {
          const { asset } = z.object({ asset: z.union([z.literal("trx"), tronAddress]) }).parse(req.body);
          return sweeper.recover(req.params.id, asset === "trx" ? { kind: "trx" } : { kind: "token", contract: asset });
        });

        admin.get("/users", async () => ({ object: "list", data: users.list().map(userToJson) }));

        admin.post("/users", async (req, reply) => {
          const body = z
            .object({
              email: z.email(),
              name: z.string().trim().max(80).optional(),
              role: z.enum(["admin", "member"]).default("member"),
              project_ids: z.array(z.string().max(64)).max(200).default([]),
              password: Password.optional(),
            })
            .parse(req.body);
          const { user, password } = await users.create({
            email: body.email,
            name: body.name,
            role: body.role,
            projectIds: body.project_ids,
            password: body.password,
          });
          return reply.code(201).send({ user: userToJson(user), password: body.password ? undefined : password });
        });

        admin.patch<{ Params: { uid: string } }>("/users/:uid", async (req) => {
          const body = z
            .object({
              name: z.string().trim().max(80).nullable().optional(),
              role: z.enum(["admin", "member"]).optional(),
              disabled: z.boolean().optional(),
              project_ids: z.array(z.string().max(64)).max(200).optional(),
            })
            .strict()
            .parse(req.body);
          if (req.params.uid === req.user!.id && (body.disabled || body.role === "member")) {
            throw new InvoiceError("You can't demote or disable yourself.", 409, "self_lockout");
          }
          const before = users.get(req.params.uid);
          if (!before) throw new InvoiceError("User not found.", 404, "not_found");
          const roleChange = body.role !== undefined && body.role !== before.role;
          const disableChange = body.disabled !== undefined && body.disabled !== Boolean(before.disabled);
          if (roleChange || (disableChange && body.disabled)) requireReauth(reauth, req);
          const after = users.update(req.params.uid, { name: body.name, role: body.role, disabled: body.disabled, projectIds: body.project_ids });
          if (roleChange) recordAudit(audit, req, { action: "user.role_changed", target: before.email, old: before.role, new: after.role });
          if (disableChange) recordAudit(audit, req, { action: body.disabled ? "user.disabled" : "user.enabled", target: before.email, old: body.disabled ? "active" : "disabled", new: body.disabled ? "disabled" : "active" });
          return userToJson(after);
        });

        admin.post<{ Params: { uid: string } }>("/users/:uid/reset-password", async (req) => {
          const user = users.get(req.params.uid);
          if (!user) throw new InvoiceError("User not found.", 404, "not_found");
          requireReauth(reauth, req);
          const password = generatePassword();
          await users.setPassword(user.id, password);
          recordAudit(audit, req, { action: "user.password_reset", target: user.email });
          return { password };
        });
      },
      { prefix: "/admin" },
    );
  });

  /**
   * Saves settings. Turning forwarder mode on (or moving a forwarder project's wallet or network) runs the
   * requirements checklist first and answers 409 forwarder_requirements with the failing checks.
   */
  async function applySettings(project: ProjectRow, body: z.infer<typeof AdminSettings>, reply: FastifyReply) {
    const input = toInput(body);
    if (body.sweep_fee !== undefined) {
      // parseAmount rejects more decimals than the token has; the result is an integer of base units.
      input.sweepFee = body.sweep_fee === null ? null : parseAmount(body.sweep_fee, config.networks[body.network ?? project.network].token.decimals);
    }
    if (body.auto_payout_amount !== undefined) {
      input.autoPayoutAmount = body.auto_payout_amount === null ? null : parseAmount(body.auto_payout_amount, config.networks[body.network ?? project.network].token.decimals);
    }
    const mode = body.deposit_mode ?? project.deposit_mode;
    const moved = body.merchant_address !== undefined || body.network !== undefined;
    if (mode === "forwarder" && (project.deposit_mode !== "forwarder" || moved)) {
      const prospective: ProjectRow = {
        ...project,
        network: body.network ?? project.network,
        merchant_address: body.merchant_address ?? project.merchant_address,
      };
      const result = await forwarders.requirements(prospective, { fresh: true });
      if (!result.ok) {
        return reply.code(409).send({
          error: {
            code: "forwarder_requirements",
            message: `Forwarder mode cannot be enabled: ${result.checks.filter((c) => !c.ok).map((c) => c.message).join(" ")}`,
            checks: result.checks,
          },
        });
      }
      input.forwarderFactory = result.factory;
    }
    const updated = projects.update(project.id, input);
    // Leaving deferred sweeping: what waited for a payout is swept now.
    if (project.sweep_policy === "deferred" && updated.sweep_policy === "immediate") sweeper.releaseDeferred(project.id);
    return projectToJson(updated, config);
  }

  /** applySettings behind the dangerous-action rules: a fresh password for wallet/network/mode/disable, and an audit row. */
  async function saveSettings(project: ProjectRow, body: z.infer<typeof AdminSettings>, req: FastifyRequest, reply: FastifyReply) {
    if (dangerousProjectChanges(project, body).length) requireReauth(reauth, req);
    const result = await applySettings(project, body, reply);
    if (!reply.sent) auditProjectChanges(audit, req, project, projects.get(project.id));
    return result;
  }

  /** The TRX price used for the recommendation: the dashboard value if an admin set one, else TRX_USDT_RATE. */
  function trxRate(): { trx_usdt_rate: string | null; trx_usdt_rate_source: "admin" | "env" | null } {
    const stored = (deps.db.prepare("SELECT value FROM meta WHERE key = ?").get(RATE_KEY) as { value: string } | undefined)?.value;
    if (stored) return { trx_usdt_rate: stored, trx_usdt_rate_source: "admin" };
    if (config.forwarder.trxUsdtRate) return { trx_usdt_rate: config.forwarder.trxUsdtRate, trx_usdt_rate_source: "env" };
    return { trx_usdt_rate: null, trx_usdt_rate_source: null };
  }

  /**
   * Per project on one network: token fees collected, TRX the fee wallet spent on its sweeps, and (with a TRX price)
   * what that TRX is worth in the token, so the operator sees whether fees cover gas. Integers throughout.
   */
  function feeReport(network: Network, rate: Rate | undefined) {
    const decimals = config.networks[network].token.decimals;
    const spent = new Map(
      (
        deps.db
          .prepare(
            `SELECT project_id, COALESCE(SUM(fee_sun), 0) AS sun, SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS sweeps
             FROM sweep_txs WHERE network = ? AND status IN ('success','failed') GROUP BY project_id`,
          )
          .all(network) as { project_id: string; sun: number; sweeps: number }[]
      ).map((r) => [r.project_id, r]),
    );
    const collected = new Map(
      (
        deps.db
          .prepare("SELECT project_id, COALESCE(SUM(fee_paid), 0) AS fees FROM invoices WHERE network = ? AND deposit_mode = 'forwarder' GROUP BY project_id")
          .all(network) as { project_id: string; fees: number }[]
      ).map((r) => [r.project_id, r.fees]),
    );
    return projects
      .list()
      .filter((p) => p.network === network && (p.deposit_mode === "forwarder" || spent.has(p.id) || collected.has(p.id)))
      .map((p) => {
        const sun = BigInt(spent.get(p.id)?.sun ?? 0);
        const fees = BigInt(collected.get(p.id) ?? 0);
        const spentValue = rate ? sunToTokenUnits(sun, rate, decimals) : null;
        return {
          id: p.id,
          name: p.name,
          deposit_mode: p.deposit_mode,
          sweep_fee: formatAmount(projectSweepFee(p, config), decimals),
          sweep_fee_payer: p.sweep_fee_payer,
          sweeps: spent.get(p.id)?.sweeps ?? 0,
          fees_collected: formatAmount(fees, decimals),
          trx_spent: formatAmount(sun, 6),
          /** trx_spent at the operator's TRX price, in the token. null without a rate. */
          trx_spent_value: spentValue == null ? null : formatAmount(spentValue, decimals),
          /** fees_collected >= trx_spent_value. null without a rate. */
          covered: spentValue == null ? null : fees >= spentValue,
        };
      });
  }

  /**
   * Average measured cost of a sweep on a network, split by whether the transaction also deployed the forwarder
   * (the first sweep of an address) or only flushed it (a returning customer, or a later sweep). Integers only.
   */
  function sweepCosts(network: Network) {
    const kind = (deployed: 0 | 1) => {
      const r = deps.db
        .prepare(
          `SELECT COALESCE(SUM(fee_sun), 0) AS sun, COALESCE(SUM(energy_used), 0) AS energy, COUNT(*) AS n FROM (
             SELECT fee_sun, energy_used FROM sweep_txs WHERE network = ? AND status = 'success' AND reason <> 'recover' AND deployed = ?
             ORDER BY created_at DESC LIMIT 20)`,
        )
        .get(network, deployed) as { sun: number; energy: number; n: number };
      return {
        sample: r.n,
        avg_sun: r.n ? Math.ceil(r.sun / r.n) : null,
        avg_trx: r.n ? formatAmount(Math.ceil(r.sun / r.n), 6) : null,
        avg_energy: r.n ? Math.ceil(r.energy / r.n) : null,
      };
    };
    return { deploy: kind(1), flush: kind(0) };
  }

  /**
   * What the next sweep really costs the fee wallet: nothing in energy while staked (or delegated) energy covers the
   * average sweep, else the missing energy burned as TRX. Bandwidth is not included (about 0.3 to 0.5 TRX per
   * transaction once the free daily bandwidth is used up).
   */
  function effectiveCost(network: Network, fw: FeeWalletStatus) {
    const avg = deps.db
      .prepare(
        `SELECT COALESCE(SUM(energy_used), 0) AS energy, COUNT(*) AS n FROM (
           SELECT energy_used FROM sweep_txs WHERE network = ? AND status = 'success' AND reason <> 'recover' AND energy_used IS NOT NULL
           ORDER BY created_at DESC LIMIT 20)`,
      )
      .get(network) as { energy: number; n: number };
    if (!avg.n) return null;
    const energy = Math.ceil(avg.energy / avg.n);
    const missing = Math.max(0, energy - fw.energyAvailable);
    const limit = fw.resources?.energyLimit ?? 0;
    return {
      energy_per_sweep: energy,
      /** TRX burned for a sweep when the wallet has no energy at all. */
      burn_without_energy_trx: formatAmount(energy * fw.energyPriceSun, 6),
      /** TRX the next sweep burns for energy with what is available now (0: covered by staked energy). */
      next_sweep_burn_trx: formatAmount(missing * fw.energyPriceSun, 6),
      covered_by_staked_energy: missing === 0,
      /** Sweeps per day the wallet's energy limit pays for, at the average energy per sweep. */
      sweeps_per_day_from_stake: limit > 0 ? Math.floor(limit / energy) : 0,
    };
  }

  function resourcesToJson(r: FeeWalletResources) {
    return {
      energy_limit: r.energyLimit,
      energy_used: r.energyUsed,
      bandwidth_limit: r.bandwidthLimit,
      bandwidth_used: r.bandwidthUsed,
      free_bandwidth_limit: r.freeBandwidthLimit,
      free_bandwidth_used: r.freeBandwidthUsed,
      staked_for_energy_trx: formatAmount(r.stakedEnergySun, 6),
      staked_for_bandwidth_trx: formatAmount(r.stakedBandwidthSun, 6),
      delegated_in_energy_trx: formatAmount(r.delegatedInEnergySun, 6),
      delegated_in_bandwidth_trx: formatAmount(r.delegatedInBandwidthSun, 6),
      delegated_out_energy_trx: formatAmount(r.delegatedOutEnergySun, 6),
      delegated_out_bandwidth_trx: formatAmount(r.delegatedOutBandwidthSun, 6),
    };
  }

  /**
   * A payout with its measured cost (TRX actually burned per transaction, from receipts) and, with the operator's TRX
   * price, that cost in the token. Display only: nothing is deducted from the merchant's funds.
   */
  function payoutToJson(network: Network, row: PayoutRow, rate: Rate | undefined, withAddresses: boolean) {
    const net = config.networks[network];
    const d = net.token.decimals;
    const r = sweeper.payoutReport(row);
    const value = (sun: number | null) => (sun == null || !rate ? null : formatAmount(sunToTokenUnits(BigInt(sun), rate, d), d));
    return {
      id: row.id,
      object: "payout" as const,
      status: row.status,
      trigger: row.trigger,
      actor_email: row.actor_email,
      created_at: iso(row.created_at),
      completed_at: iso(row.completed_at),
      addresses_planned: row.addresses,
      amount_held: formatAmount(row.amount_held, d),
      swept: r.swept,
      in_flight: r.open,
      amount_moved: formatAmount(r.total_moved, d),
      total_fee_trx: formatAmount(r.total_fee_sun, 6),
      total_energy: r.total_energy,
      fee_per_address_trx: r.fee_per_address_sun == null ? null : formatAmount(r.fee_per_address_sun, 6),
      /** At the operator's TRX price (TRX_USDT_RATE or the Fee wallet tab). null without a price. Display only. */
      total_fee_value: value(r.total_fee_sun),
      fee_per_address_value: value(r.fee_per_address_sun),
      addresses: withAddresses
        ? r.addresses.map((a) => ({
            address: a.address,
            customer_ref: a.customer_ref,
            status: a.status,
            deployed: a.deployed == null ? null : Boolean(a.deployed),
            transactions: a.txs,
            tx_urls: a.tx_ids.map((t) => `${net.explorerTxUrl}${t}`),
            amount_moved: formatAmount(a.moved, d),
            fee_trx: formatAmount(a.fee_sun, 6),
            energy_used: a.energy_used,
          }))
        : undefined,
    };
  }

  function guardEnvManaged(project: ProjectRow, body: Record<string, unknown>) {
    if (project.env_managed && ENV_MANAGED.some((k) => k in body)) {
      throw new InvoiceError(
        "This project is configured by environment variables (MERCHANT_ADDRESS, NETWORK, WEBHOOK_URL, ALLOW_SIMULATION, DEPOSIT_MODE). Change them there.",
        409,
        "env_managed",
      );
    }
  }
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function keyToJson(k: { id: string; label: string | null; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null }) {
  return { id: k.id, label: k.label, prefix: k.prefix, created_at: iso(k.created_at), last_used_at: iso(k.last_used_at), revoked_at: iso(k.revoked_at) };
}

function userToJson(u: ReturnType<UserService["toPublic"]>) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    disabled: Boolean(u.disabled),
    project_ids: u.project_ids,
    created_at: iso(u.created_at),
    last_login_at: iso(u.last_login_at),
  };
}
