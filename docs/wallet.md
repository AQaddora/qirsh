# Payer wallet

The payer wallet turns overpayments into store credit. When a customer pays more than an invoice asked for, the extra lands in the store's wallet with the rest of the payment. Instead of a refund the merchant has to send back on-chain, Qirsh records it as a balance in the customer's name at that store. The customer can spend it at their next checkout of the same store, or withdraw it later. The network fee of a withdrawal comes out of their balance.

This page is for operators and merchants. The customer-facing page is `/wallet` on your gateway.

## How it works

1. **Credit.** An invoice becomes `paid` with `amount_paid` above `amount_due`. The difference is credited to the address the payment came from (`from_address`), at that project. The invoice shows it as `amount_overpaid`; the webhook carries it too. Exact payments, simulated payments and transfers from the store's own addresses credit nothing. Each invoice is credited once.
2. **Spend.** On the checkout of the same store, the customer presses **Pay from your wallet balance**, TronLink asks them to sign a short text (no transaction, no cost), and the checkout shows what the balance covers. On confirmation the credit is taken from the balance and `amount_due` becomes what is still to send on-chain. If the balance covers the whole invoice, it is `paid` at once, with `tx_id: null` and `wallet_applied` equal to the amount. The store gets the usual `invoice.paid` webhook.
3. **Withdraw.** On `/wallet` the customer signs in the same way, sees their balances per store and history, and asks for a withdrawal to a TRON address. The page quotes the fee before they confirm: they receive the amount minus `WALLET_WITHDRAW_FEE`. The request appears in the store's dashboard under **Refunds**. A merchant presses **Send with TronLink**: the gateway builds the TRC-20 transfer, checks the node's bytes, TronLink signs it with the project wallet, the gateway checks that the signature is the project wallet's and broadcasts it. When the network confirms it the withdrawal is `sent`. If it fails, or the store rejects it, or the customer cancels it before it is sent, the full amount including the fee returns to the balance.

The balance is bookkeeping between a store and its customer. The money itself stays in the project wallet until the merchant sends a withdrawal. Qirsh still holds no merchant keys, and no customer key ever reaches it.

## Who the balance belongs to

The balance is tied to the address that sent the payment, per store. To use it, the customer must be able to sign a message with that address: TronLink, a wallet app with a dApp browser, or anything that implements `signMessageV2`. A customer who paid from an exchange account cannot sign for the exchange's hot wallet, so that balance stays unclaimed; the merchant can still see it under **Refunds** and settle it by other means. Tell customers to pay from a wallet they control. The checkout says so under the wallet button.

## What the merchant sees

The **Refunds** tab of a project lists every customer balance and every withdrawal request. Each request shows the customer address, the destination, the amount taken from the balance, the fee kept by the store, and what is sent on-chain. **Send with TronLink** needs a fresh password (like changing the wallet) and the browser's TronLink to be on the project wallet's account. **Reject** returns the balance with an optional reason the customer sees. Sent withdrawals and rejections are written to the activity log.

The fee limit of the transfer transaction is `SWEEP_FEE_LIMIT_TRX` (default 50 TRX); a TRC-20 transfer normally burns 6 to 14 TRX. The fee the customer pays (`WALLET_WITHDRAW_FEE`, in USDT) is the store's to keep, to cover that TRX. Set it a little above what a transfer costs you at the current TRX price; the *Fee wallet* tab's measured sweep costs are a fair guide.

## The invoice fields

| Field | Meaning |
|---|---|
| `amount` | The order amount, unchanged |
| `amount_due` | What is (still) expected on-chain. It shrinks when wallet credit is applied, and is `"0"` for an invoice paid entirely from the balance |
| `wallet_applied` | Credit taken from the payer's balance for this invoice |
| `amount_paid` | What settled the invoice: the on-chain transfer plus `wallet_applied`. This is still the number to compare with your price |
| `amount_overpaid` | What arrived above `amount_due`, credited to the payer's balance. `"0"` otherwise |
| `amount_net` | What the project wallet received on-chain for this invoice, minus the network fee |
| `tx_id` | `null` when the invoice was paid entirely from the balance |

Stores need no change. Fulfil on `invoice.paid` and compare `amount_paid` with your price, as before. A store that wants to show "you have store credit" can read `amount_overpaid`.

## Rules

- A balance belongs to one address at one store, in one token on one network. A store that moves to another network starts from zero there; the old balance stays visible to the payer, labelled with its network.
- A deposit address that several senders paid is not credited automatically: the surplus is not one person's money. The merchant sees the overpaid invoice and settles it by other means.
- Credit can be applied to a `pending` invoice that nothing has been sent to yet, once per invoice.
- In forwarder mode a partial application leaves at least `SWEEP_MIN_AMOUNT` plus the invoice's network fee to be sent, so the deposit address is still worth sweeping. When the balance covers the whole invoice, a customer-paid network fee is not charged: nothing is swept.
- In unique-amount mode the credit covers the order amount, and a new unique offset is drawn for the remainder.
- Credit applied to an invoice that then expires unpaid goes back to the balance an hour after expiry, once the invoice can no longer settle on its own. If the merchant accepts a late payment for it after that, only what arrived on-chain counts as paid.
- A withdrawal must be more than the fee, at most the balance, and not to the store's own wallet.
- A withdrawal is marked `broadcast` before the transaction is sent, so a cancel, a rejection or a second send that races the node call is refused. If the node refuses the transaction outright, it goes back to `requested`; if the node does not answer, it stays `broadcast` and is followed. A broadcast withdrawal that the network has not seen after 30 minutes is treated as failed and the balance returns.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PAYER_WALLET` | `true` | Turns the feature on: credits, the `/wallet` page, the checkout button and the Refunds tab. `false` keeps existing balances readable in the dashboard but credits nothing new |
| `WALLET_WITHDRAW_FEE` | `3` | The network fee a withdrawal costs the customer, in token units. Kept by the store |

## The Qirsh Wallet app

The Qirsh Wallet iOS app reads the same ledger as JSON at `/app/v1/wallet`. It signs the same challenge with the wallet key on the phone, so the server still never sees a key. The session token from `/app/v1/wallet/session` is the bearer for the other paths. There is no email sign-in here.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/app/v1/wallet/challenge` | `{ address }` | `{ nonce, message, expires_at }` |
| POST | `/app/v1/wallet/session` | `{ address, nonce, signature }` | `{ session_token, expires_at }` (30 minutes) |
| GET | `/app/v1/wallet/balances` | | `{ address, data: [ { project_id, store_name, balance, currency, network, token_contract, withdraw_fee, updated_at } ] }` |
| GET | `/app/v1/wallet/history?project_id=` | | `{ data: [ { id, project_id, kind, amount, balance_after, invoice_id, withdrawal_id, at } ] }`, newest first |
| GET | `/app/v1/wallet/withdrawals` | | `{ data: [withdrawal] }` |
| POST | `/app/v1/wallet/withdrawals` | `{ project_id, amount, to_address }` | the withdrawal, with `id`, `fee` and `status` (`201`) |
| POST | `/app/v1/wallet/withdrawals?quote=1` | same | `{ quote: true, amount, fee, net, currency, balance }`. Nothing is stored |
| POST | `/app/v1/wallet/withdrawals/:id/cancel` | | the withdrawal, `cancelled` |
| PUT | `/app/v1/wallet/push` | `{ apns_token, environment }` | `{ ok, push_enabled }`. See [App API](app-api.md#push-notifications) |

History amounts are signed: credits are positive and debits negative. `kind` is `overpayment`, `payment`, `withdrawal`, `withdrawal_fee` or `reversal`. The app shows the fee from a `?quote=1` call before the payer confirms. These paths use the same service and rules as `/wallet`, and they are off when `PAYER_WALLET=false`.

## Security notes

- Signing in to `/wallet` is a [TIP-191](https://github.com/tronprotocol/tips/blob/master/tip-191.md) message signature over a server challenge that names the gateway's public URL, the address, a random nonce and the time, so the wallet shows where the signature will be used. The challenge is good for 10 minutes and once. The session lasts 30 minutes and is a bearer token kept in the browser tab.
- A withdrawal transaction is rebuilt from what the gateway asked for and compared byte for byte before TronLink sees it and again when the signed copy comes back (the same check as sweeps, `src/tron/tx.ts`). Its only allowed call is `transfer(address,uint256)` from the project wallet to the requested address for the requested amount. The signature must recover to the project wallet.
- The server signs nothing here. The fee payer key, if any, is not involved.

## Testing on Nile

1. Create a forwarder-mode (or unique-amount) invoice for 10 USDT and pay 12.5 from TronLink. The invoice is `paid` with `amount_paid: "12.5"` and `amount_overpaid: "2.5"`.
2. Open `/wallet`, connect the same TronLink account and sign. The balance shows 2.5 at that store.
3. Create a second invoice for 5 and open its checkout in the same browser. **Pay from your wallet balance** offers 2.5; after confirming, the amount to send is 2.5. Pay it; the invoice is `paid` with `amount_paid: "5"` and `wallet_applied: "2.5"`.
4. Overpay once more, then on `/wallet` request a withdrawal of 2 to another address. The quote shows the fee. In the dashboard's **Refunds** tab, press **Send with TronLink** with the project wallet's account and sign. After a minute the withdrawal is `sent` and the other address received 2 minus the fee.
