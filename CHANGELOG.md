# Changelog

All notable changes to Qirsh (formerly TronGate). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) once 1.0 is tagged.

## Unreleased

### Added

- Forwarder mode: **customer addresses** (opt-in per project). An invoice created with the new optional `customer_ref` gets that customer's reusable deposit address. Its first sweep deploys the contract and later sweeps only flush it. Customer addresses carry no network fee. At most one invoice is open at an address; a second one gets its own per-invoice address. Money that arrives with no open invoice is an unmatched receipt, held until an operator attaches it, sweeps it or a payout takes it. After a wallet change, old customer addresses still sweep only to the old wallet and are marked on the new *Payouts* tab.
- Forwarder mode: **deferred sweeping and payouts** (`sweep_policy: deferred`, opt-in per project). Invoices are marked paid at the same confirmations, but funds stay at their addresses until a payout. The *Payouts* tab shows what is held per address and a **Pay out** button (password re-entry and an activity row). A payout sweeps every held address, one transaction each, and reports the TRX each one cost from the receipts, with the token value at the operator's TRX price for display. Optional automatic payouts at a held total or address count.
- Admin → *Fee wallet*: staked and delegated energy and bandwidth, energy available now, the average energy per sweep, the TRX a sweep burns with and without staked energy, and separate averages for first sweeps (deploy and flush) and flush-only sweeps.
- API, additive only: `customer_ref` on invoice create and on the invoice, `forwarder.address_scope`, `customer_address` on transfers, `deployed` and `payout_id` on sweep transactions, and the dashboard routes `GET /held`, `POST /payouts`, `GET /payouts/:id` and `POST /deposit-addresses/:id/sweep`.
- CLI: `recover-forwarder --project <id> --customer <ref>` derives and flushes a customer address without the database.
- Docs: measured Nile costs for a first customer sweep, a flush-only sweep and a payout, and a note on energy rental.

### Changed

- Database migration 8: `deposit_addresses` and `payouts` tables, new project and invoice columns, and `sweep_txs` rows that belong to an invoice or a customer address. Projects that do not turn the new settings on behave as before.

## 0.1.0 - 2026-12-06

First public release. Tested on the Nile testnet from a phone: exact, partial, over- and fee-paid payments in forwarder mode, and unique amounts.

### Added

- Contributing guide: suggested contributions, starting with BNB Chain and Solana support.
- Landing page at `/` (`LANDING_PAGE`, default `true`; `false` keeps the redirect to `/admin`), with Open Graph tags and an OG image.
- Documentation site at `/docs`, built from `docs/*.md` by `npm run docs:build` into committed HTML in `public/docs/`. `npm run docs:check` and a test keep it in sync and catch broken links.
- Full docs set: concepts, quick start, hosting, configuration, operator guide, integration guide, API reference, webhooks, SDK, testing, network fees (draft), FAQ and troubleshooting.
- Legal page templates in `legal/` (terms, privacy, acceptable use, risk disclaimer, cookies, payer notice), served at `/legal/*` and filled from `OPERATOR_NAME`, `OPERATOR_CONTACT`, `OPERATOR_JURISDICTION` and `LEGAL_EFFECTIVE_DATE` (`LEGAL_PAGES`, default `true`). The checkout footer and the sign-in page link to the terms and privacy policy.
- `/robots.txt`, `NOTICE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull request templates.

### Changed

- **Renamed TronGate to Qirsh.** "TronGate" is the name of an established PHP framework. Breaking for anyone on a pre-release build:
  - webhook headers are now `Qirsh-Signature` and `Qirsh-Event-Id`, and the dashboard CSRF header is `X-Qirsh-CSRF`;
  - the SDK is `qirsh-sdk` (`Qirsh`, `QirshError`), and the integration env names are `QIRSH_URL`, `QIRSH_API_KEY` and `QIRSH_WEBHOOK_SECRET`;
  - the default `DATABASE_PATH` is `./data/qirsh.db` and the compose volume is `qirsh-data`. If you ran an earlier build on the defaults, set `DATABASE_PATH` to your old file, or rename it, before you start the new version;
  - on-chain names are unchanged: the contracts keep their names, and the deposit-address salt still starts with `TronGate forwarder salt v1:`, so every existing deposit address stays the same.
- Palestinian look: a coin logo with a tatreez star, tatreez stitching and olive accents, and a palette taken from the flag. `BRAND_COLOR` now defaults to `#007a3d`.
- Every checkout page, including "invoice not found", ends with "Powered by Qirsh". There is no setting to hide it.
- New dashboard projects start in forwarder mode (a deposit address per invoice, exact amounts) when the server has a fee wallet and a verified factory for their network, and in unique-amount mode otherwise. `deposit_mode: "amount"` on `POST /admin/projects` opts out.

- README rewritten as a short front page that links into the docs.
- CI also checks the contract artifact and the docs HTML.

## 2026-12-05: forwarder mode

- A deposit address per invoice (optional, per project): customers pay round amounts to a CREATE2 address whose only possible destination is the project wallet. After payment the gateway's fee wallet deploys a tiny forwarder there and sweeps the USDT. New `invoice.swept` webhook.
- Contracts in `contracts/` with a committed build; transaction rebuild-and-compare before signing; fee limits, a per-project daily budget and fee wallet monitoring.
- Partial, late and over payments in forwarder mode; manual Accept, Sweep now and recovery of other assets.
- CLI: `fee-wallet`, `deploy-factory`, `verify-factory`, `sweep`, `forwarders`, `recover-forwarder`.
- Unique-amount mode stays the default and is unchanged.

## 2026-12-05: multi-project gateway

- Projects (one per store), each with its own wallet, network, API keys, webhook endpoint and branding.
- Admins and project users with email and password sign-in, scrypt hashes, HttpOnly SameSite=Strict sessions and a CSRF header. Admin console for projects and users; `create-admin` and `reset-password` CLI.
- Single-store env configuration keeps working as an env-managed Default project.
- SSRF guard for webhook URLs set from the dashboard; a signed `ping` test event.

## 2026-12-04: payment-loss fixes from a security review

- The watcher reads confirmed transfers from a persisted chain cursor, so bursts and downtime no longer lose in-time payments.
- Re-issued orders keep their order id on the old invoice; duplicate payments are listed as unmatched.
- Manual assignment needs `force` for underpaid or out-of-window transfers. The SDK gained `coversOrderTotal()`.
- `docker-compose.yml` publishes the port on 127.0.0.1 only.

## 2026-12-04: reconciliation and Arabic checkout

- Assign an unmatched transfer to an invoice (`POST /api/v1/transfers/:id/assign`); invoices record `amount_paid` and `settled_manually`.
- `/health` returns 503 when chain polling keeps failing.
- Checkout in English and Arabic (right to left); CSV export with a formula-injection guard.

## 2026-12-04: first version

- Invoice API (idempotent on `order_id`), unique-amount matching, a watcher that marks invoices paid only when solidified.
- Signed webhooks with an outbox and retries, hosted checkout, dashboard, Node SDK, demo store, Docker and CI.
- Agent skills for integrating, deploying and testing.
