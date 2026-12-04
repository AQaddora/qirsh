import type { Config } from "../config.js";
import type { invoiceToPublicJson } from "../serialize.js";
import { brandMark, esc, layout } from "./html.js";

type PublicInvoice = ReturnType<typeof invoiceToPublicJson>;

const copyIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;

export function checkoutPage(config: Config, inv: PublicInvoice) {
  const [whole, frac = ""] = inv.amount_due.split(".");
  // Highlight the trailing "fingerprint" digits that identify this payment.
  const fracShown = frac.padEnd(Math.min(config.token.decimals, 6), "0");
  const head = fracShown.slice(0, 2);
  const tail = fracShown.slice(2);
  const isTestnet = config.network !== "mainnet";

  const body = `
<div class="bg"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="grid"></div></div>
<main class="shell">
  <header class="top">
    ${brandMark(config)}
    <span class="secure"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>Secure checkout</span>
  </header>

  <section class="card" id="card" data-status="${esc(inv.status)}">
    ${isTestnet ? `<div class="testnet">Testnet · ${esc(config.network)} · no real funds</div>` : ""}

    <div class="view view-pay">
      ${inv.description ? `<p class="desc">${esc(inv.description)}</p>` : ""}
      <div class="amount-label">Send exactly</div>
      <button class="amount" data-copy="${esc(inv.amount_due)}" title="Copy amount">
        <span class="num">${esc(whole)}${fracShown ? `.<span>${esc(head)}</span><mark>${esc(tail)}</mark>` : ""}</span>
        <span class="ccy">${esc(inv.currency)}</span>
        <span class="copy-ico">${copyIcon}</span>
      </button>
      <div class="chips">
        <span class="chip chip-net"><i class="dot"></i>TRON · TRC-20</span>
        <span class="chip" id="timer" aria-live="polite">--:--</span>
      </div>
      <p class="hint">The highlighted digits identify your payment. Sending a different amount can delay confirmation.</p>

      <div class="qr-wrap">
        <div class="qr"><img src="/pay/${esc(inv.id)}/qr.svg" alt="QR code for the payment address" width="200" height="200"><span class="qr-logo">₮</span></div>
      </div>
      <div class="timebar" aria-hidden="true"><i id="ring"></i></div>

      <div class="field">
        <label>To this ${esc(inv.currency)} (TRC-20) address</label>
        <button class="addr" data-copy="${esc(inv.pay_address)}" title="Copy address">
          <code>${esc(inv.pay_address)}</code><span class="copy-ico">${copyIcon}</span>
        </button>
      </div>

      <button class="btn btn-primary" id="tronlink" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h18v12H3z"/><path d="M16 13h2"/><path d="M3 7l3-4h12l3 4"/></svg>
        Pay with TronLink
      </button>

      <ol class="steps">
        <li class="step" data-step="pending"><i></i>Waiting for payment</li>
        <li class="step" data-step="confirming"><i></i>Confirming on TRON</li>
        <li class="step" data-step="paid"><i></i>Payment complete</li>
      </ol>
      ${inv.cancel_url ? `<a class="link-muted" href="${esc(inv.cancel_url)}">Cancel and return to store</a>` : ""}
    </div>

    <div class="view view-confirming">
      <div class="spinner"><span></span><span></span><span></span></div>
      <h2>Payment detected</h2>
      <p>Your transaction is on the TRON network and is being confirmed. This usually takes under a minute. You can keep this page open.</p>
    </div>

    <div class="view view-paid">
      <div class="check"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div>
      <h2>Payment received</h2>
      <p class="paid-amt">${esc(inv.amount_due)} ${esc(inv.currency)}</p>
      <a class="link-muted" id="txlink" target="_blank" rel="noopener noreferrer" ${inv.tx_url ? `href="${esc(inv.tx_url)}"` : "hidden"}>View transaction ↗</a>
      <a class="btn btn-primary" id="return" hidden>Return to store</a>
      <p class="redirect-note" id="redirect-note" hidden>Redirecting you back…</p>
    </div>

    <div class="view view-expired">
      <div class="clock"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></div>
      <h2>This invoice expired</h2>
      <p>Don't send funds to it. If you already paid, contact the store with your transaction ID. Payments sent before the deadline are still credited automatically.</p>
      ${inv.cancel_url ? `<a class="btn btn-ghost" href="${esc(inv.cancel_url)}">Back to store</a>` : ""}
    </div>
  </section>

  <footer class="foot">Non-custodial · funds go straight to the merchant's wallet · Powered by <a href="https://github.com/AQaddora/usdt-payment-gateway" target="_blank" rel="noopener noreferrer">TronGate</a></footer>
  <div class="toast" id="toast" role="status"></div>
</main>`;

  return layout(config, {
    title: `Pay ${inv.amount_due} ${inv.currency} · ${config.brand.name}`,
    css: ["checkout.css"],
    js: ["checkout.js"],
    body,
    bodyAttrs: `data-invoice="${esc(inv.id)}" data-expires="${esc(inv.expires_at)}" data-server-time="${esc(inv.server_time)}" data-amount="${esc(inv.amount_due)}" data-address="${esc(inv.pay_address)}" data-decimals="${config.token.decimals}" data-contract="${esc(config.token.contract)}" data-network="${esc(config.network)}"`,
  });
}

export function notFoundPage(config: Config) {
  return layout(config, {
    title: `Invoice not found · ${config.brand.name}`,
    css: ["checkout.css"],
    body: `<div class="bg"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="grid"></div></div>
<main class="shell"><header class="top">${brandMark(config)}</header>
<section class="card" data-status="expired"><div class="view view-expired" style="display:block">
<h2>Invoice not found</h2><p>Check the link you were given or start checkout again from the store.</p></div></section></main>`,
  });
}
