# App API

The Qirsh iOS apps (Qirsh Business and Qirsh Wallet) talk to the gateway at `/app/v1`. This page is the reference for that API. Stores do not use it: a store's backend uses the [API](api.md) with an API key.

- JSON in and out. Errors have the usual shape: `{ "error": { "code": "...", "message": "..." } }`.
- `Authorization: Bearer <access token>`. No cookies and no CSRF header.
- Amounts are decimal strings such as `"10.5"`, never numbers. Times are ISO 8601 in UTC.
- Responses carry `Cache-Control: no-store`.

The app never receives a project API key, a webhook secret or any wallet key.

## Sign-in

A phone signs in once with the user's dashboard email and password. With the sign-in it registers a P-256 public key that the app keeps in the Secure Enclave. The gateway stores the public key only.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/login` | `{ email, password, device: { name, platform: "ios", app: "business" \| "wallet", public_key } }` | `{ access_token, access_expires_at, refresh_token, device_id, user }` |
| GET | `/token/nonce?device_id=` | | `{ nonce, expires_at }` |
| POST | `/token` | `{ device_id, refresh_token, nonce, signature }` | same as `/login` |
| DELETE | `/devices/me` | | `204` |
| GET | `/me` | | `{ user: { id, email, name, role }, projects: [ { id, name, role, network, status } ] }` |
| POST | `/me/reauth` | `{ password }` | `{ ok: true, until, window_seconds }` |

- `public_key` is the device's P-256 public key, base64 DER (SPKI). Other key types are refused.
- An access token lasts 15 minutes. A refresh token lasts 30 days.
- To refresh, the app asks for a nonce, then signs the text `qirsh-refresh:<device_id>:<nonce>` with the device key (ECDSA P-256 with SHA-256, base64 DER signature). A nonce is valid for 2 minutes and works once, even when the refresh fails. Each refresh returns a new refresh token, and the old one stops working. A copied refresh token is useless without the phone's key.
- Tokens are random and stored only as SHA-256 hashes.
- `/login` and `/token` allow 10 requests a minute per IP. `/token/nonce` allows 30.
- A wrong password, an unknown email, a disabled user, an unlinked device, an expired or reused token and a bad signature all answer `401`. The answer does not say which.
- Disabling a user, a password change and an admin's password reset unlink all of that user's devices.
- A user keeps at most 20 devices. Signing in on a 21st unlinks the one used least recently.
- `/me/reauth` marks the device as re-authenticated for 5 minutes. Dangerous actions added to the app API later will need it, as in the dashboard.
- Signing in, linking a device, unlinking a device and a failed re-authentication each write a row to the audit log.

## Merchant reads and the point of sale

These paths need the user to be a member of the project, or an admin. Any other project answers `404`.

| Method | Path | Returns |
|---|---|---|
| GET | `/projects/:pid/summary?tz=Asia/Amman` | `{ today: { paid_count, paid_total, pending_count }, currency, network, day_start, time_zone }` |
| GET | `/projects/:pid/invoices?status=&q=&cursor=&limit=` | `{ data: [AppInvoice], next_cursor }` |
| GET | `/projects/:pid/invoices/:id` | `AppInvoice` with `events` |
| POST | `/projects/:pid/invoices` | `AppInvoice` (`201`, or `200` for an existing `order_id`) |
| GET | `/projects/:pid/transactions?cursor=&limit=` | `{ data: [ { kind, invoice_id, amount, tx_id, tx_url, at, status } ], next_cursor }` |
| GET | `/projects/:pid/refunds?status=&cursor=&limit=` | `{ data: [Refund], next_cursor }` |

**Summary.** "Today" starts at midnight in `tz`, an IANA time zone. Without `tz` it is UTC. `paid_total` adds up what customers paid for invoices paid since then. `pending_count` counts every open invoice (pending or confirming), whatever its date. Credit applied from the payer wallet is not counted again: it came in when it was overpaid.

**Invoices.** An `AppInvoice` is the invoice as the [API](api.md) returns it, plus `display_status`:

| `display_status` | When |
|---|---|
| `pending` | open, and nothing received |
| `partial` | open, and something but less than `amount_due` received (deposit addresses only) |
| `confirming` | the full amount seen on-chain, waiting for confirmation |
| `paid` | paid, with `amount_paid` at most `amount_due` |
| `overpaid` | paid, and more arrived on-chain than was due: `amount_paid - wallet_applied > amount_due` |
| `expired` | expired |
| `refunded` | overpaid, and the whole surplus went back to the customer through sent withdrawals |

With the [payer wallet](wallet.md), an overpayment becomes the customer's store credit. Credit is used oldest first. An invoice is `refunded` once withdrawals that were actually sent have used up all of its credit, and none of that credit paid another invoice. A withdrawal that is still waiting does not count.

"Received" counts unconfirmed transfers to a deposit address too. In unique-amount mode a transfer either matches the exact amount or matches nothing, so such an invoice is never `partial`.

`status` filters by `display_status`. `q` searches the order id and the description. `limit` is 1 to 100, default 50. Pass `next_cursor` back as `cursor` for the next page; it is `null` on the last page.

`events` tells the story of one invoice, oldest first. Each event is `{ type, at }`, with `tx_id` and `amount` where they apply. Types: `created`, `payment` (a transfer to the invoice, with `confirmed`), `confirming`, `paid`, `expired` and `swept`.

**Point of sale.** `POST /projects/:pid/invoices` takes `{ amount, order_id?, description? }` and creates the invoice with the same code as the API, so the same rules apply: unique amounts or a deposit address, sweep fees, and idempotency on `order_id`. Show `checkout_url` as a QR code for the customer.

**Transactions.** Money that moved, newest first:

- `payment`: a transfer to the project wallet or to one of its deposit addresses. `invoice_id` is `null` when it matched no invoice. `status` is `confirmed` or `pending`.
- `sweep`: a sweep of a deposit address to the project wallet. `amount` is what reached the wallet, after any sweep fee. `status` is `signed`, `broadcast`, `success`, `failed` or `dropped`.

`refund` and `withdrawal` are reserved for later.

**Refunds.** The customers' withdrawal requests from their store credit, newest first. Read-only: the store sends them from the dashboard's Refunds tab. A `Refund` is `{ id, invoice_id, amount, fee, net, currency, payer_address, to_address, status, tx_id, tx_url, created_at, updated_at }`. `amount` leaves the customer's balance, `fee` is the network fee the store keeps, and `net` is what the customer receives. `invoice_id` is always `null`, because a withdrawal is paid from the balance and not from one invoice. `status` is `requested`, `broadcast`, `sent`, `failed`, `rejected` or `cancelled`, and filters the list.

## Push notifications

| Method | Path | Body |
|---|---|---|
| PUT | `/devices/me/push` | `{ apns_token, environment: "sandbox" \| "production", topics }` |

`topics` lists the events this device wants: `invoice.paid`, `invoice.partial` and `invoice.overpaid`. Without it the device gets all three. The answer says whether push is on for this gateway (`push_enabled`).

Each event goes to every member of the project (and every admin) with a device that asked for it, at most once per invoice. A partial payment notifies once per new amount seen.

Qirsh Wallet registers with `PUT /app/v1/wallet/push` and `{ apns_token, environment }`, using its payer session (see [Payer wallet](wallet.md#the-qirsh-wallet-app)). It gets `wallet.credit` when an overpayment becomes credit at a store, once per invoice.

A notification carries no amount and no address:

```json
{
  "aps": { "alert": { "title-loc-key": "PUSH_INVOICE_PAID_TITLE", "loc-key": "PUSH_INVOICE_PAID_BODY" }, "mutable-content": 1 },
  "q": { "type": "invoice.paid", "project_id": "prj_...", "invoice_id": "inv_..." }
}
```

The keys are `PUSH_INVOICE_<PAID|PARTIAL|OVERPAID>_<TITLE|BODY>` and `PUSH_WALLET_CREDIT_<TITLE|BODY>`. The app's Notification Service extension fetches the invoice with its own token and writes the visible text on the phone. Apple, and anyone who sees the device token, learn nothing about the payment.

Push is off until `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_KEY_PATH` are set (see [Configuration](configuration.md#qirsh-apps)). While it is off, devices can still register tokens, and nothing is sent or logged. When APNs says a token is no longer valid, the gateway deletes it.

## Wallet apps and universal links

`GET /pay/:id/status` also returns `tron_network` (`mainnet`, `nile` or `shasta`), `token_contract` and `token_decimals`. A wallet checks them before it builds a transfer.

`GET /.well-known/apple-app-site-association` lets iOS open checkout links (`/pay/*`) in the Qirsh apps. The app ids come from `APPLE_APP_IDS`, for example `32TFJ9ARXT.online.qirsh.wallet,32TFJ9ARXT.online.qirsh.business`, and every id gets `/pay/*`. iOS opens the first installed app in the list, so put the wallet first. While the variable is empty the path answers `404`.
