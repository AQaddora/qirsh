# Qirsh Wallet and dashboard withdrawals

Status: design, for review by the owner. Nothing here is built yet.
Scope: two features. (A) the dashboard becomes the merchant's view of their wallet, with withdrawals the merchant
signs on their own device; (B) "Qirsh Wallet", a self-custodial mobile app for iOS and Android.

This document is a plan, not a spec to copy. Names, tables and routes are proposals. Facts marked **Verify** must be
checked before the PR that depends on them. Each milestone in section 12 is a small PR with its own tests.

## 0. Summary

- The server still holds no merchant or user wallet key. The dashboard **builds** a withdrawal; the merchant **signs**
  it in TronLink, in a WalletConnect wallet, or in Qirsh Wallet. The gateway only checks that the signature recovers to
  the project wallet and broadcasts the signed bytes.
- Withdrawals only go to addresses in the project's **address book**. A new address waits 24 hours before it can be
  used. Adding one needs a fresh password, a TOTP code when the user has 2FA, and writes an audit row.
- The gateway gains **TOTP two-factor** with recovery codes, **step-up** (password plus TOTP) for large withdrawals,
  optional **Sign in with Google and Apple**, and **device pairing** for the app.
- Qirsh Wallet creates keys on the phone (BIP39, `m/44'/195'/0'/0/0`), keeps them in the Keychain or Keystore behind
  biometrics, and works without any Qirsh account. Linking an account adds invoices, project payments and approvals.
- Cloud backup is optional and encrypted on the phone. Decrypting needs **three things**: the backup file (iCloud
  Drive or Google Drive), a key share kept in an end-to-end encrypted store (iCloud Keychain or Android Block Store),
  and the user's backup passphrase. Apple or Google alone cannot decrypt it. The 12 words remain the root backup.
- Gateway work ships first (TOTP, balances and history, address book, withdrawals with TronLink, then WalletConnect),
  then the app MVP on Nile, then backup.

## 1. Invariants

These hold in every milestone. A PR that weakens one is rejected.

1. **No wallet key on the server.** Not a merchant's, not a user's, not a share of one, not in a request, log, error,
   audit row, backup or test fixture. The only key the server may hold stays the optional fee-payer key.
2. **No new signing path on the server.** The server never signs a withdrawal. It verifies a signature that a device
   produced (`recoverSignerAddress` in `src/tron/signer.ts`) and broadcasts.
3. **The signer decides from the bytes.** A signer (Qirsh Wallet) decodes `raw_data_hex` itself, computes the
   transaction id as `sha256(raw_data)` itself, and shows the user what the bytes say. It never signs a hash or a
   summary that the server supplied.
4. **Money is integer base units** (`src/money.ts`), on the server and in the app. No floats, also not in the QR
   parser.
5. **Every dangerous action** calls `requireReauth` (with TOTP when the user has it) and writes an audit row. The new
   ones are listed in section 3.10.
6. **The app works without the gateway.** Send, receive, history and backup must work with no Qirsh account. The
   account link only adds merchant features.

## 2. Architecture

```text
                       ┌────────────────────────── Merchant's devices ──────────────────────────┐
                       │                                                                         │
  Browser: /admin      │  TronLink extension      WalletConnect wallet        Qirsh Wallet app   │
  (dashboard JS)  ─────┼──► signs tx               (Trust, TronLink app,       keys in Keychain / │
   │    ▲              │                            Qirsh Wallet) signs tx     Keystore, signs   │
   │    │ signature    └──────────────────────────────────────────────────────────────▲──────────┘
   │    │                                                                             │
   ▼    │                                         device token (paired), approvals    │
  Qirsh gateway (Fastify + SQLite) ◄──────────────────────────────────────────────────┘
   - balances, history, resources (reads TronGrid, cached)
   - address book, limits, step-up (password + TOTP), audit
   - builds unsigned tx, verifies it locally, stores it
   - checks signature → project wallet, broadcasts, tracks receipt
   │
   ▼
  TronGrid (read, build, broadcast)                     iCloud Drive / Google Drive: encrypted backup blob
                                                        iCloud Keychain / Block Store: backup key share (E2E)
```

Components:

| Component | Where | New or changed |
|---|---|---|
| `src/wallet/` (balances, history, estimates) | gateway | new |
| `src/wallet/withdraw-tx.ts` (build and verify TRX and TRC-20 transfers) | gateway | new, next to `src/tron/tx.ts` |
| `src/totp.ts`, `src/oauth.ts`, `src/devices.ts` | gateway | new |
| `src/routes/wallet.ts`, `src/routes/app-api.ts` | gateway | new |
| `public/withdraw.js`, `public/vendor/walletconnect.js` | dashboard | new; the WalletConnect bundle is committed like `wallet-kit.js` |
| `packages/tron-kit/` | shared TypeScript | extracted from `scripts/wallet-kit.ts`, plus tx encode, decode and sign |
| `mobile/` | Expo app | new; its own `package.json`, not a runtime dependency of the server |

The gateway's runtime dependencies do not grow for features A and the auth work. TOTP is HMAC from `node:crypto`.
OIDC ID tokens from Google and Apple are RS256 and are checked with `node:crypto`. Apple's client secret is an ES256
JWT the gateway signs, also with `node:crypto`.
The WalletConnect client is a browser bundle, built at dev time like the wallet kit.

## 3. Part A: the dashboard as the merchant's wallet

### 3.1 Who can do what

| Action | Admin | Member with `can_withdraw` | Other member |
|---|---|---|---|
| See balances, resources and history | yes | yes | yes |
| Add or remove address book entries | yes | yes | no |
| Prepare a withdrawal | yes | yes | no |
| Change limits (threshold, daily cap, delay) | yes | no | no |
| Grant `can_withdraw` | yes | no | no |

Preparing a withdrawal is harmless without the wallet's signature, but it is still gated: a stolen session should not
be able to put a convincing transaction in front of the merchant. On a hosted instance the operator is an admin and
can prepare a withdrawal too. They still cannot move funds, because only the merchant can sign.

### 3.2 Balances, resources and history

`GET /dashboard/api/projects/:pid/wallet` returns, for the project wallet on the project's network:

- `trx` and `usdt` balances (base units as strings, plus formatted);
- resources: free bandwidth left today, staked bandwidth, available energy, and whether the account is activated;
- for forwarder projects, the total still sitting at deposit addresses (from the invoice books, not a chain read);
- the current energy price and bandwidth price in sun, read from `/wallet/getchainparameters`
  (`getEnergyFee`, `getTransactionFee`) and cached for 10 minutes. Never hard-coded: the energy price changed from
  210 to 100 sun in August 2025.

Reads go through TronGrid: `/v1/accounts/{address}`, `/wallet/getaccountresource`. They are cached per project for
30 seconds and rate-limited per user, so an open tab cannot burn the TronGrid quota that payment detection needs.
Payment detection keeps priority: wallet reads use a separate request budget and back off first when TronGrid
returns 429.

`GET /dashboard/api/projects/:pid/wallet/history?cursor=` merges:

- TRC-20 transfers of the payment token in and out (`/v1/accounts/{a}/transactions/trc20?contract_address=`);
- TRX transfers in and out (`/v1/accounts/{a}/transactions`, filtered to `TransferContract`);
- labels from the gateway's own books: an incoming transfer that settled an invoice links to it; an incoming sweep
  from a deposit address links to its invoice; an outgoing transfer that matches a `withdrawals` row links to it and
  shows who prepared it.

**Address-poisoning filter.** Incoming transfers of zero value, and incoming transfers below `WALLET_DUST_HIDE`
(default 0.1 USDT or 1 TRX) from an address the project has never sent to, are hidden by default behind "Show
hidden". The history never offers a "send to this address" or copy action on incoming rows. Section 3.4 has the
lookalike check that backs this up.

### 3.3 Address book with a confirmation delay

Each project has an address book per network. An entry has a label, an address, a kind (`exchange`, `wallet`,
`other`), a status and an `active_at` time.

- Adding an entry: fresh password (plus TOTP when the user has 2FA), the last 6 characters typed back (the existing
  wallet-change dialog asks for 4; withdrawals deserve more), the destination checks of section 3.4, and an audit row.
  The entry becomes usable at `created_at + WITHDRAW_ADDRESS_DELAY_HOURS` (default 24).
- During the delay the entry shows a countdown and a **Cancel** button for every user with access to the project. The
  dashboard shows a banner on every page of the project: "A new withdrawal address was added by X. It can be used in
  23 h. Not you? Cancel it and change your password."
- Removing an entry is immediate, needs the same step-up, and is audited.
- Editing an address is not possible. Remove it and add a new one, which restarts the delay.
- Admins cannot skip the delay. A project with an empty address book cannot withdraw. See open question Q4.

The gateway has no email today, so the banner, the audit log and (when linked) a push to Qirsh Wallet are the
notifications. Email is open question Q5.

### 3.4 Destination checks

Run when an entry is added and again when a withdrawal is prepared.

| Check | Result |
|---|---|
| base58check, 34 characters, `0x41` prefix | refuse if invalid |
| The project's own wallet | refuse |
| A deposit address of this gateway (`invoices.pay_address` in forwarder mode) | refuse: funds would land in a forwarder and sweep back |
| The fee payer or the fee collector | warn, needs a second confirmation |
| A contract (`/wallet/getcontract` returns bytecode) | warn strongly. Sending USDT to the USDT contract itself is a common, permanent loss: refuse that one |
| Account not activated | warn: TRX sends cost 1 TRX extra to create it; USDT sends need roughly twice the energy |
| On the USDT blacklist (`isBlackListed(address)` constant call on the token) | refuse, funds could be frozen. **Verify** the function name on the mainnet and Nile token contracts |
| Lookalike: same first 4 and last 4 characters as another entry, the project wallet, or any address seen in the last 90 days of history, but a different address | refuse with "This looks like an address-poisoning copy of …". The user must remove the other entry or pick the real one |
| Kind `exchange` | show the exchange note below |

**Exchange note.** TRON USDT deposits to the large exchanges (Binance, OKX, Bybit, others) need no memo or tag: each
user gets their own deposit address. A TRC-20 transfer cannot carry a memo that an exchange would read anyway. So
the note says: "Choose the TRON (TRC20) network on the exchange. If the exchange shows a memo or tag for this deposit,
stop: this transfer cannot carry one. Send a small test amount first." The withdrawal dialog offers **Send a test
amount** (1 USDT) when an exchange entry has never received a withdrawal.

The gateway cannot tell reliably that an address belongs to an exchange. There is no third-party labelling call, to
keep the server free of extra data sharing. Tronscan labels are an option for open question Q6.

### 3.5 Fee, energy and bandwidth estimate

Prepared per withdrawal, shown before the merchant is sent to their signer.

- **USDT transfer.** Energy from `/wallet/triggerconstantcontract` for `transfer(to, amount)` from the project wallet
  (`energy_used`, which includes the contract's dynamic energy penalty; **Verify** on Nile that the figure includes the
  penalty, else use `/wallet/estimateenergy`). Typical: about 65,000 energy to an address that holds USDT, about
  130,000 to one that holds none. Bandwidth: the signed size, about 345 bytes.
- **TRX transfer.** Bandwidth only, about 270 bytes, plus 1 TRX when the destination is not activated.
- **Burn.** `max(0, energy - available_energy) * energy_price + (bandwidth not covered by free or staked bandwidth) *
  bandwidth_price`. All in sun, integers.
- **Fee limit.** `ceil(burn_energy_part * 1.3)`, at least 5 TRX, at most `WITHDRAW_FEE_LIMIT_TRX` (default 40). The fee
  limit is part of the signed transaction and is shown to the signer.

Warnings, in order of severity:

1. **Not enough TRX.** If `trx_balance < burn + 1 TRX margin` (for TRX withdrawals, `amount + burn + margin`), the
   gateway refuses to build. Message: "This wallet has X TRX. The transfer needs about Y TRX for energy and
   bandwidth. Without it the transaction fails with OUT_OF_ENERGY and still burns the TRX it used. Add TRX first."
2. **Burning instead of staked energy.** When available energy is below the need: "This transfer will burn about Y TRX.
   Staking TRX for energy, or renting energy, makes transfers cheaper." No rental integration.
3. **Max button.** For TRX, Max is `balance - burn - margin`. For USDT, Max is the full USDT balance.

### 3.6 Withdrawal flow

```text
 merchant              dashboard (browser)            gateway                         signer
 picks entry,
 asset, amount  ─────► POST /withdrawals/prepare ───► checks role, entry active,
                                                      limits, step-up, destination,
                                                      estimate; builds tx via
                                                      TronGrid; verifies it locally;
                                                      stores row awaiting_signature
                ◄───── summary + raw_data_hex ◄──────
 reviews       ──────► sends tx to signer ─────────────────────────────────────────►  decodes, shows,
                                                                                       user approves,
                ◄───── signature ◄───────────────────────────────────────────────────  signs sha256(raw)
               ──────► POST /withdrawals/:id/submit ► recovers signer from txID and
                       { signature }                  signature; must equal
                                                      from_address; broadcasts
                                                      → broadcast → confirmed | failed
```

States of `withdrawals.status`: `awaiting_signature` → `broadcast` → `confirmed` or `failed`; and `expired` (the
transaction's `expiration` passed, default 10 minutes), `cancelled` (the user cancelled before signing).

- The browser sends only `signature` (65 bytes, 130 hex) and the withdrawal id back. It never sends a txID: that is a
  64-hex string, which `assertNoSecrets` and the audit log would rightly refuse as key-shaped.
- The gateway does not trust the browser either: it recomputes `sha256(raw_data_hex)`, checks it against the stored
  `tx_id`, recovers the signer and compares with `from_address`. A signature for any other transaction is refused.
- A Qirsh Wallet or TronLink user may broadcast the transaction themselves. The gateway then finds it by `tx_id` when
  it polls the receipt, and marks the row `broadcast` too. Broadcasting the same signed bytes twice is harmless.
- The receipt (`/wallet/gettransactioninfobyid`) gives the result, `energy_usage_total` and `fee`. `OUT_OF_ENERGY` and
  `REVERT` become `failed` with that reason in `error`.
- A withdrawal not signed before `expiration` becomes `expired`. Preparing again builds a new transaction.
- At most 3 open (`awaiting_signature`) withdrawals per project.

### 3.7 Building and verifying the transaction

`src/wallet/withdraw-tx.ts`, beside `src/tron/tx.ts` and built the same way:

1. Ask TronGrid to build it (`/wallet/triggersmartcontract` for USDT `transfer(address,uint256)`,
   `/wallet/createtransaction` for TRX).
2. Decode `raw_data_hex` and rebuild it from what was asked for: one contract, of the expected type (`TransferContract`
   type 1, or `TriggerSmartContract` type 31), owner the project wallet, the expected destination and amount, token
   contract the network's configured token, `call_value` 0, no `call_token_value`, `fee_limit` as computed,
   `expiration` no more than 15 minutes ahead, no `permission_id`, no extra data. Compare byte for byte.
3. Store `raw_data_hex` and `tx_id`.

The `TransferContract` encoder is new; the trigger encoder and decoder already exist (`encodeTriggerRaw`,
`decodeTriggerRaw`). This verifier returns a plain value, not a `VerifiedTx`: the server's `TronSigner` must never
accept it. A test asserts that.

Why verify at all, if the server never signs? Because the dashboard shows the merchant what the server says, and some
WalletConnect wallets show the decoded transaction poorly. A lying TronGrid must not be able to put a different
destination in front of the merchant than the one they picked.

### 3.8 Signers

**TronLink (browser extension).** `tronLink.request({ method: "tron_requestAccounts" })`, then
`tronWeb.trx.sign(tx)`. The dashboard checks that `tronWeb.defaultAddress.base58` is the project wallet before asking.
No CSP change.

**WalletConnect v2.** For phone wallets: Qirsh Wallet, Trust Wallet, TronLink mobile and others.

- Namespace `tron`, chains `tron:0x2b6653dc` (mainnet) and `tron:0xcd8690dc` (Nile). **Verify** Shasta's id, or do not
  offer WalletConnect on Shasta.
- Methods: `tron_signTransaction` (params `address`, `transaction`; result is the signed transaction with a
  `signature` array) and `tron_signMessage`. Send `sessionProperties.tron_method_version = "v1"` and also accept the
  legacy nested result shape; wallets differ.
- The client library is bundled at dev time into `public/vendor/walletconnect.js` by
  `scripts/build-walletconnect.mjs`, committed, and checked by a test, exactly like `wallet-kit.js`.
- It needs a WalletConnect (Reown) project id per operator: `WALLETCONNECT_PROJECT_ID`. Without it the option is hidden.
- **CSP change.** The relay is a third-party websocket. Only the `/admin` page gets
  `connect-src 'self' wss://relay.walletconnect.org wss://relay.walletconnect.com`, and only when the project id is set.
  Checkout pages keep `connect-src 'self'`. No third-party scripts, images or fonts. **Verify** the exact relay and
  verify-API origins the bundled client needs; add only those.
- The pairing QR is rendered by the dashboard from the `wc:` URI with the existing `qrcode` dependency, as an SVG data
  URL. No hosted modal.

**Qirsh Wallet, direct.** A paired Qirsh Wallet sees withdrawals waiting for its address through the app API
(section 5.8), with no WalletConnect relay. The dashboard shows "Waiting for approval on Pixel 8 (Qirsh Wallet)".

### 3.9 Step-up for large withdrawals

| Condition | Needs |
|---|---|
| Any withdrawal | fresh password (5-minute reauth window), as for other dangerous actions |
| Amount over `withdraw_step_up_threshold` (per project, default 500 USDT or 2,000 TRX), or the day's total over it | fresh password **and** a TOTP code in the same reauth |
| Day's total over `withdraw_daily_limit` (per project, off by default) | refused by the dashboard |
| User has no TOTP and the withdrawal needs it | refused, with a link to enrol |

These are dashboard controls. The merchant can always sign a transfer in their own wallet app, outside Qirsh, and the
dashboard documentation says so. The controls protect against a stolen dashboard session or password, not against the
holder of the wallet key.

### 3.10 Audit actions and dangerous actions

New `AuditAction` values:

| Action | `target` | `old` / `new` |
|---|---|---|
| `wallet.address_added` | entry id | `new`: label and address |
| `wallet.address_cancelled`, `wallet.address_removed` | entry id | `old`: address |
| `wallet.withdraw_prepared` | withdrawal id | `new`: amount, asset, destination |
| `wallet.withdraw_broadcast`, `wallet.withdraw_confirmed`, `wallet.withdraw_failed`, `wallet.withdraw_cancelled`, `wallet.withdraw_expired` | withdrawal id | `new`: reason on failure |
| `project.withdraw_limits_changed` | | threshold, cap, delay |
| `user.withdraw_permission_changed` | user email | `0` / `1` |
| `auth.totp_enabled`, `auth.totp_disabled`, `auth.totp_failed`, `auth.recovery_code_used`, `auth.recovery_codes_regenerated` | user email | |
| `user.totp_reset` (admin resets someone's 2FA) | user email | |
| `auth.oauth_linked`, `auth.oauth_unlinked` | user email | provider |
| `device.paired`, `device.revoked` | device id | device name, platform |

Transaction ids are 64 hex characters, which the audit log refuses (it looks like a key). Rows refer to the withdrawal
id; the `withdrawals` table holds the transaction id.

New dangerous actions (each calls `requireReauth` and records an audit row), to be added to SECURITY.md, AGENTS.md and
`docs/concepts.md` when built: adding, cancelling or removing an address book entry; preparing a withdrawal; changing
withdrawal limits; granting `can_withdraw`; disabling one's own 2FA; resetting another user's 2FA; linking or
unlinking a Google or Apple sign-in; pairing or revoking an app device.

## 4. Gateway auth: TOTP, recovery codes, OAuth, devices

### 4.1 TOTP

- RFC 6238: HMAC-SHA1, 6 digits, 30-second steps, 20-byte secret, accepted window of one step either side. These are
  the settings Google Authenticator expects. Implemented with `node:crypto`; tested against the RFC 6238 vectors.
- Enrolment: `POST /me/totp/setup` (fresh password) returns the `otpauth://totp/Qirsh:<email>?secret=…&issuer=<BRAND_NAME>`
  URI and an SVG QR. The secret is pending until `POST /me/totp/enable { code }` proves the app has it. Enabling
  returns 10 recovery codes, once.
- Storage: `users.totp_secret_enc`, AES-256-GCM with `TOTP_ENCRYPTION_KEY` (32 bytes, or `TOTP_ENCRYPTION_KEY_FILE`).
  Without the key, 2FA cannot be enabled and the dashboard says why. A database copy alone does not reveal secrets.
- Replay: `users.totp_last_step` stores the last accepted step. A code for that step or an earlier one is refused.
- Rate limit: 5 wrong codes per user per 15 minutes, then 15 minutes locked, with `auth.totp_failed` rows.
- Recovery codes: 10 codes of 10 base32 characters (50 bits), shown once, stored as SHA-256 hashes, single use. Using
  one writes `auth.recovery_code_used` and shows a banner "N codes left". Regenerating needs password plus TOTP.
- Sign-in: `POST /login` with a correct password for a user with 2FA returns `{ totp_required: true, challenge }`
  (a random token, 5 minutes, 5 attempts) instead of a session. `POST /login/totp { challenge, code | recovery_code }`
  returns the session. No session cookie is set before the second factor.
- Reauth: when the user has 2FA, `POST /me/reauth` takes `{ password, code }`. `session_reauth` gains `totp_until`, so
  routes can ask for "password" or "password and TOTP". Section 3.9 uses the second.
- Policy: `REQUIRE_2FA` = `off` (default for now), `admins`, `all`. When required and not enrolled, the user is
  signed in to a page that only allows enrolment.
- Lost authenticator: another admin resets it (`user.totp_reset`, dangerous action), or the operator runs
  `npm run admin -- reset-2fa <email>` on the server.

### 4.2 Sign in with Google and Apple

Optional per instance. The gateway is the OAuth client; each operator registers their own credentials.

- Flow: OIDC authorization code with PKCE and a `nonce`. `GET /auth/oauth/:provider/start?purpose=login|link|app`
  stores state (hashed), verifier, nonce and purpose for 10 minutes and redirects. `GET|POST /auth/oauth/:provider/callback`
  exchanges the code, checks the ID token (signature against the provider's JWKS, `iss`, `aud`, `exp`, `nonce`,
  `email_verified` for Google), and finishes the purpose. Apple posts the callback (`response_mode=form_post`), so that
  route is exempt from the CSRF header and protected by the state check instead.
- **No account creation and no linking by email.** Accounts stay invite-only. A user links Google or Apple from their
  settings while signed in (fresh password, audit). After that the provider can sign them in. Apple's private relay
  emails make email matching unreliable anyway.
- OAuth sign-in replaces the password, not the TOTP. A user with 2FA still enters a code.
- The JWKS fetch uses the existing outbound guard (`src/net-guard.ts`) and a 24-hour cache.
- Apple's client secret is a JWT the gateway signs with an Apple key (`APPLE_PRIVATE_KEY_FILE`). That is an API
  credential, not a wallet key. It is loaded like the fee key file, never logged and never returned.

### 4.3 App devices

Qirsh Wallet links to a gateway account in one of two ways:

1. **Pairing QR (default).** Dashboard → Settings → *Devices* → *Link Qirsh Wallet* (fresh password, plus TOTP when
   enrolled). It shows a QR with `qirsh-link:?u=<gateway URL>&c=<one-time code>`, valid 5 minutes, single use.
2. **Sign in inside the app.** Email, password and TOTP, or Google or Apple through the system browser
   (`ASWebAuthenticationSession`, Custom Tabs) with PKCE back to the app.

Both end with `POST /app/v1/devices` carrying the device's public key (Ed25519, generated on the phone, stored in the
secure store). The gateway returns a device id and a refresh token. Access tokens last 10 minutes. Refreshing needs a
signature over a server nonce with the device key, so a copied refresh token is useless without the phone's key.

Each device has scopes: `invoices` (create and read invoices of the user's projects), `payments` (read project
payments and wallet history), `approvals` (see withdrawals waiting for a signature from an address this device
registered). The user picks them at pairing. Devices are listed and revoked in the dashboard; revocation is immediate.

The app never receives a project API key. API keys stay server-side, as `docs/api.md` already requires.

## 5. Part B: Qirsh Wallet (Expo, iOS and Android)

### 5.1 Stack

- Expo (the current SDK when M-A1 starts), React Native with Hermes, TypeScript, `expo-router`.
- `expo-secure-store`, `expo-local-authentication`, `expo-camera` (QR), `expo-clipboard`, `expo-screen-capture`,
  `expo-apple-authentication` only if Sign in with Apple is offered in the app.
- Crypto: `@scure/bip39`, `@scure/bip32`, `@noble/curves`, `@noble/hashes`, `@noble/ciphers`. Randomness from
  `expo-crypto` `getRandomValues`.
- WalletConnect wallet side: Reown WalletKit for React Native (milestone A6).
- One small native module (Expo Modules API) for the two things Expo lacks: an iCloud Keychain item with
  `kSecAttrSynchronizable`, and Android Block Store.
- **No over-the-air JS updates** (`expo-updates` disabled) in wallet builds. An OTA channel is a way to ship code that
  reads keys without a store review. Every change goes through the stores. See open question Q11.
- No analytics SDK, no crash reporter that captures screens or memory. Crash reports, if any, are opt-in and scrubbed.

### 5.2 Shared code: `packages/tron-kit`

Move the pure functions out of `scripts/wallet-kit.ts` into `packages/tron-kit/src/` and add what the app needs:

- keys: `generateWallet`, `walletFromMnemonic`, `addressFromPrivateKey`, `isValidTronAddress`, `checkWords`,
  `pickWordPositions`, `assertNoSecrets` (moved, unchanged);
- transactions: encode `TransferContract` and TRC-20 `transfer` raw data, decode any raw data into a typed summary,
  `txIdOf(rawHex) = sha256(raw)`, sign (`secp256k1`, recovery byte appended, the format TronGrid accepts);
- amounts: the integer helpers from `src/money.ts` (parse and format decimal strings to base units);
- the QR parser of section 5.7.

The dashboard bundle (`public/vendor/wallet-kit.js`) is then built from `tron-kit`. The bundle must stay
byte-identical in behaviour; `test/wallet-kit.test.ts` keeps passing. The app imports `tron-kit` source directly.
The server keeps its own `src/tron/*` and gets the decoder from `tron-kit` only if that reduces duplication without
pulling browser code into it.

### 5.3 Keys on the device

- New wallet: 128 bits from `getRandomValues`, 12 words, `m/44'/195'/0'/0/0`. Import: 12 or 24 words, or a private key
  (marked "imported key, no phrase backup").
- Stored: the BIP39 entropy (not the words string, not the private key) in `expo-secure-store` with
  `requireAuthentication: true` and `keychainAccessible: WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`. Not synced, not in
  device backups.
- The private key is derived in memory when the user approves a signature and the buffers are zeroed after. Hermes
  strings cannot be zeroed, so the words are only ever turned into a string on the backup screen.
- Biometric change: iOS and Android invalidate the protected item when a new fingerprint or face is enrolled
  (**Verify** which access-control flag `expo-secure-store` uses on each platform). The app then asks for the backup
  or the words. The onboarding says this in plain words, and the app refuses to hold more than a small amount until a
  backup exists (open question Q8).
- No device passcode, no wallet: the app requires a passcode or biometrics to be set up.
- Testnet separation: Nile uses a **different account** (`m/44'/195'/1'/0/0`, labelled "Test wallet") so a key that
  signs on Nile never signs on mainnet. TRON transactions have no chain id, so a malicious testnet request could
  otherwise be a valid mainnet transaction. The app also checks that `ref_block_hash` of anything it signs matches a
  recent block of the network it believes it is on. This mirrors the fee-key rule in SECURITY.md. See Q9.

### 5.4 Backup and restore

The 12 words are the root backup and always work, in any TRON wallet. The cloud backup is for convenience.

**Manual backup.** The words are shown once in onboarding on a screen with screenshots blocked (Android
`FLAG_SECURE`; iOS shows a warning when a screenshot is taken). Then 3 random words are asked back, as in the
dashboard. "Show recovery phrase" later needs biometrics and the device passcode.

**Encrypted cloud backup.** Three parts:

| Part | Stored in | Who can read it |
|---|---|---|
| Backup file (ciphertext) | iCloud Drive app container (iOS) or Google Drive `appDataFolder` (Android, scope `drive.appdata`) | the provider, and anyone in the account |
| Key share `S` (32 random bytes) | iCloud Keychain synced item (iOS) or Android Block Store with end-to-end encryption | the user's devices only; Apple and Google cannot read these stores |
| Passphrase `P` | the user's head or password manager | the user |

Key derivation:

```text
K_p   = scrypt(P, salt, N = 2^16, r = 8, p = 1, dkLen = 32)      # tune after the Hermes spike (B1)
KEK   = HKDF-SHA256(ikm = K_p ‖ S, salt = SHA-256(header), info = "qirsh-wallet-backup v1", 32 bytes)
blob  = XChaCha20-Poly1305(KEK, nonce = 24 random bytes, plaintext = entropy ‖ wallet metadata, aad = header)
```

`header` is canonical JSON: `{ v: 1, kind: "qirsh-wallet-backup", address, kdf: { alg, N, r, p, salt }, share_id,
created_at }`. It is authenticated, so a changed address or weaker KDF parameters make decryption fail. Restore checks
that the decrypted entropy derives `address`.

What each party can do:

- Apple or Google alone: has the file, cannot read the share (end-to-end store), does not know the passphrase. No.
- Someone in the user's Apple or Google account with a trusted device: has the file and the share, still needs the
  passphrase, and must brute-force scrypt. The passphrase rules make that expensive.
- Someone who learns the passphrase only: has neither the file nor the share. No.
- The Qirsh server: holds none of the three. It is not involved in backup at all.

Rules:

- Passphrase: at least 12 characters and not in a short common-password list. The app offers a generated passphrase
  of 5 words. No hint is stored. The passphrase is never sent anywhere.
- Cloud backup needs the end-to-end store. If Block Store reports end-to-end encryption unavailable (no screen lock),
  or iCloud Keychain is off, cloud backup is not offered and the app says why. No passphrase-only fallback in the
  first version (open question Q7).
- **Sign in with Apple is not needed for iCloud.** iCloud Drive and iCloud Keychain use the iPhone's Apple ID. Google
  Drive needs Google Sign-In with the `drive.appdata` scope on both platforms. This differs from the brief's wording
  and is noted on purpose.
- Restore on the same ecosystem (iPhone to iPhone, Android to Android): sign in to the cloud account, wait for the
  keychain or Block Store to sync, enter the passphrase.
- Restore across ecosystems: the share does not travel between Apple and Google. Use the 12 words. The app says this
  before the user switches phones.
- Changing the passphrase rewrites the blob with a new salt and nonce. Deleting the backup deletes the file and the
  share.

Alternatives considered and rejected:

- **Passphrase only.** One fewer moving part, but the provider holds everything except the passphrase. Rejected as the
  default; possible later as an opt-in for cross-platform restore (Q7).
- **A share held by the Qirsh server**, released after sign-in and TOTP. It would protect weak passphrases, but it
  puts part of a wallet secret on the server and ties a self-custodial wallet to one gateway. It breaks invariant 1.
  Rejected.
- **Shamir 2-of-3 between cloud, server and paper.** Same problem as above, plus more UX. Rejected.

### 5.5 Spending policy

All of this is enforced by the app on the phone. It slows down a thief who has the unlocked phone. It does not stop
someone who has extracted the key, and the app says so in the settings.

| Send | Needs |
|---|---|
| Any send or approval | biometrics (or the device passcode) |
| Over the large-send threshold (default 500 USDT or 2,000 TRX; the user sets it) | biometrics and a TOTP code verified by the linked gateway (`POST /app/v1/step-up`). Without a linked account with 2FA: biometrics and the backup passphrase, re-entered |
| To an address not in the local address book | a 6-character suffix typed back |
| Daily total over the user's daily limit | blocked until the next day, or a 24-hour delayed send the user can cancel |

A real second factor for funds needs a second key. TRON supports this natively: account permissions with a threshold
(for example an `active` permission that needs 2 of: the phone, a second phone, a hardware wallet). It costs a
one-time permission update fee and complicates recovery. It is out of scope for the MVP and listed as Q12.

### 5.6 Send, receive, history, fees

- **Receive:** the address as a QR (bare `T…` address, which every wallet and exchange reads), with the address shown
  in groups of 4 characters. Optional amount turns the QR into `tron:<address>?amount=<decimal>&token=<contract>`,
  with a note that some wallets read only the address.
- **Send:** destination from the address book, a scan, or a paste. Asset USDT or TRX only in the MVP. The app builds the
  transaction locally from `tron-kit` with a recent block from TronGrid (`/wallet/getnowblock`), not with TronGrid's
  build endpoints, then signs and broadcasts. The same destination checks as section 3.4 run in the app.
- **Fee estimate before sending:** the same formula as section 3.5, from the wallet's own resources. Same warnings,
  same refusal when TRX would run out.
- **History:** TronGrid reads, the same address-poisoning filter, and no copy or "send again" on incoming rows from
  unknown addresses.
- **Network access:** the app talks to TronGrid directly. A TronGrid API key in the app is extractable but only
  grants rate limit, so the app ships one and lets the user set their own. When linked, the app may read through the
  gateway instead (Q10).

### 5.7 Scan to pay

There is no ratified TRON payment URI standard. The parser accepts the formats below, never sends anything
automatically, and always shows the parsed result on a review screen. All parsing lives in `tron-kit` with a fixture
corpus in its tests.

| Input | Handling |
|---|---|
| Qirsh checkout URL `https://<host>/pay/inv_…` (path matches `^/pay/inv_[A-Za-z0-9]+$`) | `GET https://<host>/pay/<id>/status` (no redirects, 5-second timeout, 32 KB limit, schema-checked). Use `pay_address`, `amount_remaining` (falls back to `amount_due`), `expires_at`, `status`. Refuse unless `status` is `pending` or `confirming` with something remaining. Show the host in large type: "Checkout hosted at shop-pay.example.com". `http:` is refused except in development builds |
| Bare TRON address | Ask for asset and amount |
| `tron:<address>` with `amount` (decimal), and optionally `token`, `contract`, `contractAddress` or `token_id` (a TRC-20 contract) | Prefill. The token must be the known USDT contract of the current network, else "Unsupported token" |
| `tron:<token>/transfer?address=<to>&uint256=<base units>` (EIP-681 style) | Prefill; `uint256` is base units |
| Trust Wallet links `https://link.trustwallet.com/send?…` and `trust://send?…` with `asset=c195_t<contract>` (or older `coin=195&token_id=…`), `address`, `amount` (decimal) | Prefill. **Verify** the TRON asset id format on a device |
| Binance Pay, OKX Pay and other off-chain merchant codes (hosts on the exchange's domain, `binancepay:` and similar) | "This is a Binance Pay code. Pay it in the Binance app." No action |
| `0x…` addresses, `ethereum:`, `bitcoin:` and other chains | "This is not a TRON address. USDT on other networks cannot be sent from this wallet." |
| Any other URL | Shown as text. Not opened, not fetched |

Rules for all of them: the amount is parsed to base units with integer code and must be positive and within the
token's decimals; an amount in conflicting units or an ambiguous parameter leaves the amount empty; the input is
limited to 2 KB and must be printable; the token's network must match the wallet's network (a Nile checkout in a
mainnet wallet is refused, and the reverse).

Gateway changes this needs (milestone G8):

- `/pay/:id/status` gains `tron_network` (`mainnet`, `nile`, `shasta`), `token_contract` and `token_decimals`. Today
  it says only `"network": "tron"`, which is not enough to refuse a network mismatch.
- The checkout QR encodes only `pay_address`. In unique-amount mode the amount (`49.907423`) is what identifies the
  invoice, so a scan of that QR alone cannot fill the amount. Keep the address QR for compatibility, and add a small
  "Open in a wallet app" link (the checkout URL) that Qirsh Wallet registers for when the gateway is the hosted AQ Pay
  domain (universal links need a file on each domain). Whether to switch the main QR to a `tron:` URI is Q13.

### 5.8 Merchant features (linked account)

- **Projects:** list the projects the user belongs to, with today's paid total and the last payments
  (`/app/v1/projects`, `/app/v1/projects/:pid/invoices`).
- **Create an invoice:** amount, optional description and order id. The gateway creates it with the same
  `InvoiceService.create` as the API. The app shows the checkout QR (the checkout URL) for the customer to scan, and a
  share sheet. Point-of-sale use in a shop or at a market stall.
- **Approve dashboard withdrawals:** the app lists withdrawals in `awaiting_signature` whose `from_address` is a
  wallet in this app. For each it decodes `raw_data_hex` locally, checks the owner is its own address, recomputes the
  transaction id, compares the destination with its **local** address book (trust on first use: the first approval of
  a destination asks to save it), shows asset, amount, destination, fee limit and the gateway host, applies the
  spending policy, signs and posts the signature. It can also broadcast itself.
- **Notifications:** optional push through Expo's push service with no amounts or addresses in the payload ("A
  withdrawal is waiting for your approval"). Off by default (Q14).
- **WalletConnect (A6):** the app is a WalletConnect wallet for any TRON dApp. It accepts only `TransferContract` and
  TRC-20 `transfer` on the known USDT contract in the MVP. It **refuses** `AccountPermissionUpdateContract` (the
  common TRON "multi-signature" scam that takes over an account), TRC-20 `approve` and `increaseAllowance`, and any
  other contract call, with an explanation. `tron_signMessage` shows the text and refuses anything that decodes as a
  transaction or is not printable.

### 5.9 Testnet

- A switch in settings, off by default, labelled "Test network (Nile). Test coins have no value."
- Test mode changes the colour of the header and shows a "TEST" pill on every screen and every QR.
- Separate account path (section 5.3), separate address book, separate history.
- Nile faucet link. The pairing QR includes the gateway URL; the app works with a local or Nile gateway.

### 5.10 Privacy

The app sends nothing to Qirsh unless the user links an account. TronGrid sees the user's addresses and IP, as with any
light wallet; a "use my own node URL" setting exists for those who care. The privacy policy for the app is a new legal
template (`legal/wallet-privacy.md`).

### 5.11 Refunds to the payer's Qirsh Wallet (owner decision, 2026-12-06)

The owner chose this: refunds and overpayments go back to the payer's wallet, where the payer can spend them on the
next payment or withdraw them later. The payer pays the network fee of their own later withdrawals.

This stays non-custodial. Qirsh never keeps a balance for a payer. A refund is an ordinary on-chain USDT transfer from
the project wallet to the payer's own Qirsh Wallet address, built and signed through the withdrawal flow in 3.6.

- **Where a refund may go.** Only to an address the payer controls. When the payer paid from Qirsh Wallet, the app
  attaches its own address to the invoice (`refund_address`), so the merchant knows it is safe. The gateway never
  refunds to a `from_address` it only saw on chain: that is often an exchange hot wallet, and the money would be lost.
  For other payers the merchant sends a refund link, where the payer enters or scans an address.
- **Overpayments.** The dashboard lists them as "refund due" (`amount_paid - amount_due`, after the fee). One tap
  prepares the refund, and the merchant signs it on the phone. The merchant can also keep it as store credit and
  record that instead.
- **In the app.** A refund shows in history as "Refund from <store>". The payer can use it at the next checkout or
  send it out.
- **Fees.** The merchant pays the TRX for the refund transfer itself. The payer pays the TRX for any later send from
  their wallet. The app shows that cost before each send.
- Refunds are a dangerous action: reauth, an audit row, and the address-book delay does not apply to a
  `refund_address` the payer's own app attached to that invoice.

## 6. API endpoints

Dashboard API (`/dashboard/api`, session cookie and CSRF header as today):

| Method and path | Who | Step-up | Purpose |
|---|---|---|---|
| `POST /login` | anyone | | unchanged, but returns `{ totp_required, challenge }` for users with 2FA |
| `POST /login/totp` | anyone | | `{ challenge, code \| recovery_code }` → session |
| `POST /me/reauth` | user | | takes `code` too when the user has 2FA |
| `POST /me/totp/setup` | user | password | pending secret, `otpauth` URI, QR SVG |
| `POST /me/totp/enable` | user | | `{ code }` → recovery codes (once) |
| `POST /me/totp/disable` | user | password + TOTP | |
| `POST /me/recovery-codes` | user | password + TOTP | new set, old ones void |
| `POST /admin/users/:uid/totp/reset` | admin | password (+ TOTP) | |
| `GET /me/identities`, `DELETE /me/identities/:provider` | user | password for delete | linked Google or Apple sign-ins |
| `GET /me/devices`, `POST /me/devices/pairing`, `DELETE /me/devices/:id` | user | password for pairing and delete | app devices |
| `GET /projects/:pid/wallet` | member | | balances, resources, prices |
| `GET /projects/:pid/wallet/history` | member | | merged, labelled history |
| `GET /projects/:pid/address-book` | member | | |
| `POST /projects/:pid/address-book` | admin or `can_withdraw` | password (+ TOTP) | `{ label, address, kind, confirm_suffix }` |
| `POST /projects/:pid/address-book/:id/cancel`, `DELETE …/:id` | admin or `can_withdraw` | password (+ TOTP) | |
| `POST /projects/:pid/withdrawals/estimate` | admin or `can_withdraw` | | dry run, nothing stored |
| `POST /projects/:pid/withdrawals` | admin or `can_withdraw` | password, + TOTP over threshold | prepare |
| `GET /projects/:pid/withdrawals`, `GET …/:id` | member | | |
| `POST /projects/:pid/withdrawals/:id/submit` | admin or `can_withdraw` | | `{ signature }` |
| `POST /projects/:pid/withdrawals/:id/cancel` | admin or `can_withdraw` | | before signing |
| `PATCH /admin/projects/:pid/withdraw-limits` | admin | password (+ TOTP) | threshold, cap, delay |
| `PATCH /admin/projects/:pid/members/:uid` | admin | password (+ TOTP) | `{ can_withdraw }` |

OAuth (no CSRF header; protected by state, PKCE and nonce):

| Method and path | Purpose |
|---|---|
| `GET /auth/oauth/:provider/start` | `purpose=login\|link\|app`, PKCE challenge for `app` |
| `GET\|POST /auth/oauth/:provider/callback` | finishes the purpose |

App API (`/app/v1`, `Authorization: Bearer <device access token>`, no cookies):

| Method and path | Scope | Purpose |
|---|---|---|
| `POST /devices` | | pairing code or OAuth app code + PKCE verifier, device public key → device id, refresh token |
| `POST /login`, `POST /login/totp` | | email sign-in from the app, ends in `POST /devices` |
| `POST /token` | | refresh: `{ device_id, refresh_token, nonce, signature }` |
| `DELETE /devices/me` | | unlink |
| `GET /me` | | user, projects, scopes |
| `POST /step-up` | | `{ code }` → `{ ok, until }`, for the app's large-send policy |
| `GET /projects/:pid/invoices`, `POST /projects/:pid/invoices`, `GET /projects/:pid/invoices/:id` | `invoices` | same JSON as `/api/v1` |
| `GET /projects/:pid/wallet`, `GET /projects/:pid/wallet/history` | `payments` | as in the dashboard |
| `GET /approvals` | `approvals` | withdrawals waiting for an address this device registered |
| `POST /approvals/:id/signature` | `approvals` | `{ signature }`, same checks as `submit` |
| `POST /approvals/:id/reject` | `approvals` | marks it cancelled, audit row |
| `PUT /devices/me/addresses` | `approvals` | the wallet addresses this device can sign for (public addresses only) |

Rate limits follow the existing pattern. `POST /devices` and the login routes are limited per IP to 10 a minute.

Public route change: `GET /pay/:id/status` gains `tron_network`, `token_contract`, `token_decimals`.

## 7. Data model and migrations

One migration per milestone, appended to `MIGRATIONS` in `src/db.ts`. Current schema version is 7.

```sql
-- v8: TOTP two-factor and sign-in challenges (G1).
ALTER TABLE users ADD COLUMN totp_secret_enc TEXT;          -- AES-256-GCM, base64url; NULL when not enrolled
ALTER TABLE users ADD COLUMN totp_pending_enc TEXT;         -- during setup, until the first code
ALTER TABLE users ADD COLUMN totp_enabled_at INTEGER;
ALTER TABLE users ADD COLUMN totp_last_step INTEGER;        -- replay guard
ALTER TABLE users ADD COLUMN totp_failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN totp_locked_until INTEGER;
CREATE TABLE user_recovery_codes (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,                                -- sha256 hex of the normalised code
  created_at INTEGER NOT NULL,
  used_at    INTEGER,
  PRIMARY KEY (user_id, code_hash)
);
CREATE TABLE login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE session_reauth ADD COLUMN totp_until INTEGER;

-- v9: wallet view, address book and withdrawals (G4, G5).
ALTER TABLE project_members ADD COLUMN can_withdraw INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN withdraw_step_up_usdt INTEGER;     -- base units; NULL = default
ALTER TABLE projects ADD COLUMN withdraw_step_up_trx INTEGER;      -- sun
ALTER TABLE projects ADD COLUMN withdraw_daily_limit_usdt INTEGER; -- NULL = no limit
ALTER TABLE projects ADD COLUMN withdraw_daily_limit_trx INTEGER;
ALTER TABLE projects ADD COLUMN withdraw_address_delay_hours INTEGER; -- NULL = WITHDRAW_ADDRESS_DELAY_HOURS
CREATE TABLE address_book (
  id           TEXT PRIMARY KEY,                           -- adr_...
  project_id   TEXT NOT NULL REFERENCES projects(id),
  network      TEXT NOT NULL,
  address      TEXT NOT NULL,
  label        TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('exchange','wallet','other')),
  status       TEXT NOT NULL CHECK (status IN ('pending','active','cancelled','removed')),
  active_at    INTEGER NOT NULL,                           -- created_at + delay; 'pending' until then
  created_by   TEXT REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  closed_by    TEXT REFERENCES users(id),
  closed_at    INTEGER
);
CREATE UNIQUE INDEX idx_address_book_live ON address_book(project_id, network, address) WHERE status IN ('pending','active');
CREATE TABLE withdrawals (
  id              TEXT PRIMARY KEY,                        -- wdr_...
  project_id      TEXT NOT NULL REFERENCES projects(id),
  network         TEXT NOT NULL,
  from_address    TEXT NOT NULL,
  to_address      TEXT NOT NULL,
  address_book_id TEXT NOT NULL REFERENCES address_book(id),
  asset           TEXT NOT NULL CHECK (asset IN ('TRX','TOKEN')),
  token_contract  TEXT,                                    -- set when asset = 'TOKEN'
  amount          INTEGER NOT NULL,                        -- base units (sun for TRX)
  fee_limit_sun   INTEGER NOT NULL,
  est_energy      INTEGER,
  est_bandwidth   INTEGER,
  est_burn_sun    INTEGER,
  tx_id           TEXT NOT NULL UNIQUE,
  raw_data_hex    TEXT NOT NULL,
  expiration      INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('awaiting_signature','broadcast','confirmed','failed','expired','cancelled')),
  signer          TEXT CHECK (signer IN ('tronlink','walletconnect','qirsh_wallet','external')),
  step_up         TEXT NOT NULL CHECK (step_up IN ('password','password_totp')),
  requested_by    TEXT REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  submitted_at    INTEGER,
  resolved_at     INTEGER,
  energy_used     INTEGER,
  fee_sun         INTEGER,
  error           TEXT
);
CREATE INDEX idx_withdrawals_project ON withdrawals(project_id, created_at);
CREATE INDEX idx_withdrawals_open ON withdrawals(status, expiration) WHERE status IN ('awaiting_signature','broadcast');

-- v10: Google and Apple sign-in (G9).
CREATE TABLE user_identities (
  provider     TEXT NOT NULL CHECK (provider IN ('google','apple')),
  subject      TEXT NOT NULL,                              -- the ID token's sub
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email        TEXT,                                       -- as the provider gave it; informational
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  PRIMARY KEY (provider, subject)
);
CREATE TABLE oauth_states (
  state_hash    TEXT PRIMARY KEY,
  provider      TEXT NOT NULL,
  purpose       TEXT NOT NULL CHECK (purpose IN ('login','link','app')),
  nonce         TEXT NOT NULL,
  code_verifier TEXT NOT NULL,                             -- the gateway's PKCE verifier towards the provider
  app_challenge TEXT,                                      -- the app's PKCE challenge, purpose = 'app'
  user_id       TEXT REFERENCES users(id) ON DELETE CASCADE,
  expires_at    INTEGER NOT NULL
);

-- v11: app devices (G10).
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,                           -- dev_...
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  platform     TEXT NOT NULL CHECK (platform IN ('ios','android')),
  public_key   TEXT NOT NULL,                              -- Ed25519, hex; the device's auth key, not a wallet key
  scopes       TEXT NOT NULL,                              -- comma list: invoices,payments,approvals
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);
CREATE TABLE device_addresses (                            -- wallet addresses a device can sign for (public)
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  network   TEXT NOT NULL,
  address   TEXT NOT NULL,
  PRIMARY KEY (device_id, network, address)
);
CREATE TABLE device_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  expires_at INTEGER NOT NULL
);
CREATE TABLE pairing_codes (
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scopes     TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
```

Notes:

- Amounts are `INTEGER` base units, as elsewhere. 2^53 sun is 9 billion TRX and 2^53 USDT base units is 9 billion
  USDT, so integers are safe; amounts are checked against `Number.MAX_SAFE_INTEGER` on input.
- `raw_data_hex` and `tx_id` are public once broadcast and are not secrets. They live in `withdrawals`, never in
  `audit_log`.
- No table holds a phrase, a private key, a backup, a backup share or a backup passphrase. A test scans the schema
  and a populated test database for 64-hex runs outside the known `tx_id` and `raw_data_hex` columns.
- Each migration gets the usual test: open a database at the previous version, migrate, and check old rows.

## 8. Configuration

To add to `src/config.ts` and, in the same PR, to `docs/configuration.md`:

| Variable | Default | Milestone |
|---|---|---|
| `TOTP_ENCRYPTION_KEY` / `TOTP_ENCRYPTION_KEY_FILE` | unset (2FA unavailable) | G1 |
| `REQUIRE_2FA` | `off` | G1 |
| `WALLET_DUST_HIDE` | `0.1` (token units) | G3 |
| `WITHDRAW_ADDRESS_DELAY_HOURS` | `24` | G4 |
| `WITHDRAW_STEP_UP_THRESHOLD` | `500` (token units); TRX threshold is 4x in TRX units | G5 |
| `WITHDRAW_FEE_LIMIT_TRX` | `40` | G5 |
| `WALLETCONNECT_PROJECT_ID` | unset (WalletConnect hidden) | G7 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | unset | G9 |
| `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_FILE` | unset | G9 |
| `APP_API` | `false` (app pairing off) | G10 |

## 9. Threat model

Assets: the merchant wallet's funds, the app user's funds, the backup, dashboard accounts, and the integrity of what a
signer is shown.

| Threat | Outcome | Defences |
|---|---|---|
| **Lost phone, locked** | No loss. | Keys in Keychain or Keystore behind biometrics and the passcode, not synced, not in device backups. Restore from cloud backup or words on a new phone. Revoke the device in the dashboard to end its account access. If the phone might be unlocked by someone else, move funds to a new wallet |
| **Stolen phone, unlocked, or coercion** | Loss up to what the policy lets through. | Biometrics on every send, TOTP or passphrase over the threshold, daily limit, typed suffix for new addresses. Honest limit: the key is on the phone. Keep large balances elsewhere, or use TRON multisig (Q12) |
| **Phishing: fake dashboard, fake support, fake app** | User signs a bad transaction or types the words into a fake. | The app asks for words only on the restore screen. Signers show the decoded destination. The app shows the gateway host on every approval. WalletConnect requests show the dApp's origin and the Verify API result. Store listings are published under one developer name; the website links to them |
| **Malicious dApp over WalletConnect** | Account takeover or drained allowance. | Only TRX and USDT `transfer` are signable in the MVP. `AccountPermissionUpdateContract`, `approve`, `increaseAllowance` and other contract calls are refused. Messages that decode as transactions are refused |
| **Clipboard hijack** | Funds to the attacker's address. | Prefer the address book and QR. After a paste the app shows the address in groups and asks for the last 6 characters typed from the source. The dashboard's new-address flow asks for the suffix and adds a 24-hour delay |
| **Address poisoning** (lookalike addresses sending zero or dust) | User copies the lookalike from history. | Zero and dust transfers from unknown senders hidden; no copy or "send again" on them; lookalike check (same first 4 and last 4) refuses the send |
| **Malicious QR** | Wrong destination, wrong amount, wrong network, a crash. | Strict parser with a size limit, integer amounts, token and network must match, unknown URLs never opened, checkout status fetched without redirects and schema-checked, host shown. Nothing is sent without the review screen |
| **Compromised gateway server** | Cannot move funds: it holds no wallet key. It can show fake balances, hide or fake history, offer a malicious withdrawal for signing, serve malicious dashboard JS, read TOTP secrets of its own users, and show customers wrong checkout data. | Signers decode and show what they sign. Qirsh Wallet compares destinations with its local address book and recomputes the tx id. Backups never touch the server. The app works without the server. SECURITY.md's existing note about dashboard-served wallet generation applies to withdrawal signing in the browser too |
| **Lying TronGrid** | Wrong balances or a different transaction built. | The gateway rebuilds and compares the transaction byte for byte. The app builds transactions itself. Balances are informational |
| **Stolen dashboard session or password** | Attacker prepares a withdrawal to their address. | Address book only, 24-hour delay with banner and cancel, step-up with TOTP over the threshold, audit rows, and the merchant still has to sign |
| **Apple or Google account compromised** | Attacker gets the backup file and, with a trusted device, the share. | Still needs the passphrase. scrypt and the passphrase rules make guessing slow. The user moves funds after any account compromise |
| **Testnet key reuse** | A Nile request that is a valid mainnet transaction. | Separate account path for Nile, `ref_block_hash` check before signing |
| **Over-the-air update or supply-chain attack on the app** | Code that exfiltrates keys. | No OTA updates. Few dependencies, audited crypto libraries, lockfile, release builds from CI with pinned versions. Store review is the only update path |
| **Rooted or jailbroken phone, malware with accessibility rights** | Keys can be read or the screen spoofed. | Warn on detection. No full defence; documented |
| **Lost authenticator** | User locked out of the dashboard. | Recovery codes, another admin's reset, CLI reset for the operator |

Out of scope: a merchant who signs a transaction they did not read, and the USDT issuer freezing an address.

## 10. App Store and Google Play

**Apple (App Review Guidelines, 3.1.5(b) Cryptocurrencies; check the live text before submission):**

- Wallet apps are allowed only from developers **enrolled as an organization**. An individual developer account will
  be rejected. An organization account needs a legal entity and a D-U-N-S number. This is the main blocker; see Q1.
- No mining on device, no crypto rewards for tasks, no exchange features without licences in each country. Qirsh
  Wallet has none of these. Do not add swaps or buying crypto with a card in the MVP.
- If the app offers Google sign-in for the account link, it must also offer Sign in with Apple (guideline 4.8), or use
  only email sign-in and the pairing QR.
- Account deletion (5.1.1(v)) applies to apps that create accounts. The app does not create accounts, but it should
  still offer "Unlink this device" and a link to the operator's deletion process.
- Export compliance: the app uses standard encryption; answer the encryption questions in App Store Connect and set
  `ITSAppUsesNonExemptEncryption` accordingly.
- Review notes must give a test account on a Nile gateway and explain that the app is self-custodial.

**Google Play:**

- The Cryptocurrency Exchanges and Software Wallets policy requires licences in listed countries, but Google's Help
  Center states that non-custodial wallets are out of scope. The app must still fill in the Financial Features
  declaration and say it is non-custodial.
- New personal developer accounts must run a closed test with at least 12 testers for 14 days before production. An
  organization account avoids that and matches Apple's requirement.
- Data safety form: no data collected by the developer when unlinked; account data when linked to a gateway.
- Google Drive access uses `drive.appdata`, a non-sensitive scope. **Verify** that it still needs no OAuth app
  verification.

**Both:** the listing says "self-custodial: you hold the keys, nobody can recover them for you", shows no prices or
returns, and does not use Tether's or TRON's logos as the app icon.

## 11. Legal note

This is not legal advice. Have a lawyer in the relevant jurisdictions review it.

- **Self-custodial software.** Qirsh Wallet never has control of users' funds. Keys are created and kept on the user's
  phone, backups are encrypted on the phone, and neither the developer nor any gateway can move or freeze funds. FATF
  guidance treats developers of unhosted wallet software differently from virtual asset service providers, because
  they do not transfer or hold assets for others. This is why no licence is planned. Adding custody, swaps, fiat
  on-ramps or a key share on a server would change that analysis.
- **The gateway stays non-custodial.** Withdrawals are signed by the merchant. Operators of a hosted instance still
  carry their own obligations (see `legal/README.md`); the wallet features do not add custody to them.
- **Licence.** Qirsh is MIT-licensed, "as is", with no warranty and no liability. The app should be MIT as well, in this
  repository, unless the owner decides otherwise (Q2). The store build is a distribution of that code by its publisher.
- **The publisher.** Qirsh is published by an individual in Palestine. Apple requires an organization account for
  wallet apps; Google's policies are easier but an organization is still the cleaner path. Before forming an entity,
  check: whether Apple and Google developer programs and payouts are available for an entity registered there, the
  current position of the Palestine Monetary Authority on virtual assets, and sanctions and export rules that affect
  distribution of crypto software in some countries.
- **New legal templates.** `legal/wallet-terms.md` and `legal/wallet-privacy.md`: self-custody, no recovery, no
  warranty, what the app sends where (TronGrid, the cloud provider, the linked gateway), and that the publisher is an
  individual.

## 12. Milestones

Each item is one PR against `main`, small enough to review in one sitting. Every gateway PR keeps `npm test` and
`npm run typecheck` green, adds tests in `test/` using `FakeChain` and fakes for TronGrid (never the network), updates
docs and `docs/configuration.md`, and runs `npm run docs:build`.

### Gateway

| PR | Content | Tests |
|---|---|---|
| **G1** TOTP and recovery codes | `src/totp.ts`, migration v8, setup, enable, disable, recovery codes, login challenge, reauth with TOTP, `REQUIRE_2FA`, `TOTP_ENCRYPTION_KEY`, audit actions, dashboard UI (Settings → Security) | RFC 6238 vectors; replay of the same step refused; window edges; lockout; recovery code single use; no session before the second factor; reauth levels; secrets encrypted at rest; audit rows; migration from v7 |
| **G2** Admin 2FA reset | `POST /admin/users/:uid/totp/reset`, `npm run admin -- reset-2fa` | reauth required, audit row, CLI |
| **G3** Balances, resources, history | `src/wallet/` reads with caching and a separate request budget, labels from invoices, sweeps and withdrawals, poisoning filter, *Wallet* tab | fake TronGrid responses; labels; dust and zero-value hidden; cache and rate limit; members see it, other projects do not |
| **G4** Address book | migration v9 (address book part and `can_withdraw`), destination checks, delay, banner, cancel | delay enforced with a fake clock; every check in 3.4 has a case (self, deposit address, contract, USDT contract, blacklist, lookalike, invalid); reauth and TOTP; audit rows; permissions |
| **G5** Withdrawals, server side | `withdraw-tx.ts` (TRX encoder, TRC-20 transfer verify), estimate, prepare, submit with signature recovery, broadcast, receipt polling, expiry, limits and step-up | byte vectors for both transfer types; a lying node (other destination, amount, fee limit, extra contract) is refused; a signature from another key is refused; a signature for another tx is refused; not-enough-TRX refusal; OUT_OF_ENERGY becomes `failed`; expiry; `TronSigner` refuses these transactions; no 64-hex value reaches `audit_log` |
| **G6** TronLink signer | `public/withdraw.js`, dialog, wrong-account check | a DOM-free unit test of the request flow with a fake `tronWeb`; CSP unchanged on `/admin` |
| **G7** WalletConnect signer | vendored bundle and build script, `WALLETCONNECT_PROJECT_ID`, CSP exception on `/admin` only | bundle check like `wallet-kit:check`; CSP header with and without the id; checkout CSP unchanged; both result shapes of `tron_signTransaction` accepted |
| **G8** Checkout status fields | `tron_network`, `token_contract`, `token_decimals` in `/pay/:id/status`; "Open in a wallet app" link | status JSON test; nothing private added |
| **G9** Google and Apple sign-in | `src/oauth.ts`, migration v10, link and unlink, login, callbacks | fake JWKS and token endpoint; bad `aud`, `iss`, `nonce`, expired token, unverified email refused; no account creation; TOTP still asked; Apple form_post without CSRF header but with state |
| **G10** App API | migration v11, pairing, device tokens with proof of possession, scopes, invoices, approvals, step-up | pairing code single use and expiry; refresh needs the device signature; revoked device gets 401; scopes enforced; approvals only for registered addresses; signature checks as in G5; audit rows |

### App MVP

| PR | Content | Tests |
|---|---|---|
| **A0** `packages/tron-kit` | extract from `scripts/wallet-kit.ts`, rebuild `public/vendor/wallet-kit.js` from it, add tx encode, decode, sign | existing wallet-kit tests pass unchanged; TronLink and Trust Wallet address vectors; tx id and signature vectors checked against TronGrid-signed fixtures |
| **A1** App skeleton, create and import, Nile only | Expo project in `mobile/`, secure storage, onboarding, word check, biometric gate | unit tests for storage wrappers with mocks; a Maestro smoke flow on an emulator in CI |
| **A2** Receive, balances, history | QR, address grouping, history with poisoning filter | parser and filter unit tests; recorded TronGrid fixtures |
| **A3** Send with estimate | local build, fee estimate, refusal when TRX is short, address book, destination checks, scan parser | the QR fixture corpus (every row of 5.7, plus malformed inputs and fuzzing); estimate maths; no float in amount paths (lint rule) |
| **A4** Mainnet and spending policy | network switch, separate Nile path, `ref_block_hash` check, thresholds, daily limit | policy unit tests; a Nile-built transaction is refused by a mainnet wallet |
| **A5** Merchant link | pairing QR, projects, create invoice, approvals of dashboard withdrawals | end to end against a gateway started in CI with `FakeChain` |
| **A6** WalletConnect wallet | Reown WalletKit, strict request filter | refused request types each have a case, including `AccountPermissionUpdateContract` and `approve` |
| **A7** TOTP step-up for large sends | `POST /app/v1/step-up` use | policy with and without a linked account |

### Backup

| PR | Content | Tests |
|---|---|---|
| **B1** Spike | scrypt timing on Hermes on a low-end Android and an older iPhone; the native module for iCloud Keychain sync and Block Store | a short report in this document, parameters chosen |
| **B2** Encrypted cloud backup and restore | format, KDF, iCloud Drive and Drive `appDataFolder` | format test vectors; any changed header byte fails; wrong passphrase fails; missing share fails; restored entropy must derive the stored address |
| **B3** Store readiness | legal templates, listings, privacy forms, review notes, closed testing | checklist in the PR |

Suggested order: G1, G2, G3, G4, G5, G6, G8, then A0 to A3 on Nile, G10 and A5, G7 and A6, A4, A7, G9, then B1 to B3.
WalletConnect (G7) waits until the direct Qirsh Wallet path works, because it brings the only CSP exception.

## 13. Open questions for the owner

1. **Apple organization account.** Wallet apps need one. Will you form an entity, publish under an existing company
   (AQ Pay?), or ship Android first and iOS later?
2. **Where the app lives.** `mobile/` in this repository (shared code, one CI, MIT) or a separate repository?
3. **Brand.** "Qirsh Wallet" for the store listing, or the AQ Pay name with "Powered by Qirsh"?
4. **Address delay.** 24 hours for every new address, with no bypass, also for a brand-new project? Or a shorter delay
   for the first address?
5. **Email.** The gateway sends no email today. Add SMTP for security notices (new address, new device, 2FA changes)?
   It is the strongest notice for a stolen session.
6. **Exchange detection.** Keep the manual "exchange" kind only, or query Tronscan labels (shares addresses with a third
   party)?
7. **Passphrase-only cloud backup** as an opt-in for moving between iPhone and Android, or keep the 12 words as the
   only cross-platform path?
8. **Backup before funds.** Should the app refuse to receive mainnet funds until a backup exists (cloud or words)?
9. **Testnet account path.** `m/44'/195'/1'/0/0` for Nile keeps keys apart but means the same words show a different
   address in TronLink on Nile. Acceptable?
10. **TronGrid key in the app.** Ship one shared key, require the user's own, or read through the linked gateway?
11. **No OTA updates.** Confirm that every app fix goes through store review.
12. **TRON multisig** for merchant wallets (phone plus a second key) as a later milestone?
13. **Checkout QR.** Keep the bare address (works everywhere) or switch to a `tron:` URI with the amount (better for
    Qirsh Wallet, may break some wallets)?
14. **Push notifications** through Expo's push service: acceptable, given that Expo sees device tokens and timing?
15. **Defaults.** Step-up threshold 500 USDT or 2,000 TRX, fee limit cap 40 TRX, dust filter 0.1 USDT or 1 TRX,
    `REQUIRE_2FA=admins` as the default once G1 has shipped?
16. **Who may withdraw on a hosted instance.** Should operator admins be able to prepare withdrawals for merchants'
    projects at all, or only members with `can_withdraw`?
17. **Refund network fee.** The merchant pays the TRX for a refund transfer (current plan). Or should it be deducted
    from the refund?

## Appendix A. Facts checked for this design

| Fact | Source |
|---|---|
| WalletConnect TRON: namespace `tron`, mainnet `tron:0x2b6653dc`, methods `tron_signTransaction` and `tron_signMessage`, `tron_method_version: "v1"` drops the nested transaction format; `tron:0xcd8690dc` appears in the reference examples (Nile) | [Reown TRON RPC reference](https://docs.reown.com/advanced/multichain/rpc-reference/tron-rpc), [WalletConnect TRON chain support](https://docs.walletconnect.com/wallets/chains/tron) |
| Energy unit price cut from 210 to 100 sun in August 2025 | [Cointelegraph](https://cointelegraph.com/news/tron-proposal-789-transaction-fees-vote), [Crypto Briefing](https://cryptobriefing.com/tron-network-fees-halved-energy-price-cut/) |
| Google Play: non-custodial wallets are out of scope of the crypto exchanges and software wallets licensing policy | [Play Console Help](https://support.google.com/googleplay/android-developer/answer/16329703), [Decrypt](https://decrypt.co/335134/google-non-custodial-wallets-exempt-new-crypto-app-rules-play-store) |
| Apple 3.1.5(b): wallet apps only from developers enrolled as an organization | [App Review Guidelines (PDF)](https://developer.apple.com/support/downloads/terms/app-review-guidelines/App-Review-Guidelines-English-UK.pdf), [Apple developer forums](https://developer.apple.com/forums/thread/729821) |
| Trust Wallet send links use `asset`, `address`, `amount` on `trust://` and `https://link.trustwallet.com` | [Trust Wallet deep linking](https://developer.trustwallet.com/developer/develop-for-trust/deeplinking) |

Still to verify (marked **Verify** above): Shasta's WalletConnect chain id; the exact relay origins for the CSP; that
`triggerconstantcontract` includes the dynamic energy penalty; the USDT blacklist function name on mainnet and Nile;
the Trust Wallet TRON asset id format; the `expo-secure-store` access-control flags; the `drive.appdata` verification
status.
