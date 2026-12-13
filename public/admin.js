// Qirsh dashboard. Session cookie auth (HttpOnly); every write carries the CSRF header.
(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const PUBLIC_URL = document.body.dataset.publicUrl;
  const LAST_PROJECT = "qirsh.project";

  const state = {
    me: null, // { user, projects, networks, watcher }
    projectId: "",
    view: "project", // project | admin | empty
    tab: "invoices",
    atab: "projects",
    statusFilter: "",
    knownStatuses: new Map(),
    settings: null,
    adminProjects: [],
    adminUsers: [],
    forwarder: null, // GET /projects/:pid/forwarder (settings card, banners)
  };

  // ---------- helpers ----------
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const short = (s, a = 8, b = 6) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || "");
  const ago = (iso) => {
    if (!iso) return "never";
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return `${Math.max(s, 0)}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return new Date(iso).toLocaleDateString();
  };
  const money = (v) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 });
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const safeGet = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
  const safeSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const isAdmin = () => state.me?.user.role === "admin";
  const project = () => state.me?.projects.find((p) => p.id === state.projectId);
  const symbol = () => project()?.token.symbol || "USDT";
  const explorerAddress = (a) => `https://${project()?.network === "mainnet" ? "" : `${project()?.network}.`}tronscan.org/#/address/${encodeURIComponent(a)}`;

  let toastTimer;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
  }
  const copy = (text, label = "Copied") => navigator.clipboard.writeText(text).then(() => toast(label), () => toast(text));

  async function api(path, opts = {}) {
    if (opts.body) window.QirshWalletKit?.assertNoSecrets(opts.body); // keys and phrases never go to the server
    const res = await fetch(`/dashboard/api${path}`, {
      ...opts,
      credentials: "same-origin",
      headers: { "x-qirsh-csrf": "1", ...(opts.body ? { "content-type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/login") { showLogin(); throw new Error("Please sign in again."); }
    // Dangerous actions need a recent password: ask for it (security.js), then retry once.
    if (res.status === 403 && data.error?.code === "reauth_required" && !opts.reauthed) {
      await window.TGSecurity.reauth();
      return api(path, { ...opts, reauthed: true });
    }
    if (!res.ok) throw Object.assign(new Error(data.error?.message || `HTTP ${res.status}`), { code: data.error?.code });
    return data;
  }
  const papi = (path, opts) => api(`/projects/${encodeURIComponent(state.projectId)}${path}`, opts);

  // ---------- dialogs ----------
  function openDialog(id, setup) {
    const dlg = $(id);
    const form = dlg.querySelector("form");
    form.reset();
    const err = form.querySelector(".err");
    if (err) err.hidden = true;
    setup?.(form);
    dlg.showModal();
    return form;
  }
  function dialogError(form, err) {
    const el = form.querySelector(".err");
    el.textContent = err.message;
    el.hidden = false;
  }
  const handlers = {}; // form id -> async (form, data, submitter) => void
  document.addEventListener("submit", async (e) => {
    const form = e.target.closest("form[data-form]");
    if (!form) return;
    if (e.submitter?.value !== "submit") return;
    e.preventDefault();
    const btn = e.submitter;
    btn.disabled = true;
    try {
      await handlers[form.dataset.form](form, new FormData(form), btn);
    } catch (err) {
      dialogError(form, err);
    } finally {
      btn.disabled = false;
    }
  });

  function reveal(title, note, items) {
    const dlg = $("reveal-dlg");
    dlg.querySelector("[data-title]").textContent = title;
    dlg.querySelector("[data-note]").textContent = note;
    dlg.querySelector("[data-items]").innerHTML = items
      .map((i) => `<div class="reveal"><span>${esc(i.label)}</span><code>${esc(i.value)}</code><button type="button" class="btn btn-xs btn-ghost" data-copy="${esc(i.value)}">Copy</button></div>`)
      .join("");
    dlg.showModal();
  }

  // ---------- auth ----------
  function showLogin() {
    state.me = null;
    $("app").hidden = true;
    $("login").hidden = false;
  }
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    $("login-err").hidden = true;
    try {
      await api("/login", { method: "POST", body: { email: f.get("email"), password: f.get("password") } });
      e.target.reset();
      await boot();
    } catch (err) {
      $("login-err").textContent = err.message;
      $("login-err").hidden = false;
    }
  });

  async function boot() {
    try {
      state.me = await api("/me");
    } catch {
      showLogin();
      return;
    }
    $("login").hidden = true;
    $("app").hidden = false;
    const u = state.me.user;
    $("user-name").textContent = u.name || u.email.split("@")[0];
    $("avatar").textContent = (u.name || u.email).slice(0, 1).toUpperCase();
    $("menu-email").textContent = u.email;
    $("menu-role").textContent = u.role === "admin" ? "Admin" : "Member";
    $$("[data-admin-only]").forEach((el) => (el.hidden = !isAdmin()));
    renderProjectSelect();
    route();
  }

  // ---------- routing (#/p/<id>/<tab> or #/admin/<tab>) ----------
  function route() {
    const [, kind, a, b] = location.hash.split("/");
    const projects = state.me.projects;
    if (kind === "admin" && isAdmin()) {
      state.view = "admin";
      state.atab = ["users", "fee-wallet", "activity"].includes(a) ? a : "projects";
    } else if (projects.length === 0) {
      state.view = isAdmin() ? "admin" : "empty";
    } else {
      state.view = "project";
      const wanted = kind === "p" ? a : safeGet(LAST_PROJECT);
      state.projectId = projects.some((p) => p.id === wanted) ? wanted : projects[0].id;
      state.tab = ["invoices", "transfers", "payouts", "webhooks", "settings", "integrate"].includes(b) ? b : "invoices";
      safeSet(LAST_PROJECT, state.projectId);
    }
    render();
  }
  window.addEventListener("hashchange", () => state.me && route());
  const go = (hash) => (location.hash === hash ? route() : (location.hash = hash));

  function renderProjectSelect() {
    const sel = $("project-select");
    sel.innerHTML = state.me.projects
      .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.network === "mainnet" ? "" : ` · ${esc(p.network)}`}${p.status === "disabled" ? " (disabled)" : ""}</option>`)
      .join("");
    $("switcher").hidden = state.me.projects.length === 0;
  }
  $("project-select").addEventListener("change", (e) => go(`#/p/${e.target.value}/${state.tab}`));
  $("admin-toggle").addEventListener("click", () => go(state.view === "admin" ? `#/p/${state.projectId || ""}` : "#/admin/projects"));

  function render() {
    $("project-view").hidden = state.view !== "project";
    $("admin-view").hidden = state.view !== "admin";
    $("empty-view").hidden = state.view !== "empty";
    $("admin-toggle").textContent = state.view === "admin" ? "← Projects" : "Admin";
    $("admin-toggle").classList.toggle("active", state.view === "admin");
    $$("[data-project-only]").forEach((el) => (el.hidden = state.view !== "project"));
    const p = project();
    const inProject = state.view === "project" && p;
    $("net-pill").hidden = !inProject;
    $("addr-short").hidden = !inProject;
    // Each project's own colour tints its dashboard; the admin console keeps the gateway colour.
    if (!state.defaultBrand) state.defaultBrand = getComputedStyle(document.documentElement).getPropertyValue("--brand").trim();
    document.documentElement.style.setProperty("--brand", (inProject && /^#[0-9a-f]{6}$/i.test(p.brand_color || "") && p.brand_color) || state.defaultBrand);
    if (inProject) {
      $("project-select").value = p.id;
      const live = p.network === "mainnet";
      $("net-pill").className = `pill ${live ? "pill-live" : "pill-test"}`;
      $("net-pill").textContent = live ? "Live · mainnet" : `Test · ${p.network}`;
      $("addr-short").textContent = short(p.pay_address, 6, 6);
      $("addr-short").title = p.pay_address;
      $("project-name").textContent = p.name;
      $("project-sub").textContent = `${p.status === "disabled" ? "Disabled · " : ""}${p.token.symbol} on TRON ${p.network} · ${p.id}`;
      $$("[data-symbol]").forEach((el) => (el.textContent = p.token.symbol));
      $$("#project-tabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
      $$("#project-view .panel").forEach((x) => (x.hidden = x.dataset.panel !== state.tab));
      renderSnippet();
    }
    if (state.view === "admin") {
      $$("#admin-tabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.atab === state.atab));
      $$("#admin-view .panel").forEach((x) => (x.hidden = x.dataset.apanel !== state.atab));
    }
    if (state.view === "empty") $("empty-text").textContent = isAdmin() ? "Create a project to start accepting USDT." : "An admin needs to add you to a project.";
    refresh(true);
  }

  $("project-tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab");
    if (t) go(`#/p/${state.projectId}/${t.dataset.tab}`);
  });
  $("admin-tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab");
    if (t) go(`#/admin/${t.dataset.atab}`);
  });
  $("filters").addEventListener("click", (e) => {
    const b = e.target.closest(".filter");
    if (!b) return;
    state.statusFilter = b.dataset.status;
    $$(".filter").forEach((x) => x.classList.toggle("active", x === b));
    loadInvoices().catch((err) => toast(err.message));
  });

  // ---------- project data ----------
  async function loadStats() {
    const s = await papi("/stats");
    const sym = s.currency;
    $("s-volume").textContent = `${money(s.paid_volume)} ${sym}`;
    $("s-count").textContent = `${plural(s.paid_count, "paid invoice")}`;
    $("s-24h").textContent = `${money(s.paid_last_24h.volume)} ${sym}`;
    $("s-24h-count").textContent = plural(s.paid_last_24h.count, "payment");
    $("s-open").textContent = s.open_count;
    $("s-conv").textContent = `${Math.round(s.conversion_rate * 100)}%`;
    $("s-total").textContent = `of ${plural(s.total_invoices, "invoice")}`;
  }

  // Base-unit comparisons for decimal strings (no floats for money).
  const units = (v) => {
    const [w, f = ""] = String(v || "0").split(".");
    return BigInt(w || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
  };
  const minus = (a, b) => {
    const d = units(a) - units(b);
    const w = d / 10n ** 18n;
    const f = (d % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
    return f ? `${w}.${f}` : `${w}`;
  };

  function sweepCell(inv) {
    const s = inv.sweep;
    if (inv.deposit_mode !== "forwarder") return '<span class="dim">—</span>';
    if (!s) return '<span class="status st-none">—</span>';
    const held = unsweptOf(inv);
    switch (s.status) {
      case "queued": return `<span class="status st-queued" title="${esc(s.error || "Waiting to be sent")}">queued</span>`;
      case "broadcast": return `<span class="status st-sweeping">sweeping</span>`;
      case "swept": return s.tx_url ? `<a class="status st-swept" href="${esc(s.tx_url)}" target="_blank" rel="noopener">swept ↗</a>` : `<span class="status st-swept" title="Flushed by someone else to the project wallet">swept</span>`;
      case "failed": return `<span class="status st-failed" title="${esc(s.error || "")}">failed</span>`;
      case "skipped": return `<span class="status st-held" title="${esc(s.error || `${held} ${inv.currency} held at the deposit address`)}">held</span>`;
      default: return `<span class="status st-none">${esc(s.status)}</span>`;
    }
  }

  // What is still at the deposit address: received, minus what reached the wallet, minus what reached the fee collector.
  const unsweptOf = (inv) => (inv.sweep ? minus(minus(inv.amount_received, inv.sweep.amount_swept), inv.sweep.fee_paid || "0") : inv.amount_received);

  function feeLine(inv) {
    const f = inv.network_fee;
    if (!f) return "";
    const who = f.payer === "customer" ? "paid by the customer, included in the amount" : "deducted from the payout";
    return `<div class="dim small" title="${esc(`Network fee ${f.amount} ${inv.currency}, ${who}. Collector ${f.collector}`)}">fee ${esc(f.amount)} · net ${esc(inv.amount_net)}</div>`;
  }

  function amountCell(inv) {
    return amountMain(inv) + feeLine(inv);
  }

  function amountMain(inv) {
    const base = `${esc(inv.amount_due)} <span class="dim">${esc(inv.currency)}</span>`;
    if (inv.deposit_mode !== "forwarder" || units(inv.amount_received) === units(inv.amount_due)) return base;
    if (units(inv.amount_received) === 0n) return base;
    const rec = units(inv.amount_received), due = units(inv.amount_due);
    let tag = "";
    if (rec < due) tag = `<span class="tag warn">partial</span>`;
    else if (inv.status === "expired") tag = `<span class="tag warn">paid late</span>`;
    else if (inv.status === "paid" && rec > units(inv.amount_paid || inv.amount_due)) tag = `<span class="tag">overpaid</span>`;
    else if (rec > due) tag = `<span class="tag">overpaid</span>`;
    return `${esc(inv.amount_received)} / ${base}${tag}`;
  }

  function forwarderActions(inv) {
    if (inv.deposit_mode !== "forwarder") return "";
    const out = [];
    const minSweep = (state.forwarderStatus || state.forwarder)?.sweep_min_amount || "0";
    const rec = units(inv.amount_received);
    if (["pending", "confirming", "expired"].includes(inv.status) && rec > 0n) {
      out.push(`<button class="btn btn-xs btn-ghost" data-accept="${esc(inv.id)}">Accept</button>`);
    }
    const unswept = unsweptOf(inv);
    const sweepable = ["failed", "skipped"].includes(inv.sweep?.status) || (units(unswept) > 0n && !["queued", "broadcast"].includes(inv.sweep?.status) && ["paid", "expired"].includes(inv.status));
    if (sweepable && units(unswept) > 0n) {
      // Also "below" when the balance does not exceed the unpaid network fee: such a sweep collects no fee (admins only).
      const feeDue = inv.network_fee ? minus(inv.network_fee.amount, inv.sweep?.fee_paid || "0") : "0";
      const below = units(unswept) < units(minSweep) || (units(feeDue) > 0n && units(unswept) <= units(feeDue));
      if (!below || isAdmin()) out.push(`<button class="btn btn-xs btn-ghost" data-sweep="${esc(inv.id)}" data-force="${below ? "1" : ""}">Sweep now</button>`);
    }
    if (isAdmin()) out.push(`<button class="btn btn-xs btn-ghost" data-recover="${esc(inv.id)}" data-recover-info="${esc(inv.pay_address)}">Recover…</button>`);
    return out.join("");
  }

  async function loadInvoices() {
    const q = new URLSearchParams({ limit: "100", ...(state.statusFilter ? { status: state.statusFilter } : {}) });
    const p = project();
    // The banner data is DB-only (requirements=0): the refresh loop never makes the server call the chain.
    const [{ data }] = await Promise.all([
      papi(`/invoices?${q}`),
      p?.deposit_mode === "forwarder" ? papi("/forwarder?requirements=0").then((f) => (state.forwarderStatus = f)) : Promise.resolve((state.forwarderStatus = null)),
    ]);
    const sim = p?.simulation_enabled;
    const showSweep = p?.deposit_mode === "forwarder" || data.some((i) => i.deposit_mode === "forwarder");
    $$("[data-sweep-col]").forEach((el) => (el.hidden = !showSweep));
    const fw = state.forwarderStatus;
    $("budget-banner").hidden = !(showSweep && fw?.budget_exhausted);
    $("budget-banner").textContent = "Sweeps are paused: the daily fee budget for this project is reached. Funds stay safe at their addresses and sweeps resume automatically.";
    $("feepayer-banner").hidden = !(showSweep && fw && !fw.fee_wallet);
    $("invoices-empty").hidden = data.length > 0;
    $("invoices").innerHTML = data.map((inv) => {
      const changed = state.knownStatuses.has(inv.id) && state.knownStatuses.get(inv.id) !== inv.status;
      state.knownStatuses.set(inv.id, inv.status);
      return `<tr class="${changed ? "flash" : ""}">
        <td><a class="mono" href="${esc(inv.checkout_url)}" target="_blank" rel="noopener">${esc(short(inv.id, 10, 4))}</a>${inv.description ? `<div class="dim">${esc(inv.description)}</div>` : ""}</td>
        <td class="mono">${esc(inv.order_id || "—")}</td>
        <td class="amt">${amountCell(inv)}</td>
        <td><span class="status st-${esc(inv.status)}">${esc(inv.status)}</span>${inv.settled_manually ? `<span class="tag" title="Settled manually${inv.amount_paid ? `: received ${esc(inv.amount_paid)}` : ""}">manual</span>` : ""}</td>
        ${showSweep ? `<td>${sweepCell(inv)}</td>` : ""}
        <td class="dim" title="${esc(inv.created_at)}">${esc(ago(inv.created_at))}</td>
        <td><div class="actions">
          ${inv.tx_url ? `<a class="btn btn-xs btn-ghost" href="${esc(inv.tx_url)}" target="_blank" rel="noopener">Tx ↗</a>` : ""}
          ${forwarderActions(inv)}
          <button class="btn btn-xs btn-ghost" data-copy="${esc(inv.checkout_url)}">Copy link</button>
          ${sim && (inv.status === "pending" || inv.status === "confirming") ? `<button class="btn btn-xs btn-ghost" data-simulate="${esc(inv.id)}">Simulate paid</button>` : ""}
        </div></td></tr>`;
    }).join("");
  }

  async function loadForwarder() {
    state.forwarder = await papi("/forwarder");
    return state.forwarder;
  }

  async function loadModeCard() {
    const p = state.settings.project;
    const fw = await loadForwarder();
    const card = $("mode-card");
    const current = p.deposit_mode || "amount";
    const radios = $$('input[name="deposit_mode"]', card);
    if (!card.contains(document.activeElement)) radios.forEach((r) => (r.checked = r.value === current));
    const editable = isAdmin() && !p.env_managed;
    radios.forEach((r) => (r.disabled = !editable));
    $("mode-env").hidden = !p.env_managed;
    $("forwarder-checks").innerHTML = fw.requirements.checks
      .map((c) => `<li class="${c.ok ? "" : "bad"}">${esc(c.message)}</li>`).join("");
    $("forwarder-kv").innerHTML = `
      <dt>Factory</dt><dd class="mono">${esc(fw.factory || "not configured")}</dd>
      <dt>Fee wallet</dt><dd class="mono">${fw.fee_wallet ? `${esc(fw.fee_wallet.address)} <span class="status st-${esc(fw.fee_wallet.level || "none")}">${esc(fw.fee_wallet.level || "unknown")}</span>` : "not configured"}</dd>
      <dt>Sweeps</dt><dd>${esc(fw.sweeps.queued)} queued · ${esc(fw.sweeps.in_flight)} in flight · ${esc(fw.sweeps.failed)} failed · ${esc(fw.sweeps.held)} held</dd>`;
    $("forwarder-notice").textContent = fw.notice;
    const sym = p.token?.symbol || "";
    $("fee-note").textContent = !fw.fee_collector
      ? "No fee collector is configured on the server, so sweeps are free for this project."
      : units(fw.sweep_fee) === 0n
        ? "This project's network fee is 0."
        : `Each invoice pays ${fw.sweep_fee} ${sym} to the operator for its sweep, ${fw.sweep_fee_payer === "customer" ? "added to what the customer pays" : "deducted from what your wallet receives"}. The fee is fixed into each deposit address when the invoice is created and is charged once per invoice.`;
    const feeInput = $("sweep-fee");
    if (document.activeElement !== feeInput) feeInput.value = p.sweep_fee_is_default ? "" : p.sweep_fee;
    feeInput.placeholder = `default (${p.sweep_fee})`;
    if (document.activeElement !== $("sweep-fee-payer")) $("sweep-fee-payer").value = p.sweep_fee_payer || "merchant";
    $("forwarder-wallet-note").hidden = current !== "forwarder";
    const deferred = p.sweep_policy === "deferred";
    $("collect-note").textContent =
      (p.customer_addresses
        ? "Invoices created with customer_ref reuse that customer's address. Its first sweep deploys it; later sweeps only flush it. Customer addresses carry no network fee. "
        : "Each invoice gets a new address. ") +
      (deferred
        ? `Paid funds wait at their addresses until a payout (Payouts tab)${p.auto_payout_amount || p.auto_payout_addresses ? `, which starts by itself at ${[p.auto_payout_amount && `${p.auto_payout_amount} ${sym} held`, p.auto_payout_addresses && `${p.auto_payout_addresses} addresses`].filter(Boolean).join(" or ")}` : ""}. Invoices are still marked paid at the same confirmations.`
        : "Paid funds are swept right after each payment.");
    const card2 = $("collect-settings");
    if (!card2.contains(document.activeElement)) {
      $("customer-addresses").checked = Boolean(p.customer_addresses);
      $("sweep-policy").value = p.sweep_policy || "immediate";
      $("auto-payout-amount").value = p.auto_payout_amount || "";
      $("auto-payout-addresses").value = p.auto_payout_addresses || "";
    }
    updateModeSave();
  }
  function updateModeSave() {
    const fw = state.forwarder;
    const p = state.settings?.project;
    if (!fw || !p) return;
    const picked = $$('input[name="deposit_mode"]', $("mode-card")).find((r) => r.checked)?.value || "amount";
    $("forwarder-info").hidden = picked !== "forwarder" && p.deposit_mode !== "forwarder";
    $("save-mode").disabled = p.env_managed || picked === p.deposit_mode || (picked === "forwarder" && !fw.requirements.ok);
  }
  $("mode-card").addEventListener("change", updateModeSave);

  async function loadTransfers() {
    const { data } = await papi("/transfers");
    const sym = symbol();
    $("transfers-empty").hidden = data.length > 0;
    $("transfers").innerHTML = data.map((t) => `<tr>
      <td><a class="mono" href="${esc(t.tx_url)}" target="_blank" rel="noopener">${esc(short(t.tx_id, 10, 6))}</a></td>
      <td class="mono dim">${esc(short(t.from_address))}${t.customer_address ? `<br><span class="tag" title="Sent to this customer's address">customer ${esc(t.customer_address.customer_ref)}</span>` : ""}</td>
      <td class="amt">${esc(t.amount)} <span class="dim">${esc(sym)}</span></td>
      <td>${t.invoice_id ? `<span class="mono">${esc(short(t.invoice_id, 10, 4))}</span>` : `<span class="status st-unmatched">unmatched</span>${t.confirmed ? ` <button class="btn btn-xs btn-ghost" data-assign="${esc(t.id)}" data-assign-info="${esc(`${t.amount} ${sym} from ${short(t.from_address)}`)}">Assign…</button>` : ""}`}${t.confirmed ? "" : ` <span class="status st-confirming">unconfirmed</span>`}</td>
      <td class="dim">${esc(ago(t.block_time))}</td></tr>`).join("");
  }

  async function loadPayouts() {
    const card = $("payouts-card");
    const p = project();
    if (p?.deposit_mode !== "forwarder") {
      card.innerHTML = `<h3>Payouts</h3><p class="dim small">Payouts are for forwarder mode (a deposit address per invoice or per customer). This project uses unique amounts: payments already arrive in the wallet.</p>`;
      $("payout-report").hidden = true;
      return;
    }
    const h = await papi("/held");
    const sym = h.currency;
    const rows = h.addresses.map((a) => `<tr>
      <td class="mono"><a href="${esc(explorerAddress(a.address))}" target="_blank" rel="noopener">${esc(short(a.address, 8, 6))}</a>${a.previous_wallet ? ' <span class="tag warn" title="Bound to a wallet this project no longer uses. It can only be swept there.">previous wallet</span>' : ""}</td>
      <td>${a.customer_ref ? `customer ${esc(a.customer_ref)}` : `<span class="mono dim">${esc(short(a.invoice_id || "", 10, 4))}</span>`}</td>
      <td class="amt">${esc(a.held)} <span class="dim">${esc(sym)}</span></td>
      <td>${a.deployed == null ? "" : a.deployed ? "flush only" : "deploy + flush"}</td>
      <td class="dim">${esc(a.sweep_error || a.sweep_status || "")}</td>
      <td><div class="actions">${a.kind === "address" && a.sweep_status !== "queued" && a.sweep_status !== "broadcast" ? `<button class="btn btn-xs btn-ghost" data-sweep-address="${esc(a.id)}">Sweep now</button>` : ""}</div></td></tr>`).join("");
    const payouts = h.payouts.map((x) => `<tr>
      <td class="dim">${esc(ago(x.created_at))}</td>
      <td>${esc(x.trigger)}${x.actor_email ? ` <span class="dim">${esc(x.actor_email)}</span>` : ""}</td>
      <td><span class="status st-${esc(x.status === "done" ? "paid" : "confirming")}">${esc(x.status)}</span></td>
      <td class="amt">${esc(x.swept)} / ${esc(x.addresses_planned)}</td>
      <td class="amt">${esc(x.amount_moved)} <span class="dim">${esc(sym)}</span></td>
      <td class="amt">${esc(x.total_fee_trx)} TRX${x.total_fee_value != null ? ` <span class="dim">≈ ${esc(x.total_fee_value)} ${esc(sym)}</span>` : ""}</td>
      <td><button class="btn btn-xs btn-ghost" data-payout-report="${esc(x.id)}">Details</button></td></tr>`).join("");
    card.innerHTML = `<div class="card-head"><h3>Payouts</h3><button type="button" class="btn btn-sm btn-primary" data-action="start-payout" ${h.payout_addresses && !h.running_payout ? "" : "disabled"}>Pay out ${esc(h.payout_total)} ${esc(sym)}</button></div>
      <p class="dim small">${h.sweep_policy === "deferred" ? "Deferred sweeping: paid funds wait at their deposit addresses until a payout sweeps them all." : "Sweeping is immediate: funds are swept after each payment, so little waits here."} A payout sends one transaction per address, each to the wallet bound into that address. Its real cost is read from the receipts.</p>
      <dl class="kv">
        <dt>Held</dt><dd>${esc(h.total_held)} ${esc(sym)} at ${esc(h.addresses.length)} addresses</dd>
        <dt>Next payout</dt><dd>${esc(h.payout_total)} ${esc(sym)} from ${esc(h.payout_addresses)} addresses${h.payout_estimate_trx ? ` · about ${esc(h.payout_estimate_trx)} TRX${h.payout_estimate_value ? ` (≈ ${esc(h.payout_estimate_value)} ${esc(sym)})` : ""} from measured sweeps` : ""}</dd>
        ${h.running_payout ? `<dt>Running</dt><dd class="mono">${esc(h.running_payout)}</dd>` : ""}
      </dl>
      ${rows ? `<div class="table-wrap flat"><table><thead><tr><th>Address</th><th>For</th><th class="r">Held</th><th>Next sweep</th><th>State</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="dim small">Nothing is held right now.</p>'}
      <h4 class="sub">Recent payouts</h4>
      ${payouts ? `<div class="table-wrap flat"><table><thead><tr><th>Started</th><th>Trigger</th><th>Status</th><th class="r">Swept</th><th class="r">Moved</th><th class="r">TRX spent</th><th></th></tr></thead><tbody>${payouts}</tbody></table></div>` : '<p class="dim small">No payouts yet.</p>'}
      <p class="dim small">TRX amounts in ${esc(sym)} use the operator's TRX price and are shown for information only. Nothing is deducted from your funds.</p>`;
    if (state.payoutReport) await showPayoutReport(state.payoutReport).catch(() => {});
  }

  async function showPayoutReport(id) {
    state.payoutReport = id;
    const r = await papi(`/payouts/${encodeURIComponent(id)}`);
    const sym = symbol();
    const box = $("payout-report");
    box.hidden = false;
    box.innerHTML = `<div class="card-head"><h3>Payout ${esc(short(r.id, 10, 4))}</h3><span class="status st-${esc(r.status === "done" ? "paid" : "confirming")}">${esc(r.status)}</span></div>
      <dl class="kv">
        <dt>Moved</dt><dd>${esc(r.amount_moved)} ${esc(sym)} from ${esc(r.swept)} addresses${r.in_flight ? ` · ${esc(r.in_flight)} in flight` : ""}</dd>
        <dt>Total cost</dt><dd>${esc(r.total_fee_trx)} TRX · ${esc(r.total_energy)} energy${r.total_fee_value != null ? ` · ≈ ${esc(r.total_fee_value)} ${esc(sym)}` : ""}</dd>
        <dt>Per address</dt><dd>${r.fee_per_address_trx ? `${esc(r.fee_per_address_trx)} TRX${r.fee_per_address_value != null ? ` · ≈ ${esc(r.fee_per_address_value)} ${esc(sym)}` : ""}` : "—"}</dd>
      </dl>
      <div class="table-wrap flat"><table><thead><tr><th>Address</th><th>For</th><th>Kind</th><th class="r">Moved</th><th class="r">TRX</th><th class="r">Energy</th><th>Transactions</th></tr></thead><tbody>
      ${r.addresses.map((a) => `<tr>
        <td class="mono">${esc(short(a.address, 8, 6))}</td>
        <td>${a.customer_ref ? `customer ${esc(a.customer_ref)}` : "invoice"}</td>
        <td>${a.deployed == null ? "" : a.deployed ? "deploy + flush" : "flush only"}</td>
        <td class="amt">${esc(a.amount_moved)}</td>
        <td class="amt">${esc(a.fee_trx)}</td>
        <td class="amt">${esc(a.energy_used)}</td>
        <td>${a.tx_urls.map((u, i) => `<a class="mono" href="${esc(u)}" target="_blank" rel="noopener">tx ${i + 1}</a>`).join(" ")} <span class="dim">${esc(a.status)}</span></td></tr>`).join("")}
      </tbody></table></div>`;
  }

  async function loadWebhooks() {
    const { data, configured } = await papi("/webhooks");
    $("wh-note").innerHTML = configured
      ? "Signed with HMAC-SHA256 in the <code>Qirsh-Signature</code> header. Failed deliveries retry with backoff for about 2 days."
      : "No webhook URL yet. Add one under <b>Settings</b> to get notified when invoices are paid.";
    $("wh-test").hidden = !configured;
    $("webhooks-empty").hidden = data.length > 0;
    $("webhooks").innerHTML = data.map((e) => `<tr>
      <td class="mono">${esc(e.type)}</td>
      <td class="mono dim">${esc(short(e.invoice_id, 10, 4))}</td>
      <td><span class="status st-${esc(e.status)}">${esc(e.status)}</span></td>
      <td>${esc(e.attempts)}</td>
      <td class="dim">${esc(e.last_error || (e.last_status_code ? `HTTP ${e.last_status_code}` : "—"))}</td>
      <td><div class="actions">${e.status !== "delivered" ? `<button class="btn btn-xs btn-ghost" data-retry="${esc(e.id)}">Retry now</button>` : ""}</div></td></tr>`).join("");
  }

  async function loadSettings() {
    const s = await papi("/settings");
    state.settings = s;
    const p = s.project;
    const g = $("general-form");
    if (!g.contains(document.activeElement)) {
      g.name.value = p.name;
      g.brand_color.value = p.brand_color || "#007a3d";
      g.invoice_ttl_minutes.value = p.invoice_ttl_minutes;
    }
    const w = $("webhook-form");
    if (!w.contains(document.activeElement)) w.webhook_url.value = p.webhook_url || "";
    w.webhook_url.disabled = p.env_managed;
    w.webhook_url.title = p.env_managed ? "Set by WEBHOOK_URL in the server environment" : "";
    const sec = $("wh-secret");
    sec.textContent = sec.dataset.masked === "1" ? "•".repeat(24) : s.webhook_secret;
    $("keys").innerHTML = s.api_keys.length
      ? s.api_keys.map((k) => `<tr class="${k.revoked_at ? "revoked" : ""}">
          <td class="mono">${esc(k.prefix)}</td><td>${esc(k.label || "—")}</td>
          <td class="dim">${k.revoked_at ? "revoked" : esc(ago(k.last_used_at))}</td>
          <td><div class="actions">${k.revoked_at ? "" : `<button class="btn btn-xs btn-ghost danger" data-revoke="${esc(k.id)}">Revoke</button>`}</div></td></tr>`).join("")
      : `<tr><td colspan="4" class="dim">No keys yet.</td></tr>`;
    $("wallet-kv").innerHTML = `
      <dt>Network</dt><dd>${esc(p.network)}${p.network === "mainnet" ? "" : " (testnet)"}</dd>
      <dt>Address</dt><dd class="mono">${esc(p.pay_address)} <button type="button" class="btn btn-xs btn-ghost" data-copy="${esc(p.pay_address)}">Copy</button></dd>
      <dt>Token</dt><dd>${esc(p.token.symbol)} · <span class="mono dim">${esc(p.token.contract)}</span></dd>
      <dt>Simulation</dt><dd>${p.simulation_enabled ? "Enabled" : "Off"}</dd>
      <dt>Status</dt><dd>${esc(p.status)}${p.env_managed ? " · configured by environment" : ""}</dd>`;
    $("members").innerHTML = s.members.length
      ? s.members.map((m) => `<li><span class="avatar">${esc((m.name || m.email).slice(0, 1).toUpperCase())}</span><div><b>${esc(m.name || m.email)}</b><span class="dim">${esc(m.email)}</span></div></li>`).join("")
      : `<li class="dim">No members yet${isAdmin() ? " — add one in Admin → Users." : "."}</li>`;
    await loadModeCard();
    window.TGSecurity.loadProjectActivity(p.id).catch(() => {});
  }

  async function loadHealth() {
    const res = await fetch("/health", { cache: "no-store" }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    const ok = Boolean(data?.ok);
    for (const id of ["live", "live-admin"]) {
      const live = $(id);
      live.classList.toggle("down", !ok);
      live.lastChild.textContent = ok ? "Live" : "Watcher down";
      live.title = ok
        ? `Last chain poll: ${data.watcher?.last_poll_at ? ago(data.watcher.last_poll_at) : "starting…"}`
        : `Payments are not being detected: ${data?.watcher?.last_error || "gateway unreachable"}`;
    }
    const sw = data?.sweeper;
    const pill = $("sweep-pill");
    pill.hidden = !sw || !sw.enabled || sw.ok;
    if (sw && !sw.ok) {
      pill.lastChild.textContent = sw.failed ? `${sw.failed} sweep${sw.failed === 1 ? "" : "s"} failed` : "Sweeps delayed";
      pill.title = `${sw.queued} queued, ${sw.in_flight} in flight, ${sw.failed} failed. Funds stay at their deposit addresses until swept.`;
    }
  }

  // ---------- admin data ----------
  async function loadAdminProjects() {
    const { data } = await api("/admin/projects");
    state.adminProjects = data;
    $("admin-projects").innerHTML = data.length
      ? data.map((p) => `<article class="pcard ${p.status === "disabled" ? "off" : ""}">
          <header><span class="pdot" style="background:${/^#[0-9a-f]{6}$/i.test(p.brand_color || "") ? p.brand_color : "var(--brand)"}"></span><h4>${esc(p.name)}</h4>
            <span class="pill ${p.network === "mainnet" ? "pill-live" : "pill-test"}">${p.network === "mainnet" ? "mainnet" : esc(p.network)}</span></header>
          <p class="mono dim small" title="${esc(p.pay_address)}">${esc(short(p.pay_address, 8, 8))}</p>
          <div class="pstats"><div><b>${esc(money(p.stats.paid_volume))}</b><span>${esc(p.token.symbol)} received</span></div><div><b>${esc(p.stats.paid_count)}</b><span>paid</span></div><div><b>${esc(p.stats.open_count)}</b><span>open</span></div></div>
          <p class="small">${p.members.length ? p.members.map((m) => `<span class="chip-user" title="${esc(m.email)}">${esc(m.name || m.email)}</span>`).join(" ") : `<span class="dim">No project user yet</span>`}</p>
          <footer><a class="btn btn-xs btn-primary" href="#/p/${esc(p.id)}/invoices">Open</a><button class="btn btn-xs btn-ghost" data-edit-project="${esc(p.id)}">Edit</button>${p.status === "disabled" ? "<span class=\"tag\">disabled</span>" : ""}</footer>
        </article>`).join("")
      : `<p class="empty">No projects yet. Create one for each store or app.</p>`;
  }

  async function loadAdminUsers() {
    const [{ data: users }, { data: projects }] = await Promise.all([api("/admin/users"), api("/admin/projects")]);
    state.adminUsers = users;
    state.adminProjects = projects;
    const names = new Map(projects.map((p) => [p.id, p.name]));
    $("admin-users").innerHTML = users.map((u) => `<tr class="${u.disabled ? "revoked" : ""}">
        <td><b>${esc(u.name || u.email.split("@")[0])}</b><div class="dim">${esc(u.email)}</div></td>
        <td><span class="status ${u.role === "admin" ? "st-paid" : "st-pending"}">${esc(u.role)}</span>${u.disabled ? ' <span class="tag">disabled</span>' : ""}</td>
        <td>${u.role === "admin" ? '<span class="dim">All projects</span>' : u.project_ids.map((id) => `<span class="chip-user">${esc(names.get(id) || id)}</span>`).join(" ") || '<span class="dim">None</span>'}</td>
        <td class="dim">${esc(ago(u.last_login_at))}</td>
        <td><div class="actions"><button class="btn btn-xs btn-ghost" data-edit-user="${esc(u.id)}">Edit</button><button class="btn btn-xs btn-ghost" data-reset-user="${esc(u.id)}">Reset password</button></div></td></tr>`).join("");
  }

  async function loadAdminFeeWallet() {
    const d = await api("/admin/forwarder");
    const card = $("fee-wallet-card");
    if (!d.fee_payer.configured) {
      card.innerHTML = `<h3>Fee wallet</h3><p class="dim small">No fee wallet key is configured. Create one with <code>npm run admin -- fee-wallet new</code>, set <code>FEE_PAYER_PRIVATE_KEY</code> (or <code>_FILE</code>), and send it a small amount of TRX.</p>`;
      return;
    }
    const nets = Object.entries(d.networks);
    const rateForm = $("rate-form");
    if (!rateForm.contains(document.activeElement)) rateForm.trx_usdt_rate.value = d.trx_usdt_rate_source === "admin" ? d.trx_usdt_rate : "";
    $("rate-source").textContent = d.trx_usdt_rate
      ? `In use: 1 TRX = ${d.trx_usdt_rate} (${d.trx_usdt_rate_source === "admin" ? "set here" : "from TRX_USDT_RATE"}).`
      : "No TRX price is set, so no fee is recommended.";
    const feeRows = (n) => n.projects.length
      ? `<div class="table-wrap flat"><table>
          <thead><tr><th>Project</th><th class="r">Fee</th><th>Paid by</th><th class="r">Sweeps</th><th class="r">Fees collected</th><th class="r">TRX spent</th><th></th></tr></thead>
          <tbody>${n.projects.map((p) => `<tr>
            <td>${esc(p.name)}</td>
            <td class="amt">${esc(p.sweep_fee)}</td>
            <td>${esc(p.sweep_fee_payer)}</td>
            <td class="amt">${esc(p.sweeps)}</td>
            <td class="amt">${esc(p.fees_collected)}</td>
            <td class="amt">${esc(p.trx_spent)}${p.trx_spent_value != null ? ` <span class="dim">≈ ${esc(p.trx_spent_value)}</span>` : ""}</td>
            <td>${p.covered == null ? "" : p.covered ? '<span class="tag">covered</span>' : '<span class="tag warn">below cost</span>'}</td></tr>`).join("")}</tbody>
        </table></div>`
      : '<p class="dim small">No project uses forwarder mode on this network yet.</p>';
    card.innerHTML = `<div class="card-head"><h3>Fee wallet</h3></div>
      <dl class="kv"><dt>Address</dt><dd class="mono">${esc(d.fee_payer.address)} <button type="button" class="btn btn-xs btn-ghost" data-copy="${esc(d.fee_payer.address)}">Copy</button></dd></dl>
      ${nets.length ? nets.map(([name, n]) => {
        const w = n.fee_wallet || {};
        const level = w.level || "not configured";
        return `<div class="net-block"><h4>${esc(name)} <span class="status st-${esc(w.level || "none")}">${esc(level)}</span></h4>
          <dl class="kv">
            <dt>Balance</dt><dd>${w.error ? `<span class="dim">${esc(w.error)}</span>` : `${esc(w.balance_trx ?? "—")} TRX · ${esc(w.energy_available ?? 0)} energy`}</dd>
            ${w.token_balance && w.token_balance !== "0" ? `<dt>Warning</dt><dd>This wallet holds the payment token. Move it out: this wallet's key is on the server.</dd>` : ""}
            <dt>Factory</dt><dd class="mono">${esc(n.factory || "not configured")} ${n.factory ? (n.verified ? '<span class="tag">verified</span>' : '<span class="tag warn">not verified</span>') : ""}</dd>
            <dt>Sweeps</dt><dd>${esc(n.sweeps.queued)} queued · ${esc(n.sweeps.in_flight)} in flight · ${esc(n.sweeps.failed)} failed · ${esc(n.sweeps.held)} held</dd>
            <dt>Average fee</dt><dd>${n.avg_fee_trx ? `${esc(n.avg_fee_trx)} TRX (last ${esc(n.avg_fee_sample)} sweeps)` : "—"}</dd>
            <dt>By sweep kind</dt><dd>${sweepKinds(n.sweep_costs)}</dd>
            ${resourceRows(w)}
            ${n.fee_payer && n.fee_payer !== d.fee_payer.address ? `<dt>Fee wallet</dt><dd class="mono">${esc(n.fee_payer)}</dd>` : ""}
            <dt>Fee collector</dt><dd class="mono">${n.fee_collector ? esc(n.fee_collector) : '<span class="dim">not set: sweeps are free (FEE_COLLECTOR_ADDRESS)</span>'}</dd>
            <dt>Default fee</dt><dd>${esc(n.sweep_fee_default)} <span class="dim">(SWEEP_FEE_DEFAULT)</span></dd>
            <dt>Recommended fee</dt><dd>${n.recommended_sweep_fee ? `${esc(n.recommended_sweep_fee)} <span class="dim">per invoice: the average sweep cost at your TRX price</span>` : '<span class="dim">needs confirmed sweeps and a TRX price</span>'}</dd>
          </dl>
          <h4 class="sub">Fees and gas by project</h4>
          ${feeRows(n)}</div>`;
      }).join("") : '<p class="dim small">No network has a forwarder factory or forwarder invoices yet.</p>'}`;
  }

  function sweepKinds(c) {
    if (!c) return "—";
    const one = (label, k) => (k.sample ? `${label}: ${esc(k.avg_trx)} TRX, ${esc(k.avg_energy)} energy (${esc(k.sample)})` : `${label}: no data yet`);
    return `${one("deploy + flush", c.deploy)} · ${one("flush only", c.flush)}`;
  }

  /** Staked and delegated resources, and what the next sweep burns with them. */
  function resourceRows(w) {
    const r = w.resources;
    if (!r) return "";
    const e = w.effective_cost;
    return `<dt>Energy</dt><dd>${esc(w.energy_available ?? 0)} available now · ${esc(r.energy_used)} of ${esc(r.energy_limit)} per day used</dd>
      <dt>Bandwidth</dt><dd>${esc(r.bandwidth_used)} of ${esc(r.bandwidth_limit)} staked · ${esc(r.free_bandwidth_used)} of ${esc(r.free_bandwidth_limit)} free per day used</dd>
      <dt>Staked</dt><dd>${esc(r.staked_for_energy_trx)} TRX for energy · ${esc(r.staked_for_bandwidth_trx)} TRX for bandwidth</dd>
      <dt>Delegated</dt><dd>in: ${esc(r.delegated_in_energy_trx)} TRX energy, ${esc(r.delegated_in_bandwidth_trx)} TRX bandwidth · out: ${esc(r.delegated_out_energy_trx)} TRX energy, ${esc(r.delegated_out_bandwidth_trx)} TRX bandwidth</dd>
      <dt>Cost per sweep</dt><dd>${e
        ? `${esc(e.energy_per_sweep)} energy on average. Burned without energy: ${esc(e.burn_without_energy_trx)} TRX. Next sweep: ${e.covered_by_staked_energy ? "covered by staked energy (0 TRX for energy)" : `${esc(e.next_sweep_burn_trx)} TRX burned for energy`}. Staked energy pays for about ${esc(e.sweeps_per_day_from_stake)} sweeps a day. Bandwidth adds up to about 0.5 TRX per transaction once the free bandwidth is used.`
        : '<span class="dim">needs confirmed sweeps</span>'}</dd>`;
  }

  async function loadAdminActivity() {
    if (!state.adminProjects.length) state.adminProjects = (await api("/admin/projects")).data;
    await window.TGSecurity.loadAdminActivity(state.adminProjects);
  }

  // ---------- refresh loop ----------
  let refreshing = false;
  async function refresh(force = false) {
    if (!state.me || (refreshing && !force)) return;
    refreshing = true;
    try {
      const jobs = [loadHealth()];
      if (state.view === "project" && state.projectId) {
        jobs.push(loadStats());
        if (state.tab === "invoices") jobs.push(loadInvoices());
        if (state.tab === "transfers") jobs.push(loadTransfers());
        if (state.tab === "payouts") jobs.push(loadPayouts());
        if (state.tab === "webhooks") jobs.push(loadWebhooks());
        if (state.tab === "settings" && force) jobs.push(loadSettings());
      }
      if (state.view === "admin") jobs.push(state.atab === "users" ? loadAdminUsers() : state.atab === "fee-wallet" ? loadAdminFeeWallet() : state.atab === "activity" ? loadAdminActivity() : loadAdminProjects());
      await Promise.all(jobs);
    } catch (err) {
      if (state.me) toast(err.message);
    } finally {
      refreshing = false;
    }
  }
  setInterval(() => { if (!document.hidden && !document.querySelector("dialog[open]")) refresh(); }, 5000);

  async function reloadMe() {
    state.me = await api("/me");
    renderProjectSelect();
  }

  // ---------- clicks ----------
  document.addEventListener("click", async (e) => {
    const el = (sel) => e.target.closest(sel);
    let t;
    if (!el(".menu")) $("user-menu").hidden = true;
    if (el("#user-btn")) { $("user-menu").hidden = !$("user-menu").hidden; return; }
    if ((t = el("[data-copy]"))) { copy(t.dataset.copy); return; }
    try {
      if ((t = el("[data-simulate]"))) {
        await papi(`/invoices/${encodeURIComponent(t.dataset.simulate)}/simulate-payment`, { method: "POST" });
        toast("Marked as paid (simulation)");
        refresh(true);
      } else if ((t = el("[data-accept]"))) {
        await acceptDeposit(t.dataset.accept);
      } else if ((t = el("[data-sweep]"))) {
        const force = t.dataset.force === "1";
        if (force && !confirm("This balance is below the sweep minimum: the fee will be more than what moves. Sweep anyway?")) return;
        await papi(`/invoices/${encodeURIComponent(t.dataset.sweep)}/sweep`, { method: "POST", body: { force } });
        toast("Sweep queued");
        refresh(true);
      } else if ((t = el("[data-sweep-address]"))) {
        await papi(`/deposit-addresses/${encodeURIComponent(t.dataset.sweepAddress)}/sweep`, { method: "POST", body: {} });
        toast("Sweep queued");
        refresh(true);
      } else if ((t = el("[data-payout-report]"))) {
        await showPayoutReport(t.dataset.payoutReport);
      } else if ((t = el("[data-recover]"))) {
        const form = openDialog("recover-dlg", (f) => (f.querySelector("[data-info]").textContent = `Deposit address ${t.dataset.recoverInfo}`));
        form.dataset.invoice = t.dataset.recover;
      } else if ((t = el("[data-assign]"))) {
        const form = openDialog("assign-dlg", (f) => (f.querySelector("[data-info]").textContent = t.dataset.assignInfo));
        form.dataset.transfer = t.dataset.assign;
        const btn = form.querySelector('button[value="submit"]');
        btn.dataset.force = "";
        btn.textContent = "Assign & mark paid";
      } else if ((t = el("[data-retry]"))) {
        await papi(`/webhooks/${encodeURIComponent(t.dataset.retry)}/retry`, { method: "POST" });
        toast("Retry queued");
        setTimeout(() => refresh(true), 800);
      } else if ((t = el("[data-revoke]"))) {
        if (!confirm("Revoke this API key? Requests using it will fail immediately.")) return;
        await papi(`/keys/${encodeURIComponent(t.dataset.revoke)}`, { method: "DELETE" });
        toast("Key revoked");
        loadSettings();
      } else if ((t = el("[data-edit-project]"))) {
        editProject(t.dataset.editProject);
      } else if ((t = el("[data-edit-user]"))) {
        editUser(t.dataset.editUser);
      } else if ((t = el("[data-reset-user]"))) {
        const u = state.adminUsers.find((x) => x.id === t.dataset.resetUser);
        if (!confirm(`Reset the password for ${u.email}? They will be signed out everywhere.`)) return;
        const { password } = await api(`/admin/users/${encodeURIComponent(u.id)}/reset-password`, { method: "POST" });
        reveal("New password", `Send this to ${u.email} over a private channel. It is shown only once.`, [{ label: "Password", value: password }]);
      } else if ((t = el("[data-action]"))) {
        await action(t.dataset.action, t);
      } else if (el("#export")) {
        const res = await fetch(`/dashboard/api/projects/${encodeURIComponent(state.projectId)}/exports/invoices.csv${state.statusFilter ? `?status=${state.statusFilter}` : ""}`, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
        const url = URL.createObjectURL(await res.blob());
        Object.assign(document.createElement("a"), { href: url, download: `qirsh-${state.projectId}-${new Date().toISOString().slice(0, 10)}.csv` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else if (el("#wh-test")) {
        await action("test-webhook");
      } else if (el("#new-invoice")) {
        openDialog("invoice-dlg");
      }
    } catch (err) {
      toast(err.message);
    }
  });

  async function action(name, el) {
    switch (name) {
      case "logout":
        await api("/logout", { method: "POST" }).catch(() => {});
        showLogin();
        return;
      case "change-password":
        $("user-menu").hidden = true;
        openDialog("password-dlg");
        return;
      case "new-project":
        openDialog("project-dlg", (f) => {
          f.querySelector("h3").textContent = "New project";
          f.dataset.edit = "";
          f.dataset.generated = "";
          f.network.value = "mainnet";
          $$("[data-create-only]", f).forEach((x) => (x.hidden = false));
          $$("[data-edit-only]", f).forEach((x) => (x.hidden = true));
          syncWalletChoice(f);
        });
        return;
      case "change-wallet": {
        const pid = el?.closest("form")?.dataset.edit || state.projectId;
        const p = state.adminProjects.find((x) => x.id === pid) || state.me.projects.find((x) => x.id === pid);
        if (!p) return;
        el?.closest("dialog")?.close();
        window.TGWallet.change(p, {
          onDone: async () => {
            await reloadMe();
            render();
          },
        });
        return;
      }
      case "edit-project":
        editProject(state.projectId);
        return;
      case "new-user":
        openUserDialog(null);
        return;
      case "new-key":
        openDialog("key-dlg");
        return;
      case "reveal-secret": {
        const sec = $("wh-secret");
        sec.dataset.masked = sec.dataset.masked === "1" ? "0" : "1";
        sec.textContent = sec.dataset.masked === "1" ? "•".repeat(24) : state.settings.webhook_secret;
        return;
      }
      case "copy-secret":
        copy(state.settings.webhook_secret, "Secret copied");
        return;
      case "rotate-secret": {
        if (!confirm("Rotate the webhook secret? Your store must use the new secret to verify events from now on.")) return;
        const { webhook_secret } = await papi("/webhook-secret/rotate", { method: "POST" });
        reveal("New webhook secret", "Update QIRSH_WEBHOOK_SECRET in your store now.", [{ label: "Secret", value: webhook_secret }]);
        loadSettings();
        return;
      }
      case "save-fee": {
        const raw = $("sweep-fee").value.trim();
        if (raw && !/^(0|[1-9]\d*)(\.\d+)?$/.test(raw)) throw new Error('Enter the fee as a number like "1.5", or leave it empty for the default.');
        await papi("/settings", { method: "PATCH", body: { sweep_fee: raw === "" ? null : raw, sweep_fee_payer: $("sweep-fee-payer").value } });
        toast("Network fee saved. It applies to new invoices.");
        await reloadMe();
        await loadSettings();
        return;
      }
      case "save-mode": {
        const picked = $$('input[name="deposit_mode"]', $("mode-card")).find((r) => r.checked)?.value;
        if (!picked) return;
        try {
          await papi("/settings", { method: "PATCH", body: { deposit_mode: picked } });
        } catch (err) {
          if (err.code === "forwarder_requirements") await loadModeCard().catch(() => {});
          throw err;
        }
        toast(picked === "forwarder" ? "New invoices get their own deposit address" : "New invoices use unique amounts");
        await reloadMe();
        await loadSettings();
        return;
      }
      case "save-collection": {
        const amount = $("auto-payout-amount").value.trim();
        const count = $("auto-payout-addresses").value.trim();
        if (amount && !/^(0|[1-9]\d*)(\.\d+)?$/.test(amount)) throw new Error('Enter the payout threshold as a number like "500", or leave it empty.');
        if (count && !/^[1-9]\d{0,4}$/.test(count)) throw new Error("Enter the number of addresses as a whole number, or leave it empty.");
        await papi("/settings", {
          method: "PATCH",
          body: {
            customer_addresses: $("customer-addresses").checked,
            sweep_policy: $("sweep-policy").value,
            auto_payout_amount: amount === "" ? null : amount,
            auto_payout_addresses: count === "" ? null : Number(count),
          },
        });
        toast("Saved");
        await reloadMe();
        await loadSettings();
        return;
      }
      case "start-payout": {
        const h = await papi("/held");
        if (!confirm(`Sweep ${h.payout_addresses} addresses now (${h.payout_total} ${h.currency})? Each sweep is one transaction paid by the fee wallet${h.payout_estimate_trx ? `, about ${h.payout_estimate_trx} TRX in total` : ""}.`)) return;
        const r = await papi("/payouts", { method: "POST" });
        toast(`Payout started: ${r.addresses_planned} addresses`);
        state.payoutReport = r.id;
        refresh(true);
        return;
      }
      case "test-webhook": {
        const r = await papi("/webhooks/test", { method: "POST" });
        toast(r.ok ? `Test event delivered (HTTP ${r.status})` : `Test failed: ${r.error}`);
        return;
      }
    }
  }

  function editProject(pid) {
    const p = state.adminProjects.find((x) => x.id === pid) || state.me.projects.find((x) => x.id === pid);
    if (!p) return;
    openDialog("project-dlg", (f) => {
      f.querySelector("h3").textContent = `Edit ${p.name}`;
      f.dataset.edit = p.id;
      f.name.value = p.name;
      f.network.value = p.network;
      f.status.value = p.status;
      f.allow_simulation.checked = p.simulation_enabled;
      $$("[data-create-only]", f).forEach((x) => (x.hidden = true));
      $$("[data-edit-only]", f).forEach((x) => (x.hidden = false));
      f.querySelector("[data-wallet]").textContent = p.pay_address;
      f.querySelector('[data-action="change-wallet"]').hidden = Boolean(p.env_managed);
    });
  }

  function openUserDialog(user) {
    openDialog("user-dlg", (f) => {
      f.querySelector("h3").textContent = user ? `Edit ${user.email}` : "New user";
      f.dataset.edit = user?.id || "";
      $$("[data-create-only]", f).forEach((x) => { x.hidden = Boolean(user); x.querySelector("input").required = !user; });
      $$("[data-edit-only]", f).forEach((x) => (x.hidden = !user));
      f.querySelector("[data-projects]").innerHTML = state.adminProjects
        .map((p) => `<label class="check"><input type="checkbox" name="project_ids" value="${esc(p.id)}" ${user?.project_ids.includes(p.id) ? "checked" : ""}> ${esc(p.name)} <span class="dim">${esc(p.network)}</span></label>`)
        .join("") || '<p class="dim small">No projects yet.</p>';
      if (user) {
        f.name.value = user.name || "";
        f.role.value = user.role;
        f.disabled.checked = user.disabled;
      }
    });
  }
  async function editUser(uid) {
    if (!state.adminProjects.length) state.adminProjects = (await api("/admin/projects")).data;
    openUserDialog(state.adminUsers.find((u) => u.id === uid));
  }

  async function acceptDeposit(id, force = false) {
    try {
      await papi(`/invoices/${encodeURIComponent(id)}/accept`, { method: "POST", body: { force } });
    } catch (err) {
      if (err.code === "needs_confirmation" && !force) {
        if (confirm(`${err.message.replace(/ Send force=true to accept anyway\.$/, "")}\n\nMark this invoice as paid anyway?`)) return acceptDeposit(id, true);
        return;
      }
      throw err;
    }
    toast("Invoice marked as paid");
    refresh(true);
  }

  // ---------- form handlers ----------
  handlers["invoice-dlg"] = async (form, f) => {
    const payload = { amount: String(f.get("amount")).trim() };
    if (f.get("order_id")) payload.order_id = String(f.get("order_id")).trim();
    if (f.get("description")) payload.description = String(f.get("description")).trim();
    const inv = await papi("/invoices", { method: "POST", body: payload });
    form.closest("dialog").close();
    window.open(inv.checkout_url, "_blank", "noopener");
    if (inv.deposit_mode === "forwarder") {
      reveal("Invoice created", "This invoice has its own deposit address. The customer sends the amount below to it.", [
        { label: "Deposit address", value: inv.pay_address },
        { label: `Amount (${inv.currency})`, value: inv.amount_due },
        ...(inv.network_fee ? [{ label: `Network fee (${inv.network_fee.payer === "customer" ? "paid by the customer, included" : "deducted from your payout"})`, value: inv.network_fee.amount }] : []),
        { label: "Checkout", value: inv.checkout_url },
      ]);
    }
    refresh(true);
  };

  handlers["recover-dlg"] = async (form, f) => {
    const asset = f.get("kind") === "trx" ? "trx" : String(f.get("token") || "").trim();
    if (!asset) throw new Error("Enter the token contract address.");
    const res = await api(`/admin/invoices/${encodeURIComponent(form.dataset.invoice)}/recover`, { method: "POST", body: { asset } });
    form.closest("dialog").close();
    toast(`Recovery sent (${res.txId.slice(0, 10)}…)`);
    refresh(true);
  };

  handlers["assign-dlg"] = async (form, f, btn) => {
    const force = btn.dataset.force === "1";
    try {
      await papi(`/transfers/${encodeURIComponent(form.dataset.transfer)}/assign`, { method: "POST", body: { invoice_id: String(f.get("invoice_id")).trim(), force } });
    } catch (err) {
      if (err.code === "needs_confirmation") { btn.dataset.force = "1"; btn.textContent = "Assign anyway"; }
      throw err;
    }
    form.closest("dialog").close();
    toast("Invoice marked as paid");
    refresh(true);
  };

  // New project: "Generate a new wallet" (default) or "Use an existing address".
  function syncWalletChoice(form) {
    const existing = form.wallet_mode.value === "existing";
    form.querySelector("[data-existing]").hidden = !existing;
    form.merchant_address.required = existing;
    const note = form.querySelector("[data-generated]");
    note.hidden = existing || !form.dataset.generated;
    note.textContent = form.dataset.generated ? `Using the wallet you just created: ${form.dataset.generated}` : "";
  }
  $("project-dlg").addEventListener("change", (e) => { if (e.target.name === "wallet_mode") syncWalletChoice(e.target.form); });

  handlers["project-dlg"] = async (form, f) => {
    const base = {
      name: String(f.get("name")).trim(),
      network: f.get("network"),
      allow_simulation: f.get("allow_simulation") === "on" && f.get("network") !== "mainnet",
    };
    if (form.dataset.edit) {
      const current = state.adminProjects.find((p) => p.id === form.dataset.edit) || state.me.projects.find((p) => p.id === form.dataset.edit);
      const body = { name: base.name, status: f.get("status") };
      // The wallet is changed through "Change wallet…" (review step, last-4 check), never from this form.
      if (!current?.env_managed) Object.assign(body, { network: base.network, allow_simulation: base.allow_simulation });
      await api(`/admin/projects/${encodeURIComponent(form.dataset.edit)}`, { method: "PATCH", body });
      form.closest("dialog").close();
      toast("Project saved");
    } else {
      let address;
      if (f.get("wallet_mode") === "existing") {
        address = String(f.get("merchant_address") || "").trim();
        if (!window.QirshWalletKit.isValidTronAddress(address)) throw new Error("Enter a valid TRON address (T…): the checksum does not match.");
      } else {
        // Generated in this browser (wallet.js). Only the address comes back; it is kept so a retry reuses it.
        address = form.dataset.generated || (await window.TGWallet.generate({ network: base.network, label: base.name }));
        form.dataset.generated = address;
        syncWalletChoice(form);
      }
      const body = window.QirshWalletKit.projectPayload({
        ...base,
        webhook_url: String(f.get("webhook_url") || "").trim(),
        owner_email: String(f.get("owner_email") || "").trim(),
        owner_name: String(f.get("owner_name") || "").trim(),
      }, address);
      const res = await api("/admin/projects", { method: "POST", body });
      form.dataset.generated = "";
      form.closest("dialog").close();
      const items = [
        { label: "API key", value: res.api_key },
        { label: "Webhook secret", value: res.webhook_secret },
      ];
      if (res.owner?.password) items.push({ label: `Password for ${res.owner.user.email}`, value: res.owner.password });
      reveal(`${res.project.name} is ready`, "Give the API key and webhook secret to the store's backend, and the password to the project user. The key and password are shown only once.", items);
    }
    await reloadMe();
    render();
  };

  handlers["user-dlg"] = async (form, f) => {
    const body = { name: String(f.get("name") || "").trim() || undefined, role: f.get("role"), project_ids: f.getAll("project_ids") };
    if (form.dataset.edit) {
      await api(`/admin/users/${encodeURIComponent(form.dataset.edit)}`, { method: "PATCH", body: { ...body, name: body.name ?? null, disabled: f.get("disabled") === "on" } });
      form.closest("dialog").close();
      toast("User saved");
    } else {
      const res = await api("/admin/users", { method: "POST", body: { ...body, email: String(f.get("email")).trim() } });
      form.closest("dialog").close();
      reveal("User created", `Send these sign-in details to ${res.user.email} over a private channel. The password is shown only once.`, [
        { label: "Sign-in page", value: `${PUBLIC_URL}/admin` },
        { label: "Email", value: res.user.email },
        { label: "Password", value: res.password },
      ]);
    }
    refresh(true);
  };

  handlers["password-dlg"] = async (form, f) => {
    await api("/me/password", { method: "POST", body: { current_password: f.get("current_password"), new_password: f.get("new_password") } });
    form.closest("dialog").close();
    toast("Password changed. Please sign in again.");
    showLogin();
  };

  handlers["key-dlg"] = async (form, f) => {
    const res = await papi("/keys", { method: "POST", body: { label: String(f.get("label") || "").trim() || undefined } });
    form.closest("dialog").close();
    reveal("New API key", "Store it as QIRSH_API_KEY on your server. It is shown only once.", [{ label: "API key", value: res.key }]);
    loadSettings();
  };

  // Settings forms (inline, not dialogs)
  $("general-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await papi("/settings", { method: "PATCH", body: { name: String(f.get("name")).trim(), brand_color: f.get("brand_color"), invoice_ttl_minutes: Number(f.get("invoice_ttl_minutes")) } });
      toast("Saved");
      await reloadMe();
      render();
    } catch (err) { toast(err.message); }
  });
  $("webhook-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = String(new FormData(e.target).get("webhook_url") || "").trim();
    try {
      await papi("/settings", { method: "PATCH", body: { webhook_url: url || null } });
      toast(url ? "Webhook saved" : "Webhook removed");
      await reloadMe();
      loadSettings();
    } catch (err) { toast(err.message); }
  });

  $("rate-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const raw = String(new FormData(e.target).get("trx_usdt_rate") || "").trim();
    try {
      await api("/admin/settings", { method: "PUT", body: { trx_usdt_rate: raw === "" ? null : raw } });
      toast(raw ? "TRX price saved" : "TRX price cleared");
      document.activeElement?.blur();
      await loadAdminFeeWallet();
    } catch (err) { toast(err.message); }
  });

  function renderSnippet() {
    $("snippet-create").textContent = `curl -X POST ${PUBLIC_URL}/api/v1/invoices \\
  -H "Authorization: Bearer $QIRSH_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "amount": "25.00",
    "order_id": "ORDER-1001",
    "description": "2x Hoodie",
    "success_url": "https://shop.example/thanks",
    "cancel_url": "https://shop.example/cart"
  }'`;
  }

  boot();
})();
