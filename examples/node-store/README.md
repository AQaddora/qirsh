# Demo store (zero dependencies)

A single-product shop showing the full Qirsh integration in about 100 lines:

1. `POST /checkout` creates an invoice **server-side** and redirects to `checkout_url`.
2. `POST /webhooks/qirsh` verifies the `Qirsh-Signature` header on the **raw body** and marks the order paid.
3. `/orders/:id` is the `success_url` the customer lands on after paying.

```bash
npm run build --prefix ../../sdk
QIRSH_URL=http://localhost:8080 \
QIRSH_API_KEY=<API_SECRET_KEY> \
QIRSH_WEBHOOK_SECRET=<WEBHOOK_SECRET> \
node server.mjs
```

Set the gateway's `WEBHOOK_URL=http://localhost:3000/webhooks/qirsh`. With `ALLOW_SIMULATION=true` on a testnet you can mark invoices paid from the dashboard without moving funds.
