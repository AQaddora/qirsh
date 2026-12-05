<!-- template-note:start -->
> **Template, not legal advice.** This is a starting point for operators of a TronGate instance. It was not written by a lawyer: have it reviewed by a lawyer in your jurisdiction before you publish it, and fill in every placeholder.
<!-- template-note:end -->

# Terms of Service

Effective date: {{EFFECTIVE_DATE}}

These terms govern your use of the payment gateway that {{OPERATOR_NAME}} ("we", "us") runs at {{SERVICE_URL}} (the "Service"). They apply to every merchant, store or organisation that has a project on the Service ("you"), and to every person who signs in to the dashboard on your behalf. By creating invoices or signing in, you accept these terms.

## Who is responsible for what

TronGate, the software, is open-source code published by its author, an individual, under the MIT license. It is provided "as is", with no warranty and no liability. In that role the author runs no instance, sees no instance's data, and has no service relationship with anyone who uses an instance of TronGate or pays through one. Whoever runs {{SERVICE_URL}} does so as its operator, even if they also wrote the software. The author, as author, is not a party to these terms.

This instance is run by {{OPERATOR_NAME}}, the operator. The operator alone is responsible for it: its server, configuration, fees, security and support, the merchants and users it accepts, and the operator's own legal compliance, including anti-money-laundering and know-your-customer checks, sanctions screening and tax.

Each merchant is responsible for their own business and their own compliance, as set out in section 3.

## 1. What the Service does

The Service lets your systems create invoices for payments in USDT (or another TRC-20 token we enable) on the TRON network, shows your customers a hosted checkout page, watches the blockchain for their payments, and notifies your systems through signed webhooks.

The Service does not hold your money. In the default "unique amount" mode, customers pay straight to the wallet address you give us, and we hold no keys at all. In the optional "forwarder" mode, each invoice gets its own deposit address. Funds at that address can only be moved to your project's wallet (and, if a network fee applies, the fee to our fee collector address). We hold one key, for a fee wallet that pays TRX network costs. That key cannot send your funds anywhere else.

We are not a bank, a money transmitter, an exchange or an escrow agent. We do not convert currencies, hold balances for you, or pay out funds.

## 2. Projects and accounts

Each store or app is a "project" with its own wallet address, network, API keys, webhook endpoint and users. Our administrators create projects, set their wallet and network, choose the deposit mode, set any network fee, and can enable, disable or change them. Changes to a project's wallet, network, deposit mode, status and network fee are recorded in an activity log that your project's users can see in the dashboard.

You must:

- give us a TRON wallet address that you control, and keep its keys safe. We never ask for them, and you must never send them to us;
- if our administrator generates a wallet for your project in the dashboard, keep its 12-word recovery phrase and private key safe. They are created in the administrator's browser and only the wallet address reaches our server. We do not store them and cannot show them again or recover them. Whoever holds them controls the funds in that wallet. For large amounts, use a wallet you create yourself, for example in TronLink or on a hardware wallet;
- keep your API keys and webhook signing secret on your servers only, and rotate them if you think they leaked;
- keep the sign-in details of your dashboard users private, and tell us when someone should lose access;
- give accurate information when you sign up and keep it current.

You are responsible for everything done with your API keys and your users' accounts.

## 3. Your responsibilities as a merchant

You sell to your customers, not us. You are responsible for:

- your own terms of sale, refund policy, delivery and customer support;
- refunds. The Service cannot reverse or refund a blockchain payment. If a refund is due, you send it from your wallet;
- the risk that the token issuer freezes funds. Tether, the issuer of USDT, can freeze addresses and the tokens held at them. Neither the operator nor the software can prevent or undo that;
- checking that the amount received covers the order before you deliver, and fulfilling orders only on the `invoice.paid` event;
- identifying your customers where the law requires it (KYC), anti-money-laundering checks, sanctions screening, and record keeping;
- taxes, invoicing and accounting for your sales;
- following consumer protection, data protection and any other laws that apply to your business;
- the content of the data you send us, including descriptions and metadata. Do not put more personal data in invoices than you need.

## 4. Acceptable use

You must follow our [Acceptable Use Policy](/legal/acceptable-use). We may refuse, suspend or close a project that breaks it.

## 5. Fees

We may charge a fee for the Service. If we do, we tell you the amount and how it is collected before it applies to you.

In forwarder mode, we may set a network fee per invoice to cover the TRX we spend moving funds from deposit addresses to your wallet. The fee is collected in USDT (or the token of the invoice) by us, the operator, at our fee collector address. It is set per project (`sweep_fee`, an amount per invoice) and is paid either by you, by deducting it from what your wallet receives (the default), or by your customer, by adding it to the amount they pay, in which case the checkout shows it to them before they pay (`sweep_fee_payer`). We will tell you the fee and who pays it before it applies to your project.

The fee and our fee collector address are fixed into each deposit address when the invoice is created, together with your wallet. As a result:

- over the life of a deposit address, the fee taken from it is either nothing or exactly the fee fixed into it, once, however many payments arrive or however often it is swept;
- the fee can only go to that collector address, and everything else at the address can only go to your wallet;
- no fee is taken from a balance that is not larger than the fee still owed; such a balance goes entirely to your wallet, and the fee stays owed by that address;
- if our collector address cannot receive the token, the fee is skipped and your wallet receives the full balance.

Each invoice shows the fee in its `network_fee` field and what your wallet receives in its `amount_net` field. A change to the fee, to who pays it, or to our collector address applies only to invoices created after the change. When you pay the fee, an invoice must be large enough to leave a minimum amount after the fee.

Customers and you also pay ordinary TRON network costs for the transfers you each send. Those go to the network, not to us.

## 6. Availability and changes to the Service

We try to keep the Service running, but we do not promise that it will be available at all times or free of errors. It depends on the TRON network, on TronGrid (the blockchain data provider we query), on our hosting provider and on the token issuer. Any of these can fail or change.

If the Service is down, payments still reach your wallet or deposit address on-chain. They are detected when the Service catches up. Deposit addresses can also be emptied to your wallet without the Service, as described in the TronGate documentation.

We may change, update or stop features. We will give reasonable notice of changes that reduce what the Service does for you, unless we need to act at once for security or legal reasons.

## 7. Test networks

Projects on test networks (Nile, Shasta) use tokens with no value. Simulated payments exist only on test networks. Do not deliver real goods for testnet payments.

## 8. No warranty

The Service is provided "as is" and "as available". To the extent the law allows, we make no warranties, express or implied, including warranties of merchantability, fitness for a particular purpose and non-infringement. Read the [Risk and Non-custodial Disclaimer](/legal/disclaimer) before you use the Service on mainnet.

## 9. Limitation of liability

To the extent the law allows:

- we are not liable for indirect, incidental, special or consequential losses, or for lost profits, revenue, data or goodwill;
- we are not liable for losses caused by the blockchain, the token issuer, TronGrid, your wallet, your customers' mistakes (such as a wrong network, token or amount), or your own systems;
- our total liability to you for all claims about the Service is limited to the fees you paid us in the three months before the claim arose.

Nothing in these terms limits liability that cannot be limited by law.

## 10. Indemnity

You will cover our reasonable costs and losses from claims by third parties, including your customers and authorities, that arise from your business, your breach of these terms, or your breach of the law.

## 11. Suspension and termination

You can stop using the Service at any time. Ask us to close your project and we will disable it.

We may suspend or close a project, or remove a user, if you break these terms or the Acceptable Use Policy, if the law or an authority requires it, or if we believe your use puts the Service, other merchants or customers at risk. Where we can, we will tell you first and give you a chance to fix the problem.

Closing a project stops new invoices. It does not touch funds already in your wallet. Funds waiting at forwarder deposit addresses can still only be moved to your wallet, and we will sweep them or help you recover them. We may keep records after closure as described in the [Privacy Policy](/legal/privacy).

## 12. Changes to these terms

We may update these terms. We will post the new version here with a new effective date and, for material changes, tell you by email or in the dashboard at least 14 days before they apply. If you keep using the Service after that, the new terms apply.

## 13. Governing law

These terms are governed by the laws of {{OPERATOR_JURISDICTION}}. The courts of {{OPERATOR_JURISDICTION}} have jurisdiction over disputes about them, unless the law where you are based gives you a right to bring proceedings elsewhere.

## 14. Contact

Contact {{OPERATOR_CONTACT}}.
