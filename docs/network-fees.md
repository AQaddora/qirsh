# Network fees (forwarder mode)

In forwarder mode the gateway's fee wallet pays TRX to sweep each deposit address to the project wallet. Measured on Nile in December 2026, a sweep cost between 2.92 and 13.58 TRX, depending on whether it deployed the address and paid a fee ([What a sweep costs](#what-a-sweep-costs)). Energy prices change, so check the averages in Admin → *Fee wallet* (see also [the cost section of the design document](design/forwarders.md#1111-cost)). On a hosted instance that cost lands on the operator. The network fee lets the operator recover it in USDT, per invoice, from the payment itself.

Unique-amount mode never charges this fee. There is nothing to sweep.

Fees are off until the operator sets a fee collector address. With no collector, every invoice has `network_fee: null` and every sweep sends everything to the project wallet, exactly as before.

## How it works in one paragraph

When a forwarder invoice is created, the gateway takes the project's fee, who pays it, and the operator's collector address, and hashes them into the deposit address together with the project wallet. The deposit address is a small contract. When it is swept, it sends the fee to the collector, once, and everything else to the project wallet. Nobody can change those terms afterwards, not even the operator: naming another collector or a higher fee simply points at a different, empty address. The full argument is in [section 11 of the design document](design/forwarders.md#11-contracts-v2-each-project-pays-its-own-sweep-gas-in-usdt).

## Settings

### Per gateway (environment)

| Variable | Default | Meaning |
|---|---|---|
| `FEE_COLLECTOR_ADDRESS` | | The operator's wallet that receives the fees, on every network. Unset means no fees are charged |
| `FEE_COLLECTOR_ADDRESS_MAINNET`, `FEE_COLLECTOR_ADDRESS_NILE`, `FEE_COLLECTOR_ADDRESS_SHASTA` | | Per-network collector. Overrides `FEE_COLLECTOR_ADDRESS` for that network |
| `SWEEP_FEE_DEFAULT` | `0` | Fee per invoice, in USDT, for projects that have not set their own. `0` charges nothing |
| `TRX_USDT_RATE` | | What one TRX costs in USDT, for example `0.28`. Only used to recommend a fee and to compare fees collected with TRX spent. An admin can override it in the dashboard |

The collector must be a wallet whose key is **not** on the server: a hardware or cold wallet is fine. The server refuses to start when a collector is the fee wallet (on any network), the token contract, the forwarder factory, or `MERCHANT_ADDRESS`. A project whose wallet is the collector is refused with `409 wallet_is_fee_collector`. Do not use an exchange deposit address: fees arrive from a contract, and some exchanges do not credit those.

### Per project (admins only)

| Setting | Values | Meaning |
|---|---|---|
| `sweep_fee` | USDT amount as a string, for example `"1.5"`. `null` | The fee per invoice. `null` follows `SWEEP_FEE_DEFAULT`. `"0"` turns the fee off for this project. At most as many decimals as the token (6 for USDT) |
| `sweep_fee_payer` | `merchant` (default) or `customer` | `merchant`: the customer pays the round amount and the fee comes out of what the wallet receives. `customer`: the fee is added to `amount_due` and shown on the checkout |

In the dashboard: Project → *Settings* → *How customers pay* → *Network fee*. Enter the fee (leave it empty to follow the default), choose who pays, and press **Save fee**. Members see the fee and who pays it on the same card, read-only.

Through the [dashboard API](api.md#the-dashboard-api) (an admin's session cookie and the header `X-Qirsh-CSRF: 1`):

```http
PATCH /dashboard/api/projects/prj_4mJ0c8vQx1Zr2bTn/settings
Content-Type: application/json

{ "sweep_fee": "1.5", "sweep_fee_payer": "customer" }
```

`PATCH /dashboard/api/admin/projects/:pid` takes the same fields. The answer is the project:

```json
{
  "id": "prj_4mJ0c8vQx1Zr2bTn",
  "object": "project",
  "deposit_mode": "forwarder",
  "sweep_fee": "1.5",
  "sweep_fee_is_default": false,
  "sweep_fee_payer": "customer",
  "fee_collector": "TCo11ector..."
}
```

`sweep_fee` is the fee in force (the project's own, or the default when `sweep_fee_is_default` is `true`). It is charged only while `fee_collector` is set. Send `"sweep_fee": null` to follow `SWEEP_FEE_DEFAULT` again. A member who sends these fields gets `400 invalid_request`.

Every change is written to the activity log as `project.sweep_fee_changed` or `project.sweep_fee_payer_changed`, with the old and new values (Admin → *Activity*). The stored fee is in base units, so the log shows `1500000` for 1.5 USDT.

### The single-store project

The project from `.env` takes its fee from `SWEEP_FEE_DEFAULT`. An admin can still give it its own `sweep_fee` and `sweep_fee_payer` in the dashboard: these two settings are not managed by the environment.

## Fees apply to new invoices only

Each invoice keeps a snapshot of the fee, the payer and the collector it was created with, and its deposit address is derived from them. So changing `sweep_fee`, `sweep_fee_payer`, `SWEEP_FEE_DEFAULT` or the collector affects new invoices only. Open invoices, and any later payment to an old address, keep the old terms.

For any deposit address:

- the total sent to the collector over the life of the address is either 0 or exactly the bound fee, however often the address is swept and whoever sweeps it;
- the fee can only go to the bound collector;
- every other unit of USDT, every other token and all TRX go only to the project wallet.

## Invoice fields

Every invoice (API, webhooks, the Node SDK) carries these fields. In unique-amount mode and when no fee applies, `network_fee` is `null`, `amount_net` equals `amount_paid` (or `amount_due` before payment), and `fee_units` is `"0"`.

```json
{
  "amount": "49.9",
  "amount_due": "51.4",
  "amount_paid": "51.4",
  "network_fee": { "amount": "1.5", "payer": "customer", "collector": "TCo11ector..." },
  "amount_net": "49.9",
  "sweep": {
    "status": "swept",
    "tx_id": "a41c...",
    "tx_url": "https://tronscan.org/#/transaction/a41c...",
    "amount_swept": "49.9",
    "fee_paid": "1.5",
    "swept_at": "2026-12-04T07:06:30.000Z",
    "attempts": 0,
    "error": null
  },
  "forwarder": {
    "factory": "TQx8...",
    "destination": "TJ4kA5wRUM9f3xLtBTrPdT5ri7Q2kbUhAF",
    "salt": "0x5f1e...",
    "version": 2,
    "collector": "TCo11ector...",
    "fee_token": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    "fee_units": "1500000"
  }
}
```

| Field | Meaning |
|---|---|
| `network_fee` | `{ amount, payer, collector }` for the fee bound into this invoice's address, or `null` |
| `amount_net` | What the project wallet receives for this invoice: `amount_paid` (or `amount_due` before payment) minus the fee, never below 0 |
| `sweep.amount_swept` | What has reached the project wallet so far |
| `sweep.fee_paid` | What has reached the collector so far: `"0"` or the full fee |
| `forwarder.version` | Contract generation: `2` for current invoices, `1` for invoices created before sweep fees existed |
| `forwarder.collector`, `forwarder.fee_token`, `forwarder.fee_units` | The fee terms in the form the factory takes them, for a manual flush. `null`, `null` and `"0"` for an address without a fee |

The invoice CSV export adds the columns `network_fee`, `network_fee_payer` and `amount_net`. `GET /api/v1/invoices/:id/sweeps` adds `fee_taken` per sweep transaction: the part of `amount_moved` (base units) that went to the collector.

## Worked examples

An order of 49.90 USDT with a `sweep_fee` of 1.5 USDT.

| | `sweep_fee_payer: merchant` | `sweep_fee_payer: customer` |
|---|---|---|
| `amount` | `49.9` | `49.9` |
| `amount_due` (customer sends) | `49.9` | `51.4` |
| Checkout shows | 49.9 USDT | 51.4 USDT and a line "Network fee 1.5 USDT (included)" |
| `network_fee.amount` | `1.5` | `1.5` |
| Collector receives (`sweep.fee_paid`) | `1.5` | `1.5` |
| `amount_net`, project wallet receives (`sweep.amount_swept`) | `48.4` | `49.9` |

The fee is charged once per invoice, not per payment. A customer who pays 20 and then 29.9 to a merchant-pays invoice still pays one fee of 1.5. An overpayment of 60 on the same invoice gives `amount_paid: "60"` and `amount_net: "58.5"`.

With `merchant`, the customer sees nothing about the fee and the public checkout JSON (`/pay/:id/status`) carries no collector address. With `customer`, the checkout JSON carries `network_fee: { "amount": "1.5" }` and the page shows the fee line in English and Arabic.

## Customer addresses carry no fee

With [customer addresses](concepts.md#customer-addresses-and-payouts) on, an invoice created with `customer_ref` uses the customer's reusable address. That address has no fee bound into it: `network_fee` is `null` and `forwarder.fee_units` is `"0"`, whatever the project's `sweep_fee`. A v2 fee is charged at most once over the life of an address, so a reused address could only ever pay it once. Invoices without `customer_ref`, and the per-invoice address a second open invoice falls back to, keep the project's fee as before.

Payout costs are shown in USDT at the operator's TRX price for information only. Nothing is deducted from the merchant's funds: the only fee a contract can take is the one bound into the address when it was created.

## What a sweep costs

Measured on Nile in December 2026, from the receipts. The energy price was 100 sun, and the fee wallet had no staked energy, so every unit of energy was burned as TRX. Each sweep also paid 0.475 TRX for bandwidth once the free daily bandwidth was used up. The destination wallet already held USDT.

| Sweep | Energy | TRX | Transactions (Nile) |
|---|---|---|---|
| Per-invoice address with a 1.5 USDT fee, the first sweep on the instance | 135,800 | 13.58 | `bc64c001082551c20c4d2ac751691398f5aa217644b5baadac006b30f3e97875` (free bandwidth) |
| Per-invoice address with a 1.5 USDT fee (deploy, fee, flush) | 105,800 | 11.055 | `ffb940a8399532930182f9ffd5129da47ca3b256615be8a140797152a13f685f`, `86b0f3fe11a56a7adfec158cf1e80fc97c1306674cc076b7938b04f8bb5e48bc`, `1343e5ff593cfa8270ba970a3281f92e04dd8bc3a42d6e732828ce1fe75df085` |
| New address without a fee (deploy and flush). A customer's first sweep, or a per-invoice address with no fee | 68,485 | 7.3235 | `7cb1829c8552b402b18fa2ca2686c85b6eed9f514ff522523a90cf5420306ad8`, `b6c40282c0a2116bfdcd155fe00d1b45d60976744a1be04b9a5b12b85eeac611`, `cd6a1ae9689d26f35cbae883c722bf08c05f88a2ef6a8499de320c1ab3b103e2` |
| Returning customer (flush only) | 24,457 | 2.9207 | `4b287ed23885cc690067a06e01cca677fbb87faff6944e9e6165c765fae0f566`, `0789727050ec456cfb50aca1ca4701dfeb8aa3778b52667a87490f2e8507aa90` |
| Deferred payout of 3 addresses (1 returning, 2 new) | 161,427 | 17.5677 in total, 5.8559 per address | the last three rows above with `0789…`, `b6c4…` and `cd6a…` |

What this means:

- A returning customer's sweep costs 60% less than the first one (2.92 against 7.32 TRX). The saving is the contract deployment, which only the first sweep pays.
- Most of the gap to the 11.06 TRX per-invoice sweep is the fee transfer to the collector. Customer addresses have no fee, so the operator pays less TRX but collects no USDT for them.
- The first fee-paying sweep on the instance cost 30,000 energy more than the later ones, most likely because it created the collector's first USDT balance.
- A payout costs the sum of its sweeps. The *Payouts* tab estimates it from these averages before you press **Pay out**. On Nile the estimate (17.5677 TRX) matched the receipts exactly.
- Deferring does not make a single sweep cheaper. It helps by letting one address collect several payments before one sweep, and by letting you sweep when your staked energy has recovered.

A 10-address payout was not run on Nile because the test wallets did not hold enough TRX. From the rows above it would cost about 73.2 TRX for 10 new customers and about 29.2 TRX for 10 returning ones.

### Batching (`flushMany`)

The v2 factory already has `flushMany` for addresses that share their terms, and all customer addresses of one wallet do. A dry run on Nile (no transaction sent) used 48,730 energy to deploy one empty address and 484,927 energy for ten in one `flushMany`: 48,493 per address, 0.5% less. Batching would save mainly bandwidth, about one transaction's worth (0.3 to 0.5 TRX) per extra address. It would also lose the per-address receipt and let one bad address fail the whole batch. Payouts therefore send one transaction per address.

### Staked energy and energy rental

The fee wallet can stake TRX for energy. Staked energy is used before any TRX is burned, and it recovers over 24 hours. Admin → *Fee wallet* shows the energy and bandwidth the wallet has (staked, and delegated to it or by it), the energy available now, the average energy per sweep, the TRX a sweep burns without energy, and what the next sweep burns with the energy available now. On Nile, staking gave about 73 energy per TRX per day, so one flush-only sweep a day needed about 335 staked TRX. Mainnet rates differ: check them before you stake.

Energy rental is a possible future option: some services delegate energy to a wallet for a fee in TRX. Qirsh does not use one. It would need a price source and a new party in the payment path, and the gateway takes no price feed today. An operator can rent energy for the fee wallet by hand: the sweeper uses whatever energy the wallet has.

## Rules and limits

### Smallest invoice

Every forwarder invoice must be at least `SWEEP_MIN_AMOUNT` (default 1 USDT). With `merchant`, what is left after the fee must also be worth sweeping: `amount - fee` must be at least `SWEEP_MIN_AMOUNT`. Below that, creation answers:

```json
{ "error": { "code": "amount_too_small", "message": "Amount must be at least 2.5 USDT for this project (it includes a 1.5 USDT network fee)." } }
```

with status `400`. With `customer` the fee is added on top, so only `SWEEP_MIN_AMOUNT` applies.

### Dust: a balance no larger than the fee

A sweep takes the fee only when the balance at the address is strictly larger than the fee still owed. Otherwise it takes no fee and sends the whole balance to the project wallet, and the fee stays owed by that address. The next larger balance pays it.

So a customer's 1 USDT mistake is never turned into operator income, and nothing is ever stuck: any balance can always be swept to the project wallet.

The gateway does not pay for sweeps that would collect no fee. Such a balance is **held** at the address (`sweep.status: "skipped"`, error "held at the deposit address (the balance does not exceed the network fee)"). **Sweep now** refuses it with `409 below_minimum`. An admin can **force** it (dashboard, or `npm run admin -- sweep <invoice> --force`), knowing that the fee wallet then pays TRX for a sweep that earns nothing. If more arrives later and the balance exceeds the fee, the next sweep takes it.

Anyone may flush an address themselves and pay the TRX. For a balance larger than the fee, they pay the fee to the collector like anyone else. For dust, the merchant gets it all and the address still owes the fee. The gateway notices a flush by someone else, marks the invoice swept and reads what fee the address paid.

### A collector that cannot receive

If the collector cannot receive the token (for example it was frozen by the issuer), the fee transfer moves nothing. The contract then skips the fee and pays the project wallet in full. A collector can never hold a merchant's funds hostage. The fee stays owed by that address.

### Fees and the other sweep limits

The fee changes nothing about `SWEEP_MIN_AMOUNT`, `SWEEP_STRAY_MIN_AMOUNT`, `SWEEP_FEE_LIMIT_TRX` and `SWEEP_PROJECT_DAILY_BUDGET_TRX` ([Configuration](configuration.md#forwarder-mode)). They still apply. A dry run that reports a larger fee than the bound one is treated as a failed attempt and nothing is sent.

## Choosing a fee: the Fee wallet tab

Admin → *Fee wallet* shows, per network:

- the collector address (or "not set: sweeps are free") and `SWEEP_FEE_DEFAULT`;
- the average TRX of the last 20 confirmed sweeps (recoveries are left out);
- a **recommended fee**: that average at your TRX price, rounded up. It needs at least one confirmed sweep and a TRX price;
- per project: the fee, who pays it, the number of sweeps, the fees collected, the TRX spent on its sweeps (including failed ones) and what that TRX is worth at your price, marked *covered* or *below cost*.

Qirsh asks no price service. Enter the TRX price on that tab (for example `0.28` USDT per TRX), or set `TRX_USDT_RATE`. The value from the tab wins; clearing it falls back to `TRX_USDT_RATE`. The recommendation is the bare average cost: add your own margin for energy price changes.

The same data is available to admins as JSON:

```http
PUT /dashboard/api/admin/settings
Content-Type: application/json

{ "trx_usdt_rate": "0.28" }
```

```json
{ "trx_usdt_rate": "0.28", "trx_usdt_rate_source": "admin" }
```

Send `null` to clear it. `trx_usdt_rate_source` is `admin`, `env` (from `TRX_USDT_RATE`) or `null`. A rate that is not a positive decimal answers `400 invalid_request`.

`GET /dashboard/api/admin/forwarder` returns the report. One network, shortened:

```json
{
  "trx_usdt_rate": "0.28",
  "trx_usdt_rate_source": "admin",
  "networks": {
    "nile": {
      "fee_collector": "TCo11ector...",
      "sweep_fee_default": "0",
      "avg_fee_trx": "12.4",
      "avg_fee_sample": 20,
      "recommended_sweep_fee": "3.472",
      "projects": [
        {
          "id": "prj_4mJ0c8vQx1Zr2bTn",
          "name": "Hoodie Shop",
          "deposit_mode": "forwarder",
          "sweep_fee": "1.5",
          "sweep_fee_payer": "merchant",
          "sweeps": 20,
          "fees_collected": "30",
          "trx_spent": "248",
          "trx_spent_value": "69.44",
          "covered": false
        }
      ]
    }
  }
}
```

Measure the real cost on Nile before you choose a mainnet fee.

## Invoices from before sweep fees (v1)

Sweep fees need version 2 of the forwarder contracts. A v1 factory and its addresses use a different salt scheme, and this version of Qirsh signs no v1 call.

- Forwarder invoices created before the upgrade have `forwarder.version: 1`. Payments to them are still detected and settled. The gateway never sweeps them: they are held with "this deposit address belongs to the previous contract version; flush it by hand through its factory". **Sweep now**, **force** and **Recover** answer `409 legacy_forwarder`. Their funds stay safe at the address. Anyone can move them to the project wallet with the v1 factory's `flush(destination, salt, token)` on Tronscan, as described in [the contracts README](../contracts/README.md#deposit-addresses-of-the-previous-contract-version-v1).
- A v1 factory fails verification, so no new address is derived from it. After upgrading, deploy a v2 factory and point the environment at it:

  ```bash
  npm run admin -- deploy-factory --network nile --force
  # add the printed FORWARDER_FACTORY_NILE=T... to the environment, then restart
  ```

  Forwarder projects that pointed at the v1 factory move to the new one once it verifies. Until then their invoice creation answers `503 forwarder_unavailable`.

## Recovering an address with a fee

A v2 deposit address depends on its fee terms as well as the factory, the wallet and the invoice id. To recompute it without the database, give `recover-forwarder` the same terms:

```bash
npm run admin -- recover-forwarder --network mainnet --factory T... --destination <project wallet> \
  --invoice inv_... --collector T... --fee 1.5          # add --send to flush
```

`--collector` and `--fee` default to `FEE_COLLECTOR_ADDRESS` and `SWEEP_FEE_DEFAULT`. Pass `--fee 0` for an address created without a fee. If a project had its own fee, pass that. A wrong guess is harmless: it derives a different, empty address and nothing is sent. The terms of each invoice are in its `forwarder` object (`collector`, `fee_units`) and in the CSV of `npm run admin -- forwarders`, so stores that save `forwarder` with the order have everything.

## What the store checks

The rule from the [integration guide](integration.md) does not change: fulfil on `invoice.paid` only, idempotently, after checking that the payment covers the order. `invoice.swept` is for accounting and never triggers fulfilment.

- Compare `amount_paid` (or `amount`) with **your own price** for the order. Do not compare it with `amount_due`: with `customer`, `amount_due` includes the fee and is higher than your price. Do not compare it with `amount_net` either.
- Book `amount_net` as what reached the project wallet, and `network_fee.amount` as the fee.
- With `merchant`, `amount_net` is lower than the order total by the fee. That is expected and is not an underpayment.
- A store that wants to be sure no unexpected fee is charged can check `network_fee` on each invoice it creates.

## Who charges this fee

The software author charges nothing. The fee is set by whoever operates the gateway, and goes to the operator's wallet. An operator who charges it must say so in the terms merchants accept (the [Terms of Service template](../legal/terms-of-service.md) has a section for it), and with `customer` the checkout shows it to shoppers before they pay. Merchants see the fee and the net amount on every invoice, webhook and CSV row.
