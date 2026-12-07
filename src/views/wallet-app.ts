import type { Config } from "../config.js";
import { esc, layout, qirshCoin } from "./html.js";
import type { Translator } from "./i18n.js";

const BG = `<div class="bg"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="grid"></div></div>`;

/**
 * The payer wallet page (/wallet): the public app where a customer sees the store credit their address holds,
 * spends nothing (that happens at checkout) and asks for withdrawals. Signing in is a TronLink message signature;
 * everything else is rendered by public/wallet-app.js from /wallet/me.
 */
export function walletAppPage(config: Config, i18n: Translator) {
  const { t } = i18n;
  const body = `
${BG}
<main class="shell wallet-shell">
  <header class="top">
    <div class="brand">${qirshCoin(28, "brand-coin")}<span class="brand-name">${esc(config.brand.name)}</span></div>
    <button class="link-muted" id="signout" hidden>${esc(t("walletSignOut"))}</button>
  </header>

  <section class="card wallet-card" id="card" data-state="out">
    <div class="view view-out">
      <h1>${esc(t("walletTitle"))}</h1>
      <p class="intro">${esc(t("walletIntro"))}</p>
      <button class="btn btn-primary" id="connect">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1"/></svg>
        ${esc(t("walletConnect"))}
      </button>
      <p class="hint" id="no-tronlink" hidden>${esc(t("walletNoTronLink"))}</p>
    </div>

    <div class="view view-in">
      <div class="who"><span class="label">${esc(t("walletTitle"))}</span><code id="address" dir="ltr"></code></div>
      <h2>${esc(t("walletBalances"))}</h2>
      <div id="accounts" class="accounts"></div>
      <p class="empty" id="accounts-empty" hidden>${esc(t("walletEmptyAll"))}</p>

      <form id="withdraw-form" class="withdraw" hidden autocomplete="off">
        <h2>${esc(t("walletWithdraw"))}</h2>
        <label>${esc(t("walletBalances"))}<select name="project_id" id="wd-project"></select></label>
        <label>${esc(t("walletToAddress"))}<input name="to_address" required minlength="34" maxlength="34" placeholder="T…" dir="ltr" spellcheck="false"></label>
        <label>${esc(t("walletAmount"))}<input name="amount" required inputmode="decimal" pattern="^(0|[1-9]\\d*)(\\.\\d+)?$" placeholder="0.00" dir="ltr"></label>
        <p class="quote" id="quote" aria-live="polite"></p>
        <p class="err" id="wd-error" hidden></p>
        <button class="btn btn-primary" type="submit" id="wd-submit">${esc(t("walletRequest"))}</button>
      </form>

      <h2>${esc(t("walletWithdrawals"))}</h2>
      <ul class="list" id="withdrawals"></ul>
      <h2>${esc(t("walletHistory"))}</h2>
      <ul class="list" id="entries"></ul>
    </div>
  </section>

  <footer class="foot"><span class="foot-stitch" aria-hidden="true"></span>${esc(t("poweredBy"))} <a class="foot-qirsh" href="https://github.com/AQaddora/qirsh" target="_blank" rel="noopener noreferrer">${qirshCoin(16, "foot-coin")}Qirsh</a>${
    config.site.legalPages
      ? `<span class="foot-legal"><a href="/legal/terms" target="_blank" rel="noopener">${esc(t("terms"))}</a> · <a href="/legal/privacy" target="_blank" rel="noopener">${esc(t("privacy"))}</a></span>`
      : ""
  }</footer>
  <div class="toast" id="toast" role="status"></div>
</main>`;

  return layout(config, {
    title: `${t("walletTitle")} · ${config.brand.name}`,
    lang: i18n.locale,
    dir: i18n.dir,
    css: ["checkout.css", "wallet-app.css"],
    js: ["wallet-app.js"],
    body,
    bodyAttrs: `data-i18n="${esc(JSON.stringify(i18n.walletMessages))}"`,
  });
}
