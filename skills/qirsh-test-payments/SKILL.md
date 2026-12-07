---
name: qirsh-test-payments
description: Test a Qirsh USDT (TRC-20) integration end to end — simulated payments that fire real signed webhooks, real Nile testnet transfers, the edge cases (expiry, wrong amount, duplicate webhooks) a store must survive, and forwarder mode on Nile (deposit address per invoice, partial/late/over payments, sweeps, recovery). Use when the user wants to test, QA, or debug Qirsh checkout, webhooks or forwarder sweeps before going live.
---

# Test Qirsh payments

## Level 1 — Simulated payments (no wallet needed)

Use a testnet project with simulation on. On a hosted gateway: Admin → **+ New project** → *Nile testnet* + *Allow simulated payments*, then use that project's API key and webhook secret. Locally, single-store mode is quickest:

```bash
NETWORK=nile ALLOW_SIMULATION=true WEBHOOK_URL=http://localhost:3000/webhooks/qirsh ... npm run dev
```

(Webhook URLs on localhost/private networks are only allowed for env-configured projects, or with `ALLOW_PRIVATE_WEBHOOKS=true`. Use the dashboard's **Send test event** button to check the endpoint and signature code.)

```bash
# create
curl -s -X POST $QIRSH_URL/api/v1/invoices -H "Authorization: Bearer $QIRSH_API_KEY" \
  -H 'Content-Type: application/json' -d '{"amount":"10","order_id":"TEST-1"}'
# pay (fires a real, signed invoice.paid webhook)
curl -s -X POST $QIRSH_URL/api/v1/invoices/<inv_id>/simulate-payment -H "Authorization: Bearer $QIRSH_API_KEY"
```

Or click **Simulate paid** in `/admin`. Simulation is refused on mainnet by design.

If the store runs on localhost and the gateway elsewhere, expose the store with a tunnel (`cloudflared tunnel --url http://localhost:3000`) and set `WEBHOOK_URL` to it.

## Level 2 — Real testnet transfer (Nile)

1. Install TronLink, switch to **Nile Testnet**.
2. Get test TRX + test USDT from https://nileex.io/join/getJoinPage (faucet).
3. Create an invoice, open `checkout_url`, pay with **Pay with TronLink** (or send the exact `amount_due` manually).
4. Expect: checkout flips to *Confirming* within one poll (~10 s), then *Paid* after solidification (~1 min), then redirects to `success_url`; the store receives `invoice.confirming` then `invoice.paid`.

## Checklist the store must pass

| Scenario | How | Expected |
|---|---|---|
| Happy path | pay exact amount | order paid once, from webhook only |
| Duplicate webhook | `POST /api/v1/webhooks/<event id>/retry` on a delivered event (the dashboard button only shows for undelivered ones) | no double fulfilment |
| Forged webhook | `curl -X POST <store webhook> -d '{"type":"invoice.paid",...}'` with no/invalid signature | 400, order unchanged |
| Stale signature | replay a captured request > 5 min later | 400 |
| Store down | stop store, pay, restart | webhook retried (10 s, 30 s, 2 m, 10 m …) and processed |
| Expiry | `ttl_minutes: 5`, don't pay | `invoice.expired`; order released |
| Wrong amount | send the base amount (without the unique digits) on Nile | invoice stays pending; transfer listed as *unmatched* in dashboard |
| Manual settlement | dashboard → Transfers → *Assign…* that transfer to the invoice | `invoice.paid` webhook with `settled_manually: true` and the real `amount_paid`; store handles it |
| Arabic checkout | open `checkout_url?lang=ar` (or create with `locale: "ar"`) | right-to-left page, amount and address stay left-to-right |
| Thank-you page without paying | open `success_url` directly | still shows unpaid |
| Retry checkout | POST checkout twice for one order | same `checkout_url` (idempotent on `order_id`) |

## Level 3 — Forwarder mode on Nile

Only if the project uses (or will use) forwarder mode: one deposit address per invoice, round amounts, sweeps paid by the gateway's fee wallet. Do all of this on **Nile** before any mainnet use. Prerequisites (see the `qirsh-deploy` skill, section 7): a fee wallet with faucet TRX, a Nile factory (`deploy-factory --network nile` or `verify-factory`), and a Nile project switched to *Address per invoice* with every check green.

CLI commands are `npm run admin -- <command>` (or `docker compose exec qirsh node dist/cli.js <command>`). Explorer: https://nile.tronscan.org.

Simulated payments still work in forwarder mode (they settle the invoice and fire `invoice.paid`), but no funds arrive, so nothing is swept. Use real Nile USDT for everything below.

| Scenario | How | Expected |
|---|---|---|
| Round amount | create `{"amount":"10"}` | `deposit_mode: "forwarder"`, `amount_due: "10"`, `pay_address` is a new address (not the wallet), `forwarder` has `factory`/`destination`/`salt`; checkout shows `10` with no highlighted digits |
| Happy path | send exactly 10 USDT to `pay_address` | *Confirming*, then *Paid*; store gets `invoice.confirming`, `invoice.paid`, and later `invoice.swept`; Sweep column goes `queued` → `sweeping` → `swept`, and the wallet receives 10 USDT from the deposit address |
| Store fulfils on `invoice.paid` only | watch the store while the sweep is pending | order fulfilled once at `invoice.paid`; `invoice.swept` changes nothing |
| Partial, then top-up | send 4, then 6 | after 4: stays `pending`, `amount_received: "4"`, checkout says "Received 4 of 10… send the remaining 6"; after 6: paid, swept once |
| Partial at expiry | `ttl_minutes: 5`, send 4, wait | `invoice.expired` with `amount_received: "4"`; below `SWEEP_STRAY_MIN_AMOUNT` the sweep shows `held`; **Accept** asks for confirmation (underpaid), then sends `invoice.paid` with `settled_manually: true`, `amount_paid: "4"` — the store must not ship a 10 USDT order for it |
| Late payment | let an invoice expire, then pay the full amount | stays `expired`, shows *paid late*; not settled until someone presses **Accept** |
| Overpayment | send 12 to a 10 invoice | `paid` with `amount_paid: "12"` and `amount_overpaid: "2"`; the 2 is the sender's balance at this store (`/wallet`, dashboard *Refunds*) |
| Pay from wallet | after an overpayment, open a new checkout with the same TronLink account, press *Pay from your wallet balance* | the amount to send shrinks by the balance (or the invoice is `paid` at once with `tx_id: null`); `wallet_applied` set, `amount_paid` includes it |
| Withdrawal | on `/wallet`, request 2 to another address | quote shows the fee; after *Send with TronLink* in *Refunds* the withdrawal is `sent` and the address received 2 minus `WALLET_WITHDRAW_FEE` |
| Extra payment after paid | send 5 more to a paid invoice's address | attributed to the invoice (not *unmatched*); held or swept depending on `SWEEP_STRAY_MIN_AMOUNT` |
| Duplicate order | re-issue an order after expiry, pay the new invoice, then pay the old address | old invoice is not settled automatically (duplicate), shown for refund |
| Customer pays the wallet directly | send to the project wallet instead of `pay_address` | listed as *unmatched* (forwarder invoices never match by amount) |
| Wrong asset | send Nile TRX (before any USDT) to a fresh deposit address | not counted as payment; admin *Recover…* → TRX (or `sweep <invoice> --trx`) moves it to the wallet |
| Someone else flushes | from any other Nile wallet, call `flush(destination, salt, token)` on the factory on Tronscan | funds reach the wallet; the gateway settles the invoice from its confirmed transfer and marks it swept with `tx_id: null` |
| Recovery without the database | `recover-forwarder --network nile --factory T… --destination <wallet> --invoice <id>` | prints the same address as `pay_address` and its balance; with `--send` it flushes |
| Manual sweep | `sweep <invoice>` on a held or failed sweep | prints the transaction link and the fee |
| Fee wallet empty | drain the fee wallet to ~0 TRX, pay an invoice | invoice still becomes `paid`; sweep waits with "fee wallet … needs about …"; resumes after a top-up |

**Rollout checks before mainnet** (record energy and fees from the dashboard's *Fee wallet* tab or Tronscan; the README's cost table is still an estimate):

- `verify-factory --network nile` passes.
- First sweep of an address (deploys the forwarder) and a second payment to the same, now deployed, address both succeed. Note both costs.
- **Dust before deploy (must pass):** send 1 TRX to one fresh deposit address, then USDT to it, and confirm the sweep still deploys and moves the USDT.
- After a forwarder is deployed, a plain TRX transfer to it is rejected by the network.
- Let it run for at least a week with real Nile traffic before enabling mainnet, then start mainnet with one project and small invoices.

## Debugging

- Webhook not arriving: dashboard → Webhooks shows status code / error per attempt. Check `WEBHOOK_URL` is reachable from the gateway host.
- `invalid signature` in the store: the body was parsed/re-serialized before verification, the wrong secret is used, or the clock is off by > 5 min.
- Payment not detected: amount must match `amount_due` exactly (unique-amount mode), sent to `pay_address`, with the right token (USDT TRC-20, not TRX, not USDT on another chain). Check Transfers tab; check gateway logs for TronGrid errors (add `TRONGRID_API_KEY` if rate-limited).
- Forwarder sweep stuck: hover the Sweep badge for `sweep.error`, or `GET /api/v1/invoices/{id}/sweeps`. Common causes: fee wallet low/empty (`npm run admin -- fee-wallet`), daily budget reached (banner on the invoices page), balance below the automatic minimum (`held`, press *Sweep now*), or no fee key set. `/health` → `sweeper` gives the counts.
