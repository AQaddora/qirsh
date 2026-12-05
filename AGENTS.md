# Agent guide

## If you are integrating TronGate into a store
Read `skills/trongate-integrate/SKILL.md` and the reference for your stack in `skills/trongate-integrate/references/`. To self-host, read `skills/trongate-deploy/SKILL.md`. To test, read `skills/trongate-test-payments/SKILL.md`.

Non-negotiables: amounts come from the server-side order, webhooks are verified on the raw body, fulfilment happens only on `invoice.paid` and is idempotent, and secrets stay out of client code. In forwarder mode (a deposit address per invoice) the same rules apply: `invoice.swept` is for accounting and never triggers fulfilment.

Forwarder mode is optional. Enabling it puts one key on the server, the fee-payer key, which pays TRX for sweeps and cannot move customer funds anywhere but the project's own wallet. The merchant wallet's keys are never on the server, and you never ask a user for them. Try it on Nile first (`skills/trongate-deploy/SKILL.md`, section 7, and `SECURITY.md`).

## If you are working on this repo
- `npm test` and `npm run typecheck` must pass. Add a test in `test/flow.test.ts` for any behaviour change in invoices, the watcher or webhooks. Use `FakeChain` from `test/helpers.ts` and never hit TronGrid in tests.
- Money is integer base units (`src/money.ts`). Never introduce floats.
- The frontend is plain HTML/CSS/JS in `public/` with server templates in `src/views/`. There is no build step, no inline `<script>` (CSP), and every interpolated value goes through `esc()`.
- Keep runtime dependencies minimal. Each new one needs a reason.
- Never send a wallet's recovery phrase or private key to the server: not in a request, log, error or test fixture. The dashboard creates wallets in the browser (`scripts/wallet-kit.ts`, bundled into `public/vendor/wallet-kit.js`) and sends only the address. After editing the kit, run `npm run wallet-kit:build` and commit the bundle; `test/wallet-kit.test.ts` fails on a stale one.
- Dangerous dashboard actions (wallet, network, deposit mode, disabling a project, rotating the webhook secret, revoking the last API key, a user's role, disabling a user, password resets) call `requireReauth` and write an audit row (`src/routes/security.ts`, `src/audit.ts`). Add new dangerous actions to that list, and never put secrets in `audit_log`.
- The server never holds a merchant wallet's keys. The only key it may hold is the optional fee-payer key (`FEE_PAYER_PRIVATE_KEY`). It pays TRX for sweeps and cannot move customer funds anywhere except to a project's own wallet. The signer signs only transactions that passed `src/tron/tx.ts` verification; never add another signing path.
- Contracts live in `contracts/`. After editing them run `npm run contracts:build` and commit `contracts/artifacts/forwarders.json`.
- Docs live in `docs/*.md` and the legal templates in `legal/*.md`. After editing either, run `npm run docs:build` and commit the regenerated `public/docs/` and `public/legal/`; a test fails if they drift. Every variable in `src/config.ts` must appear in `docs/configuration.md`. Write prose in plain English: short sentences, no hype words, no em dashes.
- Forwarder-mode behaviour is tested in `test/forwarders.test.ts` with `FakeChain`; contracts in `test/contracts.test.ts`.
