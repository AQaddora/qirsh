// Creating and changing a project's wallet. The wallet is generated here, in the admin's browser, by
// /assets/vendor/wallet-kit.js; only its public address is ever passed back to admin.js or sent to the server.
// Exposes window.TGWallet.
(() => {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const kit = () => {
    if (!window.TronGateWalletKit) throw new Error("The wallet kit did not load. Reload the page.");
    return window.TronGateWalletKit;
  };
  const toast = (msg) => {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    setTimeout(() => t.classList.remove("show"), 2600);
  };
  const copy = (text, label) => navigator.clipboard.writeText(text).then(() => toast(label), () => toast("Copy failed: select the text instead"));
  const cancelled = () => Object.assign(new Error("Wallet creation cancelled. Nothing was saved."), { code: "wallet_cancelled" });

  // ---------- generate ----------
  /**
   * Generates a wallet, shows it once, and asks for 3 of its words back. Resolves with the address only; the
   * phrase and key are dropped from the page when the dialog closes, whatever the outcome.
   */
  function generate({ network = "mainnet", label = "your project" } = {}) {
    return new Promise((resolve, reject) => {
      const dlg = $("wallet-gen-dlg");
      const form = $("wallet-gen-form");
      const err = form.querySelector(".err");
      const next = form.querySelector("[data-next]");
      const back = form.querySelector('[data-wg="back"]');
      let secret = kit().generateWallet();
      const address = secret.address;
      const positions = kit().pickWordPositions(secret.mnemonic.split(" ").length, 3);
      let step = "reveal";

      form.reset();
      err.hidden = true;
      form.querySelector("[data-net]").textContent = network === "mainnet" ? "mainnet" : network;
      form.querySelector("[data-net]").className = `pill ${network === "mainnet" ? "pill-live" : "pill-test"}`;
      form.querySelector("[data-words]").innerHTML = secret.mnemonic.split(" ").map((w) => `<li><span>${esc(w)}</span></li>`).join("");
      const keyEl = form.querySelector("[data-key]");
      keyEl.textContent = "Hidden. Click Show to reveal.";
      keyEl.classList.add("masked");
      form.querySelector('[data-wg="show-key"]').textContent = "Show";
      form.querySelector("[data-address]").textContent = address;
      form.querySelector("[data-confirm]").innerHTML = positions
        .map((p) => `<label>Word #${p}<input name="w${p}" data-pos="${p}" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="12"></label>`)
        .join("");
      show("reveal");

      function show(s) {
        step = s;
        $$("[data-step]", form).forEach((el) => (el.hidden = el.dataset.step !== s));
        back.hidden = s !== "confirm";
        next.textContent = s === "reveal" ? "I've written it down" : "Confirm and use this wallet";
        $$("[data-confirm] input", form).forEach((i) => (i.required = s === "confirm"));
        form.saved.required = s === "reveal";
        err.hidden = true;
      }

      function onClick(e) {
        const b = e.target.closest("[data-wg]");
        if (!b || !secret) return;
        switch (b.dataset.wg) {
          case "copy-phrase": copy(secret.mnemonic, "Recovery phrase copied. Clear your clipboard after use."); break;
          case "copy-key": copy(secret.privateKeyHex, "Private key copied. Clear your clipboard after use."); break;
          case "copy-address": copy(address, "Address copied"); break;
          case "show-key": {
            const hidden = keyEl.classList.toggle("masked");
            keyEl.textContent = hidden ? "Hidden. Click Show to reveal." : secret.privateKeyHex;
            b.textContent = hidden ? "Show" : "Hide";
            break;
          }
          case "download": {
            // A local Blob: the file is built and saved by this browser, nothing goes over the network.
            const url = URL.createObjectURL(new Blob([kit().backupText(secret, label, network)], { type: "text/plain" }));
            Object.assign(document.createElement("a"), { href: url, download: `tron-wallet-${address.slice(-6)}.txt` }).click();
            setTimeout(() => URL.revokeObjectURL(url), 0);
            break;
          }
          case "back": show("reveal"); break;
        }
      }

      function onSubmit(e) {
        if (e.submitter?.value !== "next") return;
        e.preventDefault();
        if (step === "reveal") {
          if (!form.saved.checked) return;
          show("confirm");
          form.querySelector("[data-confirm] input")?.focus();
          return;
        }
        const answers = Object.fromEntries($$("[data-confirm] input", form).map((i) => [i.dataset.pos, i.value]));
        if (!kit().checkWords(secret.mnemonic, answers)) {
          err.textContent = "Those words don't match. Check your written copy (or go back and look again).";
          err.hidden = false;
          return;
        }
        finish(true);
      }

      function wipe() {
        // Strings can't be zeroed in JS; dropping every reference and every DOM copy is what we can do.
        form.querySelector("[data-words]").innerHTML = "";
        keyEl.textContent = "";
        form.querySelector("[data-address]").textContent = "";
        form.querySelector("[data-confirm]").innerHTML = "";
        form.reset();
        if (secret) secret.mnemonic = secret.privateKeyHex = "";
        secret = null;
      }

      function finish(ok) {
        form.removeEventListener("click", onClick);
        form.removeEventListener("submit", onSubmit);
        dlg.removeEventListener("close", onClose);
        if (dlg.open) dlg.close();
        wipe();
        ok ? resolve(address) : reject(cancelled());
      }
      const onClose = () => finish(false);

      form.addEventListener("click", onClick);
      form.addEventListener("submit", onSubmit);
      dlg.addEventListener("close", onClose);
      dlg.showModal();
    });
  }

  // ---------- change ----------
  /**
   * Admin-only: points a project at another wallet. Generate (same browser flow) or paste an address, then
   * review old → new and type the new address's last 4 characters. The server asks for the password if needed.
   */
  function change(project, { onDone } = {}) {
    const dlg = $("wallet-change-dlg");
    const form = $("wallet-change-form");
    const err = form.querySelector(".err");
    const next = form.querySelector("[data-next]");
    const back = form.querySelector('[data-wc="back"]');
    const state = form.querySelector("[data-addr-state]");
    let candidate = "";
    let step = "choose";

    form.reset();
    err.hidden = true;
    form.querySelector("[data-title]").textContent = `Change wallet · ${project.name}`;
    form.querySelector("[data-old]").textContent = project.pay_address;
    form.querySelector("[data-mode-note]").textContent =
      project.deposit_mode === "forwarder"
        ? "Forwarder mode: new invoices get deposit addresses that sweep to the new wallet. Invoices created before this change keep their deposit addresses, and those can only ever sweep to the OLD wallet. Keep access to it until they are settled."
        : "New invoices ask customers to pay the new wallet. Invoices created before this change still show the old address, and payments to it are still detected while they are open. Keep access to the old wallet.";
    show("choose");

    function show(s) {
      step = s;
      $$("[data-step]", form).forEach((el) => (el.hidden = el.dataset.step !== s));
      back.hidden = s !== "review";
      next.textContent = s === "choose" ? "Continue" : "Change wallet";
      next.classList.toggle("btn-danger", s === "review");
      err.hidden = true;
      if (s === "review") {
        form.querySelector("[data-new]").textContent = candidate;
        form.suffix.value = "";
        form.suffix.focus();
      }
      syncMode();
    }
    function syncMode() {
      const existing = form.wallet_mode.value === "existing";
      form.querySelector("[data-existing]").hidden = !existing;
      validate();
    }
    function validate() {
      const v = form.address.value.trim();
      if (form.wallet_mode.value !== "existing" || !v) { state.textContent = ""; state.className = "small"; return; }
      const ok = kit().isValidTronAddress(v);
      state.textContent = ok ? (v === project.pay_address ? "That is the current wallet." : "Valid TRON address (checksum OK).") : "Not a valid TRON address: check for a typo (the checksum does not match).";
      state.className = `small ${ok && v !== project.pay_address ? "ok-text" : "err"}`;
    }

    async function onSubmit(e) {
      if (e.submitter?.value !== "next") return;
      e.preventDefault();
      err.hidden = true;
      next.disabled = true;
      try {
        if (step === "choose") {
          if (form.wallet_mode.value === "existing") {
            const v = form.address.value.trim();
            if (!kit().isValidTronAddress(v)) throw new Error("Enter a valid TRON address (T…).");
            candidate = v;
          } else {
            candidate = await generate({ network: project.network, label: project.name });
          }
          if (candidate === project.pay_address) throw new Error("That is already this project's wallet.");
          show("review");
          return;
        }
        const suffix = form.suffix.value.trim();
        if (suffix !== candidate.slice(-4)) throw new Error("Type the last 4 characters of the new address, exactly as shown.");
        const res = await window.TGSecurity.call(`/admin/projects/${encodeURIComponent(project.id)}/wallet`, {
          method: "POST",
          body: { merchant_address: candidate, confirm_suffix: suffix },
        });
        cleanup();
        dlg.close();
        toast("Wallet changed");
        onDone?.(res);
      } catch (x) {
        if (x.code === "wallet_cancelled") return;
        err.textContent = x.message;
        err.hidden = false;
      } finally {
        next.disabled = false;
      }
    }
    const onClick = (e) => { if (e.target.closest('[data-wc="back"]')) show("choose"); };
    const cleanup = () => {
      form.removeEventListener("submit", onSubmit);
      form.removeEventListener("click", onClick);
      form.removeEventListener("change", syncMode);
      form.address.removeEventListener("input", validate);
      dlg.removeEventListener("close", cleanup);
    };
    form.addEventListener("submit", onSubmit);
    form.addEventListener("click", onClick);
    form.addEventListener("change", syncMode);
    form.address.addEventListener("input", validate);
    dlg.addEventListener("close", cleanup);
    dlg.showModal();
  }

  window.TGWallet = Object.freeze({ generate, change });
})();
