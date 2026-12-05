import type { Network, NetworkInfo } from "../config.js";
import type { invoiceToPublicJson } from "../serialize.js";
import { brandMark, esc, layout, type Branded } from "./html.js";

/** The project behind an invoice, as its checkout needs it. */
export interface CheckoutContext extends Branded {
  network: Network;
  token: NetworkInfo["token"];
}
import type { Translator } from "./i18n.js";

type PublicInvoice = ReturnType<typeof invoiceToPublicJson>;

const copyIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;
const BG = `<div class="bg"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="grid"></div></div>`;

export function checkoutPage(config: CheckoutContext, inv: PublicInvoice, i18n: Translator) {
  const { t } = i18n;
  const [whole, frac = ""] = inv.amount_due.split(".");
  // Highlight the trailing "fingerprint" digits that identify this payment.
  const fracShown = frac.padEnd(Math.min(config.token.decimals, 6), "0");
  const head = fracShown.slice(0, 2);
  const tail = fracShown.slice(2);
  const isTestnet = config.network !== "mainnet";
  const symbol = inv.currency;

  const body = `
${BG}
<main class="shell">
  <header class="top">
    ${brandMark(config)}
    <span class="secure"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>${esc(t("secureCheckout"))}</span>
  </header>

  <section class="card" id="card" data-status="${esc(inv.status)}">
    ${isTestnet ? `<div class="testnet">${esc(t("testnet", { network: config.network }))}</div>` : ""}

    <div class="view view-pay">
      ${inv.description ? `<p class="desc">${esc(inv.description)}</p>` : ""}
      <div class="amount-label">${esc(t("sendExactly"))}</div>
      <button class="amount" dir="ltr" data-copy="${esc(inv.amount_due)}" title="${esc(t("copyAmount"))}">
        <span class="num">${esc(whole)}${fracShown ? `.<span>${esc(head)}</span><mark>${esc(tail)}</mark>` : ""}</span>
        <span class="ccy">${esc(symbol)}</span>
        <span class="copy-ico">${copyIcon}</span>
      </button>
      <div class="chips">
        <span class="chip chip-net"><i class="dot"></i>TRON · TRC-20</span>
        <span class="chip" id="timer" aria-live="polite">--:--</span>
      </div>
      <p class="hint">${esc(t("hint"))}</p>

      <div class="qr-wrap">
        <div class="qr"><img src="/pay/${esc(inv.id)}/qr.svg" alt="${esc(t("qrAlt"))}" width="200" height="200"><span class="qr-logo">₮</span></div>
      </div>
      <div class="timebar" aria-hidden="true"><i id="ring"></i></div>

      <div class="field">
        <label>${esc(t("toAddress", { symbol }))}</label>
        <button class="addr" data-copy="${esc(inv.pay_address)}" title="${esc(t("copyAddress"))}">
          <code dir="ltr">${esc(inv.pay_address)}</code><span class="copy-ico">${copyIcon}</span>
        </button>
      </div>

      <button class="btn btn-primary" id="tronlink" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h18v12H3z"/><path d="M16 13h2"/><path d="M3 7l3-4h12l3 4"/></svg>
        ${esc(t("payWithTronLink"))}
      </button>

      <ol class="steps">
        <li class="step" data-step="pending"><i></i>${esc(t("stepPending"))}</li>
        <li class="step" data-step="confirming"><i></i>${esc(t("stepConfirming"))}</li>
        <li class="step" data-step="paid"><i></i>${esc(t("stepPaid"))}</li>
      </ol>
      ${inv.cancel_url ? `<a class="link-muted" href="${esc(inv.cancel_url)}">${esc(t("cancel"))}</a>` : ""}
    </div>

    <div class="view view-confirming">
      <div class="spinner"><span></span><span></span><span></span></div>
      <h2>${esc(t("detectedTitle"))}</h2>
      <p>${esc(t("detectedBody"))}</p>
    </div>

    <div class="view view-paid">
      <div class="check"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-16"/></svg></div>
      <h2>${esc(t("paidTitle"))}</h2>
      <p class="paid-amt" dir="ltr">${esc(inv.amount_due)} ${esc(symbol)}</p>
      <a class="link-muted" id="txlink" target="_blank" rel="noopener noreferrer" ${inv.tx_url ? `href="${esc(inv.tx_url)}"` : "hidden"}>${esc(t("viewTx"))}</a>
      <a class="btn btn-primary" id="return" hidden>${esc(t("returnToStore"))}</a>
      <p class="redirect-note" id="redirect-note" hidden>${esc(t("redirecting"))}</p>
    </div>

    <div class="view view-expired">
      <div class="clock"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></div>
      <h2>${esc(t("expiredTitle"))}</h2>
      <p>${esc(t("expiredBody"))}</p>
      ${inv.cancel_url ? `<a class="btn btn-ghost" href="${esc(inv.cancel_url)}">${esc(t("backToStore"))}</a>` : ""}
    </div>
  </section>

  <footer class="foot">${esc(t("footer"))} <a href="https://github.com/AQaddora/usdt-payment-gateway" target="_blank" rel="noopener noreferrer">TronGate</a></footer>
  <div class="toast" id="toast" role="status"></div>
</main>`;

  return layout(config, {
    title: `${t("pageTitle", { amount: inv.amount_due, symbol })} · ${config.brand.name}`,
    lang: i18n.locale,
    dir: i18n.dir,
    css: ["checkout.css"],
    js: ["checkout.js"],
    body,
    bodyAttrs: [
      `data-invoice="${esc(inv.id)}"`,
      `data-expires="${esc(inv.expires_at)}"`,
      `data-server-time="${esc(inv.server_time)}"`,
      `data-amount="${esc(inv.amount_due)}"`,
      `data-address="${esc(inv.pay_address)}"`,
      `data-decimals="${config.token.decimals}"`,
      `data-contract="${esc(config.token.contract)}"`,
      `data-network="${esc(config.network)}"`,
      `data-i18n="${esc(JSON.stringify(i18n.clientMessages))}"`,
    ].join(" "),
  });
}

export function notFoundPage(config: Branded, i18n: Translator) {
  const { t } = i18n;
  return layout(config, {
    title: `${t("notFoundTitle")} · ${config.brand.name}`,
    lang: i18n.locale,
    dir: i18n.dir,
    css: ["checkout.css"],
    body: `${BG}
<main class="shell"><header class="top">${brandMark(config)}</header>
<section class="card" data-status="expired"><div class="view view-expired">
<h2>${esc(t("notFoundTitle"))}</h2><p>${esc(t("notFoundBody"))}</p></div></section></main>`,
  });
}
