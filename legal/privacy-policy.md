<!-- template-note:start -->
> **Template, not legal advice.** This is a starting point for operators of a TronGate instance. It was not written by a lawyer: have it reviewed by a lawyer in your jurisdiction (in particular for data protection law), check that it matches how you run your server, and fill in every placeholder.
<!-- template-note:end -->

# Privacy Policy

Effective date: {{EFFECTIVE_DATE}}

This policy explains what data the payment gateway that {{OPERATOR_NAME}} ("we") runs at {{SERVICE_URL}} stores, why, and for how long. It covers merchants and their dashboard users, and the customers who pay on the checkout.

## Who is responsible for what

TronGate, the software, is open-source code published by its author, an individual, under the MIT license. It is provided "as is", with no warranty and no liability. In that role the author runs no instance, sees no instance's data, and has no service relationship with anyone who uses an instance of TronGate or pays through one. Whoever runs {{SERVICE_URL}} does so as its operator, even if they also wrote the software. As author, they receive none of the data described here.

This instance is run by {{OPERATOR_NAME}}, the operator. The operator alone is responsible for it: its server, configuration, fees, security and support, the merchants and users it accepts, and the operator's own legal compliance, including anti-money-laundering and know-your-customer checks, sanctions screening and tax. The operator is the "we" in this policy.

For merchant accounts and dashboard users, we decide what is collected and why, so we are the controller.

For data about a merchant's customers (the people who pay an invoice), the merchant decides what to send us and why. In most cases the merchant is the controller and we process that data on the merchant's behalf. If you paid a merchant through our checkout and have a question about your order or your data, contact the merchant first. We will help them answer you.

## What we store

### Merchant accounts and dashboard users

- For each project: its name, wallet address, network, webhook URL, brand colour and settings.
- For each dashboard user: email address, name, role, the projects they can access, the time of their last sign-in, and a password hash (scrypt). We never store passwords in readable form.
- API keys: we store only a SHA-256 hash of each key, its label and when it was last used. The key itself is shown once, when it is created.
- Sessions: a hash of each session token, the user it belongs to and when it expires, and when the user last confirmed their password for a sensitive action.
- Wallets: only public wallet addresses. When a dashboard user generates a wallet for a project, the recovery phrase and private key are created in their browser and never reach our server. We do not receive, store or log them.

### Activity log

We keep a log of sensitive actions in the dashboard: creating a project; changing a project's wallet, network, deposit mode, status or network fee; rotating a webhook secret; revoking an API key; changing a user's role or access; resetting a password; and wrong passwords entered to confirm such an action. Each entry records the email address and id of the user who acted, their IP address, the time, the project, and the old and new values (for example two wallet addresses or two fee amounts). The log never contains passwords, API keys, webhook secrets or private keys.

Administrators see the whole log. A project's users see that project's entries, without IP addresses. We use it to keep the Service secure, to investigate incidents and disputes, and to show merchants who changed their settings.

### Invoices

For each invoice, the data the merchant's system sends us: the amount, the merchant's order id, a description, any metadata, the success and cancel URLs, and the checkout language. We add the invoice's status, the payment address, and timestamps.

Metadata is never shown to the paying customer. Merchants should not put more personal data in descriptions or metadata than they need.

### Blockchain data

When a payment arrives we record the transaction id, the sending address, the amount and the block time. In forwarder mode we also record the deposit address and the transactions that move funds from it.

This data is public on the TRON blockchain and permanent there. Anyone can see it, and nobody, including us, can delete it from the blockchain. A wallet address is not a name, but it can sometimes be linked to a person.

### Webhook deliveries

For each event we send to a merchant's server: the event payload (which contains the invoice), the time, the number of attempts, the HTTP status code and any error message.

### Logs

The gateway writes application logs (requests, errors, payment and webhook events). Our reverse proxy may log IP addresses, request paths, times and browser user agents. We use logs to run the Service, fix problems and detect abuse.

## What we do not collect

- The checkout and the public pages set no cookies.
- We use no analytics, no tracking pixels, no advertising and no third-party scripts. Pages load only from our own server.
- We never ask for or store the private keys or recovery phrases of any merchant or customer wallet, including wallets generated in the dashboard.
- We do not collect customers' names, emails or card details. A merchant may choose to put such data in an invoice's description or metadata.

## Cookies

The dashboard sets one cookie, `tg_session`, when a user signs in. It keeps the user signed in and is not used for anything else. The dashboard also keeps the id of the last project you opened in your browser's local storage; it never leaves your browser. See the [Cookie Notice](/legal/cookies).

## Why we use the data

- To provide the Service: create invoices, show the checkout, detect payments and send webhooks.
- To keep it secure: authenticate users, confirm sensitive actions, keep the activity log, rate-limit requests and investigate abuse.
- To meet our legal obligations, including record keeping and requests from authorities.
- To contact merchants about their account and changes to the Service.

Where the law requires a legal basis, we rely on the contract with the merchant, our legitimate interest in running a secure service, and our legal obligations.

## Who else sees the data

- TronGrid, the blockchain data provider. Our server asks it about transfers to payment addresses. Customers' browsers do not contact TronGrid through our pages. If a customer uses a wallet such as TronLink on the checkout, that wallet talks to the network directly under its own terms.
- Our hosting provider, which stores the server and its database.
- The merchant's server, which receives webhook events about its own invoices.
- Authorities, when the law requires us to disclose data.

We do not sell data.

## How long we keep it

These are our defaults. We may change them and will update this page when we do.

- Invoices, payments and webhook records: as long as the merchant's project exists, because merchants need them for accounting. When a project is closed we keep them for up to the period our accounting and legal obligations require, then delete them.
- Dashboard user accounts: until the user is removed or the project is closed.
- Sessions: until sign-out or expiry (12 hours by default). A password confirmation lasts 5 minutes and is deleted with the session.
- Activity log: as long as the Service runs, because it is the record of who changed wallets, fees and access. When a project is closed, its entries are kept for as long as our security and legal obligations require, then deleted. The IP addresses in it are kept for the same period.
- Logs: as long as our server's log rotation keeps them, normally no more than 30 days, unless we need them to investigate a specific incident.
- Backups: copies of the database are kept for a limited time and then overwritten.

Blockchain data stays on the blockchain whatever we do.

## Security

Dashboard sessions use HttpOnly, SameSite=Strict cookies, every change needs an extra header against cross-site requests, sign-in is rate-limited, sensitive actions need the password again, and pages run under a strict content security policy. Traffic to the Service should be encrypted with HTTPS. No system is perfectly secure; tell us at once if you think an account was compromised.

## Your rights

Depending on where you live, you may have the right to access, correct, delete or export your data, to object to or restrict how it is used, and to complain to a data protection authority. Merchants and dashboard users can contact us directly. Customers of a merchant should usually contact the merchant, who controls their data. We cannot delete data from the blockchain.

## Changes

We will post any changes here with a new effective date.

## Contact

Contact {{OPERATOR_CONTACT}}. This policy is governed by the laws of {{OPERATOR_JURISDICTION}}.
