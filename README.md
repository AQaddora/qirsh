<p align="center"><img src="docs/assets/banner.svg" alt="Qirsh: accept USDT on TRON, keep your keys" width="100%"></p>

<p align="center">
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-007a3d"></a>
<a href="package.json"><img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A522-007a3d"></a>
<a href="https://github.com/AQaddora/qirsh/actions/workflows/ci.yml"><img alt="Tests" src="https://github.com/AQaddora/qirsh/actions/workflows/ci.yml/badge.svg"></a>
<a href="docs/README.md"><img alt="Docs" src="https://img.shields.io/badge/docs-read-007a3d"></a>
</p>

Qirsh (قرش) is named after the old coin of Palestine and the region. It is a self-hosted payment gateway for USDT on TRON (TRC-20). Your store's backend creates an invoice, the customer pays on a hosted checkout page, and your store gets a signed webhook when the payment is final. The money goes to your own wallet. The server never holds that wallet's keys.

One gateway can serve many stores. Each store is a project with its own wallet, network, API keys, webhook and team. Project wallets can be created in your browser (a 12-word phrase you import into TronLink; the server only ever sees the address) or pasted from TronLink or a hardware wallet. Wallet, network and other risky changes ask for your password again and are written to an audit log.

<p align="center">
<img src="docs/screenshots/landing-desktop-dark.png" width="860" alt="Qirsh landing page">
</p>
<p align="center">
<img src="docs/screenshots/checkout.png" width="200" alt="Hosted checkout with QR code, exact amount and live status">
<img src="docs/screenshots/checkout-ar.png" width="200" alt="Arabic right-to-left checkout">
<img src="docs/screenshots/forwarder-checkout.png" width="200" alt="Forwarder checkout with a round amount">
<img src="docs/screenshots/paid.png" width="200" alt="Payment received">
</p>

## What you get

- Non-custodial. In the default mode the server holds no keys at all; it watches your address through TronGrid.
- A hosted checkout with a QR code, copy buttons, a countdown, live status and Pay with TronLink, in English and Arabic, light and dark.
- Two ways to match payments, chosen per project: a unique amount on your one wallet (`49.907423`), or a deposit address per invoice with a round amount (`49.90`) that a contract sweeps to your wallet.
- Invoices settle only when the transfer is solidified. Webhooks are HMAC-signed and retried for about two days.
- Overpayments become the customer's balance at your store: they spend it at the next checkout or withdraw it (you send it with TronLink; the network fee comes out of their balance). No key is involved.
- An admin console for projects and users, a dashboard per project with stats, CSV export and manual reconciliation.
- A small REST API, a zero-dependency Node SDK, and skills that teach coding agents to integrate it.
- A landing page, these docs at `/docs`, and legal page templates at `/legal`, all served by the gateway itself.
- About 7 runtime dependencies, one SQLite file, one container.

## Quick start (60 seconds, Nile testnet)

```bash
git clone https://github.com/AQaddora/qirsh && cd qirsh
cp .env.example .env            # set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters)
docker compose up -d --build
open http://localhost:8080/admin
```

Sign in, open Admin, and create a project on the Nile testnet with simulated payments allowed. It shows the project's API key and webhook secret once. Then:

```bash
curl -s http://localhost:8080/api/v1/invoices \
  -H "Authorization: Bearer $QIRSH_API_KEY" -H "Content-Type: application/json" \
  -d '{"amount":"10","order_id":"TEST-1"}'
# open checkout_url from the response, then mark it paid without real funds:
curl -s -X POST http://localhost:8080/api/v1/invoices/<id>/simulate-payment -H "Authorization: Bearer $QIRSH_API_KEY"
```

No Docker? `npm ci && npm run dev` with Node 22 or newer. The full walk-through is in [docs/quick-start.md](docs/quick-start.md).

## How it works

```text
 Store backend                 Qirsh                         TRON
 POST /api/v1/invoices  ──▶  invoice 49.907423 USDT
 redirect the customer  ──▶  /pay/inv_… (QR, TronLink)   ──▶  customer sends 49.907423
                             watches your address        ◀──  transfer to your wallet
                             unconfirmed → confirming
                             solidified  → paid
 POST /webhooks/…       ◀──  invoice.paid (signed)
 fulfil the order            redirect to success_url
```

Your store fulfils orders on `invoice.paid` only, after checking the signature on the raw body and the amount. That is the whole integration.

## Documentation

| | |
|---|---|
| [Concepts](docs/concepts.md) | Projects, invoices, statuses, the two deposit modes, sweeps and webhooks |
| [Quick start](docs/quick-start.md) | A test store on Nile in five minutes |
| [Hosting](docs/hosting.md) | Docker, or Node with systemd, nginx and certbot; backups and upgrades |
| [Configuration](docs/configuration.md) | Every environment variable |
| [Operator guide](docs/operator-guide.md) | The admin console, users, keys, the fee wallet, forwarder mode from Nile to mainnet |
| [Integration guide](docs/integration.md) | The fastest path for a store, with Node, PHP and Python code |
| [API reference](docs/api.md) · [Webhooks](docs/webhooks.md) · [Node SDK](docs/sdk.md) | Every route, event and helper |
| [Testing](docs/testing.md) | Simulated payments, Nile transfers and the edge cases a store must handle |
| [Network fees](docs/network-fees.md) | Per-project sweep fees in forwarder mode (draft) |
| [Payer wallet](docs/wallet.md) | Overpayments as store credit: spend at the next checkout, withdraw with the fee taken from the balance |
| [FAQ](docs/faq.md) · [Troubleshooting](docs/troubleshooting.md) | Answers and fixes |

A running gateway serves the same docs at `/docs`.

## Security

- The server never holds a merchant wallet's keys. In unique-amount mode it holds no keys and cannot move funds; a compromised server can only report wrong statuses, and stores fulfil only on signed webhooks.
- Forwarder mode adds one fee-payer key. It pays TRX for sweeps and cannot send customer funds anywhere except the wallet hashed into each deposit address. Every transaction is rebuilt and compared byte for byte before it is signed.
- API keys are stored hashed and scoped to one project. Dashboard sessions use HttpOnly, SameSite=Strict cookies with a CSRF header. Pages run under a strict CSP with no inline scripts and no third-party origins.

Read [SECURITY.md](SECURITY.md) for the threat model and the operator checklist, and report vulnerabilities privately as described there.

## Legal pages for operators

If you run an instance for other people, `legal/` has templates for the terms of service, privacy policy, acceptable use policy, risk disclaimer, cookie notice and a payer notice. The gateway serves them at `/legal/*` with your details from `OPERATOR_NAME`, `OPERATOR_CONTACT`, `OPERATOR_JURISDICTION` and `LEGAL_EFFECTIVE_DATE`. They are templates, not legal advice: have a lawyer review them for your jurisdiction. See [legal/README.md](legal/README.md).

## Use it with a coding agent

This repo is a Claude Code plugin marketplace with three skills: [`qirsh-integrate`](skills/qirsh-integrate/SKILL.md), [`qirsh-deploy`](skills/qirsh-deploy/SKILL.md) and [`qirsh-test-payments`](skills/qirsh-test-payments/SKILL.md).

```text
/plugin install qirsh --marketplace AQaddora/qirsh
```

Other agents can start from [AGENTS.md](AGENTS.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: `npm test` and `npm run typecheck` must pass, money stays in integer base units, and the frontend has no build step and no inline scripts. Help is especially welcome on [more chains](CONTRIBUTING.md#more-chains-bnb-chain-and-solana): BNB Chain and Solana, using the same deposit-address-per-invoice model. This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Credit

Every checkout page ends with "Powered by Qirsh". If you run your own instance, please keep that line, or credit Qirsh somewhere your customers can see it. The MIT license does not require it, but it is how other people find the project. A hosted service built on Qirsh may show its own name next to it, for example "AQ Pay · Powered by Qirsh".

## License

[MIT](LICENSE). Qirsh is a personal open-source project. Tether, USDT, TRON, TronLink and TronGrid are trademarks of their owners, and this project is not affiliated with them; see [NOTICE](NOTICE).
