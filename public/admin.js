// TronGate merchant dashboard. The API key lives in sessionStorage for this tab only.
(() => {
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const SYMBOL = body.dataset.symbol;
  const SIMULATION = body.dataset.simulation === "1";
  const KEY_STORE = "trongate.key";
  let apiKey = safeGet();
  let statusFilter = "";
  let activeTab = "invoices";
  let knownStatuses = new Map();

  function safeGet() { try { return sessionStorage.getItem(KEY_STORE) || ""; } catch { return ""; } }
  function safeSet(v) { try { v ? sessionStorage.setItem(KEY_STORE, v) : sessionStorage.removeItem(KEY_STORE); } catch {} }

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const short = (s, a = 8, b = 6) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || "");
  const ago = (iso) => {
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return new Date(iso).toLocaleDateString();
  };
  const money = (v) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 });

  let toastTimer;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
  }

  async function api(path, opts = {}) {
    const res = await fetch(`/api/v1${path}`, {
      ...opts,
      headers: { authorization: `Bearer ${apiKey}`, ...(opts.body ? { "content-type": "application/json" } : {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { lock(); throw new Error("Invalid API key"); }
    if (!res.ok) throw Object.assign(new Error(data.error?.message || `HTTP ${res.status}`), { code: data.error?.code });
    return data;
  }

  // ---------- auth ----------
  function lock() { apiKey = ""; safeSet(""); $("app").hidden = true; $("login").hidden = false; }
  async function unlock(key) {
    apiKey = key;
    await api("/account");
    safeSet(key);
    $("login").hidden = true;
    $("app").hidden = false;
    renderSnippet();
    refresh();
  }
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("login-err").hidden = true;
    try { await unlock($("key").value.trim()); }
    catch (err) { $("login-err").textContent = err.message; $("login-err").hidden = false; }
  });
  $("logout").addEventListener("click", lock);

  // ---------- tabs & filters ----------
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
    activeTab = t.dataset.tab;
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.dataset.panel !== activeTab));
    refresh();
  }));
  $("filters").addEventListener("click", (e) => {
    const b = e.target.closest(".filter");
    if (!b) return;
    statusFilter = b.dataset.status;
    document.querySelectorAll(".filter").forEach((x) => x.classList.toggle("active", x === b));
    loadInvoices();
  });

  // ---------- data ----------
  async function loadStats() {
    const s = await api("/stats");
    $("s-volume").textContent = `${money(s.paid_volume)} ${SYMBOL}`;
    $("s-count").textContent = `${s.paid_count} paid invoice${s.paid_count === 1 ? "" : "s"}`;
    $("s-24h").textContent = `${money(s.paid_last_24h.volume)} ${SYMBOL}`;
    $("s-24h-count").textContent = `${s.paid_last_24h.count} payment${s.paid_last_24h.count === 1 ? "" : "s"}`;
    $("s-open").textContent = s.open_count;
    $("s-conv").textContent = `${Math.round(s.conversion_rate * 100)}%`;
    $("s-total").textContent = `of ${s.total_invoices} invoices`;
  }

  async function loadInvoices() {
    const q = new URLSearchParams({ limit: "100", ...(statusFilter ? { status: statusFilter } : {}) });
    const { data } = await api(`/invoices?${q}`);
    $("invoices-empty").hidden = data.length > 0;
    $("invoices").innerHTML = data.map((inv) => {
      const changed = knownStatuses.has(inv.id) && knownStatuses.get(inv.id) !== inv.status;
      knownStatuses.set(inv.id, inv.status);
      return `<tr class="${changed ? "flash" : ""}">
        <td><a class="mono" href="${esc(inv.checkout_url)}" target="_blank" rel="noopener">${esc(short(inv.id, 10, 4))}</a>${inv.description ? `<div class="dim">${esc(inv.description)}</div>` : ""}</td>
        <td class="mono">${esc(inv.order_id || "—")}</td>
        <td class="amt">${esc(inv.amount_due)} <span class="dim">${esc(inv.currency)}</span></td>
        <td><span class="status st-${esc(inv.status)}">${esc(inv.status)}</span>${inv.settled_manually ? `<span class="tag" title="Settled manually from an unmatched transfer${inv.amount_paid ? `: received ${esc(inv.amount_paid)}` : ""}">manual</span>` : ""}</td>
        <td class="dim" title="${esc(inv.created_at)}">${esc(ago(inv.created_at))}</td>
        <td><div class="actions">
          ${inv.tx_url ? `<a class="btn btn-xs btn-ghost" href="${esc(inv.tx_url)}" target="_blank" rel="noopener">Tx ↗</a>` : ""}
          <button class="btn btn-xs btn-ghost" data-copy="${esc(inv.checkout_url)}">Copy link</button>
          ${SIMULATION && (inv.status === "pending" || inv.status === "confirming") ? `<button class="btn btn-xs btn-ghost" data-simulate="${esc(inv.id)}">Simulate paid</button>` : ""}
        </div></td></tr>`;
    }).join("");
  }

  async function loadTransfers() {
    const { data } = await api("/transfers");
    $("transfers-empty").hidden = data.length > 0;
    $("transfers").innerHTML = data.map((t) => `<tr>
      <td><a class="mono" href="${esc(t.tx_url)}" target="_blank" rel="noopener">${esc(short(t.tx_id, 10, 6))}</a></td>
      <td class="mono dim">${esc(short(t.from_address))}</td>
      <td class="amt">${esc(t.amount)} <span class="dim">${esc(SYMBOL)}</span></td>
      <td>${t.invoice_id ? `<span class="mono">${esc(short(t.invoice_id, 10, 4))}</span>` : `<span class="status st-unmatched">unmatched</span>${t.confirmed ? ` <button class="btn btn-xs btn-ghost" data-assign="${esc(t.id)}" data-assign-info="${esc(`${t.amount} ${SYMBOL} from ${short(t.from_address)}`)}">Assign…</button>` : ""}`}${t.confirmed ? "" : ` <span class="status st-confirming">unconfirmed</span>`}</td>
      <td class="dim">${esc(ago(t.block_time))}</td></tr>`).join("");
  }

  async function loadWebhooks() {
    const { data, configured } = await api("/webhooks");
    $("wh-note").innerHTML = configured
      ? "Signed with HMAC-SHA256 in the <code>TronGate-Signature</code> header. Failed deliveries retry with backoff for about 2 days."
      : "No <code>WEBHOOK_URL</code> configured. Set it (and <code>WEBHOOK_SECRET</code>) to get notified when invoices are paid.";
    $("webhooks-empty").hidden = data.length > 0;
    $("webhooks").innerHTML = data.map((e) => `<tr>
      <td class="mono">${esc(e.type)}</td>
      <td class="mono dim">${esc(short(e.invoice_id, 10, 4))}</td>
      <td><span class="status st-${esc(e.status)}">${esc(e.status)}</span></td>
      <td>${esc(e.attempts)}</td>
      <td class="dim">${esc(e.last_error || (e.last_status_code ? `HTTP ${e.last_status_code}` : "—"))}</td>
      <td><div class="actions">${e.status !== "delivered" ? `<button class="btn btn-xs btn-ghost" data-retry="${esc(e.id)}">Retry now</button>` : ""}</div></td></tr>`).join("");
  }

  async function loadHealth() {
    const res = await fetch("/health", { cache: "no-store" }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    const live = $("live");
    const ok = Boolean(data?.ok);
    live.classList.toggle("down", !ok);
    live.lastChild.textContent = ok ? "Live" : "Watcher down";
    live.title = ok
      ? `Last chain poll: ${data.watcher?.last_poll_at ? ago(data.watcher.last_poll_at) : "starting…"}`
      : `Payments are not being detected: ${data?.watcher?.last_error || "gateway unreachable"}`;
  }

  let refreshing = false;
  async function refresh() {
    if (!apiKey || refreshing) return;
    refreshing = true;
    try {
      const jobs = [loadStats(), loadHealth()];
      if (activeTab === "invoices") jobs.push(loadInvoices());
      if (activeTab === "transfers") jobs.push(loadTransfers());
      if (activeTab === "webhooks") jobs.push(loadWebhooks());
      await Promise.all(jobs);
    } catch (err) {
      if (apiKey) toast(err.message);
    } finally {
      refreshing = false;
    }
  }
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);

  // ---------- actions ----------
  document.addEventListener("click", async (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) { navigator.clipboard.writeText(copy.dataset.copy).then(() => toast("Link copied"), () => toast(copy.dataset.copy)); return; }
    const sim = e.target.closest("[data-simulate]");
    if (sim) {
      try { await api(`/invoices/${encodeURIComponent(sim.dataset.simulate)}/simulate-payment`, { method: "POST" }); toast("Marked as paid (simulation)"); refresh(); }
      catch (err) { toast(err.message); }
      return;
    }
    const assign = e.target.closest("[data-assign]");
    if (assign) {
      assignTarget = assign.dataset.assign;
      $("assign-info").textContent = assign.dataset.assignInfo;
      $("assign-err").hidden = true;
      $("assign-form").reset();
      const btn = $("assign-form").querySelector('button[value="assign"]');
      btn.dataset.force = "";
      btn.textContent = "Assign & mark paid";
      $("assign-dlg").showModal();
      return;
    }
    if (e.target.closest("#export")) {
      try {
        const res = await fetch(`/api/v1/exports/invoices.csv${statusFilter ? `?status=${statusFilter}` : ""}`, { headers: { authorization: `Bearer ${apiKey}` } });
        if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
        const url = URL.createObjectURL(await res.blob());
        const a = Object.assign(document.createElement("a"), { href: url, download: `trongate-invoices-${new Date().toISOString().slice(0, 10)}.csv` });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) { toast(err.message); }
      return;
    }
    const retry = e.target.closest("[data-retry]");
    if (retry) {
      try { await api(`/webhooks/${encodeURIComponent(retry.dataset.retry)}/retry`, { method: "POST" }); toast("Retry queued"); setTimeout(refresh, 800); }
      catch (err) { toast(err.message); }
    }
  });

  let assignTarget = "";
  $("assign-form").addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "assign") return;
    e.preventDefault();
    const invoiceId = String(new FormData(e.target).get("invoice_id")).trim();
    const submit = e.submitter;
    const force = submit.dataset.force === "1";
    try {
      await api(`/transfers/${encodeURIComponent(assignTarget)}/assign`, { method: "POST", body: JSON.stringify({ invoice_id: invoiceId, force }) });
      $("assign-dlg").close();
      toast("Invoice marked as paid");
      refresh();
    } catch (err) {
      $("assign-err").textContent = err.message;
      $("assign-err").hidden = false;
      if (err.code === "needs_confirmation") {
        submit.dataset.force = "1";
        submit.textContent = "Assign anyway";
      }
    }
  });

  const dlg = $("dlg");
  $("new-invoice").addEventListener("click", () => { $("dlg-err").hidden = true; $("dlg-form").reset(); dlg.showModal(); });
  $("dlg-form").addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "create") return;
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = { amount: String(f.get("amount")).trim() };
    if (f.get("order_id")) payload.order_id = String(f.get("order_id")).trim();
    if (f.get("description")) payload.description = String(f.get("description")).trim();
    try {
      const inv = await api("/invoices", { method: "POST", body: JSON.stringify(payload) });
      dlg.close();
      window.open(inv.checkout_url, "_blank", "noopener");
      refresh();
    } catch (err) {
      $("dlg-err").textContent = err.message;
      $("dlg-err").hidden = false;
    }
  });

  function renderSnippet() {
    $("snippet-create").textContent = `curl -X POST ${body.dataset.publicUrl}/api/v1/invoices \\
  -H "Authorization: Bearer $TRONGATE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "amount": "25.00",
    "order_id": "ORDER-1001",
    "description": "2x Hoodie",
    "success_url": "https://shop.example/thanks",
    "cancel_url": "https://shop.example/cart"
  }'`;
  }

  if (apiKey) unlock(apiKey).catch(() => lock());
})();
