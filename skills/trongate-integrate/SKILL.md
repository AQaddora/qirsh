---
name: trongate-integrate
description: Integrate the TronGate USDT (TRC-20) payment gateway into a store or web app — create invoices server-side, redirect to the hosted checkout, and fulfil orders from signed webhooks. Use when the user wants to accept USDT/TRON/crypto payments, add a "Pay with USDT" button, wire TronGate into Express, Next.js, Laravel/PHP, Django/Flask/FastAPI or any backend, or debug a TronGate webhook.
---

# Integrate TronGate into a store

TronGate is a self-hosted, non-custodial USDT TRC-20 gateway. The store never touches the blockchain: it calls one REST endpoint and receives one signed webhook. The same integration works for both of the gateway's deposit modes (see "Forwarder mode" below); the store does not choose the mode, the gateway's project settings do.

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
- Response fields you need: `id`, `checkout_url`, `amount_due` (exact amount incl. the unique offset; equal to `amount` in forwarder mode), `status`, `expires_at`. Also store `deposit_mode` and, in forwarder mode, the `forwarder` object (see below).
- Save `invoice.id` on the order, then **redirect** (303) the shopper to `checkout_url`.

### 2. Handle the webhook

TronGate POSTs JSON to the gateway's `WEBHOOK_URL`:

```json
{ "id": "evt_…", "type": "invoice.paid", "created_at": "…",
  "data": { "invoice": { "id": "inv_…", "order_id": "ORDER-1001", "status": "paid",
            "amount": "49.9", "amount_due": "49.904213", "tx_id": "…", "tx_url": "…", "metadata": {…} } } }
```

Event types: `invoice.confirming` (on-chain, not final — don't ship yet), `invoice.paid` (final, fulfil), `invoice.expired` (release stock / cancel), and in forwarder mode `invoice.swept` (funds moved from the deposit address to the merchant wallet — accounting only, **never** fulfil on it). Ignore event types you don't know, with a `2xx`.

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

## Forwarder mode (deposit address per invoice)

A project can be switched to forwarder mode by the gateway admin. Then each invoice gets its own deposit address and a **round** amount, and the gateway later sweeps the funds to the merchant wallet through a contract that can only pay that wallet. For the store, almost nothing changes:

- Create invoices and verify webhooks exactly as above. Still fulfil **only** on `invoice.paid`, idempotently, after checking the amount. At that point the payment is final and sits at an address whose only exit is the merchant wallet; the sweep happens afterwards.
- `amount_due` equals `amount` (for example `"49.9"`), unless the project charges a network fee to the customer (next point). Do not add digits or show a different amount than the gateway returns; send shoppers to `checkout_url`, which shows the right amount and the deposit address.
- **Network fee.** The gateway operator may charge a fixed sweep fee per invoice. Every invoice has `network_fee`: `null`, or `{ amount, payer, collector }`, and `amount_net`: what the merchant wallet receives. With `payer: "merchant"` the shopper pays `amount` and the wallet receives `amount` minus the fee. With `payer: "customer"` the fee is added: `amount_due` = `amount` + fee, the checkout shows it as "Network fee", and `amount_paid` will be `amount_due`. The store never computes the fee: create the invoice with the order total as `amount`, show `amount_due` if you show an amount at all, and keep checking that `amount_paid` covers the order total. If the store's own order page lists the total, mention that a network fee may be added at payment when the payer is the customer. In unique-amount mode `network_fee` is always `null`.
- `pay_address` is the invoice's deposit address, not the merchant wallet. Never hard-code the wallet address in the store's UI or emails.
- Fields on every invoice: `deposit_mode` (`"amount"` or `"forwarder"`) and `amount_received` (what arrived so far, decimal string). Forwarder invoices also have:
  - `sweep`: `null`, or `{ status: "queued" | "broadcast" | "swept" | "failed" | "skipped", tx_id, tx_url, amount_swept, fee_paid, swept_at, attempts, error }`. `amount_swept` is what reached the merchant wallet, `fee_paid` what went to the fee collector. `skipped` means a small balance is held at the address until the merchant presses *Sweep now*. Informational only.
  - `forwarder`: `{ factory, destination, salt, version, collector, fee_token, fee_units }`. **Save it with the order** (or at least the invoice id). With it the merchant can recompute the deposit address and flush it to their wallet even without the gateway.
- Partial payments: the invoice stays `pending` and the checkout asks for the rest; a top-up completes it. Partial-at-expiry, late and duplicate payments are **not** settled automatically. The merchant settles them in the dashboard (**Accept**) or refunds. A manually accepted invoice arrives as `invoice.paid` with `settled_manually: true` and `amount_paid` = what was received, so the amount check above matters.
- More received than due: `invoice.paid` with `amount_paid` greater than the total. Fulfil normally; refunding the extra is a business decision.
- Use `coversOrderTotal(invoice, order.total)` from the SDK or the integer-cents check; it works the same in both modes.
- New errors on create (forwarder projects only): `400 amount_too_small` (below the gateway's `SWEEP_MIN_AMOUNT`, default 1 USDT, plus the network fee when the merchant pays it), `503 too_many_open_invoices` and `503 forwarder_unavailable` (retry later, alert the gateway operator).
- Optional API calls (same API key): `POST /api/v1/invoices/{id}/accept` with `{ "force": true }` for underpaid, late or duplicate payments (otherwise `409 needs_confirmation`), `POST /api/v1/invoices/{id}/sweep` ("Sweep now"; `force` is refused with `403` for API keys), `GET /api/v1/invoices/{id}/sweeps`. Stores normally don't need them; settling is a human decision in the dashboard.
- Tell shoppers in the store's own copy, if it mentions payment: send only USDT on TRON (TRC-20) to the shown address, one payment per address.

## Security checklist (verify each before finishing)

- [ ] API key and webhook secret only on the server, loaded from env; never in client bundles, git, or logs.
- [ ] Amount comes from the server-side order, not user input.
- [ ] Webhook signature verified on the raw body with constant-time compare + timestamp tolerance.
- [ ] Fulfilment happens **only** on `invoice.paid` (never on `invoice.swept` or `invoice.confirming`), idempotently, and checks the amount.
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

All errors look like `{ "error": { "code": "...", "message": "..." } }`: `unauthorized` (401), `invalid_request`/`invalid_amount` (400), `order_conflict` (409), `amount_slots_exhausted` (503, retry shortly), `not_found` (404). Forwarder projects add `amount_too_small` (400), `too_many_open_invoices` and `forwarder_unavailable` (503).
