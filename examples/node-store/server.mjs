// A tiny demo store that sells one product for USDT via TronGate.
// Zero dependencies: run `npm run build --prefix ../../sdk` once, then `node server.mjs`.
//
// Env: TRONGATE_URL, TRONGATE_API_KEY, TRONGATE_WEBHOOK_SECRET, PORT (default 3000), STORE_URL
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { TronGate, constructWebhookEvent } from "../../sdk/dist/index.js";

const PORT = Number(process.env.PORT ?? 3000);
const STORE_URL = process.env.STORE_URL ?? `http://localhost:${PORT}`;
const gateway = new TronGate({ baseUrl: process.env.TRONGATE_URL ?? "http://localhost:8080", apiKey: process.env.TRONGATE_API_KEY ?? "" });
const WEBHOOK_SECRET = process.env.TRONGATE_WEBHOOK_SECRET ?? "";

/** Stand-in for your database. */
const orders = new Map();

const page = (title, inner) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font:16px/1.5 system-ui;max-width:520px;margin:60px auto;padding:0 16px}
button,a.btn{background:#26a17b;color:#fff;border:0;padding:12px 18px;border-radius:10px;font:inherit;cursor:pointer;text-decoration:none}
.card{border:1px solid #ddd;border-radius:14px;padding:20px}</style>${inner}`;

/** "15.00" → 1500. Compare money as integer cents, never strings or floats. */
function cents(amount) {
  const [whole, frac = ""] = String(amount).split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size > 1e6) req.destroy(); else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

createServer(async (req, res) => {
  const url = new URL(req.url, STORE_URL);
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      return res.end(page("Demo store", `<div class="card"><h1>☕ Coffee beans</h1><p>1 kg of single-origin beans.</p>
        <p><b>15.00 USDT</b></p><form method="post" action="/checkout"><button>Pay with USDT (TRC-20)</button></form></div>`));
    }

    if (req.method === "POST" && url.pathname === "/checkout") {
      const orderId = `ORD-${randomUUID().slice(0, 8)}`;
      orders.set(orderId, { status: "awaiting_payment", total: "15.00" });
      // The price comes from YOUR server, never from the browser.
      const invoice = await gateway.createInvoice({
        amount: "15.00",
        order_id: orderId,
        description: "1 kg coffee beans",
        success_url: `${STORE_URL}/orders/${orderId}`,
        cancel_url: `${STORE_URL}/`,
      });
      res.writeHead(303, { location: invoice.checkout_url });
      return res.end();
    }

    if (req.method === "POST" && url.pathname === "/webhooks/trongate") {
      const raw = await readBody(req); // raw bytes: required for signature verification
      let event;
      try {
        event = constructWebhookEvent(raw, req.headers["trongate-signature"], WEBHOOK_SECRET);
      } catch {
        res.writeHead(400);
        return res.end("bad signature");
      }
      const inv = event.data.invoice;
      const order = orders.get(inv.order_id);
      const covered = order && cents(inv.amount_paid ?? inv.amount) >= cents(order.total);
      if (order && event.type === "invoice.paid" && order.status !== "paid" && covered) {
        // Idempotent: webhooks may be delivered more than once.
        order.status = "paid";
        order.txId = inv.tx_id;
        console.log(`✅ ${inv.order_id} paid ${inv.amount_due} ${inv.currency} — ${inv.tx_url}`);
      } else if (order && event.type === "invoice.expired" && order.status === "awaiting_payment") {
        order.status = "expired";
      }
      res.writeHead(200);
      return res.end("ok");
    }

    const m = url.pathname.match(/^\/orders\/([\w-]+)$/);
    if (req.method === "GET" && m) {
      const order = orders.get(m[1]);
      if (!order) { res.writeHead(404); return res.end("Order not found"); }
      res.setHeader("content-type", "text/html");
      return res.end(page("Order", `<div class="card"><h1>Order ${m[1]}</h1><p>Status: <b>${order.status}</b></p>
        ${order.status === "paid" ? "<p>Thanks! Your beans are on the way.</p>" : `<p>Waiting for the payment webhook… <a href="">refresh</a></p>`}</div>`));
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    console.error(err);
    res.writeHead(500);
    res.end("Something went wrong");
  }
}).listen(PORT, () => console.log(`Demo store on ${STORE_URL}`));
