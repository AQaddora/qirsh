# Agent guide

## If you are integrating TronGate into a store
Read `skills/trongate-integrate/SKILL.md` and the reference for your stack in `skills/trongate-integrate/references/`. To self-host, read `skills/trongate-deploy/SKILL.md`. To test, read `skills/trongate-test-payments/SKILL.md`.

Non-negotiables: amounts come from the server-side order, webhooks are verified on the raw body, fulfilment happens only on `invoice.paid` and is idempotent, and secrets stay out of client code.

## If you are working on this repo
- `npm test` and `npm run typecheck` must pass. Add a test in `test/flow.test.ts` for any behaviour change in invoices, the watcher or webhooks. Use `FakeChain` from `test/helpers.ts` and never hit TronGrid in tests.
- Money is integer base units (`src/money.ts`). Never introduce floats.
- The frontend is plain HTML/CSS/JS in `public/` with server templates in `src/views/`. There is no build step, no inline `<script>` (CSP), and every interpolated value goes through `esc()`.
- Keep runtime dependencies minimal. Each new one needs a reason.
- The server must never hold private keys.
