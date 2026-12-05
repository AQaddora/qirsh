---
name: trongate-test-payments
description: Test a TronGate USDT (TRC-20) integration end to end — simulated payments that fire real signed webhooks, real Nile testnet transfers, and the edge cases (expiry, wrong amount, duplicate webhooks) a store must survive. Use when the user wants to test, QA, or debug TronGate checkout or webhooks before going live.
---

# Test TronGate payments

## Level 1 — Simulated payments (no wallet needed)

Use a testnet project with simulation on. On a hosted gateway: Admin → **+ New project** → *Nile testnet* + *Allow simulated payments*, then use that project's API key and webhook secret. Locally, single-store mode is quickest:

```bash
NETWORK=nile ALLOW_SIMULATION=true WEBHOOK_URL=http://localhost:3000/webhooks/trongate ... npm run dev
```

(Webhook URLs on localhost/private networks are only allowed for env-configured projects, or with `ALLOW_PRIVATE_WEBHOOKS=true`. Use the dashboard's **Send test event** button to check the endpoint and signature code.)

```bash
# create
curl -s -X POST $TRONGATE_URL/api/v1/invoices -H "Authorization: Bearer $TRONGATE_API_KEY" \
  -H 'Content-Type: application/json' -d '{"amount":"10","order_id":"TEST-1"}'
# pay (fires a real, signed invoice.paid webhook)
curl -s -X POST $TRONGATE_URL/api/v1/invoices/<inv_id>/simulate-payment -H "Authorization: Bearer $TRONGATE_API_KEY"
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
| Duplicate webhook | dashboard → Webhooks → *Retry now* on a delivered event | no double fulfilment |
| Forged webhook | `curl -X POST <store webhook> -d '{"type":"invoice.paid",...}'` with no/invalid signature | 400, order unchanged |
| Stale signature | replay a captured request > 5 min later | 400 |
| Store down | stop store, pay, restart | webhook retried (10 s, 30 s, 2 m, 10 m …) and processed |
| Expiry | `ttl_minutes: 5`, don't pay | `invoice.expired`; order released |
| Wrong amount | send the base amount (without the unique digits) on Nile | invoice stays pending; transfer listed as *unmatched* in dashboard |
| Manual settlement | dashboard → Transfers → *Assign…* that transfer to the invoice | `invoice.paid` webhook with `settled_manually: true` and the real `amount_paid`; store handles it |
| Arabic checkout | open `checkout_url?lang=ar` (or create with `locale: "ar"`) | right-to-left page, amount and address stay left-to-right |
| Thank-you page without paying | open `success_url` directly | still shows unpaid |
| Retry checkout | POST checkout twice for one order | same `checkout_url` (idempotent on `order_id`) |

## Debugging

- Webhook not arriving: dashboard → Webhooks shows status code / error per attempt. Check `WEBHOOK_URL` is reachable from the gateway host.
- `invalid signature` in the store: the body was parsed/re-serialized before verification, the wrong secret is used, or the clock is off by > 5 min.
- Payment not detected: amount must match `amount_due` exactly, sent to `pay_address`, with the right token (USDT TRC-20, not TRX, not USDT on another chain). Check Transfers tab; check gateway logs for TronGrid errors (add `TRONGRID_API_KEY` if rate-limited).
