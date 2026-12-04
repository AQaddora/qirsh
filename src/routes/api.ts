import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { newId } from "../ids.js";
import { InvoiceError, type InvoiceService } from "../invoices.js";
import { AmountError, formatAmount } from "../money.js";
import { invoiceToJson } from "../serialize.js";
import type { WebhookDispatcher } from "../webhooks.js";
import { requireApiKey } from "./auth.js";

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
});

const ListQuery = z.object({
  status: z.enum(["pending", "confirming", "paid", "expired"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.iso.datetime().optional(),
});

interface Deps {
  config: Config;
  db: DB;
  invoices: InvoiceService;
  webhooks: WebhookDispatcher;
}

export async function apiRoutes(app: FastifyInstance, { config, db, invoices, webhooks }: Deps) {
  app.addHook("onRequest", requireApiKey(config.apiSecretKey));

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

  app.post("/invoices", async (req, reply) => {
    const body = CreateInvoiceBody.parse(req.body);
    const { invoice, created } = invoices.create({
      amount: body.amount,
      orderId: body.order_id,
      description: body.description,
      metadata: body.metadata,
      successUrl: body.success_url,
      cancelUrl: body.cancel_url,
      ttlMinutes: body.ttl_minutes,
    });
    return reply.code(created ? 201 : 200).send(invoiceToJson(invoice, config));
  });

  app.get("/invoices", async (req) => {
    const q = ListQuery.parse(req.query);
    const rows = invoices.list({ status: q.status, limit: q.limit, before: q.before ? Date.parse(q.before) : undefined });
    return { object: "list", data: rows.map((r) => invoiceToJson(r, config)) };
  });

  app.get<{ Params: { id: string } }>("/invoices/:id", async (req, reply) => {
    const inv = invoices.get(req.params.id) ?? invoices.getByOrderId(req.params.id);
    if (!inv) return reply.code(404).send({ error: { code: "not_found", message: "Invoice not found." } });
    return invoiceToJson(inv, config);
  });

  /** Test helper: settle an invoice without a real transfer. Disabled unless ALLOW_SIMULATION=true (never on mainnet). */
  app.post<{ Params: { id: string } }>("/invoices/:id/simulate-payment", async (req, reply) => {
    if (!config.allowSimulation || config.network === "mainnet") {
      return reply.code(403).send({ error: { code: "simulation_disabled", message: "Set ALLOW_SIMULATION=true on a testnet to use this." } });
    }
    const inv = invoices.get(req.params.id);
    if (!inv) return reply.code(404).send({ error: { code: "not_found", message: "Invoice not found." } });
    const paid = invoices.markPaid(inv.id, newId("simtx", 32), "T_SIMULATED_SENDER");
    if (!paid) return reply.code(409).send({ error: { code: "invalid_state", message: `Invoice is ${inv.status}.` } });
    return invoiceToJson(paid, config);
  });

  app.get("/stats", async () => ({ ...invoices.stats(), currency: config.token.symbol }));

  app.get("/transfers", async (req) => {
    const { unmatched } = z.object({ unmatched: z.enum(["true", "false"]).optional() }).parse(req.query);
    const rows = db
      .prepare(
        `SELECT * FROM transfers ${unmatched === "true" ? "WHERE invoice_id IS NULL AND confirmed = 1" : ""}
         ORDER BY block_timestamp DESC LIMIT 100`,
      )
      .all() as Array<{ tx_id: string; from_address: string; amount: number; block_timestamp: number; confirmed: number; invoice_id: string | null }>;
    return {
      object: "list",
      data: rows.map((t) => ({
        tx_id: t.tx_id,
        tx_url: `${config.explorerTxUrl}${t.tx_id}`,
        from_address: t.from_address,
        amount: formatAmount(t.amount, config.token.decimals),
        confirmed: Boolean(t.confirmed),
        invoice_id: t.invoice_id,
        block_time: new Date(t.block_timestamp).toISOString(),
      })),
    };
  });

  app.get("/webhooks", async () => ({
    object: "list",
    configured: Boolean(config.webhookUrl),
    data: webhooks.list().map(({ payload: _payload, ...e }) => ({
      ...e,
      created_at: new Date(e.created_at).toISOString(),
      delivered_at: e.delivered_at ? new Date(e.delivered_at).toISOString() : null,
      next_attempt_at: new Date(e.next_attempt_at).toISOString(),
    })),
  }));

  app.post<{ Params: { id: string } }>("/webhooks/:id/retry", async (req, reply) => {
    if (!webhooks.retry(req.params.id)) return reply.code(404).send({ error: { code: "not_found", message: "Event not found." } });
    return { ok: true };
  });

  app.get("/account", async () => ({
    network: config.network,
    pay_address: config.merchantAddress,
    token: config.token,
    webhook_url: config.webhookUrl ?? null,
    simulation_enabled: config.allowSimulation,
    invoice_ttl_minutes: config.invoiceTtlMs / 60_000,
    brand: config.brand,
  }));
}
