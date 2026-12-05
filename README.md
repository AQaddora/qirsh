<img src="assets/icon.svg" width="64" height="64" alt="">

# TronGate: USDT (TRC-20) payment gateway

Accept **USDT on TRON** in your store with a self-hosted gateway that **never holds your keys**.
Your backend creates an invoice, the customer pays on a hosted checkout page, and your store gets a signed webhook. The funds go straight to your own wallet.

<p>
<img src="docs/screenshots/checkout.png" width="240" alt="Hosted checkout with QR code, exact amount and live status">
<img src="docs/screenshots/checkout-ar.png" width="240" alt="Arabic right-to-left checkout">
<img src="docs/screenshots/checkout-light.png" width="240" alt="Light theme checkout">
<img src="docs/screenshots/paid.png" width="240" alt="Payment received screen">
</p>
<img src="docs/screenshots/dashboard.png" width="860" alt="Project dashboard">
<img src="docs/screenshots/admin-projects.png" width="425" alt="Admin: projects"> <img src="docs/screenshots/project-settings.png" width="425" alt="Project settings: webhook, API keys, wallet, team">

## Features

- **Non-custodial.** TronGate only *watches* your address through TronGrid. It has no private keys and no sweeping, so there's nothing to steal.
- **Hosted checkout.** QR code, one-click copy, a countdown, live status, a **Pay with TronLink** button, light and dark themes, and mobile support. It's available in **English and Arabic (right-to-left)**, chosen per invoice, by `?lang=`, or from the browser language.
- **Exact-amount matching.** Each invoice gets a unique amount (for example `49.907423`), so a single wallet address can serve any number of concurrent invoices.
- **Safe settlement.** An invoice is marked paid only after the transfer is *solidified* (irreversible). The checkout shows *Confirming* as soon as the transfer appears on-chain.
- **Signed webhooks.** HMAC-SHA256 with a timestamp (Stripe-style), sent through an outbox with retries for about 2 days.
- **Many stores, one gateway.** Run any number of **projects** (one per store or app), each with its own wallet, network (mainnet or testnet), API keys, webhook endpoint and branding. Admins manage everything. Each project has its own **users**, who sign in and see only that project's payments.
- **Merchant dashboard.** Revenue stats, invoices, a CSV export, on-chain transfers, and **manual reconciliation** (assign an *unmatched* transfer, such as a customer who sent a rounded amount, to its invoice). It also has a webhook log with retry and test invoices.
- **Monitored.** `/health` returns `503` when the chain watcher has been failing, so Docker and uptime monitors catch a dead TronGrid connection before missed payments do.
- **Easy for developers.** A REST API, a zero-dependency Node SDK, idempotent `order_id`, and simulated payments on testnet.
- **Easy for agents.** It ships [skills](#integrate-with-a-coding-agent) that teach Claude Code (and other agents) how to integrate, deploy and test it.
- **Small and auditable.** About 3,000 lines of TypeScript, 5 runtime dependencies, a SQLite database, and one Docker container.

## Quick start (testnet, 2 minutes)

```bash
git clone https://github.com/AQaddora/usdt-payment-gateway trongate && cd trongate
cp .env.example .env
# Edit .env: ADMIN_EMAIL=you@example.com, ADMIN_PASSWORD=<12+ chars>
docker compose up -d --build
open http://localhost:8080/admin       # sign in → Admin → "+ New project"
```

Creating a project gives you its **API key** and **webhook secret**, which go into the store's backend. You can also create the project's **user**, who signs in to see that store's payments. Pick *Nile testnet* and tick *Allow simulated payments* to try the whole flow without real funds.

**One store only?** Skip the dashboard setup and set `MERCHANT_ADDRESS`, `API_SECRET_KEY` and `WEBHOOK_URL`/`WEBHOOK_SECRET` in `.env`, as in earlier versions. They become a *Default* project that stays in sync with the file.

Without Docker: `npm ci && npm run dev` (Node ≥ 22, reads `.env` automatically).

## How it works

```
 Store backend                 TronGate                       TRON network
 ─────────────                 ────────                       ────────────
 POST /api/v1/invoices  ──▶  invoice: 49.907423 USDT
 redirect shopper       ──▶  /pay/inv_… (QR, TronLink)  ──▶  shopper sends 49.907423
                             polls TronGrid every 10 s  ◀──  transfer to your address
                             unconfirmed → "confirming"
                             solidified  → "paid"
 POST /webhooks/…       ◀──  invoice.paid (signed)
 fulfil order                redirect shopper to success_url
```

**Why the odd amount?** TronGate gives every open invoice a distinct amount by adding at most 0.009999 USDT to your price. That's what links an anonymous on-chain transfer to the right order without creating a new wallet per customer. The checkout highlights those digits and tells the customer to send *exactly* that amount.

## API

All endpoints need `Authorization: Bearer <project API key>`. A key belongs to exactly one project and only ever sees that project's invoices, transfers and webhooks. Create and revoke keys under the project's **Settings**.

| Method | Path | |
|---|---|---|
| `POST` | `/api/v1/invoices` | Create (idempotent on `order_id`) |
| `GET` | `/api/v1/invoices?status=&limit=` | List |
| `GET` | `/api/v1/invoices/:id` | Get by invoice id **or** `order_id` |
| `POST` | `/api/v1/invoices/:id/simulate-payment` | Testnet projects with simulation enabled only |
| `GET` | `/api/v1/transfers?unmatched=true` | On-chain transfers seen at your address |
| `POST` | `/api/v1/transfers/:id/assign` | `{ "invoice_id": "<id or order_id>" }`. Settles an invoice manually |
| `GET` | `/api/v1/exports/invoices.csv?status=` | Accounting export |
| `GET` | `/api/v1/stats` · `/webhooks` · `/account` | Dashboard data |
| `POST` | `/api/v1/webhooks/test` | Sends a signed `ping` event to the project's webhook URL |
| `POST` | `/api/v1/webhooks/:id/retry` | Re-deliver an event |
| `GET` | `/health` | Public. `503` if the chain watcher is failing |

Create parameters: `amount` (required, a decimal string), `order_id`, `description`, `metadata` (up to 4 KB), `success_url`, `cancel_url`, `ttl_minutes` (5–1440) and `locale` (`en` or `ar`).

```bash
curl -X POST https://pay.example.com/api/v1/invoices \
  -H "Authorization: Bearer $TRONGATE_API_KEY" -H "Content-Type: application/json" \
  -d '{"amount":"49.90","order_id":"ORDER-1001","success_url":"https://shop.example/thanks","cancel_url":"https://shop.example/cart"}'
```

```json
{
  "id": "inv_Luonp2fQ0b8rR1cS9yZ5w08",
  "status": "pending",
  "order_id": "ORDER-1001",
  "amount": "49.9",
  "amount_due": "49.907423",
  "currency": "USDT",
  "network": "tron",
  "pay_address": "TR7NH…",
  "checkout_url": "https://pay.example.com/pay/inv_Luonp2fQ0b8rR1cS9yZ5w08",
  "expires_at": "2026-12-04T07:30:52.554Z",
  "tx_id": null
}
```

Statuses: `pending` → `confirming` → `paid`, or `pending` → `expired`. A transfer that was sent *before* the deadline but detected after it still settles the invoice (`expired` → `paid`).

A paid invoice also carries `amount_paid`, the amount actually received on-chain, and `settled_manually`, which is `true` when it was settled by assigning a transfer from the dashboard. If you fulfil manually settled orders automatically, check `amount_paid` first.

### Webhooks

Events: `invoice.confirming`, `invoice.paid`, `invoice.expired`. Body: `{ id, type, created_at, data: { invoice } }`.

The `TronGate-Signature` header looks like `t=<unix>,v1=<hex>`, where `v1 = HMAC_SHA256(<project webhook secret>, "<t>.<raw body>")`. Verify it on the **raw** body, reject timestamps more than 5 minutes old, and make your handler idempotent.

```ts
import { constructWebhookEvent, coversOrderTotal } from "trongate-sdk";
const event = constructWebhookEvent(rawBody, req.headers["trongate-signature"], process.env.TRONGATE_WEBHOOK_SECRET);
const inv = event.data.invoice;
if (event.type === "invoice.paid" && coversOrderTotal(inv, order.total)) await markPaid(inv.order_id); // idempotent
```

Webhooks that fail are retried after 10 s, 30 s, 2 m, 10 m, 30 m, 1 h, 3 h, 6 h, 12 h and 24 h.

### Node SDK

`sdk/` is a single file with zero dependencies (`npm run build --prefix sdk`): `new TronGate({ baseUrl, apiKey })` provides `.createInvoice()`, `.getInvoice()` and `.listInvoices()`, plus `constructWebhookEvent()`, `verifyWebhookSignature()` and `coversOrderTotal(invoice, "49.90")`, which checks the amount received using integers. See [`examples/node-store`](examples/node-store) for a full store in about 100 lines.

## Integrate with a coding agent

This repo is a Claude Code plugin marketplace. It contains three skills that teach an agent the whole integration, including the security checklist:

| Skill | What it does |
|---|---|
| [`trongate-integrate`](skills/trongate-integrate/SKILL.md) | Wires checkout and webhooks into Express, Next.js, PHP/Laravel/WooCommerce or Python |
| [`trongate-deploy`](skills/trongate-deploy/SKILL.md) | Self-hosting with Docker, HTTPS and secrets, then the move from testnet to mainnet |
| [`trongate-test-payments`](skills/trongate-test-payments/SKILL.md) | Simulated and Nile testnet payments, plus the edge cases a store has to handle |

```
/plugin install trongate --marketplace AQaddora/usdt-payment-gateway
```

Then ask: *"Add USDT payments to my store with TronGate."* With other agents (Codex, Cursor, …), point them at [`AGENTS.md`](AGENTS.md) and the `skills/` folder.

## Configuration

See [`.env.example`](.env.example). The main settings:

| Variable | Default | |
|---|---|---|
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | | First admin, created on start if none exists. Or `npm run admin -- create-admin you@example.com` |
| `NETWORK` | `nile` | Default network for new projects: `mainnet`, `nile` or `shasta` |
| `MERCHANT_ADDRESS` / `API_SECRET_KEY` | | Optional single-store mode (a *Default* project managed from env) |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | | Webhook of the single-store project |
| `SESSION_TTL_HOURS` | `12` | Dashboard sign-in lifetime |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Allow webhook URLs on localhost or private networks (development only) |
| `TRONGRID_API_KEY` | | Recommended on mainnet |
| `PUBLIC_URL` | `http://localhost:8080` | Used to build `checkout_url` |
| `INVOICE_TTL_MINUTES` | `30` | |
| `BRAND_NAME` / `BRAND_COLOR` | `TronGate` / `#26a17b` | Gateway branding. Checkouts show each project's own name and colour |
| `TOKEN_CONTRACT` / `TOKEN_SYMBOL` / `TOKEN_DECIMALS` | USDT for the network | Accept another TRC-20 token instead |

## Security model

- The server has no keys and cannot move funds. The worst outcome of a compromised server is that it reports wrong payment statuses. Even then, your store fulfils only on signed webhooks and can cross-check `tx_id` on Tronscan.
- It only counts transfers of the configured token contract, to your address, for the exact amount, inside the invoice window, and only once they are solidified.
- Projects are isolated: one active project per wallet and network, API keys scoped to one project (stored as SHA-256 hashes), and every query filtered by project. Only admins can change a project's wallet or network.
- Dashboard users sign in with email and password (scrypt). Sessions are random tokens in an `HttpOnly`, `SameSite=Strict` cookie (hashed at rest), every write needs a CSRF header, and sign-in is rate-limited. Disabling a user or changing a password ends their sessions.
- Webhook URLs set by project users can't point at localhost or private networks (SSRF guard). Webhooks are signed with HMAC and protected against replay. All amounts use integer base units, never floats.
- The checkout runs under a strict CSP: no inline scripts and no third-party origins. Invoice IDs carry about 131 bits of entropy, and `metadata` is never shown to the shopper.
- Redirect URLs must be `http(s)`, and public endpoints are rate-limited.

**Reliability.** The watcher keeps a persisted chain cursor. Every transfer to your address is recorded once, including after downtime or during bursts larger than one TronGrid fetch (it catches up over several polls). If an order is re-issued after its invoice expired and the customer then pays the old invoice in time, the webhook still carries the `order_id` and the newer invoice is closed. A second payment for an already-paid invoice is listed as *unmatched* so it can be refunded.

**Known limitations.** Customers must send the *exact* amount. Some exchange withdrawals subtract fees or round the amount, and those payments show up as *unmatched* in the dashboard, where you can *Assign…* them to their invoice. Run one instance per database. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm test          # vitest: unit + full payment-flow tests with a fake chain
npm run typecheck
npm run dev       # tsx watch
```

Layout: `src/projects.ts` (projects and API keys), `src/users.ts` (dashboard users and sessions), `src/invoices.ts` (invoice state machine and unique amounts), `src/watcher.ts` (chain polling for every project wallet), `src/webhooks.ts` (signed outbox), `src/routes/*` (HTTP), `src/views/*` and `public/*` (checkout and dashboard, no build step), `sdk/`, `skills/`.

## License

MIT
