import Fastify from "fastify";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { evmToTron } from "../src/tron/address.js";
import { InvoiceService, type InvoiceRow } from "../src/invoices.js";
import { PaymentWatcher } from "../src/watcher.js";
import { ProjectService } from "../src/projects.js";
import { invoiceToJson } from "../src/serialize.js";
import { SIGNATURE_HEADER, verifySignature, WebhookDispatcher } from "../src/webhooks.js";
import { SpSource } from "./source.js";

export async function checkout(source: SpSource) {
  const receiver = Fastify();
  const secret = randomBytes(32).toString("hex");
  const events = new Map<string, Set<string>>();
  receiver.removeContentTypeParser("application/json");
  receiver.addContentTypeParser("application/json", { parseAs: "string" }, (_, b, done) => done(null, b));
  receiver.post("/hook", async (req, reply) => {
    const raw = String(req.body);
    if (!verifySignature(raw, String(req.headers[SIGNATURE_HEADER.toLowerCase()]), secret))
      return reply.code(403).send();
    const e = JSON.parse(raw);
    if (e.type === "invoice.paid" && e.chain === "sp-testnet") {
      const id = e.data.invoice.id;
      events.set(id, (events.get(id) ?? new Set<string>()).add(e.id));
    }
    return { ok: true };
  });
  const callback = await receiver.listen({ port: 0, host: "127.0.0.1" });
  // The legacy project needs a network slot. Its only transfer source is the SP adapter below.
  const config = loadConfig({
    NETWORK: "mainnet",
    MERCHANT_ADDRESS: evmToTron(randomBytes(20)),
    WEBHOOK_URL: callback + "/hook",
    WEBHOOK_SECRET: secret,
    PUBLIC_URL: "http://127.0.0.1:4178",
    DATABASE_PATH: ":memory:",
    ALLOW_PRIVATE_WEBHOOKS: "true",
  });
  config.invoiceChains = new Map([
    [
      "sp-testnet",
      {
        mainnet: {
          source,
          token: { contract: "0x" + "0".repeat(40), symbol: "USDSP", decimals: 18 },
          ledgerDecimals: 6,
          feePayer: undefined,
          explorerTxUrl: "https://blockscan-test.stapleport.com/tx/",
        },
      },
    ],
  ]);
  const db = openDatabase(":memory:");
  const projects = new ProjectService(db, config);
  const project = projects.syncLegacyProject()!;
  const invoices = new InvoiceService(db, config);
  const hooks = new WebhookDispatcher(db, config, projects, receiver.log);
  invoices.onEvent((inv, event) => hooks.enqueue(inv, event));
  const watcher = new PaymentWatcher(
    db,
    config,
    invoices,
    projects,
    () => ({ incomingTransfers: async () => ({ transfers: [], complete: true }) }),
    receiver.log,
  );
  const view = (inv: InvoiceRow) => {
    const { id, status, amount_due, chain, tx_id, pay_address, expires_at } = invoiceToJson(inv, config);
    return { id, status, amount_due, chain, tx_id, pay_address, expires_at, events: events.get(id)?.size ?? 0 };
  };
  let queue = Promise.resolve();
  return {
    create(address: string, amount: string) {
      const orderId = address.toLowerCase();
      return view(
        invoices.create({ ...project, merchant_address: orderId }, { amount, chain: "sp-testnet", orderId }).invoice,
      );
    },
    check(id: string, hash?: string) {
      const run = queue.then(async () => {
        invoices.expireOverdue();
        const inv = invoices.get(id);
        if (!inv) return null;
        if (inv.status === "pending" && hash) {
          source.track(inv.pay_address, hash);
          try {
            await watcher.tick();
            if (watcher.health().last_error) throw new Error("SP RPC verification failed");
          } finally {
            source.forget(inv.pay_address, hash);
          }
        }
        await hooks.flush();
        return view(invoices.get(id)!);
      });
      queue = run.then(
        () => {},
        () => {},
      );
      return run;
    },
    async close() {
      await queue;
      await receiver.close();
      db.close();
    },
  };
}
