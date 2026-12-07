// The payer wallet page. No dependencies, no inline scripts (strict CSP). Signing in is one TronLink signature
// over a server challenge; the session token lives in sessionStorage for this tab only.
(() => {
  const body = document.body;
  const card = document.getElementById("card");
  if (!card) return;
  let M = {};
  try { M = JSON.parse(body.dataset.i18n || "{}"); } catch {}
  const t = (k, vars = {}) => (M[k] || k).replace(/\{(\w+)\}/g, (_, v) => vars[v] ?? "");
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "");
  const toast = $("toast");
  let toastTimer;
  const showToast = (msg) => {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 2200);
  };
  const KEY = "qirsh-wallet-session";
  const session = () => { try { return JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch { return null; } };
  const setSession = (s) => { try { s ? sessionStorage.setItem(KEY, JSON.stringify(s)) : sessionStorage.removeItem(KEY); } catch {} };

  async function api(path, opts = {}) {
    const s = session();
    const res = await fetch(path, {
      method: opts.method || (opts.body ? "POST" : "GET"),
      headers: { ...(opts.body ? { "content-type": "application/json" } : {}), ...(s?.token ? { authorization: `Bearer ${s.token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/wallet/session") { setSession(null); render(null); }
    if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
    return data;
  }

  const findTronWeb = () => window.tronLink?.tronWeb || window.tronWeb;
  let me = null;

  async function connect() {
    const btn = $("connect");
    btn.disabled = true;
    try {
      if (window.tronLink?.request) await window.tronLink.request({ method: "tron_requestAccounts" });
      const tw = findTronWeb();
      const address = tw?.defaultAddress?.base58;
      if (!tw || !address) { $("no-tronlink").hidden = false; return; }
      const ch = await api("/wallet/challenge", { body: { address } });
      showToast(t("walletSigning"));
      const signature = await tw.trx.signMessageV2(ch.message);
      const s = await api("/wallet/session", { body: { address, nonce: ch.nonce, signature } });
      setSession({ token: s.token, address });
      await load();
    } catch (err) {
      showToast(err?.message || "Cancelled");
    } finally {
      btn.disabled = false;
    }
  }

  async function load() {
    if (!session()) return render(null);
    me = await api("/wallet/me");
    render(me);
  }

  function statusText(w) { return t(`walletStatus_${w.status}`); }

  function render(data) {
    card.dataset.state = data ? "in" : "out";
    $("signout").hidden = !data;
    if (!data) return;
    $("address").textContent = data.address;
    const accounts = data.accounts.filter((a) => a.balance !== "0");
    $("accounts-empty").hidden = accounts.length > 0;
    $("accounts").innerHTML = accounts.map((a) => `<div class="account">
      <div><div class="store">${esc(a.store || a.project_id)}</div><div class="net">${esc(a.network)} · ${esc(a.currency)}</div></div>
      <div class="bal" dir="ltr">${esc(a.balance)} <span>${esc(a.currency)}</span></div></div>`).join("");
    const form = $("withdraw-form");
    form.hidden = accounts.length === 0;
    const select = $("wd-project");
    const prev = select.value;
    select.innerHTML = accounts.map((a) => `<option value="${esc(a.project_id)}" data-fee="${esc(a.withdraw_fee)}" data-balance="${esc(a.balance)}" data-symbol="${esc(a.currency)}">${esc(a.store || a.project_id)} · ${esc(a.balance)} ${esc(a.currency)}</option>`).join("");
    if ([...select.options].some((o) => o.value === prev)) select.value = prev;
    quote();
    $("withdrawals").innerHTML = data.withdrawals.map((w) => `<li>
      <span class="k">${esc(w.store || "")} · ${esc(statusText(w))}</span>
      <span class="amt neg" dir="ltr">−${esc(w.amount)} ${esc(w.currency)}</span>
      <span class="sub">${esc(w.net)} ${esc(w.currency)} → ${esc(w.to_address)} · fee ${esc(w.fee)}${w.error ? ` · ${esc(w.error)}` : ""}${w.tx_url ? ` · <a href="${esc(w.tx_url)}" target="_blank" rel="noopener">tx</a>` : ""}</span>
      ${w.status === "requested" ? `<span class="act"><button class="btn btn-ghost btn-xs" data-cancel="${esc(w.id)}">${esc(t("walletCancel"))}</button></span>` : ""}
    </li>`).join("");
    $("entries").innerHTML = data.entries.map((e) => {
      const acc = data.accounts.find((a) => a.project_id === e.project_id);
      const neg = e.amount.startsWith("-");
      return `<li>
      <span class="k">${esc(t(`walletKind_${e.kind}`))}</span>
      <span class="amt ${neg ? "neg" : "pos"}" dir="ltr">${neg ? "−" : "+"}${esc(e.amount.replace("-", ""))} ${esc(acc?.currency || "")}</span>
      <span class="sub">${esc(acc?.store || "")}${e.invoice ? ` · ${esc(e.invoice.description || e.invoice.order_id || e.invoice.id)}` : ""} · ${esc(new Date(e.created_at).toLocaleString())}</span>
    </li>`;
    }).join("");
  }

  async function quote() {
    const form = $("withdraw-form");
    const opt = $("wd-project").selectedOptions[0];
    const amount = form.elements.amount.value.trim();
    if (!opt || !/^(0|[1-9]\d*)(\.\d+)?$/.test(amount)) { $("quote").textContent = ""; return; }
    try {
      const q = await api(`/wallet/withdrawals/quote?project_id=${encodeURIComponent(opt.value)}&amount=${encodeURIComponent(amount)}`);
      $("quote").textContent = t("walletQuote", { net: q.net, amount: q.amount, fee: q.fee, symbol: q.currency });
    } catch (err) {
      $("quote").textContent = err.message;
    }
  }

  $("connect").addEventListener("click", connect);
  $("signout").addEventListener("click", () => { setSession(null); render(null); });
  $("wd-project").addEventListener("change", quote);
  let quoteTimer;
  $("withdraw-form").elements.amount.addEventListener("input", () => { clearTimeout(quoteTimer); quoteTimer = setTimeout(quote, 300); });
  $("withdraw-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const err = $("wd-error");
    err.hidden = true;
    $("wd-submit").disabled = true;
    try {
      // The quote is shown before this point; the server states the fee again in the result.
      await api("/wallet/withdrawals", { body: { project_id: form.elements.project_id.value, to_address: form.elements.to_address.value.trim(), amount: form.elements.amount.value.trim() } });
      form.elements.amount.value = "";
      showToast(t("walletRequested"));
      await load();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      $("wd-submit").disabled = false;
    }
  });
  $("withdrawals").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-cancel]");
    if (!b) return;
    b.disabled = true;
    try { await api(`/wallet/withdrawals/${encodeURIComponent(b.dataset.cancel)}/cancel`, { method: "POST" }); await load(); } catch (err) { showToast(err.message); b.disabled = false; }
  });

  window.addEventListener("load", () => setTimeout(() => { if (!(findTronWeb() || window.tronLink)) $("no-tronlink").hidden = false; }, 600));
  load().catch(() => render(null));
})();
