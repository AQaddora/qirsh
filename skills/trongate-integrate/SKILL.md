---
name: trongate-integrate
description: Integrate the TronGate USDT (TRC-20) payment gateway into a store or web app — create invoices server-side, redirect to the hosted checkout, and fulfil orders from signed webhooks. Use when the user wants to accept USDT/TRON/crypto payments, add a "Pay with USDT" button, wire TronGate into Express, Next.js, Laravel/PHP, Django/Flask/FastAPI or any backend, or debug a TronGate webhook.
---

# Integrate TronGate into a store

TronGate is a self-hosted, non-custodial USDT TRC-20 gateway. The store never touches the blockchain: it calls one REST endpoint and receives one signed webhook.

```
Store backend ──POST /api/v1/invoices──▶ TronGate ──returns checkout_url
Shopper ──redirect──▶ checkout_url (QR, TronLink, live status) ──pays on-chain──▶ merchant wallet
TronGate ──POST WEBHOOK_URL (TronGate-Signature)──▶ Store backend ──marks order paid
Shopper ◀──redirect to success_url──
```

## Before writing code, find out

1. **Gateway URL** and that it is running (`GET <url>/health` → `{"ok":true}`). If there is no gateway yet, use the `trongate-deploy` skill first.
2. The store's **stack** and where orders live (DB model/table, status field).
3. Where secrets go (`.env`, platform secrets). You need `TRONGATE_URL`, `TRONGATE_API_KEY` (the project's API key from dashboard → Settings → API keys, or the gateway's `API_SECRET_KEY` in single-store mode) and `TRONGATE_WEBHOOK_SECRET` (the project's webhook signing secret from the same page, or `WEBHOOK_SECRET`). Each store should be its own project, with its own key and secret.

Then read the reference for the stack: [Node / Express](references/node.md) · [Next.js](references/nextjs.md) · [PHP / Laravel / WooCommerce](references/php.md) · [Python](references/python.md). For anything else, follow the HTTP contract below.

## The three pieces to build

### 1. Create the invoice (server-side only)

```http
POST {TRONGATE_URL}/api/v1/invoices
Authorization: Bearer {TRONGATE_API_KEY}
Content-Type: application/json

{ "amount": "49.90", "order_id": "ORDER-1001", "description": "2× Hoodie",
  "success_url": "https://shop.example/orders/ORDER-1001",
  "cancel_url": "https://shop.example/cart",
  "metadata": { "customer_id": 42 } }
```

- `amount`: decimal **string**, in USDT (≈ USD). Compute it from the order **in the database**, never from the request body.
- `order_id`: your order id. Makes the call **idempotent**: retrying returns the same open invoice (`200` instead of `201`). Same `order_id` with a different amount → `409`.
- Optional: `ttl_minutes` (5–1440, default 30), `metadata` (≤ 4 KB JSON, echoed back in webhooks, never shown to the shopper), `locale` (`"en"` or `"ar"`; pass the shopper's store language so the checkout matches, Arabic renders right-to-left).
- Response fields you need: `id`, `checkout_url`, `amount_due` (exact amount incl. the unique offset), `status`, `expires_at`.
- Save `invoice.id` on the order, then **redirect** (303) the shopper to `checkout_url`.

### 2. Handle the webhook

TronGate POSTs JSON to the gateway's `WEBHOOK_URL`:

```json
{ "id": "evt_…", "type": "invoice.paid", "created_at": "…",
  "data": { "invoice": { "id": "inv_…", "order_id": "ORDER-1001", "status": "paid",
            "amount": "49.9", "amount_due": "49.904213", "tx_id": "…", "tx_url": "…", "metadata": {…} } } }
```

Event types: `invoice.confirming` (on-chain, not final — don't ship yet), `invoice.paid` (final, fulfil), `invoice.expired` (release stock / cancel).

**Verify the signature — mandatory.** Header `TronGate-Signature: t=<unix>,v1=<hex>` where
`v1 = HMAC_SHA256(WEBHOOK_SECRET, "<t>.<raw request body>")`. Compare in constant time and reject if `|now - t| > 300s`.

- Use the **raw** body bytes. Frameworks that parse JSON first (Express `json()`, Next.js `req.json()`, Laravel `$request->all()`) will break the signature — read raw.
- Respond `2xx` quickly. Non-2xx and timeouts (>10 s) are retried with backoff for ~2 days, so **handlers must be idempotent**: `UPDATE orders SET status='paid' WHERE id=? AND status <> 'paid'`.
- Look the order up by `data.invoice.order_id` (or the stored invoice id). **Before fulfilling, check that the amount received covers the order total**, comparing integer cents rather than strings or floats (`"49.9"` and `"49.90"` are the same price):

  ```
  received = invoice.amount_paid ?? invoice.amount      // amount_paid is what actually arrived on-chain
  if cents(received) >= cents(order.total): fulfil
  else: hold for review                                  // possible after a manual settlement (settled_manually = true)
  ```
  The order total can also change after the invoice was created, so this check always applies, not just for manual settlements.
- Exclude the webhook route from CSRF protection and auth middleware.

### 3. Thank-you page

`success_url` is where the shopper lands after paying. It is **not proof of payment** (anyone can open it). Show the order status from your DB; if the webhook hasn't arrived yet, show "confirming…" and optionally poll `GET /api/v1/invoices/{id or order_id}` from the server.

## Security checklist (verify each before finishing)

- [ ] API key and webhook secret only on the server, loaded from env; never in client bundles, git, or logs.
- [ ] Amount comes from the server-side order, not user input.
- [ ] Webhook signature verified on the raw body with constant-time compare + timestamp tolerance.
- [ ] Fulfilment happens **only** on `invoice.paid`, idempotently, and checks the amount.
- [ ] `success_url` page does not mark orders paid.
- [ ] Gateway reached over HTTPS in production.

## Node SDK

The repo ships a zero-dependency SDK in `sdk/` (`npm run build --prefix sdk`):

```ts
import { TronGate, constructWebhookEvent, coversOrderTotal } from "trongate-sdk";
const tg = new TronGate({ baseUrl: process.env.TRONGATE_URL!, apiKey: process.env.TRONGATE_API_KEY! });
const invoice = await tg.createInvoice({ amount: "49.90", order_id: order.id });
const event = constructWebhookEvent(rawBody, req.headers["trongate-signature"], process.env.TRONGATE_WEBHOOK_SECRET!);
if (event.type === "invoice.paid" && coversOrderTotal(event.data.invoice, order.total)) { /* fulfil */ }
```

If the package isn't published to npm in the user's setup, vendor `sdk/src/index.ts` (one file) or use plain `fetch` + the HMAC code from the reference.

## Testing the integration

Use the `trongate-test-payments` skill: use a `nile` project with simulated payments enabled (or the gateway with `ALLOW_SIMULATION=true` in single-store mode), then `POST /api/v1/invoices/{id}/simulate-payment` fires a real signed `invoice.paid` webhook without moving funds.

## Errors

All errors look like `{ "error": { "code": "...", "message": "..." } }`: `unauthorized` (401), `invalid_request`/`invalid_amount` (400), `order_conflict` (409), `amount_slots_exhausted` (503, retry shortly), `not_found` (404).
