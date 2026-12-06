# Contributing to Qirsh

Thanks for helping. Qirsh moves real money for real stores, so changes are reviewed with that in mind: small, tested and easy to read beats clever.

## Before you start

- For a bug, open an issue with steps to reproduce. For a security problem, do not open an issue: follow [SECURITY.md](SECURITY.md).
- For a feature, open an issue first and describe the problem it solves. Some ideas (custody of merchant keys, a second signing path, tracking scripts) will not be accepted because they break the security model.

## Suggested contributions

These are welcome. Open an issue first so we can agree on the design before you write much code.

### More chains: BNB Chain and Solana

Qirsh accepts USDT on TRON today. The next step is the same deposit-address-per-invoice model on other chains, so a store can take USDT on BNB Chain or Solana with the same API and webhooks.

- **BNB Chain (USDT BEP-20).** This is the closest port. BNB Chain runs the EVM and has CREATE2, so the forwarder contracts in `contracts/` carry over with small changes. Watch out for two things. USDT on BNB Chain has 18 decimals, not 6, so amounts must stay in integer base units per token. And fees are paid in BNB, so the fee payer holds BNB.
- **Solana (USDT SPL).** This needs a different design. Solana has no CREATE2. A program can own a program-derived address (PDA) per invoice, with an associated token account under it, and only that program can move the funds to the project wallet. Rent and token-account creation costs must be counted in the fee estimate.
- **The work in this repository.** The chain code lives in `src/tron/`. A second chain needs a chain port: watching transfers, deriving deposit addresses, building and verifying sweeps, and one fee payer per chain. Invoices would gain a `chain` field next to `network`. Every rule in [AGENTS.md](AGENTS.md) still holds. The server never holds a merchant key, the signer signs only verified transactions, and fees are capped per address in the contract.
- **Tests.** Each chain needs a fake like `FakeChain` and contract tests like `test/contracts.test.ts`. A change that sends real transactions needs a testnet run (BNB Chain testnet, Solana devnet) written up in the pull request.

### Smaller ideas

- Store plugins: WooCommerce, Shopify (through a custom app) and Laravel packages built on the [SDK](docs/sdk.md).
- Translations of the checkout page. Arabic and English exist in `src/views/i18n.ts`.
- Example integrations in `examples/` for frameworks we do not cover yet.

## Set up

```bash
git clone https://github.com/AQaddora/qirsh && cd qirsh
npm ci
npm test            # unit tests and full payment flows against a fake chain
npm run typecheck
npm run dev         # http://localhost:8080, reads .env
```

Node 22 or newer. Tests never touch the network.

## Rules for code

- `npm test` and `npm run typecheck` must pass.
- Add a test for any behaviour change in invoices, the watcher or webhooks (`test/flow.test.ts`), and in forwarder mode (`test/forwarders.test.ts`). Use `FakeChain` from `test/helpers.ts`. Never call TronGrid from a test.
- Money is integer base units (`src/money.ts`). Never introduce floats for amounts.
- The server never holds a merchant wallet's keys. The only key it may hold is the optional fee-payer key, and the signer signs only transactions that passed `src/tron/tx.ts` verification. Do not add another signing path.
- The frontend is plain HTML, CSS and JS in `public/` with server templates in `src/views/`. There is no build step and no inline `<script>` (the CSP forbids it). Every interpolated value goes through `esc()`.
- Keep runtime dependencies minimal. A new one needs a reason in the pull request.
- Contracts live in `contracts/`. After editing them run `npm run contracts:build` and commit `contracts/artifacts/forwarders.json`.

## Rules for docs

- Docs are Markdown in `docs/`, legal templates in `legal/`. After editing either, run `npm run docs:build` and commit the regenerated HTML in `public/docs/` and `public/legal/`. CI runs `npm run docs:check` and fails if they differ.
- The build also fails on broken links between docs pages and on missing heading anchors.
- A new environment variable must be documented in `docs/configuration.md` (a test checks this).
- Write plainly: short sentences, concrete numbers and commands, no hype words, no em dashes.

## Pull requests

- One topic per pull request. Describe what changed and why, and how you tested it.
- Update `CHANGELOG.md` under "Unreleased".
- By contributing you agree that your work is released under the [MIT license](LICENSE).

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
