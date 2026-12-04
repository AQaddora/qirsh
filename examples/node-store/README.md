# Demo store (zero dependencies)

A single-product shop showing the full TronGate integration in about 100 lines:

1. `POST /checkout` creates an invoice **server-side** and redirects to `checkout_url`.
2. `POST /webhooks/trongate` verifies the `TronGate-Signature` header on the **raw body** and marks the order paid.
3. `/orders/:id` is the `success_url` the customer lands on after paying.

```bash
npm run build --prefix ../../sdk
TRONGATE_URL=http://localhost:8080 \
TRONGATE_API_KEY=<API_SECRET_KEY> \
TRONGATE_WEBHOOK_SECRET=<WEBHOOK_SECRET> \
node server.mjs
```

Set the gateway's `WEBHOOK_URL=http://localhost:3000/webhooks/trongate`. With `ALLOW_SIMULATION=true` on a testnet you can mark invoices paid from the dashboard without moving funds.
