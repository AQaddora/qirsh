---
name: trongate-deploy
description: Self-host the TronGate USDT (TRC-20) payment gateway — generate secrets, configure the merchant wallet and network, run it with Docker or Node behind HTTPS, optionally enable forwarder mode (fee wallet + factory contract), and go from Nile testnet to mainnet safely. Use when the user wants to install, deploy, configure, upgrade, back up, enable forwarder mode / deposit addresses per invoice, or move TronGate to production.
---

# Deploy TronGate

TronGate is one Node.js process + one SQLite file. It never holds a merchant wallet's keys. In the default *unique amount* mode it holds no keys at all and only watches merchant addresses through TronGrid. The optional *forwarder* mode (section 7) adds one fee-payer key that pays TRX for sweeps and cannot send customer funds anywhere but the project's own wallet.

Two ways to run it:
- **Multi-project (recommended for a gateway serving several stores):** set `ADMIN_EMAIL`/`ADMIN_PASSWORD`, then create one project per store in the dashboard. Each project has its own wallet, network, API keys, webhook and users.
- **Single store from env:** set `MERCHANT_ADDRESS`, `API_SECRET_KEY` and `WEBHOOK_URL`/`WEBHOOK_SECRET`. These become a *Default* project kept in sync with `.env`. Both modes can be combined.

## 1. Gather

- **Wallet per store** (`merchant_address` of each project, or `MERCHANT_ADDRESS`): the user's own TRON address (starts with `T`, 34 chars). It must be a wallet they control (TronLink, Ledger, Trust…), **not an exchange deposit address** (exchanges credit deposits unreliably, may not support the exact-amount matching, and some do not credit the contract transfers that forwarder mode sweeps with). Never ask for or store its private key.
- **Domain** for the gateway, e.g. `pay.example.com` (customers will see it).
- **Network**: always start with `nile` (testnet), switch to `mainnet` after the test checklist passes.
- **TRONGRID_API_KEY**: free at https://www.trongrid.io. Strongly recommended on mainnet.

## 2. Configure

```bash
git clone <repo> trongate && cd trongate
cp .env.example .env
openssl rand -base64 18   # → ADMIN_PASSWORD (multi-project)
openssl rand -hex 32      # → API_SECRET_KEY and WEBHOOK_SECRET (single-store mode only)
```

Fill `.env`: `PUBLIC_URL=https://pay.example.com`, `TRUST_PROXY=true` (behind a proxy), `TRONGRID_API_KEY`, and either `ADMIN_EMAIL` + `ADMIN_PASSWORD` or the single-store variables (`NETWORK`, `MERCHANT_ADDRESS`, `API_SECRET_KEY`, `WEBHOOK_URL`, `WEBHOOK_SECRET`). Optional: `BRAND_NAME`, `BRAND_COLOR`, `INVOICE_TTL_MINUTES`, `SESSION_TTL_HOURS`.

Lost the admin password? `npm run admin -- reset-password you@example.com` (or `docker compose exec trongate node dist/cli.js reset-password you@example.com`).

The server validates config at boot and exits with a precise message (bad address checksum, short secret, simulation on mainnet…). Fix what it says.

## 3. Run

**Docker (recommended)**
```bash
docker compose up -d --build
docker compose logs -f trongate     # look for "TronGate is running with N active project(s)"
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

- `https://pay.example.com/health` → `{"ok":true,…}`
- `https://pay.example.com/admin` → sign in. In multi-project mode: Admin → **+ New project** (pick *Nile testnet*, tick *Allow simulated payments*, add the store owner's email). Save the API key, webhook secret and the owner's password it shows once.
- Create a 1 USDT invoice from the project, open the checkout.
- Run the `trongate-test-payments` checklist on `nile` before switching to `mainnet`.

## 6. Go live

1. Multi-project: create a separate **mainnet** project for the store (simulation can't be enabled on mainnet) and give the store its new API key and webhook secret. Keep the testnet project for staging.
   Single store: `NETWORK=mainnet`, `ALLOW_SIMULATION=false` (boot refuses otherwise), mainnet `MERCHANT_ADDRESS`.
2. Testnet invoices never match mainnet transfers, so old data can stay.
3. Restart, create a small real invoice (e.g. 1 USDT), pay it from a separate wallet, confirm the webhook reaches the store.

## Operations

- **Backups**: `sqlite3 /data/trongate.db ".backup /backups/trongate-$(date +%F).db"` daily. The DB holds invoice history only; funds are on-chain and safe regardless.
- **Upgrade**: `git pull && docker compose up -d --build`. Migrations run automatically on boot.
- **Rotate API key**: project → Settings → *+ New key*, deploy it to the store, then *Revoke* the old one. Rotate the webhook secret with *Rotate* and update the store at the same time. (Single-store mode: change `API_SECRET_KEY`/`WEBHOOK_SECRET` in `.env` and restart.)
- **Project wallets**: *New project* can generate the wallet in the admin's browser (12 words, private key and address, shown once and never sent to the server) or take an existing address. For anything that will hold real value, tell the user to create the wallet in TronLink or on a hardware wallet and choose *Use an existing address*: a compromised server could serve a script that leaks a browser-generated phrase. Never ask the user for a phrase or a key. To move a project to another wallet: project → Settings → Wallet → *Change wallet…* (admins only; they type the new address's last 4 characters). In forwarder mode, invoices created before the change still sweep to the old wallet, so the user must keep it.
- **Password confirmations and the audit log**: changing a wallet, network or deposit mode, disabling a project, rotating a webhook secret, revoking the last API key, and changing a user's role, disabling them or resetting their password all ask for the password again (valid 5 minutes per session). Scripts that call the dashboard API must `POST /dashboard/api/me/reauth {"password": …}` first, or they get `403 reauth_required`. Admin → *Activity* lists who changed what, without secrets. It lives in the `audit_log` table, so database backups include it.
- **People**: Admin → Users. Members only see the projects they are added to; admins see all. *Reset password* signs the user out everywhere.
- **Monitoring**: alert on `/health` returning non-200. It returns `503` with `watcher.last_error` when chain polling has failed for over 5 poll intervals (often a TronGrid rate limit, so add `TRONGRID_API_KEY`). Also watch dashboard → Transfers → `unmatched` entries (the customer sent the wrong amount; *Assign…* the transfer to its invoice or refund it) and Webhooks → `failed`.
- **Accounting**: dashboard → *Export CSV*, or `GET /api/v1/exports/invoices.csv`.
- **Scaling**: run **one** instance per database (the watcher and SQLite are single-writer). One instance handles thousands of invoices per hour.

## 7. Forwarder mode (optional)

Forwarder mode gives every invoice its own deposit address and a round amount (`49.90` instead of `49.907423`). After the payment is final, the gateway's fee wallet calls a factory contract that deploys a tiny forwarder at that address and sends the USDT to the project wallet. The project wallet is hashed into the deposit address, so the funds can only ever go there. Explain the trade-off to the user before enabling it:

- It costs TRX: about 11 to 13 TRX per sweep at today's energy price (an estimate, not yet measured on Nile), less with staked energy. Unique-amount mode costs nothing. The operator can get that cost back in USDT with a sweep fee per invoice (7.5).
- The contracts are version 2. A factory deployed for the previous version does not verify any more: deploy a new one (`deploy-factory --network <n> --force`) and set `FORWARDER_FACTORY_<NETWORK>` to it. Invoices created before the upgrade keep their old address and are not swept by this build (7.4).
- The server now holds a key (the fee wallet's). It can spend that wallet's TRX and nothing else of value.
- No factory address is built in yet, so the operator deploys one per network (about 100 TRX on mainnet) or verifies one they trust.
- Always do the whole thing on **Nile first**.

Commands below are `npm run admin -- <command>` for a Node install (after `npm run build`), or `docker compose exec trongate node dist/cli.js <command>` in Docker.

### 7.1 Create and fund the fee wallet

```bash
npm run admin -- fee-wallet new
```

It prints a new address and its private key **once**; nothing is stored. Have the user put the key in a file only the gateway can read, and point `FEE_PAYER_PRIVATE_KEY_FILE` at it (preferred), or set `FEE_PAYER_PRIVATE_KEY` (never both). Do not paste the key into chat logs, commits or tickets. In Docker, mount the file read-only, for example with a `docker-compose.override.yml`:

```yaml
services:
  trongate:
    environment:
      FEE_PAYER_PRIVATE_KEY_FILE: /run/secrets/trongate_fee_payer
    secrets: [trongate_fee_payer]
secrets:
  trongate_fee_payer:
    file: ./secrets/fee_payer.key     # chmod 600, outside git
```

The container runs as the `node` user (uid 1000): `chown 1000 secrets/fee_payer.key && chmod 600 secrets/fee_payer.key`, and keep `secrets/` out of git.

Rules for this wallet: a **new, dedicated key**, never a merchant wallet's key (the gateway refuses a project whose wallet is the fee payer); a **small TRX float** only, for example 100 to 300 TRX on mainnet, topped up as needed; nothing else in it (no USDT, no other tokens); and **one key per network**: the key used on Nile must never be the funded mainnet key. On a server that serves several networks, set `FEE_PAYER_PRIVATE_KEY_FILE_NILE`, `FEE_PAYER_PRIVATE_KEY_FILE_MAINNET` or `FEE_PAYER_PRIVATE_KEY_FILE_SHASTA`; each overrides the general key for its network. TRON transactions have no chain id, so a malicious testnet node could get the testnet key to sign transactions that are valid on mainnet and burn its TRX. The server logs a warning when one key is set up with factories for mainnet and a testnet.

Fund it: on Nile, faucet TRX from https://nileex.io/join/getJoinPage; on mainnet, send TRX from the user's own wallet. Check it:

```bash
npm run admin -- fee-wallet        # address, and per network: TRX balance, energy, level ok/low/empty
```

Optional: stake TRX for energy, or rent/delegate energy to the fee wallet. Sweeps then use that energy first and burn little or no TRX.

### 7.2 Deploy or verify the factory

```bash
npm run admin -- deploy-factory --network nile      # optional: --fee-limit-trx 500 (default), --force
```

It deploys `TronGateForwarderFactory` from the committed artifact, checks the transaction before signing, waits until it is final, verifies the on-chain code, and prints a line such as `FORWARDER_FACTORY_NILE=T…`. Add that line to `.env` and restart. The factory is ownerless: whoever deploys it gains no control over it.

If the user already has a factory address (theirs or a shared one), verify it instead:

```bash
npm run admin -- verify-factory --network nile T…
```

Verification compares the on-chain code with `contracts/artifacts/forwarders.json`, checks every code reference of every immutable, checks that the CREATE2 prefix is `0x41`, compares on-chain and local address derivation, and dry-runs `deploy()` and `flushTRX()` on a probe address (nothing is sent). The server only derives addresses from a verified factory, and it re-runs the check at startup. For mainnet, also look at the factory once on Tronscan. See `contracts/README.md` for a manual bytecode comparison.

### 7.3 Enable it per project

- Dashboard project: **Settings → How customers pay → Address per invoice**. Only admins can change it. The card lists checks (fee payer set, factory configured and verified, fee wallet funded, project wallet usable, token readable, fee collector usable) and *Save* is enabled only when all pass. A failing save answers `409 forwarder_requirements` with the failing checks.
- Single-store project from `.env`: `DEPOSIT_MODE=forwarder` (boot fails without a fee key and a factory for `NETWORK`).

Tuning (defaults are safe for a small store): `SWEEP_MIN_AMOUNT` (1; smallest forwarder invoice and smallest automatic sweep), `SWEEP_STRAY_MIN_AMOUNT` (10; partial/late/extra balances below this are held until *Sweep now*), `SWEEP_FEE_LIMIT_TRX` (50 per transaction), `SWEEP_PROJECT_DAILY_BUDGET_TRX` (1000 per project per 24 h), `FORWARDER_MAX_OPEN_INVOICES` (2000), `FEE_WALLET_MIN_TRX` (100, warning threshold). Keep `SWEEP_MIN_AMOUNT` from being far below the cost of a sweep.

Then run the forwarder section of the `trongate-test-payments` skill on Nile. For mainnet: create a **new fee key** for mainnet (not the Nile one), deploy or verify a mainnet factory, create a **separate mainnet project**, start with small invoices, and watch the fee wallet for the first days.

### 7.4 Operate it

- **Invoices from before a contract upgrade** show *held* with "previous contract version". Payments to them are still detected and settled. Move their funds by hand through the old factory (`contracts/README.md`, last section); *Sweep now* answers `409 legacy_forwarder`.

- **Fee wallet**: dashboard → Admin → *Fee wallet* tab (balance, energy, level, factory, sweep counts, average fee), or `npm run admin -- fee-wallet`. Alert when the level is `low` (below `FEE_WALLET_MIN_TRX`) or `empty`. With an empty wallet, payments are still detected and settled; sweeps just wait.
- **`/health`** has a `sweeper` object (`enabled`, `ok`, `queued`, `in_flight`, `failed`, `held`). Its HTTP status still depends only on the watcher.
- **Failed or held sweeps**: invoices show a *Sweep* column (`queued`, `sweeping`, `swept`, `failed`, `held`). Use *Sweep now*, or from the server `npm run admin -- sweep <invoice> [--force]` (the CLI ignores the daily budget). *Recover…* (admin) or `sweep <invoice> --trx` / `--token T…` moves TRX or another TRC-20 token sent by mistake. TRC-10 tokens cannot be recovered.
- **Daily budget reached**: the invoices page shows a banner; sweeps resume when the 24 h window allows. Raise `SWEEP_PROJECT_DAILY_BUDGET_TRX` for a busy store.
- **Inventory**: `npm run admin -- forwarders [--project <id>] [--unswept]` prints a CSV of deposit addresses, amounts and sweep status.
- **Backups** matter a little more, but if the database is lost, `npm run admin -- recover-forwarder --network <n> --factory T… --destination <wallet> --invoices-file ids.txt [--collector T…] [--fee <amount>] [--send]` recomputes each address from its invoice id and flushes it. The fee terms are part of each address: they default to `FEE_COLLECTOR_ADDRESS` and `SWEEP_FEE_DEFAULT`, `--fee 0` means addresses created without a fee, and a project with its own fee needs that fee. A wrong value only finds empty addresses; nothing is sent. Invoice ids are in the store's orders and webhook logs, and each invoice's `forwarder` object has the exact terms.
- **Key leaked or rotated**: create a new fee wallet, set the new key, restart, move leftover TRX out of the old one. No on-chain change is needed, and no customer funds were ever at risk.
- **Changing a project wallet** in forwarder mode: existing invoices keep paying the old wallet (it is baked into their addresses). New invoices use the new one.

### 7.5 Sweep fees: let each project pay its own gas (optional)

Without this, the operator's fee wallet pays TRX for every sweep and gets nothing back. With it, each forwarder invoice pays a fixed USDT fee to a wallet of the operator when it is swept. Explain it to the user in these terms and let them decide:

- **Where the fee goes**: `FEE_COLLECTOR_ADDRESS` (or `FEE_COLLECTOR_ADDRESS_MAINNET` / `_NILE` / `_SHASTA`). It is an address only. Ask for a wallet the operator controls whose key is **not** on the server. Never ask for its key. It must not be a project wallet, the fee wallet or an exchange deposit address; the server refuses to start otherwise. Leave it unset and no fee is ever taken.
- **How much**: `SWEEP_FEE_DEFAULT` in token units (for example `1.5`), used by projects without their own setting. `0` disables it. An admin can set a project's own fee in **Settings → How customers pay** (`sweep_fee`; empty means the default, `0` means none).
- **Who pays** (`sweep_fee_payer`, same card, admin only): `merchant` (default) keeps the customer's amount round and deducts the fee from what the wallet receives; `customer` adds it to the amount due and the checkout shows "Network fee X USDT (included)". Members see both settings read-only.
- **What it cannot do**: the fee, its token and the collector are hashed into each deposit address. The server, the fee-payer key or a stranger can take at most that fee, once per address, and only to that collector. Partial payments, top-ups and late payments to the same address do not pay it again.
- **Small balances**: a balance that does not exceed the fee pays no fee and is held at its address ("the balance does not exceed the network fee") until more arrives; only an admin's *force* sweeps it, at the operator's cost. With `merchant` paying, invoices smaller than `SWEEP_MIN_AMOUNT` plus the fee are refused (`400 amount_too_small`).
- **Changing anything** (the fee, who pays, the collector) affects new invoices only. Open invoices keep the terms their address was created with.

Choosing the fee: dashboard → Admin → *Fee wallet* shows the measured average TRX per sweep, fees collected and TRX spent per project. Enter what 1 TRX is worth in USDT on that tab (or set `TRX_USDT_RATE`, for example `0.28`); the tab then shows a recommended fee and whether each project's fees cover its sweeps. The price is the operator's own input: the gateway fetches no price. Run a few sweeps on Nile first so there is a measured average.

```bash
FEE_COLLECTOR_ADDRESS=T…          # operator's own wallet, key kept elsewhere
SWEEP_FEE_DEFAULT=1.5
TRX_USDT_RATE=0.28                # optional
```

Every invoice then carries `network_fee: { amount, payer, collector }` and `amount_net` (what the project wallet receives), in the API, webhooks, dashboard rows and the CSV export. Check one invoice on Nile end to end before mainnet: the wallet should receive `amount_net`, the collector the fee, once.
