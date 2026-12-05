// Dashboard safety rails: password re-entry for dangerous actions, and the activity (audit) log.
// Loaded before admin.js. Exposes window.TGSecurity.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  /** Same contract as admin.js api(): session cookie, CSRF header, JSON. Retries once after a password re-entry. */
  async function call(path, opts = {}, retried = false) {
    if (opts.body) window.TronGateWalletKit?.assertNoSecrets(opts.body);
    const res = await fetch(`/dashboard/api${path}`, {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers: { "x-trongate-csrf": "1", ...(opts.body ? { "content-type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 403 && data.error?.code === "reauth_required" && !retried) {
      await reauth();
      return call(path, opts, true);
    }
    if (!res.ok) throw Object.assign(new Error(data.error?.message || `HTTP ${res.status}`), { code: data.error?.code, status: res.status });
    return data;
  }

  // ---------- reauth ----------
  let pending = null; // one prompt at a time; concurrent callers share it
  /** Asks for the password and unlocks dangerous actions for 5 minutes. Rejects when the user cancels. */
  function reauth(why) {
    if (pending) return pending;
    pending = new Promise((resolve, reject) => {
      const dlg = $("reauth-dlg");
      const form = $("reauth-form");
      const err = form.querySelector(".err");
      form.reset();
      err.hidden = true;
      if (why) form.querySelector("[data-why]").textContent = why;
      const done = (ok, e) => {
        form.removeEventListener("submit", onSubmit);
        dlg.removeEventListener("close", onClose);
        form.password.value = "";
        pending = null;
        ok ? resolve() : reject(e || Object.assign(new Error("Cancelled: your password is needed for this action."), { code: "reauth_cancelled" }));
      };
      const onClose = () => done(false);
      async function onSubmit(e) {
        if (e.submitter?.value !== "confirm") return;
        e.preventDefault();
        const btn = e.submitter;
        btn.disabled = true;
        err.hidden = true;
        try {
          const res = await fetch("/dashboard/api/me/reauth", {
            method: "POST",
            credentials: "same-origin",
            headers: { "x-trongate-csrf": "1", "content-type": "application/json" },
            body: JSON.stringify({ password: form.password.value }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(res.status === 429 ? "Too many attempts. Wait a minute and try again." : data.error?.message || `HTTP ${res.status}`);
          dlg.removeEventListener("close", onClose);
          dlg.close();
          done(true);
        } catch (x) {
          err.textContent = x.message;
          err.hidden = false;
          form.password.select();
        } finally {
          btn.disabled = false;
        }
      }
      form.addEventListener("submit", onSubmit);
      dlg.addEventListener("close", onClose);
      dlg.showModal();
      form.password.focus();
    });
    return pending;
  }

  // ---------- activity ----------
  const LABELS = {
    "project.created": "Created the project",
    "project.wallet_changed": "Changed the wallet",
    "project.network_changed": "Changed the network",
    "project.deposit_mode_changed": "Changed how customers pay",
    "project.status_changed": "Changed the status",
    "project.webhook_secret_rotated": "Rotated the webhook secret",
    "project.api_key_revoked": "Revoked an API key",
    "user.role_changed": "Changed a user's role",
    "user.disabled": "Disabled a user",
    "user.enabled": "Re-enabled a user",
    "user.password_reset": "Reset a user's password",
    "auth.reauth_failed": "Wrong password on a confirmation",
  };
  const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const change = (r) => {
    if (r.old == null && r.new == null) return r.target ? `<span class="mono">${esc(r.target)}</span>` : '<span class="dim">—</span>';
    const parts = [];
    if (r.target) parts.push(`<span class="mono">${esc(r.target)}</span>`);
    parts.push(`${r.old != null ? `<span class="mono old">${esc(r.old)}</span>` : ""}${r.old != null && r.new != null ? " → " : ""}${r.new != null ? `<span class="mono">${esc(r.new)}</span>` : ""}`);
    return parts.join("<br>");
  };

  /** Rows for the admin Activity tab. `projectNames` maps project ids to names. */
  function activityRows(rows, projectNames = new Map()) {
    if (!rows.length) return '<tr><td colspan="5" class="dim">Nothing yet.</td></tr>';
    return rows.map((r) => `<tr class="${r.action === "auth.reauth_failed" ? "warn-row" : ""}">
      <td class="dim" title="${esc(r.created_at)}">${esc(when(r.created_at))}</td>
      <td>${r.actor ? esc(r.actor.email) : '<span class="dim">system</span>'}${r.ip ? `<div class="dim small">${esc(r.ip)}</div>` : ""}</td>
      <td>${r.project_id ? esc(projectNames.get(r.project_id) || r.project_id) : '<span class="dim">—</span>'}</td>
      <td>${esc(LABELS[r.action] || r.action)}</td>
      <td class="change">${change(r)}</td></tr>`).join("");
  }

  async function loadAdminActivity(projects) {
    const { data } = await call("/admin/audit?limit=200");
    $("admin-activity").innerHTML = activityRows(data, new Map((projects || []).map((p) => [p.id, p.name])));
  }

  /** "Recent activity" card at the end of a project's Settings tab (members see their own project's log). */
  async function loadProjectActivity(projectId) {
    const grid = document.querySelector('[data-panel="settings"] .settings');
    if (!grid) return;
    let card = $("activity-card");
    if (!card) {
      card = document.createElement("div");
      card.className = "card-form activity-card";
      card.id = "activity-card";
      card.innerHTML = '<h3>Recent activity</h3><p class="dim small">Wallet, network, mode, secret and key changes on this project.</p><ul class="activity" data-list></ul>';
      grid.appendChild(card);
    }
    const { data } = await call(`/projects/${encodeURIComponent(projectId)}/audit?limit=20`);
    card.querySelector("[data-list]").innerHTML = data.length
      ? data.map((r) => `<li><div><b>${esc(LABELS[r.action] || r.action)}</b> <span class="dim">by ${esc(r.actor?.email || "system")}</span></div>
          <div class="dim small">${esc(when(r.created_at))}${r.old != null || r.new != null ? ` · ${r.old != null ? esc(r.old) : ""}${r.old != null && r.new != null ? " → " : ""}${r.new != null ? esc(r.new) : ""}` : ""}</div></li>`).join("")
      : '<li class="dim">Nothing yet.</li>';
  }

  window.TGSecurity = Object.freeze({ call, reauth, loadAdminActivity, loadProjectActivity, activityRows });
})();
