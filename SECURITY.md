# Security policy

Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories). Don't open a public issue. We aim to acknowledge reports within 72 hours.

In scope: anything that could mark an invoice paid without the matching on-chain payment, forge or replay webhooks, leak the API key or webhook secret, cause XSS on the checkout or dashboard, or bypass auth.

Operator checklist: serve over HTTPS, keep `API_SECRET_KEY` and `WEBHOOK_SECRET` at 32+ random bytes, keep `ALLOW_SIMULATION=false` in production, set `TRUST_PROXY=true` only behind a proxy you control, and back up the database.
