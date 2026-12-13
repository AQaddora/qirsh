import type { Config } from "../config.js";
import { esc, gatewayMark, layout } from "./html.js";
import { securityDialogs } from "./wallet.js";

const dialog = (id: string, title: string, inner: string, submit: string, extraClass = "") => `
<dialog id="${id}">
  <form method="dialog" class="dlg ${extraClass}" data-form="${id}">
    <h3>${title}</h3>
    ${inner}
    <p class="err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button class="btn btn-primary" value="submit">${submit}</button>
    </div>
  </form>
</dialog>`;

const networkOptions = `<option value="mainnet">Mainnet (real USDT)</option><option value="nile">Nile testnet</option><option value="shasta">Shasta testnet</option>`;

export function adminPage(config: Config) {
  const body = `
<div class="login" id="login" hidden>
  <form class="login-card" id="login-form">
    <span class="login-stitch" aria-hidden="true"></span>
    ${gatewayMark(config)}
    <h1>Sign in</h1>
    <p>Merchant and admin dashboard.</p>
    <label class="fl">Email<input type="email" name="email" autocomplete="username" required autofocus></label>
    <label class="fl">Password<input type="password" name="password" autocomplete="current-password" required></label>
    <button class="btn btn-primary" type="submit">Sign in</button>
    <p class="err" id="login-err" hidden></p>
    ${
      config.site.legalPages
        ? `<p class="login-legal">By signing in you agree to the <a href="/legal/terms">Terms</a>. See the <a href="/legal/privacy">Privacy Policy</a>.</p>`
        : ""
    }
  </form>
</div>

<div class="app" id="app" hidden>
  <header class="bar">
    <div class="bar-left">
      ${gatewayMark(config)}
      <div class="switcher" id="switcher">
        <select id="project-select" aria-label="Project"></select>
      </div>
    </div>
    <div class="bar-meta">
      <span class="pill" id="net-pill"></span>
      <code class="addr-short" id="addr-short"></code>
      <button class="btn btn-sm btn-primary" id="new-invoice" data-project-only>+ New invoice</button>
      <button class="btn btn-sm btn-ghost" id="admin-toggle" data-admin-only hidden>Admin</button>
      <div class="menu">
        <button class="btn btn-sm btn-ghost" id="user-btn"><span class="avatar" id="avatar"></span><span id="user-name"></span></button>
        <div class="menu-pop" id="user-menu" hidden>
          <div class="menu-head"><b id="menu-email"></b><span id="menu-role" class="dim"></span></div>
          <button data-action="change-password">Change password</button>
          <button data-action="logout">Sign out</button>
        </div>
      </div>
    </div>
  </header>

  <!-- ===================== project view ===================== -->
  <main class="wrap" id="project-view" hidden>
    <div class="project-head">
      <div><h1 id="project-name"></h1><p class="dim" id="project-sub"></p></div>
      <div class="head-pills"><span class="live warn" id="sweep-pill" hidden><i></i>Sweeps</span><span class="live" id="live" title="Chain watcher status"><i></i>Live</span></div>
    </div>
    <section class="stats" id="stats">
      <div class="stat"><span>Total received</span><strong id="s-volume">–</strong><em id="s-count"></em></div>
      <div class="stat"><span>Last 24 hours</span><strong id="s-24h">–</strong><em id="s-24h-count"></em></div>
      <div class="stat"><span>Open invoices</span><strong id="s-open">–</strong><em>awaiting payment</em></div>
      <div class="stat"><span>Conversion</span><strong id="s-conv">–</strong><em id="s-total"></em></div>
    </section>

    <nav class="tabs" role="tablist" id="project-tabs">
      <button class="tab active" data-tab="invoices">Invoices</button>
      <button class="tab" data-tab="transfers">Transfers</button>
      <button class="tab" data-tab="payouts">Payouts</button>
      <button class="tab" data-tab="webhooks">Webhooks</button>
      <button class="tab" data-tab="settings">Settings</button>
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
        <div class="panel-tools"><button class="btn btn-xs btn-ghost" id="export">Export CSV</button></div>
      </div>
      <p class="banner" id="budget-banner" hidden></p>
      <p class="banner" id="feepayer-banner" hidden>No fee wallet key is configured on the server. Payments are still detected and safe at their deposit addresses; sweeps wait until <code>FEE_PAYER_PRIVATE_KEY</code> is set.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Invoice</th><th>Order</th><th class="r">Amount</th><th>Status</th><th data-sweep-col hidden>Sweep</th><th>Created</th><th></th></tr></thead>
        <tbody id="invoices"></tbody>
      </table></div>
      <p class="empty" id="invoices-empty" hidden>No invoices yet. Create one to see the checkout.</p>
    </section>

    <section class="panel" data-panel="transfers" hidden>
      <p class="panel-note">Incoming transfers seen on-chain for this project's wallet and its customer addresses. <b>Unmatched</b> transfers didn't fit any invoice (wrong amount, too late, or sent to a customer address with no open invoice). Reconcile them manually: a receipt at a customer address can only be attached to an invoice of the same address, and stays held there until then.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Transaction</th><th>From</th><th class="r">Amount</th><th>Invoice</th><th>Time</th></tr></thead>
        <tbody id="transfers"></tbody>
      </table></div>
      <p class="empty" id="transfers-empty" hidden>No transfers seen yet.</p>
    </section>

    <section class="panel panel-pad" data-panel="payouts" hidden>
      <div class="card-form" id="payouts-card"><p class="dim small">Loading…</p></div>
      <div class="card-form" id="payout-report" hidden></div>
    </section>

    <section class="panel" data-panel="webhooks" hidden>
      <div class="panel-head"><p class="panel-note" id="wh-note"></p><div class="panel-tools"><button class="btn btn-xs btn-ghost" id="wh-test">Send test event</button></div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Event</th><th>Invoice</th><th>Status</th><th>Attempts</th><th>Last result</th><th></th></tr></thead>
        <tbody id="webhooks"></tbody>
      </table></div>
      <p class="empty" id="webhooks-empty" hidden>No webhook events yet.</p>
    </section>

    <section class="panel panel-pad" data-panel="settings" hidden>
      <div class="settings">
        <form class="card-form" id="general-form">
          <h3>General</h3>
          <p class="dim small">Your store name and colour appear on the hosted checkout.</p>
          <label class="fl">Project name<input name="name" maxlength="80" required></label>
          <div class="row2">
            <label class="fl">Brand colour<input name="brand_color" type="color" value="#007a3d"></label>
            <label class="fl">Invoice lifetime (minutes)<input name="invoice_ttl_minutes" type="number" min="5" max="1440" required></label>
          </div>
          <div class="form-actions"><button class="btn btn-sm btn-primary">Save</button></div>
        </form>

        <form class="card-form" id="webhook-form">
          <h3>Webhook</h3>
          <p class="dim small">We POST signed <code>invoice.paid</code>, <code>invoice.confirming</code> and <code>invoice.expired</code> events here.</p>
          <label class="fl">Endpoint URL<input name="webhook_url" type="url" placeholder="https://shop.example/webhooks/qirsh" maxlength="2048"></label>
          <label class="fl">Signing secret
            <div class="secret"><code id="wh-secret" data-masked="1">••••••••••••••••••••</code>
              <button type="button" class="btn btn-xs btn-ghost" data-action="reveal-secret">Reveal</button>
              <button type="button" class="btn btn-xs btn-ghost" data-action="copy-secret">Copy</button>
              <button type="button" class="btn btn-xs btn-ghost" data-action="rotate-secret">Rotate</button>
            </div>
          </label>
          <div class="form-actions"><button type="button" class="btn btn-sm btn-ghost" data-action="test-webhook">Send test event</button><button class="btn btn-sm btn-primary">Save</button></div>
        </form>

        <div class="card-form">
          <div class="card-head"><h3>API keys</h3><button type="button" class="btn btn-xs btn-primary" data-action="new-key">+ New key</button></div>
          <p class="dim small">Use a key from your store's backend only. Never put it in browser code.</p>
          <div class="table-wrap flat"><table>
            <thead><tr><th>Key</th><th>Label</th><th>Last used</th><th></th></tr></thead>
            <tbody id="keys"></tbody>
          </table></div>
        </div>

        <div class="card-form">
          <div class="card-head"><h3>Wallet</h3><span><button type="button" class="btn btn-xs btn-ghost" data-action="change-wallet" data-admin-only hidden>Change wallet…</button> <button type="button" class="btn btn-xs btn-ghost" data-action="edit-project" data-admin-only hidden>Edit</button></span></div>
          <p class="dim small">Payments go straight to this address. Qirsh never holds keys or funds.</p>
          <dl class="kv" id="wallet-kv"></dl>
        </div>

        <div class="card-form" id="mode-card">
          <h3>How customers pay</h3>
          <p class="dim small" id="mode-env" hidden>Set by <code>DEPOSIT_MODE</code> in the server environment.</p>
          <label class="radio"><input type="radio" name="deposit_mode" value="amount"> <span><b>Unique amount</b> (default)<br><span class="dim small">One wallet. Each invoice asks for a slightly different amount (for example 49.907423). No keys on the server.</span></span></label>
          <label class="radio"><input type="radio" name="deposit_mode" value="forwarder"> <span><b>Address per invoice</b> (forwarder)<br><span class="dim small">Each invoice gets its own deposit address and a round amount. Funds can only be swept to this project's wallet.</span></span></label>
          <div class="forwarder-info" id="forwarder-info">
            <ul class="checks-list" id="forwarder-checks"></ul>
            <dl class="kv" id="forwarder-kv"></dl>
            <p class="note small" id="forwarder-notice"></p>
            <p class="dim small">Measured on Nile without staked energy, a sweep cost the fee wallet 7.3 TRX for a new address without a fee, about 11 TRX with a fee, and 2.9 TRX for a returning customer's address (flush only). See the cost table in the docs. Small balances that did not pay an invoice are held at their address until someone presses <b>Sweep now</b>.</p>
            <div class="fee-settings" id="collect-settings">
              <h4>Addresses and sweeping</h4>
              <p class="dim small" id="collect-note"></p>
              <div data-admin-only hidden>
                <label class="check"><input type="checkbox" id="customer-addresses"> One address per customer (invoices created with <code>customer_ref</code>)</label>
                <label class="fl">Sweeping<select id="sweep-policy"><option value="immediate">Right after each payment (default)</option><option value="deferred">Hold paid funds until a payout</option></select></label>
                <div class="row2">
                  <label class="fl">Automatic payout at held total<input id="auto-payout-amount" inputmode="decimal" maxlength="40" placeholder="off"></label>
                  <label class="fl">or at held addresses<input id="auto-payout-addresses" type="number" min="1" max="10000" placeholder="off"></label>
                </div>
                <div class="form-actions"><button type="button" class="btn btn-sm btn-ghost" data-action="save-collection">Save</button></div>
              </div>
            </div>
            <div class="fee-settings" id="fee-settings">
              <h4>Network fee</h4>
              <p class="dim small" id="fee-note"></p>
              <div class="row2" data-admin-only hidden>
                <label class="fl">Fee per invoice<input id="sweep-fee" inputmode="decimal" maxlength="40" placeholder="default"></label>
                <label class="fl">Paid by<select id="sweep-fee-payer"><option value="merchant">The store (deducted from the payout)</option><option value="customer">The customer (added to the amount)</option></select></label>
              </div>
              <div class="form-actions" data-admin-only hidden><button type="button" class="btn btn-sm btn-ghost" data-action="save-fee">Save fee</button></div>
            </div>
            <p class="dim small" id="forwarder-wallet-note" hidden>Changing the wallet only affects new invoices: existing invoices and customer addresses keep paying the wallet they were created with. Returning customers get a new address for the new wallet.</p>
          </div>
          <div class="form-actions" data-admin-only hidden><button type="button" class="btn btn-sm btn-primary" data-action="save-mode" id="save-mode">Save</button></div>
        </div>

        <div class="card-form">
          <h3>Team</h3>
          <p class="dim small">People who can see and manage this project's payments.</p>
          <ul class="people" id="members"></ul>
        </div>
      </div>
    </section>

    <section class="panel" data-panel="integrate" hidden>
      <div class="integrate">
        <div>
          <h3>1 · Create an invoice from your backend</h3>
<pre><code id="snippet-create"></code></pre>
          <h3>2 · Redirect the customer</h3>
          <p>Send the shopper to <code>checkout_url</code> from the response. The hosted page handles QR codes, TronLink, the countdown and live status.</p>
          <h3>3 · Fulfil the order from the webhook</h3>
<pre><code>// Verify the Qirsh-Signature header on the raw body, then:
const inv = event.data.invoice;
if (event.type === "invoice.paid" &amp;&amp; cents(inv.amount_paid ?? inv.amount) &gt;= cents(order.total)) {
  markOrderPaid(inv.order_id); // idempotent: webhooks can be delivered more than once
}</code></pre>
          <p>Use the SDK in <code>sdk/</code>, or point your coding agent at the skills in <code>skills/</code> of the Qirsh repo.</p>
        </div>
      </div>
    </section>
  </main>

  <main class="wrap" id="empty-view" hidden>
    <div class="empty-state">
      <h2>No projects yet</h2>
      <p class="dim" id="empty-text">An admin needs to add you to a project.</p>
      <button class="btn btn-primary" data-action="new-project" data-admin-only hidden>+ Create the first project</button>
    </div>
  </main>

  <!-- ===================== admin console ===================== -->
  <main class="wrap" id="admin-view" hidden>
    <div class="project-head">
      <div><h1>Admin</h1><p class="dim">Projects, wallets and the people who run them.</p></div>
      <span class="live" id="live-admin" title="Chain watcher status"><i></i>Live</span>
    </div>
    <nav class="tabs" role="tablist" id="admin-tabs">
      <button class="tab active" data-atab="projects">Projects</button>
      <button class="tab" data-atab="users">Users</button>
      <button class="tab" data-atab="fee-wallet">Fee wallet</button>
      <button class="tab" data-atab="activity">Activity</button>
    </nav>
    <section class="panel" data-apanel="projects">
      <div class="panel-head"><p class="panel-note">Each project is one store or app: its own wallet, API keys, webhook and team.</p>
        <div class="panel-tools"><button class="btn btn-xs btn-primary" data-action="new-project">+ New project</button></div></div>
      <div class="project-grid" id="admin-projects"></div>
    </section>
    <section class="panel" data-apanel="users" hidden>
      <div class="panel-head"><p class="panel-note">Admins see every project. Members only see the projects they're added to.</p>
        <div class="panel-tools"><button class="btn btn-xs btn-primary" data-action="new-user">+ New user</button></div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>User</th><th>Role</th><th>Projects</th><th>Last sign-in</th><th></th></tr></thead>
        <tbody id="admin-users"></tbody>
      </table></div>
    </section>
    <section class="panel panel-pad" data-apanel="fee-wallet" hidden>
      <p class="panel-note">Forwarder mode only. The fee wallet pays TRX for sweeps and can send funds nowhere but each project's own wallet (plus each invoice's network fee to your fee collector). Keep a small TRX float in it and nothing else.</p>
      <div class="card-form" id="fee-wallet-card"></div>
      <form class="card-form" id="rate-form">
        <h3>TRX price</h3>
        <p class="dim small">Used only to recommend a network fee and to compare fees collected with TRX spent. Qirsh asks no price service: enter what one TRX costs in the payment token (for example 0.28). Leave empty to use <code>TRX_USDT_RATE</code>.</p>
        <label class="fl">1 TRX =<input name="trx_usdt_rate" inputmode="decimal" maxlength="40" placeholder="not set"></label>
        <p class="dim small" id="rate-source"></p>
        <div class="form-actions"><button class="btn btn-sm btn-primary">Save</button></div>
      </form>
    </section>
    <section class="panel" data-apanel="activity" hidden>
      <p class="panel-note">Who changed wallets, networks, modes, secrets, keys and users, and when. Secrets are never recorded.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>When</th><th>Who</th><th>Project</th><th>What</th><th>Change</th></tr></thead>
        <tbody id="admin-activity"></tbody>
      </table></div>
    </section>
  </main>
</div>

${dialog(
  "invoice-dlg",
  "New invoice",
  `<label>Amount (<span data-symbol>USDT</span>)<input name="amount" inputmode="decimal" placeholder="25.00" required pattern="^(0|[1-9]\\d*)(\\.\\d{1,6})?$"></label>
    <label>Order ID <small>(optional)</small><input name="order_id" placeholder="ORDER-1001" maxlength="128"></label>
    <label>Description <small>(optional)</small><input name="description" placeholder="2× Hoodie" maxlength="500"></label>`,
  "Create &amp; open checkout",
)}
${dialog(
  "assign-dlg",
  "Assign transfer to an invoice",
  `<p class="dim" data-info></p>
    <label>Invoice ID or order ID<input name="invoice_id" required maxlength="128" placeholder="inv_… or ORDER-1001"></label>
    <p class="dim small">The invoice will be marked <b>paid</b> with this transaction and an <code>invoice.paid</code> webhook is sent. The amount actually received is recorded as <code>amount_paid</code>.</p>`,
  "Assign &amp; mark paid",
)}
${dialog(
  "project-dlg",
  "New project",
  `<label>Project name<input name="name" required maxlength="80" placeholder="My Store"></label>
    <div class="row2">
      <label>Network<select name="network">${networkOptions}</select></label>
      <label>Status<select name="status"><option value="active">Active</option><option value="disabled">Disabled</option></select></label>
    </div>
    <fieldset data-create-only class="wallet-choice"><legend>Wallet that receives payments</legend>
      <label class="radio"><input type="radio" name="wallet_mode" value="generate" checked> <span><b>Generate a new wallet</b><br><span class="dim small">Created in this browser. You'll write down a 12-word recovery phrase. Only the address is sent to the server.</span></span></label>
      <label class="radio"><input type="radio" name="wallet_mode" value="existing"> <span><b>Use an existing address</b><br><span class="dim small">From TronLink, a hardware wallet or another TRON wallet you control. Best for large amounts.</span></span></label>
      <label data-existing hidden>TRON address<input name="merchant_address" pattern="^T[1-9A-HJ-NP-Za-km-z]{33}$" placeholder="T…" spellcheck="false" autocomplete="off" maxlength="34"></label>
      <p class="note small" data-generated hidden></p>
    </fieldset>
    <div class="wallet-line" data-edit-only hidden><span class="dim">Wallet</span><code data-wallet></code><button type="button" class="btn btn-xs btn-ghost" data-action="change-wallet">Change wallet…</button></div>
    <label data-create-only>Webhook URL <small>(optional)</small><input name="webhook_url" type="url" placeholder="https://shop.example/webhooks/qirsh"></label>
    <label class="check"><input type="checkbox" name="allow_simulation"> Allow simulated payments (testnets only)</label>
    <fieldset data-create-only><legend>Project user</legend>
      <div class="row2">
        <label>Email<input name="owner_email" type="email" placeholder="owner@store.com"></label>
        <label>Name <small>(optional)</small><input name="owner_name" maxlength="80"></label>
      </div>
      <p class="dim small">They'll sign in here to see this project's payments. An existing user is simply added to the project.</p>
    </fieldset>`,
  "Save",
)}
${dialog(
  "user-dlg",
  "New user",
  `<label data-create-only>Email<input name="email" type="email" required></label>
    <div class="row2">
      <label>Name<input name="name" maxlength="80"></label>
      <label>Role<select name="role"><option value="member">Member</option><option value="admin">Admin</option></select></label>
    </div>
    <fieldset><legend>Projects</legend><div class="checks" data-projects></div></fieldset>
    <label class="check" data-edit-only><input type="checkbox" name="disabled"> Disabled (cannot sign in)</label>`,
  "Save",
)}
${dialog(
  "password-dlg",
  "Change password",
  `<label>Current password<input name="current_password" type="password" autocomplete="current-password" required></label>
    <label>New password <small>(12+ characters)</small><input name="new_password" type="password" autocomplete="new-password" minlength="12" required></label>`,
  "Change password",
)}
${dialog(
  "recover-dlg",
  "Recover from a deposit address",
  `<p class="dim small" data-info></p>
    <label>Asset<select name="kind"><option value="trx">TRX</option><option value="token">Another TRC-20 token</option></select></label>
    <label>Token contract <small>(for a token)</small><input name="token" pattern="^T[1-9A-HJ-NP-Za-km-z]{33}$" placeholder="T…" spellcheck="false" autocomplete="off"></label>
    <p class="dim small">Sends one transaction from the fee wallet. The funds can only go to the invoice's wallet.</p>`,
  "Recover",
)}
${dialog("key-dlg", "New API key", `<label>Label <small>(optional)</small><input name="label" maxlength="60" placeholder="Production server"></label>`, "Create key")}

<dialog id="reveal-dlg">
  <form method="dialog" class="dlg">
    <h3 data-title>Save this now</h3>
    <p class="dim small" data-note>This is shown only once.</p>
    <div class="reveal-list" data-items></div>
    <div class="dlg-actions"><button class="btn btn-primary" value="ok">I've saved it</button></div>
  </form>
</dialog>
${securityDialogs()}
<div class="toast" id="toast" role="status"></div>`;

  return layout(config, {
    title: `Dashboard · ${config.brand.name}`,
    css: ["admin.css", "wallet.css"],
    js: ["vendor/wallet-kit.js", "security.js", "wallet.js", "admin.js"],
    body,
    bodyAttrs: `data-public-url="${esc(config.publicUrl)}"`,
  });
}
