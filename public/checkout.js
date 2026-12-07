// Qirsh hosted checkout. No dependencies, no inline scripts (strict CSP).
(() => {
  const body = document.body;
  const card = document.getElementById("card");
  if (!card || !body.dataset.invoice) return;

  const invoiceId = body.dataset.invoice;
  let M = {};
  try { M = JSON.parse(body.dataset.i18n || "{}"); } catch {}
  const t = (k, vars = {}) => (M[k] || k).replace(/\{(\w+)\}/g, (_, v) => vars[v] ?? "");
  const expiresAt = Date.parse(body.dataset.expires);
  const clockSkew = Date.parse(body.dataset.serverTime) - Date.now();
  const totalMs = Math.max(1, expiresAt - (Date.now() + clockSkew));
  const ring = document.getElementById("ring");
  const timer = document.getElementById("timer");
  const toast = document.getElementById("toast");
  let status = card.dataset.status;
  let pollDelay = 4000;
  const forwarderMode = body.dataset.mode === "forwarder";
  // Forwarder mode: what is still missing after a partial payment (drives TronLink and the copy button).
  let remaining = body.dataset.remaining || body.dataset.amount;

  // ---------- copy to clipboard ----------
  let toastTimer;
  const showToast = (msg) => {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 1600);
  };
  document.querySelectorAll("[data-copy]").forEach((el) =>
    el.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(el.dataset.copy);
        showToast(t("copied"));
      } catch {
        showToast(el.dataset.copy);
      }
    }),
  );

  // ---------- countdown ----------
  const tick = () => {
    const left = expiresAt - (Date.now() + clockSkew);
    if (left <= 0) {
      timer.textContent = t("expired");
      ring.style.width = "0%";
      if (status === "pending") poll(); // let the server decide; it may already be paid
      return;
    }
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    const s = Math.floor((left % 60000) / 1000);
    const mm = h ? String(m).padStart(2, "0") : String(m);
    timer.textContent = t("timeLeft", { time: `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}` });
    const urgent = left < 5 * 60000;
    timer.classList.toggle("urgent", urgent);
    ring.classList.toggle("urgent", urgent);
    ring.style.width = `${(100 * left) / totalMs}%`;
    setTimeout(tick, 1000);
  };

  // ---------- status ----------
  const ORDER = ["pending", "confirming", "paid"];
  const renderPartial = (data) => {
    if (!forwarderMode || !data.amount_remaining) return;
    remaining = data.amount_remaining;
    const banner = document.getElementById("partial");
    const received = data.amount_detected && data.amount_detected !== "0";
    const show = Boolean(received) && data.status === "pending" && remaining !== "0";
    banner.hidden = !show;
    if (show) {
      banner.textContent = t("partialReceived", { received: data.amount_detected, amount: data.amount_due, symbol: data.currency, remaining });
      const btn = document.getElementById("amount-btn");
      btn.dataset.copy = remaining;
      // The big number becomes what is still due; at least two decimals, like the server renders it.
      const [w, f = ""] = remaining.split(".");
      const num = btn.querySelector(".num");
      num.textContent = "";
      num.append(`${w}.`, Object.assign(document.createElement("span"), { textContent: f.padEnd(2, "0") }));
      document.getElementById("amount-label").textContent = t("sendRemaining");
    }
  };
  const render = (data) => {
    status = data.status;
    renderPartial(data);
    card.dataset.status = status;
        const idx = ORDER.indexOf(status);
    document.querySelectorAll(".step").forEach((el) => {
      const i = ORDER.indexOf(el.dataset.step);
      el.classList.toggle("done", i < idx || status === "paid");
      el.classList.toggle("active", i === idx && status !== "paid");
    });
    if (status === "paid") {
      const tx = document.getElementById("txlink");
      if (data.tx_url) { tx.href = data.tx_url; tx.hidden = false; }
      if (data.success_url) {
        const btn = document.getElementById("return");
        btn.href = data.success_url;
        btn.hidden = false;
        document.getElementById("redirect-note").hidden = false;
        setTimeout(() => window.location.assign(data.success_url), 4000);
      }
    }
  };

  let pollTimer;
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const res = await fetch(`/pay/${encodeURIComponent(invoiceId)}/status`, { cache: "no-store" });
      if (res.ok) {
        render(await res.json());
        pollDelay = 4000;
      } else if (res.status === 429) {
        pollDelay = Math.min(pollDelay * 2, 30000);
      }
    } catch {
      pollDelay = Math.min(pollDelay * 1.5, 20000);
    }
    if (status === "pending" || status === "confirming" || status === "expired") {
      // Expired invoices can still settle if the transfer was sent in time, so keep a slow poll.
      pollTimer = setTimeout(poll, status === "expired" ? 15000 : document.hidden ? pollDelay * 3 : pollDelay);
    }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && status !== "paid") poll(); });

  // ---------- TronLink (optional, uses the wallet's injected tronWeb) ----------
  const tlButton = document.getElementById("tronlink");
  const findTronWeb = () => window.tronLink?.tronWeb || window.tronWeb;
  const walletButton = document.getElementById("wallet-pay");
  const showTronLink = () => {
    if (!(findTronWeb() || window.tronLink)) return;
    tlButton.hidden = false;
    if (walletButton && body.dataset.wallet === "1") walletButton.hidden = false;
  };
  window.addEventListener("load", () => setTimeout(showTronLink, 400));
  showTronLink();

  tlButton?.addEventListener("click", async () => {
    tlButton.disabled = true;
    try {
      if (window.tronLink?.request) await window.tronLink.request({ method: "tron_requestAccounts" });
      const tw = findTronWeb();
      if (!tw || !tw.defaultAddress?.base58) throw new Error(t("unlockTronLink"));
      const units = toUnits(forwarderMode ? remaining : body.dataset.amount, Number(body.dataset.decimals));
      const contract = await tw.contract().at(body.dataset.contract);
      await contract.transfer(body.dataset.address, units).send({ feeLimit: 100_000_000 });
      showToast(t("txSent"));
      poll();
    } catch (err) {
      showToast(err?.message || t("cancelled"));
    } finally {
      tlButton.disabled = false;
    }
  });

  // ---------- pay from the payer wallet (store credit from an earlier overpayment) ----------
  // One TronLink signature proves the address; the server tells what the balance covers, and applies it on confirm.
  async function postJson(url, payload, token) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
    return data;
  }
  walletButton?.addEventListener("click", async () => {
    walletButton.disabled = true;
    try {
      if (window.tronLink?.request) await window.tronLink.request({ method: "tron_requestAccounts" });
      const tw = findTronWeb();
      const address = tw?.defaultAddress?.base58;
      if (!tw || !address) throw new Error(t("unlockTronLink"));
      const ch = await postJson("/wallet/challenge", { address });
      showToast(t("walletSigning"));
      const signature = await tw.trx.signMessageV2(ch.message);
      const { token } = await postJson("/wallet/session", { address, nonce: ch.nonce, signature });
      const offerRes = await fetch(`/pay/${encodeURIComponent(invoiceId)}/wallet`, { headers: { authorization: `Bearer ${token}` } });
      const offer = await offerRes.json();
      if (!offerRes.ok) throw new Error(offer.error?.message || `HTTP ${offerRes.status}`);
      const symbol = body.dataset.symbol || "USDT";
      if (offer.applicable === "0") { showToast(t("walletNone", { address: `${address.slice(0, 6)}…${address.slice(-4)}` })); return; }
      const question = offer.full
        ? t("walletOfferFull", { amount: offer.applicable, symbol })
        : t("walletOffer", { amount: offer.applicable, symbol, remaining: offer.remaining });
      if (!window.confirm(question)) return;
      const inv = await postJson(`/pay/${encodeURIComponent(invoiceId)}/wallet/apply`, {}, token);
      showToast(t("walletApplied"));
      if (inv.status === "pending") {
        // The on-chain amount changed: show it as the amount to send (both modes), then keep polling.
        body.dataset.amount = inv.amount_due;
        remaining = inv.amount_remaining;
        const btn = document.getElementById("amount-btn");
        btn.dataset.copy = inv.amount_due;
        const [w, f = ""] = inv.amount_due.split(".");
        const num = btn.querySelector(".num");
        num.textContent = "";
        num.append(`${w}.`, Object.assign(document.createElement("span"), { textContent: f.padEnd(2, "0") }));
        document.getElementById("amount-label").textContent = t("sendRemaining");
        walletButton.hidden = true;
      }
      render(inv);
      poll();
    } catch (err) {
      showToast(err?.message || t("cancelled"));
    } finally {
      walletButton.disabled = false;
    }
  });

  function toUnits(amount, decimals) {
    const [w, f = ""] = amount.split(".");
    return (BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
  }

  render({ status });
  if (status !== "paid") tick();
  poll();
})();
