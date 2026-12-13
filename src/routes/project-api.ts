import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { projectSweepFee, type ProjectRow } from "../projects.js";
import { newId } from "../ids.js";
import { InvoiceError, type InvoiceService } from "../invoices.js";
import { AmountError, formatAmount } from "../money.js";
import { invoiceToJson } from "../serialize.js";
import { CUSTOMER_REF_PATTERN } from "../tron/create2.js";
import { SUPPORTED_LOCALES } from "../views/i18n.js";
import type { Sweeper } from "../sweeper.js";
import type { PaymentWatcher } from "../watcher.js";
import type { WebhookDispatcher } from "../webhooks.js";

const httpUrl = z
  .url()
  .max(2048)
  .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL");

const CreateInvoiceBody = z.object({
  amount: z.union([z.string().max(40), z.number().positive()]),
  order_id: z.string().trim().min(1).max(128).optional(),
  description: z.string().max(500).optional(),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((m) => JSON.stringify(m).length <= 4096, "must serialize to 4KB or less")
    .optional(),
  success_url: httpUrl.optional(),
  cancel_url: httpUrl.optional(),
  ttl_minutes: z.number().int().min(5).max(1440).optional(),
  locale: z.enum(SUPPORTED_LOCALES).optional(),
  /** A stable id for the customer in the store (not an email). With customer addresses on, the customer's reusable address. */
  customer_ref: z.string().regex(CUSTOMER_REF_PATTERN, "must be 1-128 printable ASCII characters without spaces at either end").optional(),
});

export const httpUrlSchema = httpUrl;

const ListQuery = z.object({
  status: z.enum(["pending", "confirming", "paid", "expired"]).optional(),
  sweep_status: z.enum(["queued", "broadcast", "swept", "failed", "skipped"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.iso.datetime().optional(),
});

export interface ProjectApiDeps {
  config: Config;
  db: DB;
  invoices: InvoiceService;
  webhooks: WebhookDispatcher;
  watcher: PaymentWatcher;
  sweeper: Sweeper;
}

/** Maps errors thrown by handlers (validation, domain errors) to the API's JSON error shape. */
export function installErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) {
      const message = err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      return reply.code(400).send({ error: { code: "invalid_request", message } });
    }
    if (err instanceof InvoiceError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof AmountError) {
      return reply.code(400).send({ error: { code: "invalid_amount", message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: { code: "invalid_request", message: (err as Error).message } });
    }
    app.log.error(err);
    return reply.code(500).send({ error: { code: "internal_error", message: "Internal server error." } });
  });
}

const notFound = { error: { code: "not_found", message: "Invoice not found." } };

/**
 * Everything a project can do with its payments. Registered twice: under /api/v1 (API key auth) and
 * under /dashboard/api/projects/:pid (session auth). Both set `req.project` before these handlers run.
 */
export async function projectRoutes(app: FastifyInstance, { config, db, invoices, webhooks, watcher, sweeper }: ProjectApiDeps) {
  const projectOf = (req: FastifyRequest): ProjectRow => req.project!;
  const netOf = (p: ProjectRow) => config.networks[p.network];

  app.post("/invoices", async (req, reply) => {
    const body = CreateInvoiceBody.parse(req.body);
    const { invoice, created } = invoices.create(projectOf(req), {
      amount: body.amount,
      orderId: body.order_id,
      description: body.description,
      metadata: body.metadata,
      successUrl: body.success_url,
      cancelUrl: body.cancel_url,
      ttlMinutes: body.ttl_minutes,
      locale: body.locale,
      customerRef: body.customer_ref,
    });
    return reply.code(created ? 201 : 200).send(invoiceToJson(invoice, config));
  });

  app.get("/invoices", async (req) => {
    const q = ListQuery.parse(req.query);
    const rows = invoices.list(projectOf(req).id, {
      status: q.status,
      sweepStatus: q.sweep_status,
      limit: q.limit,
      before: q.before ? Date.parse(q.before) : undefined,
    });
    return { object: "list", data: rows.map((r) => invoiceToJson(r, config)) };
  });

  app.get<{ Params: { id: string } }>("/invoices/:id", async (req, reply) => {
    const inv = invoices.find(projectOf(req).id, req.params.id);
    if (!inv) return reply.code(404).send(notFound);
    return invoiceToJson(inv, config);
  });

  /** Test helper: settle an invoice without a real transfer. Only for testnet projects with simulation enabled. */
  app.post<{ Params: { id: string } }>("/invoices/:id/simulate-payment", async (req, reply) => {
    const project = projectOf(req);
    if (!project.allow_simulation || project.network === "mainnet") {
      return reply
        .code(403)
        .send({ error: { code: "simulation_disabled", message: "Simulation is only available on testnet projects that enable it." } });
    }
    const inv = invoices.find(project.id, req.params.id);
    if (!inv) return reply.code(404).send(notFound);
    const paid = invoices.markPaid(inv.id, newId("simtx", 32), "T_SIMULATED_SENDER");
    if (!paid) return reply.code(409).send({ error: { code: "invalid_state", message: `Invoice is ${inv.status}.` } });
    return invoiceToJson(paid, config);
  });

  /** Forwarder mode: settle an invoice manually with what its deposit address received. */
  app.post<{ Params: { id: string } }>("/invoices/:id/accept", async (req, reply) => {
    const { force } = z.object({ force: z.boolean().optional() }).parse(req.body ?? {});
    const project = projectOf(req);
    const inv = invoices.find(project.id, req.params.id);
    if (!inv) return reply.code(404).send(notFound);
    const result = invoices.acceptDeposit(project.id, inv.id, force);
    if (!result.ok) {
      return reply.code(result.code === "not_found" ? 404 : 409).send({ error: { code: result.code, message: result.message } });
    }
    return invoiceToJson(result.invoice, config);
  });

  /** "Sweep now" for the invoice token. `force` (below SWEEP_MIN_AMOUNT) is for dashboard admins only. */
  app.post<{ Params: { id: string } }>("/invoices/:id/sweep", async (req, reply) => {
    const { force } = z.object({ force: z.boolean().optional() }).parse(req.body ?? {});
    const project = projectOf(req);
    const inv = invoices.find(project.id, req.params.id);
    if (!inv) return reply.code(404).send(notFound);
    if (force && req.user?.role !== "admin") {
      // The fee wallet belongs to the operator: a project key or member must not spend it to move dust.
      return reply.code(403).send({ error: { code: "forbidden", message: "Only an admin can force a sweep below the minimum." } });
    }
    return invoiceToJson(sweeper.sweepNow(project.id, inv.id, { force }), config);
  });

  app.get<{ Params: { id: string } }>("/invoices/:id/sweeps", async (req, reply) => {
    const inv = invoices.find(projectOf(req).id, req.params.id);
    if (!inv) return reply.code(404).send(notFound);
    const net = netOf(projectOf(req));
    return {
      object: "list",
      data: sweeper.sweepTxs(inv.id).map((t) => ({
        tx_id: t.tx_id,
        tx_url: `${net.explorerTxUrl}${t.tx_id}`,
        asset: t.asset,
        reason: t.reason,
        status: t.status,
        amount_expected: t.amount_expected,
        amount_moved: t.amount_moved,
        /** The part of amount_moved that went to the fee collector (base units). */
        fee_taken: t.fee_taken,
        fee_limit_trx: formatAmount(t.fee_limit_sun, 6),
        fee_trx: t.fee_sun == null ? null : formatAmount(t.fee_sun, 6),
        energy_used: t.energy_used,
        /** true when this transaction also deployed the forwarder (a first sweep), false when it was flush-only, null if unknown. */
        deployed: t.deployed == null ? null : Boolean(t.deployed),
        payout_id: t.payout_id,
        error: t.error,
        created_at: new Date(t.created_at).toISOString(),
        resolved_at: t.resolved_at == null ? null : new Date(t.resolved_at).toISOString(),
      })),
    };
  });

  app.get("/stats", async (req) => {
    const project = projectOf(req);
    return { ...invoices.stats(project), currency: netOf(project).token.symbol };
  });

  /**
   * Transfers to the project's current wallet, plus any that settled one of its invoices, plus every receipt at its
   * customer addresses (an unmatched one there is a late or extra payment, held for an operator).
   */
  app.get("/transfers", async (req) => {
    const project = projectOf(req);
    const { unmatched } = z.object({ unmatched: z.enum(["true", "false"]).optional() }).parse(req.query);
    const rows = db
      .prepare(
        `SELECT t.*, d.customer_ref AS customer_ref FROM transfers t LEFT JOIN deposit_addresses d ON d.id = t.deposit_address_id
         WHERE ((t.network = ? AND t.to_address = ?) OR t.invoice_id IN (SELECT id FROM invoices WHERE project_id = ?) OR d.project_id = ?)
           ${unmatched === "true" ? "AND t.invoice_id IS NULL AND t.confirmed = 1" : ""}
         ORDER BY t.block_timestamp DESC LIMIT 100`,
      )
      .all(project.network, project.merchant_address, project.id, project.id) as Array<{
      id: string;
      tx_id: string;
      from_address: string;
      to_address: string;
      amount: number;
      block_timestamp: number;
      confirmed: number;
      invoice_id: string | null;
      deposit_address_id: string | null;
      customer_ref: string | null;
    }>;
    const net = netOf(project);
    return {
      object: "list",
      data: rows.map((t) => ({
        id: t.id,
        tx_id: t.tx_id,
        tx_url: `${net.explorerTxUrl}${t.tx_id}`,
        from_address: t.from_address,
        to_address: t.to_address,
        amount: formatAmount(t.amount, net.token.decimals),
        confirmed: Boolean(t.confirmed),
        invoice_id: t.invoice_id,
        block_time: new Date(t.block_timestamp).toISOString(),
        /** Set when the transfer arrived at a customer's reusable deposit address. */
        customer_address: t.deposit_address_id ? { id: t.deposit_address_id, customer_ref: t.customer_ref } : null,
      })),
    };
  });

  /** Manually settle an invoice with an unmatched (but confirmed) on-chain transfer. */
  app.post<{ Params: { id: string } }>("/transfers/:id/assign", async (req, reply) => {
    const { invoice_id, force } = z.object({ invoice_id: z.string().min(1).max(128), force: z.boolean().optional() }).parse(req.body);
    const project = projectOf(req);
    const inv = invoices.find(project.id, invoice_id);
    if (!inv) return reply.code(404).send(notFound);
    const result = watcher.assignTransfer(project.id, req.params.id, inv.id, force);
    if (!result.ok) {
      return reply.code(result.code === "not_found" ? 404 : 409).send({ error: { code: result.code, message: result.message } });
    }
    return invoiceToJson(invoices.get(inv.id)!, config);
  });

  /** CSV export for accounting. Cells are guarded against spreadsheet formula injection. */
  app.get("/exports/invoices.csv", async (req, reply) => {
    const q = z.object({ status: ListQuery.shape.status }).parse(req.query);
    const rows = invoices.list(projectOf(req).id, { status: q.status, limit: 50_000, maxLimit: 50_000 });
    const header = [
      "id", "order_id", "status", "amount", "amount_due", "amount_paid", "currency", "tx_id", "from_address", "description", "created_at", "paid_at",
      "deposit_mode", "pay_address", "amount_received", "sweep_status", "sweep_tx_id", "network_fee", "network_fee_payer", "amount_net",
    ];
    const lines = [header.join(",")];
    for (const r of rows) {
      const j = invoiceToJson(r, config);
      lines.push(
        [
          j.id, j.order_id, j.status, j.amount, j.amount_due, j.amount_paid, j.currency, j.tx_id, j.from_address, j.description, j.created_at, j.paid_at,
          j.deposit_mode, j.pay_address, j.amount_received, j.sweep?.status ?? "", j.sweep?.tx_id ?? "",
          j.network_fee?.amount ?? "", j.network_fee?.payer ?? "", j.amount_net,
        ]
          .map(csvCell)
          .join(","),
      );
    }
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="qirsh-invoices-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(lines.join("\r\n") + "\r\n");
  });

  app.get("/webhooks", async (req) => ({
    object: "list",
    configured: Boolean(projectOf(req).webhook_url),
    data: webhooks.list(projectOf(req).id).map(({ payload: _payload, ...e }) => ({
      ...e,
      created_at: new Date(e.created_at).toISOString(),
      delivered_at: e.delivered_at ? new Date(e.delivered_at).toISOString() : null,
      next_attempt_at: new Date(e.next_attempt_at).toISOString(),
    })),
  }));

  app.post<{ Params: { id: string } }>("/webhooks/:id/retry", async (req, reply) => {
    if (!webhooks.retry(projectOf(req).id, req.params.id)) return reply.code(404).send({ error: { code: "not_found", message: "Event not found." } });
    return { ok: true };
  });

  app.post("/webhooks/test", async (req) => webhooks.ping(projectOf(req).id));

  app.get("/account", async (req) => projectToJson(projectOf(req), config));
}

function csvCell(value: unknown): string {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A project as its owners see it (never includes the webhook secret or key hashes). */
export function projectToJson(p: ProjectRow, config: Config) {
  const net = config.networks[p.network];
  return {
    id: p.id,
    object: "project" as const,
    name: p.name,
    status: p.status,
    network: p.network,
    pay_address: p.merchant_address,
    token: net.token,
    webhook_url: p.webhook_url,
    brand_color: p.brand_color,
    invoice_ttl_minutes: p.invoice_ttl_minutes ?? config.invoiceTtlMs / 60_000,
    simulation_enabled: Boolean(p.allow_simulation) && p.network !== "mainnet",
    env_managed: Boolean(p.env_managed),
    created_at: new Date(p.created_at).toISOString(),
    deposit_mode: p.deposit_mode,
    forwarder_factory: p.forwarder_factory,
    /** Sweep fee per forwarder invoice (token units). Charged only while fee_collector is set. */
    sweep_fee: formatAmount(projectSweepFee(p, config), net.token.decimals),
    /** False when an admin set this project's own fee; true while it follows SWEEP_FEE_DEFAULT. */
    sweep_fee_is_default: p.sweep_fee == null,
    sweep_fee_payer: p.sweep_fee_payer,
    /** The operator's wallet that receives sweep fees on this network, or null (no fees). */
    fee_collector: net.feeCollector ?? null,
    /** Forwarder mode: an invoice created with customer_ref gets that customer's reusable deposit address (no sweep fee). */
    customer_addresses: Boolean(p.customer_addresses),
    /** "immediate": paid deposits are swept right away. "deferred": they wait at their addresses for a payout. */
    sweep_policy: p.sweep_policy,
    /** Deferred mode: a payout starts by itself at this held total (token units) or this many held addresses. null = off. */
    auto_payout_amount: p.auto_payout_amount == null ? null : formatAmount(p.auto_payout_amount, net.token.decimals),
    auto_payout_addresses: p.auto_payout_addresses,
  };
}
