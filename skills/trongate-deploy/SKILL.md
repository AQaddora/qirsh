---
name: trongate-deploy
description: Self-host the TronGate USDT (TRC-20) payment gateway — generate secrets, configure the merchant wallet and network, run it with Docker or Node behind HTTPS, and go from Nile testnet to mainnet safely. Use when the user wants to install, deploy, configure, upgrade, back up, or move TronGate to production.
---

# Deploy TronGate

TronGate is one Node.js process + one SQLite file. It holds **no private keys**: it only watches the merchant's address through TronGrid.

## 1. Gather

- **MERCHANT_ADDRESS**: the user's own TRON address (starts with `T`, 34 chars). It must be a wallet they control (TronLink, Ledger, Trust…), **not an exchange deposit address** (exchanges credit deposits unreliably and may not support the exact-amount matching).
- **Domain** for the gateway, e.g. `pay.example.com` (customers will see it).
- **Network**: always start with `nile` (testnet), switch to `mainnet` after the test checklist passes.
- **TRONGRID_API_KEY**: free at https://www.trongrid.io. Strongly recommended on mainnet.

## 2. Configure

```bash
git clone <repo> trongate && cd trongate
cp .env.example .env
openssl rand -hex 32   # → API_SECRET_KEY
openssl rand -hex 32   # → WEBHOOK_SECRET
```

Fill `.env`: `NETWORK`, `MERCHANT_ADDRESS`, `API_SECRET_KEY`, `PUBLIC_URL=https://pay.example.com`, `WEBHOOK_URL=https://shop.example.com/webhooks/trongate`, `WEBHOOK_SECRET`, `TRONGRID_API_KEY`, `TRUST_PROXY=true` (behind a proxy). Optional: `BRAND_NAME`, `BRAND_COLOR`, `INVOICE_TTL_MINUTES`.

The server validates config at boot and exits with a precise message (bad address checksum, short secret, simulation on mainnet…). Fix what it says.

## 3. Run

**Docker (recommended)**
```bash
docker compose up -d --build
docker compose logs -f trongate     # look for "TronGate is accepting USDT on <network>"
curl -s localhost:8080/health
```
Data persists in the `trongate-data` volume (`/data/trongate.db`). The compose file publishes the port on **127.0.0.1 only**. Keep it that way and expose the gateway through the HTTPS proxy below.

**Bare Node ≥ 22**
```bash
npm ci && npm run build
npm start      # reads .env; run under systemd/pm2 in production
```

## 4. HTTPS reverse proxy

Caddy (automatic TLS):
```
pay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
nginx: `proxy_pass http://127.0.0.1:8080;` plus `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;`. Set `TRUST_PROXY=true` so rate limiting sees real client IPs.

Do not expose port 8080 publicly without TLS: the API key travels in the `Authorization` header.

## 5. Verify

- `https://pay.example.com/health` → `{"ok":true,"network":"…"}`
- `https://pay.example.com/admin` → unlock with `API_SECRET_KEY`, create a 1 USDT invoice, open the checkout.
- Run the `trongate-test-payments` checklist on `nile` before switching to `mainnet`.

## 6. Go live

1. `NETWORK=mainnet`, `ALLOW_SIMULATION=false` (boot refuses otherwise), mainnet `MERCHANT_ADDRESS`.
2. Fresh database **or** keep the old one: testnet invoices will simply never match mainnet transfers.
3. Restart, create a small real invoice (e.g. 1 USDT), pay it from a separate wallet, confirm the webhook reaches the store.

## Operations

- **Backups**: `sqlite3 /data/trongate.db ".backup /backups/trongate-$(date +%F).db"` daily. The DB holds invoice history only; funds are on-chain and safe regardless.
- **Upgrade**: `git pull && docker compose up -d --build`. Migrations run automatically on boot.
- **Rotate API key**: change `API_SECRET_KEY`, restart, update the store's env. Rotate `WEBHOOK_SECRET` the same way (update both sides together).
- **Monitoring**: alert on `/health` returning non-200. It returns `503` with `watcher.last_error` when chain polling has failed for over 5 poll intervals (often a TronGrid rate limit, so add `TRONGRID_API_KEY`). Also watch dashboard → Transfers → `unmatched` entries (the customer sent the wrong amount; *Assign…* the transfer to its invoice or refund it) and Webhooks → `failed`.
- **Accounting**: dashboard → *Export CSV*, or `GET /api/v1/exports/invoices.csv`.
- **Scaling**: run **one** instance per database (the watcher and SQLite are single-writer). One instance handles thousands of invoices per hour.
