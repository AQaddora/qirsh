<!-- template-note:start -->
> **Template, not legal advice.** This is a starting point for operators of a TronGate instance. It was not written by a lawyer: have it reviewed by a lawyer in your jurisdiction before you publish it, and fill in every placeholder.
<!-- template-note:end -->

# Risk and Non-custodial Disclaimer

Effective date: {{EFFECTIVE_DATE}}

This page explains the risks of accepting and sending payments through the gateway that {{OPERATOR_NAME}} runs at {{SERVICE_URL}}, and who is responsible for what. Merchants should read it before they use the Service on mainnet. It is part of the [Terms of Service](/legal/terms).

## The Service is non-custodial

The Service never holds a merchant's wallet keys and never holds customer funds in an account of its own.

- In unique-amount mode, customers pay straight to the merchant's wallet. The Service only watches the blockchain and holds no keys.
- In forwarder mode, each invoice has its own deposit address. A smart contract can move the funds at that address only to the merchant's wallet (and, if a network fee applies, the fixed fee to the operator's fee collector address). The Service holds one key, for a fee wallet that pays TRX network costs. That key cannot redirect customer funds.

Because the Service does not hold funds, it cannot freeze, reverse, refund or return a payment.

## Blockchain payments are final

A transfer on the TRON network cannot be cancelled or reversed once it is confirmed. Nobody can undo it: not the merchant, not the operator, not the software author. An invoice is marked paid only after the transfer is final on the network.

## Wrong network, token or amount

- Send only USDT on TRON (TRC-20) to a checkout address. USDT sent on another network (for example Ethereum or BNB Smart Chain) does not arrive on TRON and is likely lost.
- TRX or other TRC-20 tokens sent to a forwarder deposit address can usually be recovered to the merchant's wallet by hand, at a cost. TRC-10 tokens sent there cannot be recovered.
- In unique-amount mode, the customer must send the exact amount shown, including the extra digits that identify the payment. A different amount, for example from an exchange that deducts a withdrawal fee, is not matched automatically. The merchant can assign it to the invoice by hand or refund it.
- Payments that arrive after an invoice expires, partial payments and duplicate payments are not settled automatically. The merchant decides what to do with them.
- Any address shown outside the official checkout page, for example in an email or a chat, may be fake. Always pay from the checkout link the merchant gave you.

## Forwarder mode costs and risks

- Moving funds from each deposit address to the merchant's wallet costs TRX (roughly 11 to 13 TRX (an estimate) per sweep at current prices, more for the first sweep of an address). Prices change with the TRON network's energy model.
- The operator may charge a network fee per invoice, collected in USDT by the operator. It is either deducted from what the merchant's wallet receives or added to what the customer pays, and in that case shown on the checkout. The fee and the operator's collector address are fixed into each deposit address when the invoice is created. They cannot be raised or redirected afterwards, and the fee is taken at most once per deposit address.
- No fee is taken from a balance that is not larger than the fee still owed: the whole balance goes to the merchant and the fee stays owed. The gateway holds such small balances at the deposit address instead of paying to sweep them.
- If the operator's collector address cannot receive the token, the fee is skipped and the merchant's wallet receives the full balance.
- Sweeps can be delayed when the fee wallet runs low or a daily budget is reached. Funds stay at their deposit address in the meantime and can only go to the merchant's wallet.
- Small leftover balances may be held until someone sweeps them by hand, because sweeping costs more than they are worth.
- Some exchanges do not credit deposits that come from a smart contract. Merchants should use a wallet they control, not an exchange deposit address.
- The forwarder contracts are open source and tested, but they have not been audited by an independent firm. Smart contracts can contain bugs.

## Wallets generated in the dashboard

The dashboard can generate a project's wallet in the administrator's browser: a 12-word recovery phrase, a private key and an address. Only the address is sent to the server. The phrase and key are shown once and cannot be shown again or recovered by the operator or the software. Anyone who obtains them controls the funds in that wallet, and if they are lost, the funds are lost.

The code that generates the wallet is served by the gateway. Someone who controls the server or the administrator's browser could tamper with it. Treat a generated wallet as a convenience for small amounts. For significant value, create the wallet in a wallet app such as TronLink or on a hardware wallet, and give the gateway only its address.

## Testnet and mainnet

Projects on the Nile and Shasta test networks use test tokens that have no value. Simulated payments exist only on test networks. Mainnet uses real USDT and real money. Do not deliver goods for testnet payments, and do not send real funds to a testnet address.

## Refunds

The software does not issue refunds. If a refund is due, the merchant sends it from their own wallet, under their own refund policy. Customers should contact the merchant, not the operator.

## Third-party risks

- **Token issuer.** USDT is issued by Tether. Tether can freeze any address and the USDT held there, including a merchant's wallet or a deposit address. Frozen funds may never be released. This is outside the control of the operator and of the software. The value of USDT can also move away from one US dollar.
- **TRON network.** The network can slow down, fork, change its fees or rules, or stop. Fees are paid in TRX, whose price changes.
- **TronGrid.** The Service reads the blockchain through TronGrid. If TronGrid is down or wrong, payments may be detected late. The funds themselves are not affected.
- **Wallets.** Customers' and merchants' wallets, including browser extensions like TronLink, are outside the Service's control.
- **Hosting.** The server can fail. Payments made while it is down are still on-chain and are detected when it catches up.

## Who is responsible for what

TronGate, the software, is open-source code published by its author, an individual, under the MIT license. It is provided "as is", with no warranty and no liability. In that role the author runs no instance, sees no instance's data, and has no service relationship with anyone who uses an instance of TronGate or pays through one. Whoever runs {{SERVICE_URL}} does so as its operator, even if they also wrote the software.

This instance is run by {{OPERATOR_NAME}}, the operator. The operator alone is responsible for it: its server, configuration, fees, security and support, the merchants and users it accepts, and the operator's own legal compliance, including anti-money-laundering and know-your-customer checks, sanctions screening and tax.

The merchant sells to customers and is responsible for their orders, delivery, refunds and customer support, for checking that a payment covers an order before delivering it, and for the merchant's own compliance with anti-money-laundering, sanctions, tax, accounting and consumer protection law. The software does not perform any of these checks.

## Trademarks

TRON, Tether, USDT and TronLink are trademarks of their respective owners. TronGate and this Service are not affiliated with, endorsed by or sponsored by them. The names are used only to say what the software works with.

## Questions

Contact {{OPERATOR_CONTACT}}.
