# Network fees (forwarder mode)

> **Draft: pending implementation.** This page describes the per-project network fee that is being built for forwarder mode. Names and behaviour may change before it ships; check CHANGELOG.md.

<!-- network-fees: revise after the implementation lands -->

In forwarder mode the gateway's fee wallet pays TRX to sweep each deposit address to the project wallet. That is an estimated 11 to 13 TRX per sweep at today's energy price (see [the cost section of the design document](design/forwarders.md#17-cost); the numbers are estimates until measured on Nile). On a hosted instance that cost lands on the operator. The network fee lets the operator recover it in USDT, per invoice, from the payment itself.

Unique-amount mode never charges this fee. There is nothing to sweep.

## Settings

Per project, set by an admin:

| Setting | Values | Meaning |
|---|---|---|
| `sweep_fee` | USDT amount, for example `1.5` | Fee per invoice. Defaults to `SWEEP_FEE_DEFAULT`. `0` disables it for the project |
| `sweep_fee_payer` | `merchant` (default) or `customer` | `merchant`: the fee is deducted from what the project receives. `customer`: the fee is added to the amount the customer pays |

Per gateway, in the environment:

| Variable | Meaning |
|---|---|
| `SWEEP_FEE_DEFAULT` | Default `sweep_fee` for projects that do not set one. `0` charges nothing |
| `FEE_COLLECTOR_ADDRESS` | The operator's wallet that receives the fees. If it is unset, no fees are charged |
| `FEE_COLLECTOR_ADDRESS_<NETWORK>` | Per-network override, for example `FEE_COLLECTOR_ADDRESS_NILE` or `FEE_COLLECTOR_ADDRESS_MAINNET` |
| `TRX_USDT_RATE` | The TRX price in USDT. With it, the dashboard recommends a fee from recent sweep costs: the average sweep cost in TRX times the rate, plus a margin |
| `FEE_PAYER_PRIVATE_KEY_FILE_<NETWORK>` | A separate fee key file per network, for example `FEE_PAYER_PRIVATE_KEY_FILE_MAINNET` and `FEE_PAYER_PRIVATE_KEY_FILE_NILE` |

Per-network fee keys follow from TRON transactions having no chain id: a key that signs for a testnet can be tricked into signing transactions that are valid on mainnet. With one key file per network, one instance can serve mainnet and Nile without sharing a key. See [SECURITY.md](../SECURITY.md).

## The fee cannot be changed after the address exists

The destination wallet is already part of each deposit address. With network fees, the fee amount and the collector address are bound into the address the same way. So for any deposit address:

- the server can never send more than the bound fee to the collector, in total across every sweep of that address;
- the fee can only go to the bound collector, never anywhere else;
- everything else still goes only to the project wallet.

Changing `sweep_fee`, `sweep_fee_payer` or the collector affects new invoices only. Existing invoices keep the terms they were created with, and anyone who flushes an address by hand gets the same split.

## Invoice fields

Invoices gain two fields:

```json
{
  "amount": "49.9",
  "amount_due": "51.4",
  "network_fee": { "amount": "1.5", "payer": "customer", "collector": "T..." },
  "amount_net": "49.9"
}
```

- `network_fee` is `{ amount, payer, collector }`, or `null` when no fee applies (unique-amount mode, `sweep_fee` of `0`, or no collector).
- `amount_net` is what the project receives after the fee.

## Worked examples

An order of 49.90 USDT with a `sweep_fee` of 1.5 USDT.

| | `sweep_fee_payer: merchant` | `sweep_fee_payer: customer` |
|---|---|---|
| `amount` | `49.9` | `49.9` |
| `amount_due` (customer sends) | `49.9` | `51.4` |
| `network_fee.amount` | `1.5` | `1.5` |
| Operator's collector receives | 1.50 | 1.50 |
| `amount_net` (project wallet receives) | `48.4` | `49.9` |

With `customer`, the checkout shows the fee as a separate line so the customer sees why the amount is higher.

## What the store checks

The rule from the [integration guide](integration.md) does not change: fulfil on `invoice.paid` only, idempotently, after checking that the payment covers the order.

- Compare the order total with `amount_paid` (or `amount`), the amount that arrived for the order. Do not compare it with `amount_net`. When the customer pays the fee, `amount_paid` includes it.
- Book `amount_net` as revenue. That is what reaches the project wallet.
- With `merchant`, `amount_net` is less than the order total by the fee. That is expected and is not an underpayment.

## Who charges this fee

The software author charges nothing. The fee is set by whoever operates the gateway, and goes to the operator's wallet. An operator who charges it must say so in the terms merchants accept (see [`legal/`](../legal/)), and with `customer` the checkout shows it to shoppers before they pay.
