# Operator guide

This guide covers running a gateway day to day: the admin console, projects, users, keys, forwarder mode and the admin CLI. It assumes the gateway is installed (see [Hosting](hosting.md)).

## First sign-in

Open `https://pay.example.com/admin` and sign in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`. That account is created on the first start if no admin exists. Changing the variables later does not change an existing account. Without them, create an admin from the server:

```bash
npm run admin -- create-admin you@example.com "Your Name"
```

It prints a generated password. Change it from the user menu (top right, *Change password*).

The top bar has a project switcher, the network of the selected project, its wallet, a **+ New invoice** button and, for admins, the **Admin** button that opens the admin console.

![Project dashboard](screenshots/dashboard.png)

## Projects

A project is one store. Create one per store, and a separate one per network: a store's Nile test project and its mainnet project are two projects with two sets of keys.

![Admin console: projects](screenshots/admin-projects.png)

### Create a project

Admin → *Projects* → **+ New project**:

| Field | Notes |
|---|---|
| Project name | Shown on the checkout. 1 to 80 characters |
| Network | Mainnet (real USDT), Nile testnet or Shasta testnet |
| Status | Active or Disabled |
| Merchant wallet | The store's own TRON address. A wallet they control, never an exchange deposit address. Never ask for its private key |
| Webhook URL | Optional, can be set later by the project's users |
| Allow simulated payments | Testnets only. Lets the store call `simulate-payment` and shows *Simulate paid* in the dashboard |
| Project user: email and name | Optional. Creates a member account for the store owner, or adds an existing account to the project |

After saving, the gateway shows three secrets once: the project's first **API key** (labelled *Initial key*), its **webhook secret**, and the new user's **password** if one was created. Hand them to the store owner over a private channel. The API key cannot be shown again; the webhook secret can be revealed later in the project's settings.

Two active projects cannot share a wallet on the same network (`409 wallet_in_use`).

### Edit a project

Open the project, go to *Settings*, and use **Edit** on the *Wallet* card (admins only) to change the name, network, status, wallet or simulation flag. Members can change the name, brand colour, invoice lifetime and webhook URL. The single-store project from `.env` keeps its wallet, network, simulation flag, webhook URL and deposit mode in the environment, so those fields are locked in the dashboard.

Disabling a project stops new invoices (`403 project_disabled`). Existing invoices are still watched and settled.

![Project settings](screenshots/project-settings.png)

## Users

Admin → *Users*.

- **Admins** see every project and the admin console.
- **Members** see only the projects they are added to, and cannot change wallets, networks, simulation, status or deposit mode.

**+ New user** takes an email, a name, a role and the projects. The gateway generates the password and shows it once. **Edit** changes the name, role, projects or disables the account; a disabled user cannot sign in and their sessions end. **Reset password** generates a new password and signs the user out everywhere. You cannot demote or disable yourself, and the last active admin cannot be removed.

From the server:

```bash
npm run admin -- list-users
npm run admin -- reset-password owner@shop.example
```

## API keys

Project → *Settings* → *API keys*. **+ New key** creates a key with an optional label (for example "Production server") and shows it once. The table shows the label and when each key was last used. **Revoke** stops a key immediately.

To rotate a key without downtime:

1. Create a new key.
2. Deploy it to the store's backend.
3. Check *Last used* on the new key, then revoke the old one.

For the single-store project the key is `API_SECRET_KEY`: change it in `.env` and restart.

## Webhook secret

Project → *Settings* → *Webhook*: set the endpoint URL, **Reveal** or **Copy** the signing secret, **Rotate** it, and **Send test event** (a signed `ping`). Rotating takes effect at once, including for queued retries, so update the store at the same time. For the single-store project the secret is `WEBHOOK_SECRET`.

Webhook URLs set in the dashboard cannot point at localhost or private networks unless `ALLOW_PRIVATE_WEBHOOKS=true`.

## Team

Project → *Settings* → *Team* lists the people who can see the project. Add or remove people from Admin → *Users*.

## Day-to-day work in a project

### Invoices

Filter by status (*All*, *Pending*, *Confirming*, *Paid*, *Expired*), open an invoice's checkout, and **Export CSV** for accounting (the same as `GET /api/v1/exports/invoices.csv`). **+ New invoice** creates one by hand, which is handy for a phone order or a test. On testnet projects with simulation, **Simulate paid** settles a pending invoice and sends a real signed `invoice.paid` webhook.

In forwarder projects the list has a *Sweep* column and per-invoice actions: **Accept** (settle with what the address received), **Sweep now**, and for admins **Recover…** (move TRX or another TRC-20 token sent to the address by mistake).

![Forwarder invoices with sweep status](screenshots/forwarder-invoices.png)

### Transfers

Every incoming transfer seen on the project's wallet. *Unmatched* transfers fit no invoice: a customer sent a rounded amount, paid late, or paid twice. **Assign…** settles an invoice with that transfer: the invoice becomes `paid` with `settled_manually: true` and the real `amount_paid`, and an `invoice.paid` webhook goes out. Underpaid or out-of-window transfers ask for confirmation first. If the transfer belongs to no order, refund it from the wallet.

### Webhooks

Each event with its status, attempts and the last result (HTTP status or error). Failed deliveries retry on their own for about two days; **Retry now** re-queues an event that has not been delivered. **Send test event** checks the endpoint and the store's signature code.

## Forwarder mode setup

Forwarder mode gives every invoice its own deposit address and a round amount. Read [Concepts](concepts.md#deposit-modes) and [SECURITY.md](../SECURITY.md) first, and do everything on Nile before mainnet. Commands are `npm run admin -- <command>` on a Node install (after `npm run build`), or `docker compose exec trongate node dist/cli.js <command>` in Docker.

### 1. Create the fee wallet

```bash
npm run admin -- fee-wallet new
```

This prints a new address and its private key once. Nothing is stored. Put the key in a file that only the gateway can read and point `FEE_PAYER_PRIVATE_KEY_FILE` at it.

Node install:

```bash
sudo install -d -o root -g trongate -m 750 /etc/trongate
sudo install -o trongate -g trongate -m 600 /dev/null /etc/trongate/fee_payer_nile.key
sudoedit /etc/trongate/fee_payer_nile.key     # paste the 64 hex characters
echo 'FEE_PAYER_PRIVATE_KEY_FILE=/etc/trongate/fee_payer_nile.key' | sudo tee -a /etc/trongate.env
```

Docker, with a `docker-compose.override.yml` next to `docker-compose.yml`:

```yaml
services:
  trongate:
    environment:
      FEE_PAYER_PRIVATE_KEY_FILE: /run/secrets/trongate_fee_payer
    secrets: [trongate_fee_payer]
secrets:
  trongate_fee_payer:
    file: ./secrets/fee_payer.key
```

```bash
mkdir -p secrets && chmod 700 secrets
# paste the key into secrets/fee_payer.key, then:
chown 1000 secrets/fee_payer.key && chmod 600 secrets/fee_payer.key
```

The container runs as uid 1000. Keep `secrets/` out of git and out of shared backups.

Rules for this wallet: a new key used for nothing else, never a merchant wallet's key (the gateway refuses a project whose wallet is the fee payer), a small TRX float only, and one key per network.

### 2. Fund it

On Nile, get test TRX from the faucet at https://nileex.io/join/getJoinPage. Restart the gateway, then check:

```bash
npm run admin -- fee-wallet
```

It prints the address and, per network, the level (`ok`, `low` or `empty`), the TRX balance and the available energy. `low` means below `FEE_WALLET_MIN_TRX`.

### 3. Deploy or verify the factory

```bash
npm run admin -- deploy-factory --network nile
```

The fee wallet pays for the deployment (about 100 TRX of energy on mainnet; faucet TRX on Nile). The command checks the transaction before signing, waits until it is final, verifies the code on-chain and prints a line like `FORWARDER_FACTORY_NILE=T...`. Add it to the environment and restart. `--fee-limit-trx` (default 500) caps the deployment fee, and `--force` deploys another factory when one is already configured.

If you already have a factory address, verify it instead:

```bash
npm run admin -- verify-factory --network nile T...
```

Verification compares the on-chain code with `contracts/artifacts/forwarders.json`, checks the immutables and the CREATE2 prefix, compares on-chain and local address derivation, and dry-runs `deploy()` and `flushTRX()` without sending anything. The server repeats it at start and only derives addresses from a verified factory.

### 4. Switch the project

Project → *Settings* → *How customers pay* → **Address per invoice**. Only admins can change it. The card runs these checks, and **Save** works only when all pass:

| Check | Passes when |
|---|---|
| Fee payer | A fee key is configured |
| Factory configured | `FORWARDER_FACTORY_<NETWORK>` is set for the project's network |
| Factory verified | The on-chain code matches the committed contracts |
| Fee wallet | The fee wallet exists and is not empty on that network |
| Project wallet | The wallet is not the token contract, the fee wallet, the factory or a deposit address, and on-chain derivation matches |
| Token | The token contract can be read |

A failed save answers `409 forwarder_requirements` with the failing checks. For the single-store project, set `DEPOSIT_MODE=forwarder` instead.

![Deposit mode card](screenshots/forwarder-settings.png)

### 5. Test on Nile

Go through the forwarder checks in [Testing](testing.md), including a partial payment, a late payment, an overpayment and the "dust before deploy" check. Note the real sweep costs in the *Fee wallet* tab; the cost table in the README is an estimate.

### 6. Go to mainnet

1. Create a new fee key for mainnet with `fee-wallet new`. Never reuse the Nile key.
2. Fund it with a few days of sweep fees, for example 100 to 300 TRX.
3. Deploy or verify a mainnet factory, add `FORWARDER_FACTORY_MAINNET`, restart.
4. Create a separate mainnet project for the store, with new API keys and webhook secret.
5. Switch it to *Address per invoice*, start with small invoices, and watch the fee wallet for the first days.

Keep mainnet and testnets on separate instances, each with its own key. One key with factories on mainnet and a testnet makes the server log a warning: TRON transactions carry no chain id, so a malicious testnet node could get the key to sign transactions that are valid on mainnet and burn its TRX.

### Fee wallet tab

Admin → *Fee wallet* shows the fee wallet's address, balance, energy and level per network, the factory, sweep counts and the average fee. Top it up before it reaches `low`. With an empty fee wallet, payments are still detected and settled and the funds wait safely at their addresses; only sweeps stop.

## Admin CLI

Run it where the server runs, with the same environment. It talks to the database directly.

| Command | What it does |
|---|---|
| `create-admin <email> [name]` | Creates an admin and prints a generated password |
| `reset-password <email>` | Prints a new password and signs the user out everywhere |
| `list-users` | Lists users, roles and projects |
| `fee-wallet new` | Generates a fee-payer key and address. Prints them once, stores nothing, needs no configuration |
| `fee-wallet` | Fee wallet address and per-network level, TRX balance and energy |
| `deploy-factory --network <n> [--fee-limit-trx 500] [--force]` | Deploys and verifies a factory, prints the `FORWARDER_FACTORY_<NETWORK>` line |
| `verify-factory --network <n> [address]` | Verifies a factory on-chain and registers it |
| `sweep <invoice> [--trx \| --token <T...>] [--force]` | Sweeps one invoice's address now and waits for the result. Ignores the daily budget. `--force` sweeps below `SWEEP_MIN_AMOUNT` |
| `forwarders [--project <id>] [--unswept]` | CSV of deposit addresses with amounts and sweep status |
| `recover-forwarder --network <n> --factory <T...> --destination <T...> (--invoice <id> \| --invoices-file <path>) [--trx \| --token <T...>] [--send]` | Recomputes deposit addresses from invoice ids and shows their balances; `--send` flushes them. Works without the database |

| Install | How to run |
|---|---|
| Node | `npm run admin -- <command>` (reads `.env`; run `npm run build` first) |
| Node, development | `npm run admin:dev -- <command>` |
| Docker | `docker compose exec trongate node dist/cli.js <command>` |

## Running a hosted instance for other merchants

If you run one gateway for many stores, as a service:

- Create one project per store and per network, and give each store owner a member account. Members never see other projects, the fee wallet or operator-wide health details.
- Run testnets on a separate instance from mainnet if you use forwarder mode, with a separate fee key for each.
- Set `BRAND_NAME` and `BRAND_COLOR` for the gateway itself. Each project's checkout shows its own name and colour.
- `LANDING_PAGE=true` (the default) serves a landing page at `/` that explains the gateway; set it to `false` to send `/` to the sign-in page.
- Fill in the legal pages: set `OPERATOR_NAME`, `OPERATOR_CONTACT`, `OPERATOR_JURISDICTION` and `LEGAL_EFFECTIVE_DATE`, and have a lawyer review the templates in [`legal/`](../legal/) before you rely on them. They are served at `/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`, `/legal/disclaimer` and `/legal/cookies`, and the checkout and sign-in page link to the terms and privacy policy. `LEGAL_PAGES=false` turns them off.
- Decide who checks merchants. Know-your-customer checks, sanctions screening, tax and refunds are the operator's and merchants' responsibility, not the software's.
- If you charge for forwarder sweeps, see [Network fees](network-fees.md) and disclose the fee in your terms.
