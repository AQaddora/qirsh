# API reference

All project endpoints live under `/api/v1` on your gateway, for example `https://pay.example.com/api/v1`. They take and return JSON unless noted. The request body limit is 64 KB.

## Authentication

Send the project's API key as a bearer token:

```http
Authorization: Bearer tg_live_9pQ2wXz...
```

Keys are created under the project's **Settings, API keys** in the dashboard. Mainnet projects get `tg_live_...` keys and testnet projects `tg_test_...` keys. In single-store mode the key is `API_SECRET_KEY` from the server environment. A key belongs to exactly one project and only sees that project's invoices, transfers and webhooks. The server stores only a SHA-256 hash of each key.

A missing, revoked or unknown key, or a key whose project is disabled, gets:

```json
{ "error": { "code": "unauthorized", "message": "Missing or invalid API key." } }
```

with status `401`.

Use API keys from your server only. Never put one in browser or mobile code.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "order_conflict", "message": "Order \"ORDER-1001\" already has an open invoice for a different amount." } }
```

Match on `code`, not on `message`. The codes:

| Status | Code | When |
|---|---|---|
| 400 | `invalid_request` | The body or query failed validation. The message names the field, for example `ttl_minutes: Too big: expected number to be <=1440` |
| 400 | `invalid_amount` | `amount` is not a positive decimal, or has more decimals than the token (6 for USDT) |
| 400 | `amount_too_small` | Forwarder projects: below `SWEEP_MIN_AMOUNT` (default 1 USDT) |
| 401 | `unauthorized` | Missing or invalid API key |
| 403 | `simulation_disabled` | `simulate-payment` on a mainnet project, or on a testnet project without simulation enabled |
| 403 | `forbidden` | `sweep` with `force: true` from an API key (only a dashboard admin may force) |
| 403 | `project_disabled` | The project is disabled (seen from the dashboard; API keys of a disabled project get `401`) |
| 404 | `not_found` | Unknown invoice, transfer or webhook event, or one that belongs to another project |
| 409 | `order_conflict` | The `order_id` has an open invoice for a different amount |
| 409 | `invalid_state` | The action does not fit the invoice's state, for example simulating a paid invoice, assigning an already assigned transfer, or accepting an invoice that has no deposit address |
| 409 | `needs_confirmation` | `accept` or `assign` found something to check (underpaid, outside the payment window, order already paid). Send `force: true` to go ahead |
| 409 | `nothing_to_sweep` | `sweep` on a deposit address with nothing waiting |
| 409 | `below_minimum` | `sweep` without `force` on a balance below `SWEEP_MIN_AMOUNT` |
| 429 | | Rate limit reached (see below) |
| 500 | `internal_error` | A bug or an unexpected failure. Details are in the server log |
| 503 | `amount_slots_exhausted` | Unique-amount projects: every unique amount near this price is taken by an open invoice. Retry shortly |
| 503 | `too_many_open_invoices` | Forwarder projects: more than `FORWARDER_MAX_OPEN_INVOICES` open invoices |
| 503 | `forwarder_unavailable` | Forwarder projects: the project's factory is not verified on this server right now |

## Rate limits

| Scope | Limit |
|---|---|
| Every route, per client IP | 300 requests per minute |
| `GET /pay/:id/status` | 120 per minute |
| Dashboard sign-in | 10 per minute |

Behind a reverse proxy, set `TRUST_PROXY=true` so limits apply per real client IP instead of per proxy.

## The invoice object

```json
{
  "id": "inv_Luonp2fQ0b8rR1cS9yZ5w08",
  "object": "invoice",
  "project_id": "prj_4mJ0c8vQx1Zr2bTn",
  "status": "paid",
  "order_id": "ORDER-1001",
  "amount": "49.9",
  "amount_due": "49.907423",
  "currency": "USDT",
  "network": "tron",
  "token_contract": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  "pay_address": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF",
  "checkout_url": "https://pay.example.com/pay/inv_Luonp2fQ0b8rR1cS9yZ5w08",
  "description": "2x Hoodie",
  "metadata": { "customer_id": 42 },
  "success_url": "https://shop.example/orders/ORDER-1001",
  "cancel_url": "https://shop.example/cart",
  "tx_id": "7c2d0b5e4f1a...",
  "tx_url": "https://tronscan.org/#/transaction/7c2d0b5e4f1a...",
  "from_address": "TPyjyZfsYaXStgz2NmAraF1uZcMtkgNan5",
  "amount_paid": "49.907423",
  "settled_manually": false,
  "locale": "en",
  "created_at": "2026-12-04T07:00:52.554Z",
  "expires_at": "2026-12-04T07:30:52.554Z",
  "paid_at": "2026-12-04T07:04:10.120Z",
  "deposit_mode": "amount",
  "amount_received": "49.907423",
  "sweep": null,
  "forwarder": null
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | string | `inv_` plus 22 random characters. Hard to guess, so the checkout URL can be shared |
| `object` | string | Always `"invoice"` |
| `project_id` | string | The project the invoice belongs to |
| `status` | string | `pending`, `confirming`, `paid` or `expired` |
| `order_id` | string or null | Your order id, as sent |
| `amount` | string | The price you asked for, normalized (`"49.90"` becomes `"49.9"`) |
| `amount_due` | string | What the customer must send. Unique-amount mode: `amount` plus a small unique offset. Forwarder mode: equal to `amount` |
| `currency` | string | Token symbol, usually `USDT` |
| `network` | string | `tron` for mainnet, `tron-nile` or `tron-shasta` for testnets |
| `token_contract` | string | The TRC-20 contract being watched |
| `pay_address` | string | Where the customer pays: the project wallet (unique-amount mode) or the invoice's deposit address (forwarder mode) |
| `checkout_url` | string | The hosted checkout page |
| `description` | string or null | Shown to the customer |
| `metadata` | object or null | Your data, never shown to the customer |
| `success_url`, `cancel_url` | string or null | Redirect targets |
| `tx_id`, `tx_url` | string or null | The transaction that settled the invoice and its explorer link |
| `from_address` | string or null | The sender of that transaction |
| `amount_paid` | string or null | What was actually received once paid. Can differ from `amount_due` after a manual settlement or an overpayment |
| `settled_manually` | boolean | `true` when a person settled it from the dashboard (assigning a transfer, or **Accept** in forwarder mode) |
| `locale` | string or null | `en`, `ar`, or null for "use the browser's language" |
| `created_at`, `expires_at`, `paid_at` | string or null | ISO 8601 timestamps |
| `deposit_mode` | string | `amount` or `forwarder` |
| `amount_received` | string | Forwarder mode: the confirmed total sent to `pay_address` so far, which can be below (partial) or above (overpaid) `amount_due`. Unique-amount mode: mirrors `amount_paid`, or `"0"` |
| `sweep` | object or null | Forwarder mode only, see below |
| `forwarder` | object or null | Forwarder mode only, see below |

Status flow: `pending` becomes `confirming` when a matching transfer appears on-chain, then `paid` once it is solidified (irreversible, usually under a minute). `pending` becomes `expired` at `expires_at`. A transfer sent before the deadline but seen after it still moves `expired` to `paid`.

### `sweep` (forwarder mode)

`null` until anything was queued or swept. Then:

```json
{
  "status": "swept",
  "tx_id": "a41c...",
  "tx_url": "https://tronscan.org/#/transaction/a41c...",
  "amount_swept": "49.9",
  "swept_at": "2026-12-04T07:06:30.000Z",
  "attempts": 0,
  "error": null
}
```

`status` is `queued`, `broadcast` (sent, waiting for the result), `swept`, `failed` or `skipped` (a small balance held at the address, below the automatic minimum, until someone presses **Sweep now**). `tx_id` is `null` when someone other than the gateway flushed the address. The sweep is for accounting. Never fulfil on it.

### `forwarder` (forwarder mode)

```json
{ "factory": "TQx8...", "destination": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF", "salt": "0x5f1e..." }
```

With these three values anyone can recompute `pay_address` and flush it to `destination`, even without TronGate. Keep them with the order.

### `network_fee` and `amount_net` (pending)

> These fields belong to the per-project network fee for forwarder mode, which is being added. See [Network fees](network-fees.md) for the current state before you rely on them.

- `network_fee`: `{ "amount": "1", "payer": "merchant" | "customer", "collector": "T..." }`, or absent/null when the project charges no fee.
- `amount_net`: what the project wallet receives after the fee.

Fulfil against `amount_paid ?? amount`, not `amount_net`.

## Invoices

### Create an invoice

`POST /api/v1/invoices`

| Field | Type | Rules |
|---|---|---|
| `amount` | string (or number) | Required. A positive decimal with at most 6 decimals for USDT. Send a string |
| `order_id` | string | 1 to 128 characters, trimmed. Makes the call idempotent |
| `description` | string | Up to 500 characters. Shown on the checkout |
| `metadata` | object | Up to 4096 bytes as JSON. Never shown to the customer |
| `success_url` | string | `http(s)` URL, up to 2048 characters |
| `cancel_url` | string | `http(s)` URL, up to 2048 characters |
| `ttl_minutes` | integer | 5 to 1440. Default: the project's invoice lifetime, else `INVOICE_TTL_MINUTES` (30) |
| `locale` | string | `en` or `ar` |

```bash
curl -X POST https://pay.example.com/api/v1/invoices \
  -H "Authorization: Bearer $TRONGATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"amount":"49.90","order_id":"ORDER-1001","success_url":"https://shop.example/orders/ORDER-1001","cancel_url":"https://shop.example/cart"}'
```

Returns `201` with the new invoice. When `order_id` already has an invoice that is not `expired` and has the same amount, returns `200` with that invoice. A different amount gets `409 order_conflict`. When the earlier invoice has expired, a new one is created.

### List invoices

`GET /api/v1/invoices`

| Query | Meaning |
|---|---|
| `status` | `pending`, `confirming`, `paid` or `expired` |
| `sweep_status` | `queued`, `broadcast`, `swept`, `failed` or `skipped` |
| `limit` | 1 to 200, default 50 |
| `before` | ISO 8601 datetime. Only invoices created before it, for paging |

Newest first.

```bash
curl "https://pay.example.com/api/v1/invoices?status=paid&limit=20" \
  -H "Authorization: Bearer $TRONGATE_API_KEY"
```

```json
{ "object": "list", "data": [ { "id": "inv_Luonp2fQ0b8rR1cS9yZ5w08", "object": "invoice", "status": "paid" } ] }
```

To page, pass the `created_at` of the last invoice you got as `before`.

### Get an invoice

`GET /api/v1/invoices/:id`

`:id` is an invoice id or your `order_id`. For an `order_id` you get the order's current invoice.

```bash
curl https://pay.example.com/api/v1/invoices/ORDER-1001 -H "Authorization: Bearer $TRONGATE_API_KEY"
```

Returns the invoice, or `404 not_found`.

### Simulate a payment

`POST /api/v1/invoices/:id/simulate-payment`

Testing only. Marks the invoice paid with a fake transaction id (`simtx_...`) and sender `T_SIMULATED_SENDER`, and sends a real, signed `invoice.paid` webhook. Works only on testnet projects with **Allow simulated payments** enabled (or `ALLOW_SIMULATION=true` in single-store mode). Otherwise `403 simulation_disabled`. On an invoice that is already paid: `409 invalid_state`.

```bash
curl -X POST https://pay.example.com/api/v1/invoices/inv_Luonp2fQ0b8rR1cS9yZ5w08/simulate-payment \
  -H "Authorization: Bearer $TRONGATE_API_KEY"
```

Returns the paid invoice. In forwarder mode no funds arrive, so nothing is swept.

### Accept a forwarder payment

`POST /api/v1/invoices/:id/accept`

Body: `{ "force": true }` (optional).

Settles a forwarder invoice with what its deposit address received. Use it for partial payments at expiry, late payments, or a second payment for an order that was already paid. It sends `invoice.paid` with `settled_manually: true` and `amount_paid` set to the amount received.

Without `force`, these cases answer `409 needs_confirmation` with a message that lists what to check: "less than the invoice amount was received", "the payment was completed after the invoice expired", "this order was already paid through another invoice". Other refusals are `409 invalid_state`: no deposit address, already paid, nothing received, or no confirmed transfer yet.

```bash
curl -X POST https://pay.example.com/api/v1/invoices/inv_Luonp2fQ0b8rR1cS9yZ5w08/accept \
  -H "Authorization: Bearer $TRONGATE_API_KEY" -H "Content-Type: application/json" -d '{"force":true}'
```

Settling is normally a human decision taken in the dashboard. Stores rarely need this route.

### Sweep now

`POST /api/v1/invoices/:id/sweep`

Body: `{ "force": true }` (optional, dashboard admins only).

Queues a sweep of the invoice's deposit address to the project wallet. Returns the invoice with `sweep.status` `queued` (or unchanged if a sweep is already queued or in flight).

- `force` from an API key: `403 forbidden`. The fee wallet belongs to the gateway operator.
- Balance below `SWEEP_MIN_AMOUNT` without `force`: `409 below_minimum`.
- Nothing waiting: `409 nothing_to_sweep`.
- Not a forwarder invoice: `409 invalid_state`.

```bash
curl -X POST https://pay.example.com/api/v1/invoices/inv_Luonp2fQ0b8rR1cS9yZ5w08/sweep \
  -H "Authorization: Bearer $TRONGATE_API_KEY"
```

### List an invoice's sweep transactions

`GET /api/v1/invoices/:id/sweeps`

```json
{
  "object": "list",
  "data": [
    {
      "tx_id": "a41c...",
      "tx_url": "https://tronscan.org/#/transaction/a41c...",
      "asset": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "reason": "paid",
      "status": "success",
      "amount_expected": "49900000",
      "amount_moved": "49900000",
      "fee_limit_trx": "50",
      "fee_trx": "12.3456",
      "energy_used": 118000,
      "error": null,
      "created_at": "2026-12-04T07:05:12.000Z",
      "resolved_at": "2026-12-04T07:06:30.000Z"
    }
  ]
}
```

`asset` is the token contract, or `TRX`. `reason` is `paid` (the payment that settled the invoice), `stray` (a partial, late or extra balance), `manual` (**Sweep now**) or `recover` (TRX or another token sent by mistake). `status` is `signed`, `broadcast`, `success`, `failed` or `dropped`. `amount_expected` and `amount_moved` are strings in base units (6 decimals for USDT). `fee_trx` and `energy_used` are null until the transaction is resolved.

## Stats

`GET /api/v1/stats`

```json
{
  "total_invoices": 120,
  "paid_count": 97,
  "paid_volume": "4821.53",
  "paid_last_24h": { "count": 6, "volume": "301.2" },
  "open_count": 3,
  "expired_count": 20,
  "conversion_rate": 0.8083333333333333,
  "currency": "USDT"
}
```

Volumes sum `amount_paid` (or `amount_due` where it is not set) of paid invoices.

## Transfers

### List transfers

`GET /api/v1/transfers`

The last 100 token transfers seen to the project's current wallet, plus any transfer that settled one of its invoices. `?unmatched=true` returns only confirmed transfers that matched no invoice (wrong amount, too late, or a second payment).

```bash
curl "https://pay.example.com/api/v1/transfers?unmatched=true" -H "Authorization: Bearer $TRONGATE_API_KEY"
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "5b9e...c1:TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF:49900000",
      "tx_id": "5b9e...c1",
      "tx_url": "https://tronscan.org/#/transaction/5b9e...c1",
      "from_address": "TPyjyZfsYaXStgz2NmAraF1uZcMtkgNan5",
      "to_address": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF",
      "amount": "49.9",
      "confirmed": true,
      "invoice_id": null,
      "block_time": "2026-12-04T07:03:41.000Z"
    }
  ]
}
```

### Assign a transfer to an invoice

`POST /api/v1/transfers/:id/assign`

Body: `{ "invoice_id": "<invoice id or order_id>", "force": true }` (`force` optional).

Settles a unique-amount invoice by hand with an unmatched, confirmed transfer, for example when a customer sent `49.9` instead of `49.907423`. URL-encode the transfer id (it contains colons). The invoice becomes `paid` with `settled_manually: true` and `amount_paid` set to the transfer amount, and an `invoice.paid` webhook goes out.

Without `force`, an underpayment or a transfer sent outside the invoice's payment window answers `409 needs_confirmation`. Other refusals are `409 invalid_state` (transfer not confirmed, already assigned, invoice already paid, or a forwarder invoice, which uses **Accept** instead) and `404 not_found`.

```bash
curl -X POST "https://pay.example.com/api/v1/transfers/5b9e...c1%3ATJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF%3A49900000/assign" \
  -H "Authorization: Bearer $TRONGATE_API_KEY" -H "Content-Type: application/json" \
  -d '{"invoice_id":"ORDER-1001"}'
```

Returns the updated invoice.

## Export

`GET /api/v1/exports/invoices.csv`

Optional `?status=`. Up to 50,000 invoices, newest first, as `text/csv` with a dated file name. Columns:

```text
id,order_id,status,amount,amount_due,amount_paid,currency,tx_id,from_address,description,created_at,paid_at,deposit_mode,pay_address,amount_received,sweep_status,sweep_tx_id
```

Cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'`, so spreadsheets don't run them as formulas.

## Webhook log

### List webhook events

`GET /api/v1/webhooks`

The project's last 50 events.

```json
{
  "object": "list",
  "configured": true,
  "data": [
    {
      "id": "evt_8wKq0b1Lr2mN3pQ4sT5uV6",
      "invoice_id": "inv_Luonp2fQ0b8rR1cS9yZ5w08",
      "project_id": "prj_4mJ0c8vQx1Zr2bTn",
      "type": "invoice.paid",
      "status": "delivered",
      "attempts": 1,
      "next_attempt_at": "2026-12-04T07:04:10.150Z",
      "last_status_code": 200,
      "last_error": null,
      "created_at": "2026-12-04T07:04:10.150Z",
      "delivered_at": "2026-12-04T07:04:10.410Z"
    }
  ]
}
```

`status` is `pending` (waiting for its next attempt), `delivered` or `failed` (gave up). `configured` is false when the project has no webhook URL.

### Retry an event

`POST /api/v1/webhooks/:id/retry`

Re-queues the event for delivery now, whatever its status. Returns `{ "ok": true }`, or `404 not_found`. The current webhook URL and secret are used.

### Send a test event

`POST /api/v1/webhooks/test`

Sends a signed `ping` event to the project's webhook URL right away and reports the result. Nothing is stored or retried.

```json
{ "ok": true, "status": 200, "error": null }
```

Without a webhook URL: `{ "ok": false, "status": null, "error": "No webhook URL configured." }`.

## Account

`GET /api/v1/account`

The project the key belongs to.

```json
{
  "id": "prj_4mJ0c8vQx1Zr2bTn",
  "object": "project",
  "name": "Shop",
  "status": "active",
  "network": "mainnet",
  "pay_address": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF",
  "token": { "contract": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "symbol": "USDT", "decimals": 6 },
  "webhook_url": "https://shop.example/webhooks/trongate",
  "brand_color": "#26a17b",
  "invoice_ttl_minutes": 30,
  "simulation_enabled": false,
  "env_managed": false,
  "created_at": "2026-11-20T10:00:00.000Z",
  "deposit_mode": "amount",
  "forwarder_factory": null
}
```

The webhook secret and key hashes are never returned.

## Public routes

These need no API key.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/pay/:id` | The hosted checkout (HTML). `?lang=en` or `?lang=ar` picks the language. Unknown ids get a 404 page |
| `GET` | `/pay/:id/status` | The invoice as the checkout sees it (JSON, below). Rate-limited to 120 per minute |
| `GET` | `/pay/:id/qr.svg` | QR code of `pay_address` |
| `GET` | `/health` | Watcher and sweeper health (below) |
| `GET` | `/admin` | The dashboard (sign-in page) |
| `GET` | `/assets/:file` | Static CSS, JS and images from `public/` |
| `GET` | `/` | The landing page when `LANDING_PAGE=true` (default), otherwise a redirect to `/admin` |
| `GET` | `/docs`, `/docs/:page` | This documentation, as HTML |
| `GET` | `/legal`, `/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`, `/legal/disclaimer`, `/legal/cookies`, `/legal/payer-notice` | The operator's legal pages, when `LEGAL_PAGES=true` (default) |

HTML pages are served with a strict Content Security Policy (no inline scripts, no third-party origins), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

### `GET /pay/:id/status`

A subset that is safe to show the payer. It never includes `metadata`, `order_id` or `project_id`.

```json
{
  "id": "inv_Luonp2fQ0b8rR1cS9yZ5w08",
  "status": "pending",
  "amount_due": "49.907423",
  "currency": "USDT",
  "network": "tron",
  "pay_address": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF",
  "description": "2x Hoodie",
  "expires_at": "2026-12-04T07:30:52.554Z",
  "tx_id": null,
  "tx_url": null,
  "success_url": null,
  "cancel_url": "https://shop.example/cart",
  "deposit_mode": "amount",
  "amount_received": "0",
  "amount_detected": "0",
  "amount_remaining": "49.907423",
  "server_time": "2026-12-04T07:01:10.000Z"
}
```

`success_url` is only filled in once the invoice is paid. In forwarder mode `amount_detected` includes unconfirmed transfers and `amount_remaining` is what is still missing.

### `GET /health`

```json
{
  "ok": true,
  "watcher": {
    "ok": true,
    "last_poll_at": "2026-12-04T07:01:05.000Z",
    "last_error": null,
    "catching_up": false,
    "deposits_unreconciled": 0
  },
  "sweeper": { "enabled": false, "ok": true, "queued": 0, "in_flight": 0, "failed": 0, "held": 0 }
}
```

Status `200` while the chain watcher works, `503` when polling has been failing for more than 5 poll intervals (at least 2 minutes). `last_error` says why. The HTTP status depends on the watcher only. In forwarder mode the `sweeper` counts show queued, in-flight, failed and held sweeps.

## The dashboard API

`/dashboard/api/*` is the dashboard's own API. It uses a session cookie and a CSRF header, and it changes with the dashboard. Don't build integrations on it. Use `/api/v1` with an API key.
