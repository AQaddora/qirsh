## What and why

<!-- What does this change, and what problem does it solve? Link the issue. -->

## How I tested it

<!-- Tests added or changed, and any manual checks (Nile transactions, screenshots). -->

## Checklist

- [ ] `npm test` and `npm run typecheck` pass
- [ ] Behaviour changes in invoices, the watcher, webhooks or forwarder mode have a test (with `FakeChain`, no network)
- [ ] Amounts stay in integer base units
- [ ] No inline scripts; every interpolated value in a view goes through `esc()`
- [ ] No new runtime dependency, or the reason is explained above
- [ ] The server still holds no merchant wallet keys, and nothing new is signed
- [ ] Docs updated, `npm run docs:build` run and the HTML committed
- [ ] `CHANGELOG.md` updated under "Unreleased"
