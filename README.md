<img src="assets/icon.svg" width="64" height="64" alt="">

# TronGate: USDT (TRC-20) payment gateway

Accept **USDT on TRON** in your store with a self-hosted gateway that **never holds your wallet's keys**.
Your backend creates an invoice, the customer pays on a hosted checkout page, and your store gets a signed webhook. The funds end up in your own wallet: directly in the default mode, or through a deposit contract that can only pay your wallet in [forwarder mode](#two-ways-to-match-payments).

<p>
<img src="docs/screenshots/checkout.png" width="240" alt="Hosted checkout with QR code, exact amount and live status">
<img src="docs/screenshots/checkout-ar.png" width="240" alt="Arabic right-to-left checkout">
<img src="docs/screenshots/checkout-light.png" width="240" alt="Light theme checkout">
<img src="docs/screenshots/paid.png" width="240" alt="Payment received screen">
</p>
<img src="docs/screenshots/dashboard.png" width="860" alt="Project dashboard">
<img src="docs/screenshots/admin-projects.png" width="425" alt="Admin: projects"> <img src="docs/screenshots/project-settings.png" width="425" alt="Project settings: webhook, API keys, wallet, team">

## Features

- **Non-custodial.** In the default *unique amount* mode TronGate only *watches* your address through TronGrid: no private keys, no sweeping, nothing to steal. In the optional *forwarder* mode the server holds one key, for a fee wallet that pays TRX for sweeps. That key cannot send customer funds anywhere except your own wallet (see [Security model](#security-model)).
- **Hosted checkout.** QR code, one-click copy, a countdown, live status, a **Pay with TronLink** button, light and dark themes, and mobile support. It's available in **English and Arabic (right-to-left)**, chosen per invoice, by `?lang=`, or from the browser language.
- **Two ways to match payments, per project.** *Unique amount* (default): each invoice asks for a slightly different amount (for example `49.907423`) on your one wallet address. *Forwarder*: each invoice gets its own deposit address and the customer pays a round amount (`49.90`); the gateway then sweeps it to your wallet. See [Two ways to match payments](#two-ways-to-match-payments).
- **Safe settlement.** An invoice is marked paid only after the transfer is *solidified* (irreversible). The checkout shows *Confirming* as soon as the transfer appears on-chain.
- **Signed webhooks.** HMAC-SHA256 with a timestamp (Stripe-style), sent through an outbox with retries for about 2 days.
- **Many stores, one gateway.** Run any number of **projects** (one per store or app), each with its own wallet, network (mainnet or testnet), API keys, webhook endpoint and branding. Admins manage everything. Each project has its own **users**, who sign in and see only that project's payments.
- **Merchant dashboard.** Revenue stats, invoices, a CSV export, on-chain transfers, and **manual reconciliation** (assign an *unmatched* transfer, such as a customer who sent a rounded amount, to its invoice). It also has a webhook log with retry and test invoices.
- **Monitored.** `/health` returns `503` when the chain watcher has been failing, so Docker and uptime monitors catch a dead TronGrid connection before missed payments do. In forwarder mode it also reports sweep counts, and the dashboard shows the fee wallet's balance.
- **Easy for developers.** A REST API, a zero-dependency Node SDK, idempotent `order_id`, and simulated payments on testnet.
- **Easy for agents.** It ships [skills](#integrate-with-a-coding-agent) that teach Claude Code (and other agents) how to integrate, deploy and test it.
- **Small and auditable.** A few thousand lines of TypeScript, 7 runtime dependencies, a SQLite database, and one Docker container. The forwarder contracts are about 150 lines of Solidity in [`contracts/`](contracts/README.md).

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

**Why the odd amount?** TronGate gives every open invoice a distinct amount by adding at most 0.009999 USDT to your price. That's what links an anonymous on-chain transfer to the right order without creating a new wallet per customer. The checkout highlights those digits and tells the customer to send *exactly* that amount. If that is a problem for your customers, use forwarder mode (next section).

## Two ways to match payments

Each project picks one mode in **Settings → How customers pay**. Unique amount is the default, and nothing changes for existing projects.

| | Unique amount (default) | Forwarder (address per invoice) |
|---|---|---|
| Amount the customer sends | `49.907423` (exact, with unique digits) | `49.90` (round) |
| Where the customer pays | Your wallet | A deposit address made for this invoice |
| Keys on the server | None | One fee-payer key. It pays TRX for sweeps and cannot send customer funds anywhere but your wallet |
| Cost per payment for you | Nothing | One sweep, about 11 to 13 TRX (estimate, see [Costs](#costs-in-forwarder-mode)) |
| Wrong or rounded amount | Shows as *unmatched*, you assign it by hand | Still belongs to the invoice. Partial payments can be topped up |
| Setup | A wallet address | A wallet address, a funded fee wallet and a verified factory contract |

**Choose unique amount** when your customers pay from their own wallets, when you want no keys and no running costs, or when you are just starting. **Choose forwarder** when many customers pay from exchanges (which often cannot send an exact amount with six decimals), when unmatched transfers are costing you support time, or when you want one address per order for accounting. A sweep costs a few US dollars of TRX, so forwarder mode suits orders worth well above that.

### How forwarder mode works

<img src="docs/screenshots/forwarder-checkout.png" width="240" alt="Forwarder checkout: round amount, one-time deposit address, partial-payment banner"> <img src="docs/screenshots/forwarder-settings.png" width="420" alt="Deposit mode card with requirement checks, factory and fee wallet">

<img src="docs/screenshots/forwarder-invoices.png" width="860" alt="Invoices with sweep status: swept, partial and pending">

```
 Customer                 Deposit address (per invoice)          Your wallet
 ────────                 ─────────────────────────────          ───────────
 sends 49.90 USDT  ──▶    TXyz… (no contract there yet)
                          TronGate sees it, waits until
                          solidified → invoice.paid
                                    │
 TronGate fee wallet ──▶  factory.flush(wallet, salt, USDT)
   (pays TRX only)        deploys the forwarder if needed,
                          sends the whole balance  ─────────▶   49.90 USDT
                          → invoice.swept
```

- The deposit address is a CREATE2 address of a tiny forwarder contract (an EIP-1167 clone). It exists as an address before anything is deployed, so creating an invoice costs nothing on-chain.
- Your wallet address is hashed into the deposit address. A different destination gives a different address, so the funds at an address can only ever go to the wallet it was made for. Nobody can change that: not the fee wallet, not a stranger, not a compromised gateway.
- The factory contract is ownerless and has no admin functions. Anyone may call `flush`, and it always pays the bound wallet. If TronGate disappears you can flush by hand on Tronscan ([`contracts/README.md`](contracts/README.md)).
- The gateway sweeps an address once its payment is confirmed. Your store should still fulfil on `invoice.paid`: at that point the funds are final at an address whose only exit is your wallet. `invoice.swept` is for your accounting.

Things to know before you enable it:

- **Use a wallet you control as the project wallet.** Sweeps arrive as transfers sent by a contract, and some exchanges do not credit deposits that come from contracts.
- **Send only the payment token to a deposit address.** TRX sent there can be recovered, and so can other TRC-20 tokens (admin → *Recover…*). TRC-10 tokens cannot.
- **Small stray balances wait.** The funds that paid an invoice are swept automatically from `SWEEP_MIN_AMOUNT`. Anything else (a partial payment at expiry, a late or extra payment) is swept automatically only from `SWEEP_STRAY_MIN_AMOUNT`, otherwise it stays at its address, safe, until someone presses *Sweep now*. This stops anyone from turning a few cents into a 12 TRX sweep at your expense.
- **Late payments are not settled automatically.** As in unique-amount mode, a payment counts only if it reached the amount before the invoice expired. Partial, late and duplicate payments are shown on the invoice, and you settle them with **Accept** or refund them.
- **A first payment to a new address costs the customer a little more energy** (about 130k instead of 65k for a USDT transfer from a self-custody wallet). Exchange withdrawals have a flat fee and are not affected.
- **The minimum invoice amount** in forwarder mode is `SWEEP_MIN_AMOUNT` (smaller amounts get `400 amount_too_small`).

### Enabling forwarder mode

Do this on Nile first. The full procedure is in the [`trongate-deploy`](skills/trongate-deploy/SKILL.md) skill.

```bash
npm run admin -- fee-wallet new                  # prints a new key and address once; nothing is stored
# put the key in a file, set FEE_PAYER_PRIVATE_KEY_FILE=/path/to/file, send the address some test TRX
npm run admin -- fee-wallet                      # check balance and level
npm run admin -- deploy-factory --network nile   # deploys and verifies the factory, prints FORWARDER_FACTORY_NILE=T…
# add that line to .env and restart
```

In Docker, run the same commands as `docker compose exec trongate node dist/cli.js <command>`.
Then open the project's **Settings → How customers pay**, pick *Address per invoice*, and save once every check in the list is green. Only admins can change the mode. For the single-store project from `.env`, set `DEPOSIT_MODE=forwarder` instead.

No factory address is built in yet: until one is published for each network, every operator deploys their own (about 100 TRX of energy on mainnet, free on Nile with faucet TRX) or uses one they have verified with `verify-factory`.

### Costs in forwarder mode

These numbers come from execution on a test EVM and TRON's current energy price (100 sun per energy). **They have not been measured on Nile yet**, and USDT is subject to TRON's dynamic energy model, so check the real fees in the dashboard's *Fee wallet* tab after your first sweeps.

| Action | Energy | TRX at 100 sun/energy |
|---|---|---|
| First sweep of an address (deploy forwarder + USDT transfer) | about 110k to 130k | about 11 to 13 |
| Sweep of an address that is already deployed | about 75k to 140k (mostly the USDT transfer) | about 7.5 to 14 |
| Deploy the factory (once per network) | about 1M | about 100 |

The USDT transfer costs about twice as much energy when your wallet holds no USDT yet. If the fee wallet has staked or delegated energy, sweeps use that first and burn little or no TRX. Each sweep transaction is capped at `SWEEP_FEE_LIMIT_TRX`, and one project's sweeps can spend at most `SWEEP_PROJECT_DAILY_BUDGET_TRX` in any 24 hours.

How much to keep in the fee wallet: enough for a few days of sweeps (for example 100 to 300 TRX), topped up as needed. Keep it small: whoever gets the key gets that TRX.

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

A paid invoice also carries `amount_paid`, the amount actually received on-chain, and `settled_manually`, which is `true` when it was settled by assigning a transfer (or, in forwarder mode, with **Accept**) from the dashboard. If you fulfil manually settled orders automatically, check `amount_paid` first.

Every invoice also has `deposit_mode` (`"amount"` or `"forwarder"`) and `amount_received`. In forwarder mode `pay_address` is the invoice's own deposit address, `amount_due` equals `amount`, and two more fields are set:

```json
{
  "deposit_mode": "forwarder",
  "amount": "49.9",
  "amount_due": "49.9",
  "amount_received": "49.9",
  "pay_address": "TFoBf…",
  "sweep": { "status": "swept", "tx_id": "…", "tx_url": "https://tronscan.org/#/transaction/…",
             "amount_swept": "49.9", "swept_at": "…", "attempts": 0, "error": null },
  "forwarder": { "factory": "T…", "destination": "T…", "salt": "0x…" }
}
```

`sweep.status` is `queued`, `broadcast`, `swept`, `failed` or `skipped` (held at the address, below the automatic minimum); `sweep` is `null` before anything was swept or queued. `forwarder` is `null` in unique-amount mode. Keep the `forwarder` object (or at least the invoice id) with the order: with it, anyone can recompute the deposit address and flush it to your wallet without TronGate.

Forwarder-mode endpoints (also under `/api/v1`):

| Method | Path | |
|---|---|---|
| `POST` | `/api/v1/invoices/:id/accept` | `{ "force"?: true }`. Settle a forwarder invoice with what it received. `409 needs_confirmation` for an underpaid, late or duplicate payment unless `force` is set |
| `POST` | `/api/v1/invoices/:id/sweep` | "Sweep now". `force` (below `SWEEP_MIN_AMOUNT`) is refused with `403` for API keys; only a dashboard admin can force |
| `GET` | `/api/v1/invoices/:id/sweeps` | The sweep transactions of an invoice |

Errors specific to forwarder projects: `400 amount_too_small`, `503 too_many_open_invoices` (more than `FORWARDER_MAX_OPEN_INVOICES` open), `503 forwarder_unavailable` (the project's factory is not verified on this server).

### Webhooks

Events: `invoice.confirming`, `invoice.paid`, `invoice.expired`, and in forwarder mode `invoice.swept` (the funds reached your wallet; `sweep.tx_id` is `null` when someone else flushed the address). Fulfil on `invoice.paid` only; `invoice.swept` is informational. Body: `{ id, type, created_at, data: { invoice } }`.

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
| [`trongate-deploy`](skills/trongate-deploy/SKILL.md) | Self-hosting with Docker, HTTPS and secrets, the optional forwarder mode (fee wallet and factory), then the move from testnet to mainnet |
| [`trongate-test-payments`](skills/trongate-test-payments/SKILL.md) | Simulated and Nile testnet payments, the edge cases a store has to handle, and forwarder mode checks on Nile |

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

Forwarder mode (all optional; unique-amount mode needs none of them):

| Variable | Default | |
|---|---|---|
| `FEE_PAYER_PRIVATE_KEY_FILE` | | Path to a file holding the fee wallet's key (64 hex characters). Preferred over the variable below |
| `FEE_PAYER_PRIVATE_KEY` | | The key itself. Set only one of the two. Never a merchant wallet's key |
| `FEE_PAYER_PRIVATE_KEY_FILE_MAINNET` / `_NILE` / `_SHASTA` | | A key file for one network. Overrides the general key there, so mainnet and a testnet never share a fee key |
| `FEE_COLLECTOR_ADDRESS` | | Wallet that receives USDT sweep fees (an address; its key is never on the server). Empty: no fees, sweeps are free. Must not be a project wallet or the fee wallet |
| `FEE_COLLECTOR_ADDRESS_MAINNET` / `_NILE` / `_SHASTA` | | The same per network, overriding `FEE_COLLECTOR_ADDRESS` |
| `SWEEP_FEE_DEFAULT` | `0` | Sweep fee per forwarder invoice in token units, for projects without their own setting. `0` disables it. Only charged while a fee collector is set |
| `TRX_USDT_RATE` | | What 1 TRX is worth in the token (for example `0.28`), entered by you. Only used for the dashboard's recommended fee; can also be set there |
| `FORWARDER_FACTORY_MAINNET` / `_NILE` / `_SHASTA` | | Factory contract per network. It is verified on-chain before any address is derived from it |
| `DEPOSIT_MODE` | `amount` | `amount` or `forwarder`, for the single-store project from `.env` only. Other projects use the dashboard |
| `SWEEP_FEE_LIMIT_TRX` | `50` | Hard cap per sweep transaction (1 to 1000) |
| `SWEEP_MIN_AMOUNT` | `1` | In token units. Smallest balance swept without an admin's *force*, and the smallest forwarder invoice. Do not set it far below the cost of a sweep |
| `SWEEP_STRAY_MIN_AMOUNT` | `10` | Balances that did not pay an invoice (partial, late, extra) are swept automatically only from this amount. At least `SWEEP_MIN_AMOUNT` |
| `SWEEP_PROJECT_DAILY_BUDGET_TRX` | `1000` | Rolling 24 h cap on sweep fees per project. When reached, sweeps wait and funds stay at their addresses. `0` disables it |
| `FORWARDER_MAX_OPEN_INVOICES` | `2000` | Open forwarder invoices per project. Above it, creation answers `503 too_many_open_invoices` |
| `FEE_WALLET_MIN_TRX` | `100` | The dashboard and logs warn below this fee wallet balance |

## Security model

- The server never holds your wallet's keys. In unique-amount mode it holds no keys at all and cannot move funds: the worst outcome of a compromised server is that it reports wrong payment statuses. Even then, your store fulfils only on signed webhooks and can cross-check `tx_id` on Tronscan.
- In forwarder mode the server holds one optional key, for the fee wallet. With it, the server (or a thief) can spend the fee wallet's TRX and call `flush`, which anyone can call anyway and which only ever pays the wallet hashed into the deposit address. It cannot send customer funds anywhere else. A fully compromised server could show new customers a wrong address, exactly as in unique-amount mode, but funds already at deposit addresses can still only reach your wallet. Keep the fee wallet small and keep nothing else in it. Details and the full threat model are in [SECURITY.md](SECURITY.md).
- Before signing, the server rebuilds each sweep transaction from what it asked for and compares it byte for byte with what TronGrid returned, so a dishonest node cannot slip in a TRX transfer or a higher fee limit. Addresses are derived only from a factory whose on-chain code matches the committed build.
- It only counts transfers of the configured token contract, to your address (or, in forwarder mode, to the invoice's deposit address), for the exact amount in unique-amount mode, inside the invoice window, and only once they are solidified.
- Projects are isolated: one active project per wallet and network, API keys scoped to one project (stored as SHA-256 hashes), and every query filtered by project. Only admins can change a project's wallet or network.
- Dashboard users sign in with email and password (scrypt). Sessions are random tokens in an `HttpOnly`, `SameSite=Strict` cookie (hashed at rest), every write needs a CSRF header, and sign-in is rate-limited. Disabling a user or changing a password ends their sessions.
- Webhook URLs set by project users can't point at localhost or private networks (SSRF guard). Webhooks are signed with HMAC and protected against replay. All amounts use integer base units, never floats.
- The checkout runs under a strict CSP: no inline scripts and no third-party origins. Invoice IDs carry about 131 bits of entropy, and `metadata` is never shown to the shopper.
- Redirect URLs must be `http(s)`, and public endpoints are rate-limited.

**Reliability.** The watcher keeps a persisted chain cursor. Every transfer to your address is recorded once, including after downtime or during bursts larger than one TronGrid fetch (it catches up over several polls). If an order is re-issued after its invoice expired and the customer then pays the old invoice in time, the webhook still carries the `order_id` and the newer invoice is closed. A second payment for an already-paid invoice is listed as *unmatched* so it can be refunded.

**Known limitations.** In unique-amount mode customers must send the *exact* amount. Some exchange withdrawals subtract fees or round the amount, and those payments show up as *unmatched* in the dashboard, where you can *Assign…* them to their invoice. Forwarder mode avoids this but costs TRX per payment, and it has not yet been run on mainnet: try it on Nile first. Run one instance per database. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm test          # vitest: unit + full payment-flow tests with a fake chain
npm run typecheck
npm run dev       # tsx watch
```

Layout: `src/projects.ts` (projects and API keys), `src/users.ts` (dashboard users and sessions), `src/invoices.ts` (invoice state machine and unique amounts), `src/watcher.ts` (chain polling for project wallets and deposit addresses), `src/webhooks.ts` (signed outbox), `src/forwarders.ts` and `src/sweeper.ts` (forwarder mode), `src/tron/*` (address derivation, transaction building, verification and signing), `src/routes/*` (HTTP), `src/views/*` and `public/*` (checkout and dashboard, no build step), `contracts/` (Solidity and the committed build), `sdk/`, `skills/`. The forwarder design is in [`docs/design/forwarders.md`](docs/design/forwarders.md).

After editing a contract run `npm run contracts:build` and commit `contracts/artifacts/forwarders.json`. Tests never touch the network: `test/forwarders.test.ts` runs forwarder mode against a fake chain, and `test/contracts.test.ts` runs the contracts on an in-process EVM.

## License

MIT
