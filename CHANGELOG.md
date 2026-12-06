# Changelog

All notable changes to TronGate. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) once 1.0 is tagged.

## Unreleased

### Added

- Landing page at `/` (`LANDING_PAGE`, default `true`; `false` keeps the redirect to `/admin`), with Open Graph tags and an OG image.
- Documentation site at `/docs`, built from `docs/*.md` by `npm run docs:build` into committed HTML in `public/docs/`. `npm run docs:check` and a test keep it in sync and catch broken links.
- Full docs set: concepts, quick start, hosting, configuration, operator guide, integration guide, API reference, webhooks, SDK, testing, network fees (draft), FAQ and troubleshooting.
- Legal page templates in `legal/` (terms, privacy, acceptable use, risk disclaimer, cookies, payer notice), served at `/legal/*` and filled from `OPERATOR_NAME`, `OPERATOR_CONTACT`, `OPERATOR_JURISDICTION` and `LEGAL_EFFECTIVE_DATE` (`LEGAL_PAGES`, default `true`). The checkout footer and the sign-in page link to the terms and privacy policy.
- `/robots.txt`, `NOTICE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull request templates.

### Changed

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
