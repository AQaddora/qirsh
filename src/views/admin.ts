import type { Config } from "../config.js";
import { brandMark, esc, layout } from "./html.js";

export function adminPage(config: Config) {
  const body = `
<div class="login" id="login">
  <form class="login-card" id="login-form" autocomplete="off">
    ${brandMark(config)}
    <h1>Merchant dashboard</h1>
    <p>Enter your <code>API_SECRET_KEY</code>. It stays in this browser tab only.</p>
    <input type="password" id="key" placeholder="sk_…" required autofocus>
    <button class="btn btn-primary" type="submit">Unlock</button>
    <p class="err" id="login-err" hidden></p>
  </form>
</div>

<div class="app" id="app" hidden>
  <header class="bar">
    ${brandMark(config)}
    <div class="bar-meta">
      <span class="pill ${config.network === "mainnet" ? "pill-live" : "pill-test"}">${config.network === "mainnet" ? "Live · mainnet" : `Test · ${esc(config.network)}`}</span>
      <code class="addr-short" title="${esc(config.merchantAddress)}">${esc(config.merchantAddress.slice(0, 6))}…${esc(config.merchantAddress.slice(-6))}</code>
      <button class="btn btn-sm btn-primary" id="new-invoice">+ New invoice</button>
      <button class="btn btn-sm btn-ghost" id="logout" title="Lock">Lock</button>
    </div>
  </header>

  <main class="wrap">
    <section class="stats" id="stats">
      <div class="stat"><span>Total received</span><strong id="s-volume">–</strong><em id="s-count"></em></div>
      <div class="stat"><span>Last 24 hours</span><strong id="s-24h">–</strong><em id="s-24h-count"></em></div>
      <div class="stat"><span>Open invoices</span><strong id="s-open">–</strong><em>awaiting payment</em></div>
      <div class="stat"><span>Conversion</span><strong id="s-conv">–</strong><em id="s-total"></em></div>
    </section>

    <nav class="tabs" role="tablist">
      <button class="tab active" data-tab="invoices">Invoices</button>
      <button class="tab" data-tab="transfers">Transfers</button>
      <button class="tab" data-tab="webhooks">Webhooks</button>
      <button class="tab" data-tab="integrate">Integrate</button>
    </nav>

    <section class="panel" data-panel="invoices">
      <div class="panel-head">
        <div class="filters" id="filters">
          <button class="filter active" data-status="">All</button>
          <button class="filter" data-status="pending">Pending</button>
          <button class="filter" data-status="confirming">Confirming</button>
          <button class="filter" data-status="paid">Paid</button>
          <button class="filter" data-status="expired">Expired</button>
        </div>
        <div class="panel-tools"><span class="live" id="live" title="Chain watcher status"><i></i>Live</span><button class="btn btn-xs btn-ghost" id="export">Export CSV</button></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Invoice</th><th>Order</th><th class="r">Amount</th><th>Status</th><th>Created</th><th></th></tr></thead>
        <tbody id="invoices"></tbody>
      </table></div>
      <p class="empty" id="invoices-empty" hidden>No invoices yet. Create one to see the checkout.</p>
    </section>

    <section class="panel" data-panel="transfers" hidden>
      <p class="panel-note">Incoming ${esc(config.token.symbol)} transfers seen on-chain. <b>Unmatched</b> transfers didn't fit any invoice (wrong amount or too late). Reconcile them manually.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Transaction</th><th>From</th><th class="r">Amount</th><th>Invoice</th><th>Time</th></tr></thead>
        <tbody id="transfers"></tbody>
      </table></div>
      <p class="empty" id="transfers-empty" hidden>No transfers seen yet.</p>
    </section>

    <section class="panel" data-panel="webhooks" hidden>
      <p class="panel-note" id="wh-note"></p>
      <div class="table-wrap"><table>
        <thead><tr><th>Event</th><th>Invoice</th><th>Status</th><th>Attempts</th><th>Last result</th><th></th></tr></thead>
        <tbody id="webhooks"></tbody>
      </table></div>
      <p class="empty" id="webhooks-empty" hidden>No webhook events yet.</p>
    </section>

    <section class="panel" data-panel="integrate" hidden>
      <div class="integrate">
        <div>
          <h3>1 · Create an invoice from your backend</h3>
<pre><code id="snippet-create"></code></pre>
          <h3>2 · Redirect the customer</h3>
          <p>Send the shopper to <code>checkout_url</code> from the response. The hosted page handles QR codes, TronLink, the countdown and live status.</p>
          <h3>3 · Fulfil the order from the webhook</h3>
<pre><code>// Verify the TronGate-Signature header on the raw body, then:
const inv = event.data.invoice;
if (event.type === "invoice.paid" &amp;&amp; cents(inv.amount_paid ?? inv.amount) &gt;= cents(order.total)) {
  markOrderPaid(inv.order_id); // idempotent: webhooks can be delivered more than once
}</code></pre>
          <p>Use the SDK in <code>sdk/</code>, or point your coding agent at the skills in <code>skills/</code>.</p>
        </div>
      </div>
    </section>
  </main>
</div>

<dialog id="assign-dlg">
  <form method="dialog" id="assign-form" class="dlg">
    <h3>Assign transfer to an invoice</h3>
    <p class="dim" id="assign-info"></p>
    <label>Invoice ID or order ID<input name="invoice_id" required maxlength="128" placeholder="inv_… or ORDER-1001"></label>
    <p class="dim small">The invoice will be marked <b>paid</b> with this transaction and an <code>invoice.paid</code> webhook is sent. The amount actually received is recorded as <code>amount_paid</code>.</p>
    <p class="err" id="assign-err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button class="btn btn-primary" value="assign">Assign &amp; mark paid</button>
    </div>
  </form>
</dialog>
<dialog id="dlg">
  <form method="dialog" id="dlg-form" class="dlg">
    <h3>New invoice</h3>
    <label>Amount (${esc(config.token.symbol)})<input name="amount" inputmode="decimal" placeholder="25.00" required pattern="^(0|[1-9]\\d*)(\\.\\d{1,${config.token.decimals}})?$"></label>
    <label>Order ID <small>(optional)</small><input name="order_id" placeholder="ORDER-1001" maxlength="128"></label>
    <label>Description <small>(optional)</small><input name="description" placeholder="2× Hoodie" maxlength="500"></label>
    <p class="err" id="dlg-err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button class="btn btn-primary" id="dlg-submit" value="create">Create &amp; open checkout</button>
    </div>
  </form>
</dialog>
<div class="toast" id="toast" role="status"></div>`;

  return layout(config, {
    title: `Dashboard · ${config.brand.name}`,
    css: ["admin.css"],
    js: ["admin.js"],
    body,
    bodyAttrs: `data-public-url="${esc(config.publicUrl)}" data-symbol="${esc(config.token.symbol)}" data-simulation="${config.allowSimulation ? "1" : ""}"`,
  });
}
