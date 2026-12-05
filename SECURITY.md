# Security policy

Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories). Don't open a public issue. We aim to acknowledge reports within 72 hours.

## Scope

In scope:

- anything that could mark an invoice paid without the matching on-chain payment;
- forging or replaying webhooks;
- leaking the API key, the webhook secret or the fee-payer key;
- XSS on the checkout or dashboard, or bypassing auth;
- anything that lets the fee-payer key, the server or a third party move funds from a deposit address to anywhere but the project wallet;
- anything that makes the gateway derive a deposit address that cannot be flushed (funds would be stuck);
- anything that makes the server sign a transaction other than the factory call it asked TronGrid to build.

## What the server holds

TronGate never holds a merchant wallet's keys.

- **Unique-amount mode** (the default): the server holds no keys at all. It watches your wallet through TronGrid and cannot move funds.
- **Forwarder mode** (optional, per project): the server holds one key, `FEE_PAYER_PRIVATE_KEY` (or `FEE_PAYER_PRIVATE_KEY_FILE`). It controls a fee wallet that pays TRX for energy and bandwidth when deposit addresses are swept.

### What the fee-payer key can and cannot do

The fee wallet is an ordinary TRON account. It is not an owner or admin of any contract: the factory has no owner and no privileged functions, and the forwarder clones obey only the factory.

With the key, someone **can**:

- spend the TRX in the fee wallet (and anything else you were careless enough to keep there);
- call `flush` / `flushTRX` / `deploy` on the factory, which anyone can already do. Every one of these pays only the wallet that is hashed into the deposit address.

With the key, someone **cannot**:

- send USDT (or any other token or TRX) from a deposit address to any address other than the project wallet it was created for. The destination is part of the CREATE2 salt; a different destination is a different deposit address;
- change a project's wallet on-chain, upgrade or destroy the contracts (there is no owner, no proxy admin, no `SELFDESTRUCT`), or touch the merchant wallet.

The server signs only transactions that passed local verification (`src/tron/tx.ts`): it rebuilds each factory call from what it asked for and compares it byte for byte with what TronGrid returned, and the signer refuses anything else. The key is never logged, never returned by any route, and is not included when the config is serialised.

## Threat model (forwarder mode)

Assets: customer payments waiting at deposit addresses, the merchant wallet, and the fee wallet's TRX.

| Threat | Outcome | Why |
|---|---|---|
| Fee-payer key stolen | The thief spends the fee wallet's TRX. No customer funds are lost or redirected. | The key has no role in any contract; `flush` pays only the bound wallet. Rotate by setting a new key; nothing changes on-chain. |
| Server or database fully compromised | For new invoices, the same as unique-amount mode: the attacker can show customers any address or report wrong statuses. Funds already at deposit addresses still only move to their wallet. | The destination is in the address. Stores fulfil only on signed webhooks and can check `tx_id` and `pay_address`. |
| TronGrid lies while building a transaction | Nothing is signed. | Byte-for-byte rebuild before signing; the fee limit is capped by `SWEEP_FEE_LIMIT_TRX`. |
| TronGrid lies about transfers or balances | Wrong statuses, as in unique-amount mode. No funds move wrongly. | Same trust in the read path as before. Only solidified transfers settle invoices. |
| Wrong factory address configured | Would strand funds. | Addresses are derived only from a factory that passed on-chain verification (code comparison, every immutable reference, live address probes, and dry runs of `deploy` and `flushTRX`). |
| Malicious testnet node, same fee key as mainnet | It can get transactions signed that are valid on mainnet (TRON transactions have no chain id, only a reference block) and burn the fee wallet's mainnet TRX. No customer funds move. | Use a separate fee key per network. The server logs a warning when one key is set up for mainnet and a testnet. |
| Spam deposits meant to drain the fee wallet | Bounded. | Stray balances are swept automatically only from `SWEEP_STRAY_MIN_AMOUNT`; a dry run that moves nothing is never sent; per-transaction fee cap; per-project daily budget. |
| Someone else flushes an address first | Nothing bad. They pay the fee and the funds reach your wallet. | Flushing is permissionless and destination-bound. The gateway notices and marks the invoice swept. |
| Fee wallet empty | Sweeps wait. Payments are still detected and the funds are safe. | Dashboard banner, `/health` `sweeper` object, logs. |
| Database lost | Recoverable. | Salts are derived from invoice ids. `npm run admin -- recover-forwarder` (no database needed) or a manual flush on Tronscan, see `contracts/README.md`. |
| Project wallet is an exchange address | Possible loss outside the gateway's control. | Some exchanges do not credit deposits sent by a contract. Use a wallet you control. |
| Wrong asset sent to a deposit address | TRX and TRC-20 tokens are recoverable (admin *Recover…* or `sweep --trx` / `--token`). TRC-10 tokens are not. | |

## Operator checklist

All modes:

- Serve over HTTPS. Keep the port bound to localhost behind your reverse proxy.
- Keep `API_SECRET_KEY` and `WEBHOOK_SECRET` at 32+ random bytes.
- Keep `ALLOW_SIMULATION=false` in production.
- Set `TRUST_PROXY=true` only behind a proxy you control.
- Back up the database.

Forwarder mode, in addition:

- **Use a dedicated fee key.** Create it with `npm run admin -- fee-wallet new`. Never reuse a merchant wallet's key or any key that controls something else of value. The gateway refuses a project whose wallet is the fee payer.
- **Keep the fee wallet balance low.** Hold a few days of sweep fees (for example 100 to 300 TRX) and top up as needed. Keep nothing else in it: no USDT, no other tokens, no staked TRX you can't afford to lose. The dashboard warns if it holds the payment token.
- **Prefer `FEE_PAYER_PRIVATE_KEY_FILE`** over the plain variable, with the file readable only by the gateway's user (or a Docker/Kubernetes secret). Keep it out of shell history, `.env` files in git, and backups you share.
- **Use a separate fee key for testnets.** The key you try Nile with must never be your funded mainnet key, and one server should not have factories for mainnet and a testnet with the same key (it logs a warning). TRON transactions carry no chain id, so a malicious testnet node could otherwise obtain signatures that are valid on mainnet.
- **Verify the factory.** Run `npm run admin -- verify-factory --network <n> <address>` for any factory you did not deploy yourself, and on mainnet also look at it once on Tronscan. Verification compares the on-chain code with `contracts/artifacts/forwarders.json`, checks every code reference of every immutable, checks that `create2Prefix()` is `0x41`, compares on-chain and local address derivation, and dry-runs `deploy()` and `flushTRX()` on a probe address. You can check that the artifact matches the Solidity sources with `node scripts/compile-contracts.mjs --check`.
- **Roll out on Nile first.** Deploy a factory on Nile, enable forwarder mode on a test project and go through the forwarder checks in `skills/trongate-test-payments/SKILL.md` (including the dust-before-deploy test) before using it on mainnet. Start mainnet with one project and small invoices.
- **Watch the fee wallet.** The dashboard's *Fee wallet* tab, `npm run admin -- fee-wallet`, and the `sweeper` object in `/health` show its balance, level and sweep failures. Alert when the level is `low` or `empty`.
- **Back up the database, and keep invoice ids.** If the database is ever lost, `recover-forwarder` can find and flush any deposit address from its invoice id, the factory and the wallet. Invoice ids are in your store's orders, webhook logs and checkout URLs.
- **Rotate a leaked key** by creating a new fee wallet, setting the new key and restarting, then moving any TRX left in the old wallet. No on-chain change is needed.
