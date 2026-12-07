import type { Network, NetworkInfo } from "../config.js";
import type { invoiceToPublicJson } from "../serialize.js";
import { brandMark, esc, layout, qirshCoin, type Branded } from "./html.js";

/** The project behind an invoice, as its checkout needs it. */
export interface CheckoutContext extends Branded {
  network: Network;
  token: NetworkInfo["token"];
  /** Link the gateway's Terms and Privacy pages in the footer (LEGAL_PAGES). */
  legal?: boolean;
  /** The payer wallet is on: offer "pay from balance" and link /wallet (PAYER_WALLET). */
  wallet?: boolean;
}
import type { Translator } from "./i18n.js";

type PublicInvoice = ReturnType<typeof invoiceToPublicJson>;

const copyIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;
const BG = `<div class="bg"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="grid"></div></div>`;

export function checkoutPage(config: CheckoutContext, inv: PublicInvoice, i18n: Translator) {
  const { t } = i18n;
  const forwarder = inv.deposit_mode === "forwarder";
  const partial = forwarder && inv.status === "pending" && inv.amount_detected !== "0";
  // After a partial payment the big number is what is still due, since that is what the customer sends next.
  const [whole, frac = ""] = (partial ? inv.amount_remaining : inv.amount_due).split(".");
  // Amount mode: highlight the trailing "fingerprint" digits that identify this payment.
  // Forwarder mode: the address identifies the payment, so the amount is shown round (at least two decimals).
  const fracShown = forwarder ? frac.padEnd(Math.min(config.token.decimals, 2), "0") : frac.padEnd(Math.min(config.token.decimals, 6), "0");
  // Forwarder mode shows every significant decimal (10.555 stays 10.555): the big number is what customers type.
  const head = forwarder ? fracShown : fracShown.slice(0, 2);
  const tail = forwarder ? "" : fracShown.slice(2);
  const roundAmount = forwarder ? `${whole}${fracShown ? `.${fracShown}` : ""}` : inv.amount_due;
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
      <div class="amount-label" id="amount-label">${esc(t(partial ? "sendRemaining" : forwarder ? "sendAmount" : "sendExactly"))}</div>
      <button class="amount" id="amount-btn" dir="ltr" data-copy="${esc(partial ? inv.amount_remaining : inv.amount_due)}" title="${esc(t("copyAmount"))}">
        <span class="num">${esc(whole)}${fracShown ? `.<span>${esc(head)}</span>${tail ? `<mark>${esc(tail)}</mark>` : ""}` : ""}</span>
        <span class="ccy">${esc(symbol)}</span>
        <span class="copy-ico">${copyIcon}</span>
      </button>
      <div class="chips">
        <span class="chip chip-net"><i class="dot"></i>TRON · TRC-20</span>
        <span class="chip" id="timer" aria-live="polite">--:--</span>
      </div>
      ${inv.network_fee ? `<p class="fee-line">${esc(t("networkFee", { amount: inv.network_fee.amount, symbol }))}</p>` : ""}
      <p class="partial" id="partial" role="status"${partial ? "" : " hidden"}>${
        partial ? esc(t("partialReceived", { received: inv.amount_detected, amount: inv.amount_due, symbol, remaining: inv.amount_remaining })) : ""
      }</p>
      <p class="hint">${esc(forwarder ? t("hintForwarder", { amount: roundAmount, symbol }) : t("hint"))}</p>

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
      ${
        config.wallet
          ? `<button class="btn btn-ghost btn-wallet" id="wallet-pay" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1"/></svg>
        ${esc(t("walletPay"))}
      </button>
      <p class="wallet-note small">${esc(t("walletNote"))} <a href="/wallet" target="_blank" rel="noopener">${esc(t("walletLink"))}</a>.</p>`
          : ""
      }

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
      <p class="paid-amt" dir="ltr">${esc(inv.amount_paid ?? inv.amount_due)} ${esc(symbol)}</p>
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

  ${footer(config, i18n, forwarder ? "footerForwarder" : "footer")}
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
      `data-mode="${esc(inv.deposit_mode)}"`,
      `data-remaining="${esc(inv.amount_remaining)}"`,
      `data-address="${esc(inv.pay_address)}"`,
      `data-decimals="${config.token.decimals}"`,
      `data-contract="${esc(config.token.contract)}"`,
      `data-network="${esc(config.network)}"`,
      `data-wallet="${config.wallet ? "1" : "0"}"`,
      `data-symbol="${esc(symbol)}"`,
      `data-i18n="${esc(JSON.stringify(i18n.clientMessages))}"`,
    ].join(" "),
  });
}

/**
 * The checkout footer. "Powered by Qirsh" is on every checkout page and has no setting to hide it: a hosted
 * instance may show its own brand above it, but stores cannot remove the credit.
 */
function footer(config: { legal?: boolean }, i18n: Translator, lead: "footer" | "footerForwarder" | "poweredBy") {
  const { t } = i18n;
  return `<footer class="foot"><span class="foot-stitch" aria-hidden="true"></span>${esc(t(lead))} <a class="foot-qirsh" href="https://github.com/AQaddora/qirsh" target="_blank" rel="noopener noreferrer">${qirshCoin(16, "foot-coin")}Qirsh</a>${
    config.legal
      ? `<span class="foot-legal"><a href="/legal/terms" target="_blank" rel="noopener">${esc(t("terms"))}</a> · <a href="/legal/privacy" target="_blank" rel="noopener">${esc(t("privacy"))}</a></span>`
      : ""
  }</footer>`;
}

export function notFoundPage(config: Branded & { legal?: boolean }, i18n: Translator) {
  const { t } = i18n;
  return layout(config, {
    title: `${t("notFoundTitle")} · ${config.brand.name}`,
    lang: i18n.locale,
    dir: i18n.dir,
    css: ["checkout.css"],
    body: `${BG}
<main class="shell"><header class="top">${brandMark(config)}</header>
<section class="card" data-status="expired"><div class="view view-expired">
<h2>${esc(t("notFoundTitle"))}</h2><p>${esc(t("notFoundBody"))}</p></div></section>
${footer(config, i18n, "poweredBy")}</main>`,
  });
}
