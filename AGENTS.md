# Agent guide

## If you are integrating TronGate into a store
Read `skills/trongate-integrate/SKILL.md` and the reference for your stack in `skills/trongate-integrate/references/`. To self-host, read `skills/trongate-deploy/SKILL.md`. To test, read `skills/trongate-test-payments/SKILL.md`.

Non-negotiables: amounts come from the server-side order, webhooks are verified on the raw body, fulfilment happens only on `invoice.paid` and is idempotent, and secrets stay out of client code. In forwarder mode (a deposit address per invoice) the same rules apply: `invoice.swept` is for accounting and never triggers fulfilment. A project may carry a sweep fee: `network_fee` and `amount_net` on the invoice say what it is and who pays it; when the customer pays it, `amount_due` already includes it, so always show the gateway's `amount_due` and never compute it yourself.

Forwarder mode is optional. Enabling it puts one key on the server, the fee-payer key, which pays TRX for sweeps and cannot move customer funds anywhere but the project's own wallet. The merchant wallet's keys are never on the server, and you never ask a user for them. Try it on Nile first (`skills/trongate-deploy/SKILL.md`, section 7, and `SECURITY.md`).

## If you are working on this repo
- `npm test` and `npm run typecheck` must pass. Add a test in `test/flow.test.ts` for any behaviour change in invoices, the watcher or webhooks. Use `FakeChain` from `test/helpers.ts` and never hit TronGrid in tests.
- Money is integer base units (`src/money.ts`). Never introduce floats.
- The frontend is plain HTML/CSS/JS in `public/` with server templates in `src/views/`. There is no build step, no inline `<script>` (CSP), and every interpolated value goes through `esc()`.
- Keep runtime dependencies minimal. Each new one needs a reason.
- The server never holds a merchant wallet's keys. The only key it may hold is the optional fee-payer key (`FEE_PAYER_PRIVATE_KEY`). It pays TRX for sweeps and cannot move customer funds anywhere except to a project's own wallet. The signer signs only transactions that passed `src/tron/tx.ts` verification; never add another signing path.
- Sweep fees: the fee, its token and the collector are hashed into each deposit address with the destination (contracts v2, `docs/design/forwarders.md` section 11). The fee is a total cap per address, taken once and only from a balance larger than it. Sweeps are built only from the invoice's snapshot (`fee_amount`, `fee_collector`, `forwarder_*`), never from current settings. `FEE_COLLECTOR_ADDRESS` is an address, never a key, and must not be a project wallet or the fee payer. Without it, fees are off.
- The TRX price for the fee recommendation is entered by the operator (`TRX_USDT_RATE` or the dashboard). No price oracle, and the conversion is integer arithmetic (`parseRate`, `sunToTokenUnits` in `src/money.ts`).
- Contracts live in `contracts/`. After editing them run `npm run contracts:build` and commit `contracts/artifacts/forwarders.json`. A change to the contract interface or salt scheme is a new version: bump `VERSION` in the factory, `CONTRACTS_VERSION` in `scripts/compile-contracts.mjs` and `FORWARDER_VERSION` in `src/tron/create2.ts`, and keep older invoices unsweepable rather than guessing (`invoices.forwarder_version`).
- Forwarder-mode behaviour is tested in `test/forwarders.test.ts` with `FakeChain`; contracts in `test/contracts.test.ts`.
