# Node.js / Express

```bash
npm i express   # SDK: copy sdk/src/index.ts from the TronGate repo, or `npm i <path-to-repo>/sdk`
```

```js
import express from "express";
import { TronGate, constructWebhookEvent } from "trongate-sdk";

const app = express();
const tg = new TronGate({ baseUrl: process.env.TRONGATE_URL, apiKey: process.env.TRONGATE_API_KEY });

// 1) Webhook FIRST, with a raw body parser, BEFORE app.use(express.json())
app.post("/webhooks/trongate", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.body, req.headers["trongate-signature"], process.env.TRONGATE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).send("invalid signature");
  }
  const inv = event.data.invoice;
  if (event.type === "invoice.paid") {
    const order = await db.orders.findById(inv.order_id);
    if (order && order.status !== "paid" && order.total === inv.amount) {
      await db.orders.update(order.id, { status: "paid", txId: inv.tx_id }); // idempotent
      await fulfil(order);
    }
  } else if (event.type === "invoice.expired") {
    await db.orders.updateWhere({ id: inv.order_id, status: "awaiting_payment" }, { status: "expired" });
  }
  res.sendStatus(200);
});

app.use(express.json());

// 2) Checkout
app.post("/checkout/:orderId/usdt", async (req, res, next) => {
  try {
    const order = await db.orders.findById(req.params.orderId); // ownership check for req.user!
    const invoice = await tg.createInvoice({
      amount: order.total,             // decimal string from DB, e.g. "49.90"
      order_id: order.id,
      success_url: `${process.env.STORE_URL}/orders/${order.id}`,
      cancel_url: `${process.env.STORE_URL}/cart`,
    });
    await db.orders.update(order.id, { trongateInvoiceId: invoice.id, status: "awaiting_payment" });
    res.redirect(303, invoice.checkout_url);
  } catch (err) { next(err); }
});
```

Note: `inv.amount` is normalized (`"49.9"` for `"49.90"`). Compare numerically on integer cents/units, not as strings: `toUnits(order.total) === toUnits(inv.amount)`.

A complete runnable example lives in `examples/node-store/server.mjs` in the TronGate repo.
