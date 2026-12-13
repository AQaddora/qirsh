import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { feePayerFor, loadConfig, sharedFeeKeyWarning, sweepFeeDefault } from "../src/config.js";
import { openDatabase, SCHEMA_VERSION } from "../src/db.js";
import { buildApp } from "../src/server.js";
import { HELD_DEFERRED_MESSAGE } from "../src/sweeper.js";
import { forwarderAddress, forwarderSaltForCustomer, forwarderSaltForInvoice } from "../src/tron/create2.js";
import { TronRpcError } from "../src/tron/rpc.js";
import { CLONE_CODE_HASH, COLLECTOR, FACTORY, FakeChain, FEE_PAYER, FEE_PAYER_KEY, MERCHANT, USDT_NILE, setup } from "./helpers.js";

const settle = () => new Promise((r) => setTimeout(r, 20));
const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const csrf = { "x-qirsh-csrf": "1" };
const MIN = 60_000;

type T = Awaited<ReturnType<typeof setup>>;

async function forwarder(env: Record<string, string> = {}) {
  return setup(env, { forwarder: true });
}

/** Watcher, then sweeper, then the chain mines, then the sweeper reads the receipt. */
async function cycle(t: T) {
  await t.watcher.tick();
  await t.sweeper.tick();
  t.chain.mineSweeps();
  await t.sweeper.tick();
}

async function events(t: T) {
  await t.webhooks.flush();
  await settle();
  return t.delivered.map((d) => JSON.parse(d.body) as { type: string; data: { invoice: Record<string, any> } });
}

const sweepTxs = (t: T, invoiceId: string) =>
  t.db.prepare("SELECT * FROM sweep_txs WHERE invoice_id = ? ORDER BY created_at").all(invoiceId) as { status: string; reason: string; tx_id: string }[];

/** History queries to deposit addresses (not the wallet poll). */
const depositQueries = (t: T) => t.chain.queries.filter((q) => q.address !== MERCHANT && q.address !== OTHER_WALLET);

async function withAdmin(env: Record<string, string> = {}) {
  const t = await forwarder({ ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env });
  async function login(email: string, password: string) {
    const res = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: { email, password } });
    const cookie = String(res.headers["set-cookie"] ?? "").split(";")[0];
    return { cookie, ...csrf };
  }
  const admin = await login(ADMIN.email, ADMIN.password);
  // Mode and wallet changes need a fresh password (5 minutes on the test clock).
  await t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers: admin, payload: { password: ADMIN.password } });
  const dash = (headers: Record<string, string>) => ({
    get: (url: string) => t.app.inject({ method: "GET", url: `/dashboard/api${url}`, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/dashboard/api${url}`, headers, payload }),
    patch: (url: string, payload: object) => t.app.inject({ method: "PATCH", url: `/dashboard/api${url}`, headers, payload }),
    put: (url: string, payload: object) => t.app.inject({ method: "PUT", url: `/dashboard/api${url}`, headers, payload }),
  });
  async function createProject(extra: Record<string, unknown> = {}) {
    const res = await dash(admin).post("/admin/projects", {
      name: "Shop B",
      network: "nile",
      merchant_address: OTHER_WALLET,
      owner_email: "owner@shop-b.example",
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { project: { id: string }; api_key: string; owner: { user: { email: string }; password: string } };
  }
  return { ...t, login, admin, dash, createProject };
}

describe("forwarder mode: invoices", () => {
  it("gives each invoice its own deposit address and the round amount", async () => {
    const t = await forwarder();
    const { status, body: inv } = await t.createInvoice({ amount: "49.9", order_id: "F-1" });
    expect(status).toBe(201);
    expect(inv).toMatchObject({ amount: "49.9", amount_due: "49.9", deposit_mode: "forwarder", amount_received: "0", sweep: null });
    expect(inv.pay_address).not.toBe(MERCHANT);
    // No fee collector is configured: the address binds only the destination, and the invoice says so.
    expect(inv).toMatchObject({ network_fee: null, amount_net: "49.9" });
    expect(inv.forwarder).toEqual({
      factory: FACTORY,
      destination: MERCHANT,
      salt: forwarderSaltForInvoice(inv.id),
      version: 2,
      collector: null,
      fee_token: null,
      fee_units: "0",
      address_scope: "invoice",
    });
    // Recomputable from the invoice id, the wallet, the factory and the (empty) fee terms alone.
    expect(
      forwarderAddress({
        factory: FACTORY,
        cloneCodeHash: CLONE_CODE_HASH,
        destination: MERCHANT,
        collector: null,
        feeToken: null,
        fee: 0n,
        salt: forwarderSaltForInvoice(inv.id),
      }),
    ).toBe(inv.pay_address);

    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ deposit_mode: "forwarder", pay_address: inv.pay_address, amount_due: "49.9", amount_remaining: "49.9" });
    expect(pub.network_fee).toBeNull();
    expect(pub.forwarder).toBeUndefined();
    expect(pub.sweep).toBeUndefined();

    const page = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body;
    expect(page).toContain('data-mode="forwarder"');
    expect(page).not.toContain("<mark>");
  });

  it("the checkout shows every decimal of a forwarder amount (no truncation to two)", async () => {
    const t = await forwarder();
    for (const [amount, shown] of [["10.555", "10.<span>555</span>"], ["7.123456", "7.<span>123456</span>"], ["49.9", "49.<span>90</span>"], ["12", "12.<span>00</span>"]]) {
      const { body: inv } = await t.createInvoice({ amount });
      expect(inv.amount_due).toBe(amount);
      const page = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body;
      expect(page).toContain(`<span class="num">${shown}</span>`);
    }
  });

  it("hands out distinct addresses for the same amount (no slot exhaustion)", async () => {
    const t = await forwarder({ UNIQUE_AMOUNT_SLOTS: "10" });
    const addresses = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const { status, body } = await t.createInvoice({ amount: "10" });
      expect(status).toBe(201);
      expect(body.amount_due).toBe("10");
      addresses.add(body.pay_address);
    }
    expect(addresses.size).toBe(100);
  });

  it("caps open invoices, refuses tiny amounts and fails closed without a verified factory", async () => {
    const t = await forwarder({ FORWARDER_MAX_OPEN_INVOICES: "2", SWEEP_MIN_AMOUNT: "5" });
    const small = await t.createInvoice({ amount: "4.99" });
    expect(small.status).toBe(400);
    expect(small.body.error.code).toBe("amount_too_small");

    const a = await t.createInvoice({ amount: "5", order_id: "O-1" });
    await t.createInvoice({ amount: "5" });
    const full = await t.createInvoice({ amount: "5" });
    expect(full.status).toBe(503);
    expect(full.body.error.code).toBe("too_many_open_invoices");
    // Repeating an existing order is answered with its invoice, never refused by the cap.
    const again = await t.createInvoice({ amount: "5", order_id: "O-1" });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(a.body.id);

    t.db.prepare("DELETE FROM forwarder_factories").run();
    t.db.prepare("UPDATE invoices SET status = 'expired'").run();
    const unavailable = await t.createInvoice({ amount: "5" });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe("forwarder_unavailable");
  });
});

describe("forwarder mode: payments", () => {
  it("pay the round amount → confirming → paid → swept to the project wallet", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50", order_id: "W-1" });

    const tx = t.chain.pay(inv, "50", { at: t.clock.now + 30_000, confirmed: false });
    t.clock.now += 35_000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("confirming");
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json().amount_remaining).toBe("0");

    t.chain.confirm(tx.txId);
    t.clock.now += 60_000;
    await t.watcher.tick();
    let row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ status: "paid", tx_id: tx.txId, amount_paid: 50_000_000, amount_received: 50_000_000, sweep_status: "queued" });

    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("broadcast");
    expect(t.chain.mineSweeps()).toBe(1);
    await t.sweeper.tick();
    row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });
    expect(t.chain.balanceOf(inv.pay_address, true)).toBe(0n);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "success", reason: "paid" }]);

    // The sweep arriving at the wallet is a flush, not an unmatched payment.
    t.clock.now += 10_000;
    await t.watcher.tick();
    const unmatched = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(unmatched.data).toEqual([]);

    const types = (await events(t)).map((e) => e.type);
    expect(types).toEqual(["invoice.confirming", "invoice.paid", "invoice.swept"]);
    const swept = (await events(t)).find((e) => e.type === "invoice.swept")!.data.invoice;
    expect(swept.sweep).toMatchObject({ status: "swept", amount_swept: "50", tx_id: row.sweep_tx_id });
    expect(swept.sweep.tx_url).toContain(row.sweep_tx_id);

    const api = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}/sweeps`, headers: t.auth })).json();
    expect(api.data).toMatchObject([{ status: "success", reason: "paid", amount_moved: "50000000" }]);
  });

  it("a payment to one address settles only that invoice", async () => {
    const t = await forwarder();
    const { body: a } = await t.createInvoice({ amount: "10" });
    const { body: b } = await t.createInvoice({ amount: "10" });
    t.chain.pay(a, "10", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(a.id)!.status).toBe("paid");
    expect(t.invoices.get(b.id)!.status).toBe("pending");
  });

  it("partial payment stays pending; a top-up settles it with the total", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "40", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "pending", amount_received: 40_000_000 });
    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ amount_received: "40", amount_remaining: "10" });
    // The checkout's big number is what is still due, and the banner keeps the total.
    const page = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body;
    expect(page).toContain("Still to send");
    expect(page).toMatch(/<span class="num">10\.<span>00<\/span><\/span>/);
    expect(page).toContain("Received 40 of 50");
    await t.sweeper.tick();
    expect(t.chain.estimates).toHaveLength(0); // an open invoice waits for its top-up

    t.chain.pay(inv, "10.5", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "paid", amount_paid: 50_500_000, sweep_status: "queued" });
  });

  it("partial at expiry: expired, swept as stray, and Accept needs force", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "20", { at: t.clock.now + 1000 });
    t.clock.now += 31 * MIN;
    await cycle(t);
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "expired", amount_received: 20_000_000, sweep_status: "swept", amount_swept: 20_000_000 });
    expect(sweepTxs(t, inv.id)).toMatchObject([{ reason: "stray", status: "success" }]);

    const ask = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/accept`, headers: t.auth, payload: {} });
    expect(ask.statusCode).toBe(409);
    expect(ask.json().error.code).toBe("needs_confirmation");
    const ok = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/accept`, headers: t.auth, payload: { force: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "paid", settled_manually: true, amount_paid: "20" });
  });

  it("a payment completed after expiry is attributed and swept but not settled automatically", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("expired");

    t.chain.pay(inv, "50", { at: t.clock.now });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "expired", amount_received: 50_000_000, sweep_status: "swept" });
    const res = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/accept`, headers: t.auth, payload: {} });
    expect(res.json().error.message).toMatch(/after the invoice expired/);
    const ok = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/accept`, headers: t.auth, payload: { force: true } });
    expect(ok.json().status).toBe("paid");
  });

  it("a payment sent in time but seen after expiry settles the invoice", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.clock.now += 40 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("expired");
    t.chain.pay(inv, "50", { at: Date.parse(inv.created_at) + 29 * MIN });
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
  });

  it("an extra transfer after paid is attributed (overpaid) and swept", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept");

    t.chain.pay(inv, "15", { at: t.clock.now + 1000 });
    t.clock.now += 6 * MIN;
    await cycle(t);
    const row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ status: "paid", amount_paid: 50_000_000, amount_received: 65_000_000, amount_swept: 65_000_000 });
    expect(sweepTxs(t, inv.id).map((s) => s.reason)).toEqual(["paid", "stray"]);
  });

  it("ignores zero-value transfers", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "0", { at: t.clock.now + 1000 });
    // Force a scan of the address.
    t.db.prepare("UPDATE invoices SET deposit_changed_at = ? WHERE id = ?").run(t.clock.now, inv.id);
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM transfers").get()).toEqual({ n: 0 });
    expect(t.invoices.get(inv.id)!.status).toBe("pending");
  });

  it("an unconfirmed transfer that never confirms stops counting after 30 minutes", async () => {
    const t = await forwarder({ INVOICE_TTL_MINUTES: "120" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "20", { at: t.clock.now + 1000, confirmed: false });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.amount_detected).toBe(20_000_000);
    t.chain.unconfirmed = [];
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.amount_detected).toBe(0);
  });

  it("idle addresses cost one lens call per 100 and no history queries", async () => {
    const t = await forwarder();
    const invs = [];
    for (let i = 0; i < 150; i++) invs.push((await t.createInvoice({ amount: "10" })).body);
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.chain.balanceCalls).toEqual([
      { holders: 100, solid: false },
      { holders: 50, solid: false },
    ]);
    expect(depositQueries(t)).toHaveLength(0);

    t.chain.pay(invs[42], "10", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(new Set(depositQueries(t).map((q) => q.address))).toEqual(new Set([invs[42].pay_address]));
    expect(t.invoices.get(invs[42].id)!.status).toBe("paid");
  });

  it("finds a payment to an old expired address in the slower tiers", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    t.clock.now += 2 * 24 * 60 * MIN; // warm tier
    await t.watcher.tick();
    t.chain.pay(inv, "50", { at: t.clock.now });
    t.clock.now += 6 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.amount_received).toBe(50_000_000);

    const { body: old } = await t.createInvoice({ amount: "50" });
    t.clock.now += 200 * 24 * 60 * MIN; // archive tier
    await t.watcher.tick();
    t.chain.pay(old, "25", { at: t.clock.now });
    t.clock.now += 25 * 60 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(old.id)!.amount_received).toBe(25_000_000);
  });

  it("a third-party flush before the first lens poll still settles the invoice and marks it swept", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.chain.thirdPartyFlush(inv.pay_address, MERCHANT, t.clock.now + 2000);
    t.clock.now += 5000;
    await t.watcher.tick();
    // The lens saw 0 before and after; the flush arriving at the wallet forced the scan.
    expect(t.invoices.get(inv.id)!.status).toBe("paid");

    await t.sweeper.tick(); // reads 0: not enough to write it down
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("queued");
    t.clock.now += 20_000;
    await t.watcher.tick(); // the history scan after that reading
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000, sweep_tx_id: null });
    expect(t.chain.broadcasts).toHaveLength(0);
    expect(t.chain.estimates).toHaveLength(0);
    const swept = (await events(t)).find((e) => e.type === "invoice.swept")!;
    expect(swept.data.invoice.sweep.tx_id).toBeNull();
  });

  it("a deposit address paying an amount-mode invoice's exact amount does not credit it twice", async () => {
    const t = await forwarder({ DEPOSIT_MODE: "amount" });
    const { body: old } = await t.createInvoice({ amount: "50" });
    expect(old.deposit_mode).toBe("amount");
    t.db.prepare("UPDATE projects SET deposit_mode = 'forwarder', forwarder_factory = ?").run(FACTORY);
    const { body: inv } = await t.createInvoice({ amount: "50" });
    expect(inv.deposit_mode).toBe("forwarder");

    t.chain.pay(inv, old.amount_due, { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "paid", sweep_status: "swept" });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(old.id)!.status).toBe("pending");
    const unmatched = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(unmatched.data).toEqual([]);

    // The amount-mode invoice still settles from a direct payment, exactly as before.
    t.chain.send({ value: t.units(old.amount_due), at: t.clock.now });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(old.id)!.status).toBe("paid");
  });

  it("late indexing: keeps scanning until the books explain the balance", async () => {
    const t = await forwarder({ INVOICE_TTL_MINUTES: "120" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.historyLagMs = 50 * MIN;
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "pending", deposit_balance: 50_000_000 });
    for (let i = 0; i < 4; i++) {
      t.clock.now += 10 * MIN;
      await t.watcher.tick();
    }
    expect(t.watcher.health().deposits_unreconciled).toBe(1);
    t.clock.now += 10 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
    expect(t.watcher.health().deposits_unreconciled).toBe(0);
  });

  it("a failing lens overwrites nothing and fails the tick", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.chain.lensFails = true;
    t.db.prepare("UPDATE invoices SET deposit_balance = 7 WHERE id = ?").run(inv.id);
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.deposit_balance).toBe(7);
    expect(t.watcher.health().last_error).toMatch(/balanceOf failed/);
  });

  it("reads past more transfers than one fetch returns", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pageLimit = 5;
    for (let i = 0; i < 12; i++) t.chain.pay(inv, "0.000001", { at: t.clock.now + 1000 + i * 1000 });
    t.chain.pay(inv, "50", { at: t.clock.now + 20_000 });
    t.clock.now += 30_000;
    for (let i = 0; i < 5; i++) {
      await t.watcher.tick();
      t.clock.now += 1000;
    }
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
  });

  it("an expired invoice whose order was re-issued and paid is not settled by a payment found later", async () => {
    const t = await forwarder();
    const { body: first } = await t.createInvoice({ amount: "50", order_id: "R-1" });
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    const { body: second } = await t.createInvoice({ amount: "50", order_id: "R-1" });
    expect(second.id).not.toBe(first.id);
    t.chain.pay(second, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(second.id)!.status).toBe("paid");

    // The customer had also paid the first invoice in time; it is found only now.
    t.chain.pay(first, "50", { at: Date.parse(first.created_at) + 10 * MIN });
    await t.watcher.tick();
    expect(t.invoices.get(first.id)).toMatchObject({ status: "expired", amount_received: 50_000_000 });
    const res = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${first.id}/accept`, headers: t.auth, payload: {} });
    expect(res.json().error).toMatchObject({ code: "needs_confirmation" });
    expect(res.json().error.message).toMatch(/already paid/);
  });
});

describe("forwarder mode: sweeper", () => {
  async function paid(t: T, amount = "50") {
    const { body: inv } = await t.createInvoice({ amount });
    t.chain.pay(inv, amount, { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
    return inv as { id: string; pay_address: string };
  }

  it("sends nothing before the balance is solidified", async () => {
    const t = await forwarder();
    t.chain.solidLagMs = 10 * MIN;
    const inv = await paid(t);
    await t.sweeper.tick();
    expect(t.chain.estimates).toHaveLength(0);
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "queued", sweep_attempts: 0 });
    t.chain.solidLagMs = 0;
    t.clock.now += MIN;
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("broadcast");
  });

  it("a lagging solidity node that reads 0 for a fresh payment never marks it swept", async () => {
    const t = await forwarder();
    t.chain.solidLagMs = 2 * MIN;
    const inv = await paid(t);
    await t.sweeper.tick(); // solidified balance 0: the first reading
    t.clock.now += 20_000;
    await t.watcher.tick(); // a history scan after that reading (finds nothing new)
    await t.sweeper.tick(); // 0 again, but the head state still holds the payment
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "queued", amount_swept: 0, sweep_tx_id: null });
    for (let i = 0; i < 3; i++) {
      t.clock.now += 20_000;
      await t.watcher.tick();
      await t.sweeper.tick();
    }
    expect(t.invoices.get(inv.id)!.sweep_status).not.toBe("swept");
    expect((await events(t)).map((e) => e.type)).not.toContain("invoice.swept");

    t.clock.now += 2 * MIN; // the node catches up
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("broadcast");
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });
    expect(t.chain.balanceOf(inv.pay_address, true)).toBe(0n);
  });

  it("an address wrongly recorded as flushed by someone else is reopened and swept", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    // The state an earlier version could leave behind: swept with no transaction, the funds still there.
    t.db
      .prepare("UPDATE invoices SET sweep_status = 'swept', amount_swept = amount_received, swept_at = ?, sweep_tx_id = NULL, sweep_next_attempt_at = NULL WHERE id = ?")
      .run(t.clock.now, inv.id);
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept"); // not before the lens has had time to see a flush
    t.clock.now += 16 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.deposit_balance).toBe(50_000_000);
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "broadcast", amount_swept: 0 });
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
  });

  it("a receipt applied by two callers at once is counted once", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await Promise.all([t.sweeper.resolveOpen(), t.sweeper.resolveOpen()]);
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });
    expect((await events(t)).filter((e) => e.type === "invoice.swept")).toHaveLength(1);
  });

  it("a transaction written off as dropped that landed after all is not counted twice", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.dropBroadcasts = true;
    await t.sweeper.tick();
    t.chain.dropBroadcasts = false;
    const [txId] = t.chain.broadcasts as [string];
    t.chain.thirdPartyFlush(inv.pay_address); // it landed, but the node does not know it yet

    t.clock.now += 3 * MIN;
    await t.sweeper.tick(); // dropped by chain time, re-queued; the address reads 0
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "dropped" }]);
    t.clock.now += 20_000;
    await t.watcher.tick();
    await t.sweeper.tick(); // 0 again after a scan, head state 0 too: recorded as flushed
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });

    const entry = t.chain.txs.get(txId)!;
    Object.assign(entry, { state: "success", moved: 50_000_000n, feeSun: 12_000_000 });
    t.clock.now += 61 * MIN;
    await t.sweeper.tick(); // recheckDropped finds it successful
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "success" }]);
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000 });
    expect((await events(t)).filter((e) => e.type === "invoice.swept")).toHaveLength(1);
  });

  it("a failing dry run backs off, ends as failed, surfaces in health, and Sweep now recovers", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.estimateFailure = "TG: token did not move";
    await t.sweeper.tick();
    let row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ sweep_status: "queued", sweep_attempts: 1 });
    expect(row.sweep_next_attempt_at).toBe(t.clock.now + 30_000);
    expect(row.sweep_error).toMatch(/token did not move/);

    for (let i = 0; i < 12; i++) {
      t.clock.now += 25 * 60 * MIN;
      await t.sweeper.tick();
    }
    row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ sweep_status: "failed", sweep_attempts: 10 });
    expect(t.sweeper.health()).toMatchObject({ ok: false, failed: 1 });
    const me = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(me.sweep).toMatchObject({ status: "failed", attempts: 10 });

    t.chain.estimateFailure = undefined;
    const res = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/sweep`, headers: t.auth, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().sweep).toMatchObject({ status: "queued", attempts: 0 });
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept");
    expect(t.sweeper.health().failed).toBe(0);
  });

  it("a mined failure is a counted failure and is retried", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.revertSweeps = true;
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "queued", sweep_attempts: 1 });
    t.chain.revertSweeps = false;
    t.clock.now += MIN;
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept");
    expect(sweepTxs(t, inv.id).map((s) => s.status)).toEqual(["failed", "success"]);
  });

  it("waits for a fee wallet top-up without counting it as a failure", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.feeBalanceSun = 5_000_000;
    await t.sweeper.tick();
    const row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ sweep_status: "queued", sweep_attempts: 0 });
    expect(row.sweep_error).toMatch(new RegExp(`fee wallet ${FEE_PAYER} has 5 TRX`));
    t.chain.feeBalanceSun = 500_000_000;
    t.clock.now += 6 * MIN;
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("broadcast");
  });

  it("without a fee payer key invoices are created and paid, and sweeps wait", async () => {
    const t = await forwarder({ DEPOSIT_MODE: "amount", FEE_PAYER_PRIVATE_KEY: "" });
    t.chain.feePayer = undefined;
    t.db.prepare("UPDATE projects SET deposit_mode = 'forwarder', forwarder_factory = ?").run(FACTORY);
    const inv = await paid(t);
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "queued", sweep_attempts: 0, sweep_error: "FEE_PAYER_PRIVATE_KEY is not set" });
    expect(t.sweeper.health().enabled).toBe(false);
  });

  it("broadcast with unknown fate: dropped by chain time, then rebuilt; never two open transactions", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.broadcastError = new TronRpcError("broadcast SERVER_BUSY", "SERVER_BUSY", true);
    await t.sweeper.tick();
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "signed" }]);
    t.chain.broadcastError = undefined;

    // Server clock far ahead, chain time before the expiration: nothing is rebuilt.
    const start = t.clock.now;
    t.clock.now += 30 * MIN;
    t.chain.chainTime = start;
    await t.sweeper.tick();
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "signed" }]);
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("broadcast");

    t.chain.chainTime = undefined;
    await t.sweeper.tick(); // dropped and re-queued
    await t.sweeper.tick(); // rebuilt
    expect(sweepTxs(t, inv.id).map((s) => s.status)).toEqual(["dropped", "broadcast"]);
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept");
  });

  it("broadcast with unknown fate that lands anyway is resolved without a second transaction", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.broadcastError = new TronRpcError("timeout", "network", true);
    t.chain.acceptDespiteError = true;
    await t.sweeper.tick();
    t.chain.broadcastError = undefined;
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("swept");
    expect(sweepTxs(t, inv.id)).toHaveLength(1);
  });

  it("dust griefing: small stray balances cause no transactions and stay held", async () => {
    const t = await forwarder();
    const invs = [];
    for (let i = 0; i < 50; i++) invs.push((await t.createInvoice({ amount: "5" })).body);
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    for (const inv of invs) t.chain.pay(inv, "1", { at: t.clock.now });
    t.clock.now += 5000;
    await t.watcher.tick();
    await t.watcher.tick(); // 40 scans per tick
    const fee = t.chain.feeBalanceSun;
    await t.sweeper.tick();
    expect(t.chain.estimates).toHaveLength(0);
    expect(t.chain.broadcasts).toHaveLength(0);
    expect(t.chain.feeBalanceSun).toBe(fee);
    for (const inv of invs) expect(t.invoices.get(inv.id)).toMatchObject({ status: "expired", amount_received: 1_000_000, sweep_status: "skipped" });
    expect(t.sweeper.health().held).toBe(50);

    // A stray balance of SWEEP_STRAY_MIN_AMOUNT is swept.
    t.chain.pay(invs[0], "9", { at: t.clock.now });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(invs[0].id)).toMatchObject({ sweep_status: "swept", amount_swept: 10_000_000 });

    // A member (here: the API key) can move a held balance of at least SWEEP_MIN_AMOUNT with Sweep now.
    const res = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${invs[1].id}/sweep`, headers: t.auth, payload: {} });
    expect(res.statusCode).toBe(200);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(invs[1].id)!.sweep_status).toBe("swept");
    expect(sweepTxs(t, invs[1].id)).toMatchObject([{ reason: "manual" }]);
  });

  it("a balance below SWEEP_MIN_AMOUNT is held; force is admin-only", async () => {
    const t = await withAdmin({ SWEEP_MIN_AMOUNT: "2", SWEEP_STRAY_MIN_AMOUNT: "10" });
    const { body: inv } = await t.createInvoice({ amount: "5" });
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    t.chain.pay(inv, "1", { at: t.clock.now });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.sweep_status).toBe("skipped");

    const plain = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/sweep`, headers: t.auth, payload: {} });
    expect(plain.json().error.code).toBe("below_minimum");
    const viaKey = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/sweep`, headers: t.auth, payload: { force: true } });
    expect(viaKey.statusCode).toBe(403);

    const pid = t.invoices.get(inv.id)!.project_id;
    const b = await t.createProject();
    await t.dash(t.admin).patch(`/admin/users/${(await t.dash(t.admin).get("/admin/users")).json().data.find((u: { email: string }) => u.email === b.owner.user.email).id}`, {
      project_ids: [b.project.id, pid],
    });
    const member = await t.login(b.owner.user.email, b.owner.password);
    const asMember = await t.dash(member).post(`/projects/${pid}/invoices/${inv.id}/sweep`, { force: true });
    expect(asMember.statusCode).toBe(403);

    const asAdmin = await t.dash(t.admin).post(`/projects/${pid}/invoices/${inv.id}/sweep`, { force: true });
    expect(asAdmin.statusCode).toBe(200);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 1_000_000 });
  });

  it("stops at the daily budget per project and resumes when the window moves on", async () => {
    const t = await forwarder({ SWEEP_PROJECT_DAILY_BUDGET_TRX: "20" });
    const a = await paid(t);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(a.id)!.sweep_status).toBe("swept");

    const b = await paid(t);
    await t.sweeper.tick();
    const row = t.invoices.get(b.id)!;
    expect(row).toMatchObject({ sweep_status: "queued", sweep_attempts: 0 });
    expect(row.sweep_error).toMatch(/daily sweep budget reached \(12 of 20 TRX\)/);
    expect(t.sweeper.health().budget_exhausted).toEqual([row.project_id]);

    t.clock.now += 24 * 60 * MIN + MIN;
    await t.sweeper.tick();
    expect(t.invoices.get(b.id)!.sweep_status).toBe("broadcast");
  });

  it("corrects the books when a stranger flushed part of the funds, then sweeps the rest", async () => {
    const t = await forwarder();
    const inv = await paid(t);
    t.chain.estimateFailure = "temporarily broken";
    await t.sweeper.tick(); // one counted failure, stays queued
    t.chain.estimateFailure = undefined;
    t.chain.thirdPartyFlush(inv.pay_address, MERCHANT, t.clock.now);
    t.chain.pay(inv, "12", { at: t.clock.now + 1000 });
    t.clock.now += 2 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.amount_received).toBe(62_000_000);

    await t.sweeper.tick(); // 0 < B (12) < outstanding (62): wait while the newest transfer may not be solid yet
    expect(t.chain.broadcasts).toHaveLength(0);
    t.clock.now += 11 * MIN;
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)!.amount_swept).toBe(50_000_000);
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 62_000_000 });
  });

  it("sweeps to the snapshot destination even after the project wallet changes", async () => {
    const t = await withAdmin();
    const inv = await paid(t);
    const pid = t.invoices.get(inv.id)!.project_id;
    t.db.prepare("UPDATE projects SET merchant_address = ? WHERE id = ?").run(OTHER_WALLET, pid);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(t.chain.estimates.at(-1)!.destination).toBe(MERCHANT);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
    expect(t.chain.balanceOf(OTHER_WALLET, true)).toBe(0n);
  });

  it("simulated payments never queue a sweep", async () => {
    const t = await forwarder({ ALLOW_SIMULATION: "true" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    const res = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/simulate-payment`, headers: t.auth });
    expect(res.json().status).toBe("paid");
    expect(t.invoices.get(inv.id)!.sweep_status).toBeNull();
  });

  it("recovers TRX sent to a deposit address (admin only)", async () => {
    const t = await withAdmin();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.trxBalances.set(inv.pay_address, 3_000_000n);
    const res = await t.dash(t.admin).post(`/admin/invoices/${inv.id}/recover`, { asset: "trx" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ amount: "3000000" });
    expect(sweepTxs(t, inv.id)).toMatchObject([{ reason: "recover", status: "broadcast" }]);
    t.chain.mineSweeps();
    await t.sweeper.tick();
    expect(sweepTxs(t, inv.id)).toMatchObject([{ status: "success" }]);
    expect(t.invoices.get(inv.id)!.sweep_status).toBeNull();
  });
});

describe("forwarder mode: projects and dashboard", () => {
  it("new projects get a deposit address per invoice when the server supports it, unless they opt out", async () => {
    const t = await withAdmin({ DEPOSIT_MODE: "amount" });
    const b = await t.createProject();
    expect(t.projects.get(b.project.id)).toMatchObject({ deposit_mode: "forwarder", forwarder_factory: FACTORY });
    const inv = (await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: { authorization: `Bearer ${b.api_key}` }, payload: { amount: "25" } })).json();
    expect(inv).toMatchObject({ deposit_mode: "forwarder", amount: "25", amount_due: "25" });
    expect(t.db.prepare("SELECT new_value FROM audit_log WHERE action = 'project.created'").get()).toEqual({ new_value: `nile ${OTHER_WALLET} forwarder` });

    const optOut = await t.dash(t.admin).post("/admin/projects", { name: "Shop C", network: "nile", merchant_address: "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH", deposit_mode: "amount" });
    expect(optOut.statusCode).toBe(201);
    expect(t.projects.get(optOut.json().project.id)!.deposit_mode).toBe("amount");
  });

  it("only admins switch the deposit mode, and enabling checks the requirements", async () => {
    const t = await withAdmin({ DEPOSIT_MODE: "amount" });
    const b = await t.createProject({ deposit_mode: "amount" });
    const member = await t.login(b.owner.user.email, b.owner.password);
    const denied = await t.dash(member).patch(`/projects/${b.project.id}/settings`, { deposit_mode: "forwarder" });
    expect(denied.statusCode).toBe(400); // not a member setting (same as merchant_address)
    expect(t.projects.get(b.project.id)!.deposit_mode).toBe("amount");

    // Members can read the checklist.
    const card = await t.dash(member).get(`/projects/${b.project.id}/forwarder`);
    expect(card.statusCode).toBe(200);
    expect(card.json().requirements.ok).toBe(true);
    expect(card.json().fee_wallet).toEqual({ address: FEE_PAYER, level: null });

    // A shasta project has no factory: refused with the failing checks.
    const c = await t.createProject({ name: "Shop C", network: "shasta", merchant_address: MERCHANT, owner_email: undefined });
    const refused = await t.dash(t.admin).patch(`/projects/${c.project.id}/settings`, { deposit_mode: "forwarder" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("forwarder_requirements");
    expect(refused.json().error.checks.find((x: { id: string }) => x.id === "factory_configured").ok).toBe(false);

    // A wallet equal to the fee payer is refused.
    const d = await t.createProject({ name: "Shop D", merchant_address: FEE_PAYER, owner_email: undefined });
    const feeWallet = await t.dash(t.admin).patch(`/projects/${d.project.id}/settings`, { deposit_mode: "forwarder" });
    expect(feeWallet.json().error.checks.find((x: { id: string }) => x.id === "destination").ok).toBe(false);

    const ok = await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { deposit_mode: "forwarder" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ deposit_mode: "forwarder", forwarder_factory: FACTORY });

    const inv = await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: { authorization: `Bearer ${b.api_key}` }, payload: { amount: "10" } });
    expect(inv.json()).toMatchObject({ deposit_mode: "forwarder", forwarder: { destination: OTHER_WALLET } });
  });

  it("keeps projects isolated: payments, sweeps and routes", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { deposit_mode: "forwarder" });
    const bAuth = { authorization: `Bearer ${b.api_key}` };
    const { body: a1 } = await t.createInvoice({ amount: "20" });
    const b1 = (await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: bAuth, payload: { amount: "20" } })).json();

    t.chain.pay(b1, "20", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(b1.id)).toMatchObject({ status: "paid", sweep_status: "swept" });
    expect(t.invoices.get(a1.id)).toMatchObject({ status: "pending", amount_received: 0 });
    expect(t.chain.balanceOf(OTHER_WALLET, true)).toBe(20_000_000n);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(0n);

    expect((await t.app.inject({ method: "POST", url: `/api/v1/invoices/${a1.id}/sweep`, headers: bAuth, payload: {} })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: `/api/v1/invoices/${a1.id}/sweeps`, headers: bAuth })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `/api/v1/invoices/${b1.id}/accept`, headers: t.auth, payload: {} })).statusCode).toBe(404);
    const list = (await t.app.inject({ method: "GET", url: "/api/v1/invoices?sweep_status=swept", headers: t.auth })).json();
    expect(list.data).toEqual([]);
  });

  it("the fee wallet card shows the address and never the key", async () => {
    const t = await withAdmin();
    const res = await t.dash(t.admin).get("/admin/forwarder");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ fee_payer: { configured: true, address: FEE_PAYER } });
    expect(res.json().networks.nile).toMatchObject({ factory: FACTORY, verified: true });
    expect(res.body).not.toContain(FEE_PAYER_KEY);
    expect(JSON.stringify(t.config)).not.toContain(FEE_PAYER_KEY);
    expect((await t.dash(t.admin).get("/me")).body).not.toContain(FEE_PAYER_KEY);
    const member = await t.createProject();
    const login = await t.login(member.owner.user.email, member.owner.password);
    expect((await t.dash(login).get("/admin/forwarder")).statusCode).toBe(403);
  });

  it("the forwarder card's checklist is cached, rate limited, and the invoice list's refresh reads no chain", async () => {
    const t = await withAdmin();
    // Opting out of the default skips the requirements check at creation, so nothing is cached yet.
    const b = await t.createProject({ deposit_mode: "amount" });
    const member = await t.login(b.owner.user.email, b.owner.password);
    const url = `/projects/${b.project.id}/forwarder`;
    const chainReads = () => t.chain.balanceCalls.length;
    const before = chainReads();
    const cards = await Promise.all(Array.from({ length: 5 }, () => t.dash(member).get(url)));
    for (const c of cards) expect(c.json().requirements.ok).toBe(true);
    await t.dash(member).get(url);
    expect(chainReads() - before).toBe(1); // one computation for six requests

    const lite = await t.dash(member).get(`${url}?requirements=0`);
    expect(lite.statusCode).toBe(200);
    expect(lite.json()).toMatchObject({ requirements: null, budget_exhausted: false, sweep_min_amount: expect.any(String) });
    expect(chainReads() - before).toBe(1);

    t.clock.now += 61_000; // the cache expires
    await t.dash(member).get(url);
    expect(chainReads() - before).toBe(2);

    let limited = 0;
    for (let i = 0; i < 70; i++) if ((await t.dash(member).get(`${url}?requirements=0`)).statusCode === 429) limited++;
    expect(limited).toBeGreaterThan(0);
  });

  it("/me shows a member only their own projects' sweep state", async () => {
    const t = await withAdmin();
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    t.chain.estimateFailure = "node detail of another tenant";
    await t.sweeper.tick(); // the default project now has a queued sweep with an error

    const b = await t.createProject();
    const member = await t.login(b.owner.user.email, b.owner.password);
    const mine = (await t.dash(member).get("/me")).json().sweeper;
    expect(mine).toEqual({ enabled: true, ok: true, queued: 0, in_flight: 0, failed: 0, held: 0, budget_exhausted: [] });
    expect(JSON.stringify(mine)).not.toContain("another tenant");
    const watcherView = (await t.dash(member).get("/me")).json().watcher;
    expect(Object.keys(watcherView).sort()).toEqual(["catching_up", "last_poll_at", "ok"]);
    expect((await t.dash(t.admin).get("/me")).json().watcher).toHaveProperty("deposits_unreconciled");

    const admin = (await t.dash(t.admin).get("/me")).json().sweeper;
    expect(admin).toMatchObject({ queued: 1, last_error: expect.stringContaining("another tenant") });
    expect(admin).toHaveProperty("fee_wallet");
  });

  it("migrates a v4 database: old invoices stay in amount mode and still settle", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "qirsh-")), "v4.db");
    const v4 = openDatabase(path, { targetVersion: 4 });
    expect(v4.pragma("user_version", { simple: true })).toBe(4);
    const now = Date.parse("2026-01-01T00:00:00Z");
    v4.prepare(
      `INSERT INTO projects (id, name, network, merchant_address, webhook_secret, status, env_managed, created_at, updated_at)
       VALUES ('prj_old', 'Old', 'nile', ?, 'whsec_x', 'active', 1, ?, ?)`,
    ).run(MERCHANT, now, now);
    v4.prepare(
      `INSERT INTO invoices (id, project_id, network, status, amount_base, amount_due, token_contract, pay_address, created_at, expires_at, updated_at)
       VALUES ('inv_old', 'prj_old', 'nile', 'pending', 10000000, 10001234, 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf', ?, ?, ?, ?)`,
    ).run(MERCHANT, now, now + 30 * MIN, now);
    v4.close();

    const db = openDatabase(path);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT deposit_mode, amount_received, sweep_status FROM invoices WHERE id = 'inv_old'").get()).toEqual({
      deposit_mode: "amount",
      amount_received: 0,
      sweep_status: null,
    });
    expect(db.prepare("SELECT deposit_mode FROM projects WHERE id = 'prj_old'").get()).toEqual({ deposit_mode: "amount" });

    const chain = new FakeChain();
    const clock = { now: now + MIN };
    chain.now = () => clock.now;
    const config = loadConfig({ NETWORK: "nile", MERCHANT_ADDRESS: MERCHANT, DATABASE_PATH: path, FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY });
    const app = await buildApp({ config, db, transferSource: chain, forwarderChain: chain, now: () => clock.now, logger: false });
    chain.send({ value: "10001234", at: now + 30_000 });
    await app.watcher.tick();
    expect(app.invoices.get("inv_old")).toMatchObject({ status: "paid", deposit_mode: "amount", sweep_status: null });
    db.close();
  });
});

describe("forwarder mode: sweep fees", () => {
  const FEES = { FEE_COLLECTOR_ADDRESS: COLLECTOR, SWEEP_FEE_DEFAULT: "1.5" };
  const feeTerms = { collector: COLLECTOR, feeToken: USDT_NILE, fee: 1_500_000n };
  const noFeeTerms = { collector: null, feeToken: null, fee: 0n };
  const addressOf = (inv: { id: string }, terms: typeof feeTerms | typeof noFeeTerms, destination = MERCHANT) =>
    forwarderAddress({ factory: FACTORY, cloneCodeHash: CLONE_CODE_HASH, destination, ...terms, salt: forwarderSaltForInvoice(inv.id) });

  async function payAndSweep(t: T, inv: { pay_address: string }, amount: string) {
    t.chain.pay(inv, amount, { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
  }

  it("merchant pays (default): the customer pays the round amount, the wallet receives it minus the fee", async () => {
    const t = await forwarder(FEES);
    const { status, body: inv } = await t.createInvoice({ amount: "50", order_id: "FEE-1" });
    expect(status).toBe(201);
    expect(inv).toMatchObject({
      amount: "50",
      amount_due: "50",
      network_fee: { amount: "1.5", payer: "merchant", collector: COLLECTOR },
      amount_net: "48.5",
    });
    expect(inv.forwarder).toEqual({
      factory: FACTORY,
      destination: MERCHANT,
      salt: forwarderSaltForInvoice(inv.id),
      version: 2,
      collector: COLLECTOR,
      fee_token: USDT_NILE,
      fee_units: "1500000",
      address_scope: "invoice",
    });
    // The fee and its collector are part of the address: the same invoice without them is another address.
    expect(inv.pay_address).toBe(addressOf(inv, feeTerms));
    expect(inv.pay_address).not.toBe(addressOf(inv, noFeeTerms));
    expect(inv.pay_address).not.toBe(addressOf(inv, { ...feeTerms, fee: 1_500_001n }));
    expect(inv.pay_address).not.toBe(addressOf(inv, { ...feeTerms, collector: OTHER_WALLET }));

    // The customer is not shown a fee they do not pay.
    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ amount_due: "50", network_fee: null });
    expect(JSON.stringify(pub)).not.toContain(COLLECTOR);
    const page = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body;
    expect(page).not.toContain("Network fee");
    expect(page).not.toContain("fee-line");

    await payAndSweep(t, inv, "50");
    const row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ status: "paid", amount_paid: 50_000_000, sweep_status: "swept", amount_swept: 50_000_000, fee_paid: 1_500_000, fee_amount: 1_500_000 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(48_500_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);
    expect(t.chain.balanceOf(inv.pay_address, true)).toBe(0n);
    // The flush was requested with exactly the snapshot terms.
    expect(t.chain.estimates.at(-1)).toMatchObject({ destination: MERCHANT, collector: COLLECTOR, feeToken: USDT_NILE, fee: 1_500_000n });

    const all = await events(t);
    expect(all.map((e) => e.type)).toEqual(["invoice.paid", "invoice.swept"]);
    const paid = all[0]!.data.invoice;
    expect(paid).toMatchObject({ amount_paid: "50", network_fee: { amount: "1.5", payer: "merchant", collector: COLLECTOR }, amount_net: "48.5" });
    const swept = all[1]!.data.invoice;
    expect(swept.sweep).toMatchObject({ status: "swept", amount_swept: "48.5", fee_paid: "1.5" });

    const api = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}/sweeps`, headers: t.auth })).json();
    expect(api.data).toMatchObject([{ status: "success", reason: "paid", amount_moved: "50000000", fee_taken: "1500000" }]);

    // Neither leg of the flush is an unmatched payment.
    t.clock.now += 10_000;
    await t.watcher.tick();
    const unmatched = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(unmatched.data).toEqual([]);

    const csv = (await t.app.inject({ method: "GET", url: "/api/v1/exports/invoices.csv", headers: t.auth })).body;
    expect(csv.split("\n")[0]).toContain("network_fee,network_fee_payer,amount_net");
    expect(csv).toContain("1.5,merchant,48.5");
  });

  it("customer pays: the fee is added to the amount due and shown on the checkout (English and Arabic)", async () => {
    const t = await withAdmin(FEES);
    const pid = t.projects.list()[0]!.id;
    const set = await t.dash(t.admin).patch(`/projects/${pid}/settings`, { sweep_fee_payer: "customer" });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ sweep_fee: "1.5", sweep_fee_is_default: true, sweep_fee_payer: "customer", fee_collector: COLLECTOR });

    const { body: inv } = await t.createInvoice({ amount: "50" });
    expect(inv).toMatchObject({
      amount: "50",
      amount_due: "51.5",
      network_fee: { amount: "1.5", payer: "customer", collector: COLLECTOR },
      amount_net: "50",
    });
    expect(inv.pay_address).toBe(addressOf(inv, feeTerms));

    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ amount_due: "51.5", amount_remaining: "51.5", network_fee: { amount: "1.5" } });
    expect(JSON.stringify(pub)).not.toContain(COLLECTOR);
    const page = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body;
    expect(page).toContain('<p class="fee-line">Network fee 1.5 USDT (included)</p>');
    expect(page).toContain('<span class="num">51.<span>50</span></span>');
    const { body: ar } = await t.createInvoice({ amount: "50", locale: "ar" });
    const arPage = (await t.app.inject({ method: "GET", url: `/pay/${ar.id}` })).body;
    expect(arPage).toContain('<p class="fee-line">رسوم الشبكة 1.5 USDT (مشمولة في المبلغ)</p>');

    // Paying the round amount without the fee is a partial payment.
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "pending", amount_received: 50_000_000 });
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json().amount_remaining).toBe("1.5");

    await payAndSweep(t, inv, "1.5");
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "paid", amount_paid: 51_500_000, sweep_status: "swept", amount_swept: 51_500_000, fee_paid: 1_500_000 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);
    const paid = (await events(t)).find((e) => e.type === "invoice.paid")!.data.invoice;
    expect(paid).toMatchObject({ amount: "50", amount_due: "51.5", amount_paid: "51.5", amount_net: "50", network_fee: { payer: "customer" } });
  });

  it("charges the fee once per deposit address: partial at expiry, a top-up and an overpayment", async () => {
    const t = await forwarder(FEES);
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "20", { at: t.clock.now + 1000 });
    t.clock.now += 31 * MIN;
    await cycle(t); // expired with 20 on it: swept as stray, and the fee is taken here
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "expired", sweep_status: "swept", amount_swept: 20_000_000, fee_paid: 1_500_000 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(18_500_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);

    // The rest arrives late, then an extra transfer: neither pays the fee again.
    for (const [amount, wallet] of [["30", 48_500_000n], ["10", 58_500_000n], ["12.7", 71_200_000n]] as const) {
      await payAndSweep(t, inv, amount);
      expect(t.chain.balanceOf(MERCHANT, true)).toBe(wallet);
      expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);
      expect(t.invoices.get(inv.id)!.fee_paid).toBe(1_500_000);
    }
    expect(t.invoices.get(inv.id)).toMatchObject({ amount_received: 72_700_000, amount_swept: 72_700_000, fee_paid: 1_500_000 });
    const txs = t.db.prepare("SELECT fee_taken FROM sweep_txs WHERE invoice_id = ? AND status = 'success' ORDER BY created_at").all(inv.id) as { fee_taken: string }[];
    expect(txs.map((x) => x.fee_taken)).toEqual(["1500000", "0", "0", "0"]);
    const json = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(json.sweep).toMatchObject({ amount_swept: "71.2", fee_paid: "1.5" });
  });

  it("dust rule: a balance that does not exceed the fee is held; an admin can force it and the fee stays owed", async () => {
    const t = await withAdmin({ ...FEES, SWEEP_STRAY_MIN_AMOUNT: "1" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.clock.now += 31 * MIN;
    await t.watcher.tick();
    for (const dust of ["1.2", "0.3"]) {
      // 1.2, then 1.5 in total: equal to the fee is still not larger than it.
      t.chain.pay(inv, dust, { at: t.clock.now });
      t.clock.now += 5000;
      await cycle(t);
      const row = t.invoices.get(inv.id)!;
      expect(row.sweep_status).toBe("skipped");
      expect(row.sweep_error).toMatch(/does not exceed the network fee/);
      expect(t.chain.broadcasts).toHaveLength(0);
    }
    expect(t.chain.balanceOf(inv.pay_address, true)).toBe(1_500_000n);
    expect(t.sweeper.health().held).toBe(1);

    const plain = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/sweep`, headers: t.auth, payload: {} });
    expect(plain.statusCode).toBe(409);
    expect(plain.json().error.code).toBe("below_minimum");
    const pid = t.invoices.get(inv.id)!.project_id;
    const forced = await t.dash(t.admin).post(`/projects/${pid}/invoices/${inv.id}/sweep`, { force: true });
    expect(forced.statusCode).toBe(200);
    await t.sweeper.tick();
    t.chain.mineSweeps();
    await t.sweeper.tick();
    // The whole balance went to the wallet; the collector got nothing and the address still owes the fee.
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 1_500_000, fee_paid: 0 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(1_500_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(0n);

    // A later balance larger than the fee pays it, once.
    await payAndSweep(t, inv, "10");
    expect(t.invoices.get(inv.id)).toMatchObject({ amount_swept: 11_500_000, fee_paid: 1_500_000 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(10_000_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);
  });

  it("merchant pays: an invoice that would not be worth sweeping after the fee is refused", async () => {
    const t = await forwarder(FEES); // SWEEP_MIN_AMOUNT defaults to 1
    const small = await t.createInvoice({ amount: "2.4" });
    expect(small.status).toBe(400);
    expect(small.body.error.code).toBe("amount_too_small");
    expect(small.body.error.message).toContain("2.5");
    expect((await t.createInvoice({ amount: "1.5" })).status).toBe(400);
    const ok = await t.createInvoice({ amount: "2.5" });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ amount_due: "2.5", amount_net: "1" });
  });

  it("a stranger's flush pays the same bound fee, and the books pick it up from the address", async () => {
    const t = await forwarder(FEES);
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.chain.thirdPartyFlush(inv.pay_address, MERCHANT, t.clock.now + 2000, { collector: COLLECTOR, amount: 1_500_000n });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
    await t.sweeper.tick();
    t.clock.now += 20_000;
    await t.watcher.tick();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000, fee_paid: 1_500_000, sweep_tx_id: null });
    expect(t.chain.broadcasts).toHaveLength(0);
    expect(t.chain.feeLensCalls).toBeGreaterThan(0);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(48_500_000n);
    const json = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(json.sweep).toMatchObject({ amount_swept: "48.5", fee_paid: "1.5" });

    // A top-up after that: our own sweep takes no second fee.
    await payAndSweep(t, inv, "12");
    expect(t.invoices.get(inv.id)).toMatchObject({ amount_swept: 62_000_000, fee_paid: 1_500_000 });
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(60_500_000n);
  });

  it("a failing fee lens never blocks or miscounts: the sweep is still recorded", async () => {
    const t = await forwarder(FEES);
    const { body: inv } = await t.createInvoice({ amount: "50" });
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.chain.thirdPartyFlush(inv.pay_address, MERCHANT, t.clock.now + 2000, { collector: COLLECTOR, amount: 1_500_000n });
    t.chain.feeLensFails = true;
    t.clock.now += 5000;
    await t.watcher.tick();
    await t.sweeper.tick();
    t.clock.now += 20_000;
    await t.watcher.tick();
    await t.sweeper.tick();
    expect(t.invoices.get(inv.id)).toMatchObject({ status: "paid", sweep_status: "swept", amount_swept: 50_000_000, fee_paid: 0 });
  });

  it("a collector that cannot receive never holds back the merchant's funds", async () => {
    const t = await forwarder(FEES);
    t.chain.collectorBlocked = true;
    const { body: inv } = await t.createInvoice({ amount: "50" });
    await payAndSweep(t, inv, "50");
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000, fee_paid: 0 });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(0n);
    const json = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(json.sweep).toMatchObject({ amount_swept: "50", fee_paid: "0" });
  });

  it("without FEE_COLLECTOR_ADDRESS fees are off, whatever the fee settings say", async () => {
    const t = await withAdmin({ SWEEP_FEE_DEFAULT: "1.5" });
    const pid = t.projects.list()[0]!.id;
    const set = await t.dash(t.admin).patch(`/projects/${pid}/settings`, { sweep_fee: "3", sweep_fee_payer: "customer" });
    expect(set.json()).toMatchObject({ sweep_fee: "3", sweep_fee_payer: "customer", fee_collector: null });
    expect((await t.dash(t.admin).get(`/projects/${pid}/forwarder`)).json()).toMatchObject({ sweep_fee: "0", fee_collector: null });

    const { body: inv } = await t.createInvoice({ amount: "50" });
    expect(inv).toMatchObject({ amount_due: "50", network_fee: null, amount_net: "50" });
    expect(inv.forwarder).toEqual({ factory: FACTORY, destination: MERCHANT, salt: forwarderSaltForInvoice(inv.id), version: 2, collector: null, fee_token: null, fee_units: "0", address_scope: "invoice" });
    expect(inv.pay_address).toBe(addressOf(inv, noFeeTerms));
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body).not.toContain("fee-line");

    await payAndSweep(t, inv, "50");
    expect(t.invoices.get(inv.id)).toMatchObject({ sweep_status: "swept", amount_swept: 50_000_000, fee_paid: 0, fee_amount: 0, fee_collector: null });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(50_000_000n);
    expect(t.chain.estimates.at(-1)).toMatchObject({ collector: null, feeToken: null, fee: 0n });
    const swept = (await events(t)).find((e) => e.type === "invoice.swept")!.data.invoice;
    expect(swept).toMatchObject({ network_fee: null, amount_net: "50", sweep: { amount_swept: "50", fee_paid: "0" } });
  });

  it("unique-amount mode is unaffected by fee settings", async () => {
    const t = await setup({ ...FEES });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    expect(inv.deposit_mode).toBe("amount");
    expect(inv).toMatchObject({ network_fee: null, forwarder: null, sweep: null, pay_address: MERCHANT });
    expect(inv.amount_net).toBe(inv.amount_due);
    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub.network_fee).toBeNull();
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body).not.toContain("fee-line");
  });

  it("only admins change the sweep fee and who pays it; members read them; open invoices keep their terms", async () => {
    const t = await withAdmin(FEES);
    const b = await t.createProject();
    await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { deposit_mode: "forwarder" });
    const bAuth = { authorization: `Bearer ${b.api_key}` };
    const create = async (amount: string) =>
      (await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: bAuth, payload: { amount } })).json();
    const member = await t.login(b.owner.user.email, b.owner.password);

    for (const body of [{ sweep_fee: "0" }, { sweep_fee_payer: "customer" }, { sweep_fee: "0.01", name: "x" }]) {
      const denied = await t.dash(member).patch(`/projects/${b.project.id}/settings`, body);
      expect([400, 403]).toContain(denied.statusCode);
    }
    expect(t.projects.get(b.project.id)).toMatchObject({ sweep_fee: null, sweep_fee_payer: "merchant" });
    const seen = (await t.dash(member).get(`/projects/${b.project.id}/settings`)).json().project;
    expect(seen).toMatchObject({ sweep_fee: "1.5", sweep_fee_is_default: true, sweep_fee_payer: "merchant", fee_collector: COLLECTOR });
    const card = (await t.dash(member).get(`/projects/${b.project.id}/forwarder`)).json();
    expect(card).toMatchObject({ sweep_fee: "1.5", sweep_fee_payer: "merchant", fee_collector: COLLECTOR });
    expect(card.requirements.checks.find((c: { id: string }) => c.id === "fee_collector")).toMatchObject({ ok: true });

    const before = await create("20");
    expect(before.network_fee).toEqual({ amount: "1.5", payer: "merchant", collector: COLLECTOR });

    for (const bad of [{ sweep_fee: "1.2345678" }, { sweep_fee: "-1" }, { sweep_fee: "abc" }, { sweep_fee: 1.5 }, { sweep_fee_payer: "operator" }]) {
      expect((await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, bad)).statusCode).toBe(400);
    }
    const set = await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { sweep_fee: "2", sweep_fee_payer: "customer" });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ sweep_fee: "2", sweep_fee_is_default: false, sweep_fee_payer: "customer" });
    expect(t.projects.get(b.project.id)).toMatchObject({ sweep_fee: 2_000_000, sweep_fee_payer: "customer" });

    const after = await create("20");
    expect(after).toMatchObject({ amount_due: "22", network_fee: { amount: "2", payer: "customer", collector: COLLECTOR }, amount_net: "20" });
    // The invoice created before the change keeps the terms its address was derived from.
    const kept = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${before.id}`, headers: bAuth })).json();
    expect(kept).toMatchObject({ amount_due: "20", network_fee: { amount: "1.5", payer: "merchant" }, pay_address: before.pay_address });
    t.chain.pay(before, "20", { at: t.clock.now + 1000 });
    t.chain.pay(after, "22", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.chain.balanceOf(OTHER_WALLET, true)).toBe(18_500_000n + 20_000_000n);
    expect(t.chain.balanceOf(COLLECTOR, true)).toBe(1_500_000n + 2_000_000n);

    // 0 turns the fee off for the project; null goes back to SWEEP_FEE_DEFAULT.
    const off = await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { sweep_fee: "0" });
    expect(off.json()).toMatchObject({ sweep_fee: "0", sweep_fee_is_default: false });
    expect(await create("20")).toMatchObject({ amount_due: "20", network_fee: null, amount_net: "20" });
    const reset = await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { sweep_fee: null });
    expect(reset.json()).toMatchObject({ sweep_fee: "1.5", sweep_fee_is_default: true });
    expect((await create("20")).network_fee).toEqual({ amount: "1.5", payer: "customer", collector: COLLECTOR });
  });

  it("a project wallet can never be the fee collector", async () => {
    const t = await withAdmin(FEES);
    const res = await t.dash(t.admin).post("/admin/projects", { name: "Shop X", network: "nile", merchant_address: COLLECTOR });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("wallet_is_fee_collector");
    const b = await t.createProject();
    const moved = await t.dash(t.admin).patch(`/projects/${b.project.id}/settings`, { merchant_address: COLLECTOR });
    expect(moved.statusCode).toBe(409);
    expect(t.projects.get(b.project.id)!.merchant_address).toBe(OTHER_WALLET);
    // A collector that is already some project's wallet stops the server from starting: the env project's wallet
    // at config time, and any project in the database when the app is built.
    await expect(setup({ FEE_COLLECTOR_ADDRESS_NILE: MERCHANT }, { forwarder: true })).rejects.toThrow(/project wallet/);
    const config = loadConfig({ NETWORK: "nile", DATABASE_PATH: ":memory:", FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY, FORWARDER_FACTORY_NILE: FACTORY, FEE_COLLECTOR_ADDRESS_NILE: OTHER_WALLET });
    await expect(buildApp({ config, db: t.db, transferSource: t.chain, forwarderChain: t.chain, now: () => t.clock.now, logger: false })).rejects.toThrow(/fee collector/i);
  });

  it("the admin fee wallet view reports fees collected and TRX spent per project, and recommends a fee", async () => {
    const t = await withAdmin(FEES);
    const pid = t.projects.list()[0]!.id;
    const view = async () => (await t.dash(t.admin).get("/admin/forwarder")).json();
    let v = await view();
    expect(v).toMatchObject({ trx_usdt_rate: null, trx_usdt_rate_source: null });
    expect(v.networks.nile).toMatchObject({
      fee_collector: COLLECTOR,
      fee_payer: FEE_PAYER,
      sweep_fee_default: "1.5",
      avg_fee_trx: null,
      avg_fee_sample: 0,
      recommended_sweep_fee: null,
    });
    expect(v.networks.nile.projects).toMatchObject([{ id: pid, sweep_fee: "1.5", sweep_fee_payer: "merchant", sweeps: 0, fees_collected: "0", trx_spent: "0", trx_spent_value: null, covered: null }]);

    for (const amount of ["50", "30"]) {
      const { body: inv } = await t.createInvoice({ amount });
      await payAndSweep(t, inv, amount);
    }
    v = await view();
    // Two sweeps at 12 TRX each (the fake chain's price), 1.5 USDT collected on each.
    expect(v.networks.nile).toMatchObject({ avg_fee_trx: "12", avg_fee_sample: 2, recommended_sweep_fee: null });
    expect(v.networks.nile.projects).toMatchObject([{ id: pid, sweeps: 2, fees_collected: "3", trx_spent: "24", trx_spent_value: null, covered: null }]);

    // The operator enters a TRX price: no oracle, integer arithmetic, rounded up.
    const member = await t.createProject();
    const login = await t.login(member.owner.user.email, member.owner.password);
    const denied = await t.app.inject({ method: "PUT", url: "/dashboard/api/admin/settings", headers: login, payload: { trx_usdt_rate: "0.3" } });
    expect(denied.statusCode).toBe(403);
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/dashboard/api/admin/settings", headers: t.admin, payload });
    for (const bad of ["0", "-1", "abc", "1e3", ""]) {
      const res = await put({ trx_usdt_rate: bad });
      if (bad === "") expect(res.statusCode).toBe(200); // empty clears it
      else expect(res.statusCode).toBe(400);
    }
    const saved = await put({ trx_usdt_rate: "0.2871" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ trx_usdt_rate: "0.2871", trx_usdt_rate_source: "admin" });
    v = await view();
    expect(v).toMatchObject({ trx_usdt_rate: "0.2871", trx_usdt_rate_source: "admin" });
    // 12 TRX x 0.2871 = 3.4452 USDT per sweep; 24 TRX = 6.8904 USDT against 3 USDT collected.
    expect(v.networks.nile.recommended_sweep_fee).toBe("3.4452");
    expect(v.networks.nile.projects[0]).toMatchObject({ trx_spent_value: "6.8904", covered: false });

    await put({ trx_usdt_rate: "0.1" });
    v = await view();
    expect(v.networks.nile.recommended_sweep_fee).toBe("1.2");
    expect(v.networks.nile.projects[0]).toMatchObject({ trx_spent_value: "2.4", covered: true });

    expect((await put({ trx_usdt_rate: null })).json()).toEqual({ trx_usdt_rate: null, trx_usdt_rate_source: null });
    expect((await view()).networks.nile.recommended_sweep_fee).toBeNull();
  });

  it("TRX_USDT_RATE seeds the recommendation and the dashboard value overrides it", async () => {
    const t = await withAdmin({ ...FEES, TRX_USDT_RATE: "0.25" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    await payAndSweep(t, inv, "50");
    let v = (await t.dash(t.admin).get("/admin/forwarder")).json();
    expect(v).toMatchObject({ trx_usdt_rate: "0.25", trx_usdt_rate_source: "env" });
    expect(v.networks.nile.recommended_sweep_fee).toBe("3");
    await t.app.inject({ method: "PUT", url: "/dashboard/api/admin/settings", headers: t.admin, payload: { trx_usdt_rate: "0.333333333" } });
    v = (await t.dash(t.admin).get("/admin/forwarder")).json();
    expect(v.trx_usdt_rate_source).toBe("admin");
    expect(v.networks.nile.recommended_sweep_fee).toBe("4"); // 3.999999996 rounded up to the token's 6 decimals
  });
});

describe("forwarder mode: deposit addresses of the previous contract version", () => {
  it("a v1 invoice is still detected and settled, is never flushed by this build, and says why", async () => {
    const t = await withAdmin({ FEE_COLLECTOR_ADDRESS: COLLECTOR, SWEEP_FEE_DEFAULT: "1.5" });
    const { body: inv } = await t.createInvoice({ amount: "50" });
    // What migration 6 leaves behind for an invoice created by the previous build.
    t.db.prepare("UPDATE invoices SET forwarder_version = 1, fee_amount = 0, fee_payer = NULL, fee_collector = NULL WHERE id = ?").run(inv.id);
    t.chain.pay(inv, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    await cycle(t);
    const row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ status: "paid", sweep_status: "skipped", amount_swept: 0 });
    expect(row.sweep_error).toMatch(/previous contract version/);
    expect(t.chain.estimates).toHaveLength(0);
    expect(t.chain.broadcasts).toHaveLength(0);
    expect(t.chain.balanceOf(inv.pay_address, true)).toBe(50_000_000n);

    const json = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(json).toMatchObject({ status: "paid", network_fee: null, amount_net: "50", forwarder: { version: 1, collector: null, fee_units: "0" } });
    expect((await events(t)).map((e) => e.type)).toEqual(["invoice.paid"]);

    const manual = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/sweep`, headers: t.auth, payload: {} });
    expect(manual.statusCode).toBe(409);
    expect(manual.json().error.code).toBe("legacy_forwarder");
    const forced = await t.dash(t.admin).post(`/projects/${row.project_id}/invoices/${inv.id}/sweep`, { force: true });
    expect(forced.statusCode).toBe(409);
    const recover = await t.dash(t.admin).post(`/admin/invoices/${inv.id}/recover`, { asset: "trx" });
    expect(recover.statusCode).toBe(409);
    expect(recover.json().error.code).toBe("legacy_forwarder");
    expect(t.chain.broadcasts).toHaveLength(0);

    // New invoices of the same project are v2 and sweep normally.
    const { body: fresh } = await t.createInvoice({ amount: "50" });
    expect(fresh.forwarder.version).toBe(2);
    t.chain.pay(fresh, "50", { at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await cycle(t);
    expect(t.invoices.get(fresh.id)).toMatchObject({ sweep_status: "swept", fee_paid: 1_500_000 });
  });

  it("migrates a v5 database: forwarder invoices and factories become version 1, and nothing crashes", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "qirsh-")), "v5.db");
    const v5 = openDatabase(path, { targetVersion: 5 });
    expect(v5.pragma("user_version", { simple: true })).toBe(5);
    const now = Date.parse("2026-01-01T00:00:00Z");
    const V1_FACTORY = OTHER_WALLET;
    v5.prepare(
      `INSERT INTO projects (id, name, network, merchant_address, webhook_secret, status, env_managed, created_at, updated_at, deposit_mode, forwarder_factory)
       VALUES ('prj_old', 'Old', 'nile', ?, 'whsec_x', 'active', 0, ?, ?, 'forwarder', ?)`,
    ).run(MERCHANT, now, now, V1_FACTORY);
    v5.prepare(
      `INSERT INTO forwarder_factories (network, address, implementation, clone_code_hash, verified_at) VALUES ('nile', ?, ?, ?, ?)`,
    ).run(V1_FACTORY, MERCHANT, CLONE_CODE_HASH, now);
    const insert = v5.prepare(
      `INSERT INTO invoices (id, project_id, network, status, amount_base, amount_due, token_contract, pay_address, created_at, expires_at, updated_at,
         deposit_mode, forwarder_factory, forwarder_salt, forwarder_destination)
       VALUES (?, 'prj_old', 'nile', 'pending', 10000000, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const v1Address = "TA1V1sjtcBtQKX8GP2R7V12HppVkMTnK6K";
    insert.run("inv_fwd", 10000000, USDT_NILE, v1Address, now, now + 30 * MIN, now, "forwarder", V1_FACTORY, forwarderSaltForInvoice("inv_fwd"), MERCHANT);
    insert.run("inv_amt", 10001234, USDT_NILE, MERCHANT, now, now + 30 * MIN, now, "amount", null, null, null);
    v5.close();

    const db = openDatabase(path);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(8);
    expect(db.prepare("SELECT forwarder_version, fee_amount, fee_paid, fee_payer, fee_collector FROM invoices WHERE id = 'inv_fwd'").get()).toEqual({
      forwarder_version: 1,
      fee_amount: 0,
      fee_paid: 0,
      fee_payer: null,
      fee_collector: null,
    });
    expect(db.prepare("SELECT forwarder_version FROM invoices WHERE id = 'inv_amt'").get()).toEqual({ forwarder_version: null });
    expect(db.prepare("SELECT version FROM forwarder_factories WHERE address = ?").get(V1_FACTORY)).toEqual({ version: 1 });
    expect(db.prepare("SELECT sweep_fee, sweep_fee_payer FROM projects WHERE id = 'prj_old'").get()).toEqual({ sweep_fee: null, sweep_fee_payer: "merchant" });

    // The upgraded server points at a new (v2) factory; the old one stays in the table as version 1.
    const chain = new FakeChain();
    const clock = { now: now + MIN };
    chain.now = () => clock.now;
    const config = loadConfig({
      NETWORK: "nile",
      DATABASE_PATH: path,
      FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY,
      FORWARDER_FACTORY_NILE: FACTORY,
      FEE_COLLECTOR_ADDRESS: COLLECTOR,
      SWEEP_FEE_DEFAULT: "1.5",
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
    });
    const app = await buildApp({ config, db, transferSource: chain, forwarderChain: chain, now: () => clock.now, logger: false });
    await app.forwarders.refresh();
    expect(db.prepare("SELECT address, version FROM forwarder_factories ORDER BY version").all()).toEqual([
      { address: V1_FACTORY, version: 1 },
      { address: FACTORY, version: 2 },
    ]);
    // The project followed the configured factory, so it can create invoices again.
    expect(app.projects.get("prj_old")!.forwarder_factory).toBe(FACTORY);

    chain.send({ value: "10000000", at: now + 30_000, to: v1Address });
    for (let i = 0; i < 3; i++) {
      await app.watcher.tick();
      await app.sweeper.tick();
      chain.mineSweeps();
      clock.now += 20_000;
    }
    const old = app.invoices.get("inv_fwd")!;
    expect(old).toMatchObject({ status: "paid", sweep_status: "skipped", amount_swept: 0, forwarder_version: 1 });
    expect(old.sweep_error).toMatch(/previous contract version/);
    expect(chain.estimates).toHaveLength(0);
    expect(chain.broadcasts).toHaveLength(0);
    expect(chain.balanceOf(v1Address, true)).toBe(10_000_000n);

    const { key } = app.projects.createApiKey("prj_old", "test");
    const created = await app.app.inject({ method: "POST", url: "/api/v1/invoices", headers: { authorization: `Bearer ${key}` }, payload: { amount: "10" } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ network_fee: { amount: "1.5", payer: "merchant", collector: COLLECTOR }, forwarder: { factory: FACTORY, version: 2 } });
    db.close();
  });
});

describe("forwarder config", () => {
  const base = { NETWORK: "nile" };
  it("warns when one fee payer key would sign for mainnet and a testnet", () => {
    const key = { FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY };
    expect(sharedFeeKeyWarning(loadConfig({ ...base, ...key, FORWARDER_FACTORY_NILE: FACTORY }))).toBeUndefined();
    expect(sharedFeeKeyWarning(loadConfig({ ...base, ...key, FORWARDER_FACTORY_MAINNET: FACTORY }))).toBeUndefined();
    expect(sharedFeeKeyWarning(loadConfig({ ...base, FORWARDER_FACTORY_MAINNET: FACTORY, FORWARDER_FACTORY_NILE: FACTORY }))).toBeUndefined();
    const warning = sharedFeeKeyWarning(loadConfig({ ...base, ...key, FORWARDER_FACTORY_MAINNET: FACTORY, FORWARDER_FACTORY_NILE: FACTORY }));
    expect(warning).toMatch(/mainnet and nile/);
    expect(warning).toContain("FORWARDER_FACTORY_NILE");
    expect(warning).not.toContain(FEE_PAYER_KEY);
  });

  it("validates the fee payer key and forwarder settings without leaking the key", () => {
    expect(() => loadConfig({ ...base, FEE_PAYER_PRIVATE_KEY: "zz" })).toThrow(/64 hex/);
    expect(() => loadConfig({ ...base, FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY, FEE_PAYER_PRIVATE_KEY_FILE: "/x" })).toThrow(/not both/);
    expect(() => loadConfig({ ...base, DEPOSIT_MODE: "forwarder", MERCHANT_ADDRESS: MERCHANT })).toThrow(/FEE_PAYER_PRIVATE_KEY/);
    expect(() => loadConfig({ ...base, DEPOSIT_MODE: "forwarder", FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY })).toThrow(/FORWARDER_FACTORY_NILE/);
    expect(() => loadConfig({ ...base, SWEEP_MIN_AMOUNT: "20", SWEEP_STRAY_MIN_AMOUNT: "10" })).toThrow(/SWEEP_STRAY_MIN_AMOUNT/);
    expect(() => loadConfig({ ...base, SWEEP_FEE_LIMIT_TRX: "5000" })).toThrow(/SWEEP_FEE_LIMIT_TRX/);

    const fromFile = loadConfig({ ...base, FEE_PAYER_PRIVATE_KEY_FILE: "/run/secrets/fee" }, { readFile: () => `${FEE_PAYER_KEY}\n` });
    expect(fromFile.forwarder.feePayer!.address).toBe(FEE_PAYER);
    expect(fromFile.forwarder).toMatchObject({ sweepFeeLimitSun: 50_000_000, projectDailyBudgetSun: 1_000_000_000, maxOpenInvoices: 2000 });
    expect(JSON.stringify(fromFile)).not.toContain(FEE_PAYER_KEY);
    let message = "";
    try {
      loadConfig({ ...base, FEE_PAYER_PRIVATE_KEY: "ab".repeat(31) + "zz" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/64 hex/);
    expect(message).not.toContain("ab".repeat(31));
  });

  it("fee collector: optional, per network, and never an address that plays another role", () => {
    const off = loadConfig({ ...base, SWEEP_FEE_DEFAULT: "1.5" });
    expect(off.networks.nile.feeCollector).toBeUndefined();
    expect(off.networks.mainnet.feeCollector).toBeUndefined();
    expect(off.forwarder).toMatchObject({ sweepFeeDefault: "1.5", trxUsdtRate: undefined });
    expect(sweepFeeDefault(off, "nile")).toBe(1_500_000);
    expect(sweepFeeDefault(loadConfig(base), "nile")).toBe(0);

    const all = loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: COLLECTOR, FEE_COLLECTOR_ADDRESS_MAINNET: OTHER_WALLET, TRX_USDT_RATE: "0.28" });
    expect(all.networks.nile.feeCollector).toBe(COLLECTOR);
    expect(all.networks.shasta.feeCollector).toBe(COLLECTOR);
    expect(all.networks.mainnet.feeCollector).toBe(OTHER_WALLET);
    expect(all.forwarder.trxUsdtRate).toBe("0.28");
    const one = loadConfig({ ...base, FEE_COLLECTOR_ADDRESS_NILE: COLLECTOR });
    expect(one.networks.nile.feeCollector).toBe(COLLECTOR);
    expect(one.networks.mainnet.feeCollector).toBeUndefined();

    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: "not-an-address" })).toThrow(/FEE_COLLECTOR_ADDRESS/);
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: FEE_PAYER, FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY })).toThrow(/FEE_COLLECTOR_ADDRESS: must not be the fee payer wallet/);
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS_NILE: FEE_PAYER, FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY })).toThrow(/FEE_COLLECTOR_ADDRESS_NILE/);
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS_NILE: MERCHANT, MERCHANT_ADDRESS: MERCHANT })).toThrow(/project wallet/);
    // The same address on a network where it is the token contract is refused for that reason.
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: OTHER_WALLET })).toThrow(/FEE_COLLECTOR_ADDRESS: must not be the token contract/);
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: FACTORY, FORWARDER_FACTORY_NILE: FACTORY })).toThrow(/forwarder factory/);
    expect(() => loadConfig({ ...base, FEE_COLLECTOR_ADDRESS: USDT_NILE })).toThrow(/token contract/);
    for (const bad of ["1.2345678", "-1", "abc", "1e3"]) expect(() => loadConfig({ ...base, SWEEP_FEE_DEFAULT: bad }), bad).toThrow(/SWEEP_FEE_DEFAULT/);
    for (const bad of ["0", "-0.3", "abc", "1e3"]) expect(() => loadConfig({ ...base, TRX_USDT_RATE: bad }), bad).toThrow(/TRX_USDT_RATE/);
    expect(loadConfig({ ...base, TRX_USDT_RATE: "" }).forwarder.trxUsdtRate).toBeUndefined();
  });

  it("FEE_PAYER_PRIVATE_KEY_FILE_<NETWORK> gives a network its own fee wallet and ends the shared-key warning", () => {
    const OTHER_KEY = "0123456789abcdef".repeat(4);
    const OTHER_ADDRESS = "TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY";
    const files: Record<string, string> = { "/run/secrets/fee": `${FEE_PAYER_KEY}\n`, "/run/secrets/fee-nile": `${OTHER_KEY}\n` };
    const readFile = (path: string) => {
      if (!(path in files)) throw new Error(`no such file ${path}`);
      return files[path]!;
    };
    const env = { ...base, FORWARDER_FACTORY_MAINNET: FACTORY, FORWARDER_FACTORY_NILE: FACTORY, FEE_PAYER_PRIVATE_KEY_FILE: "/run/secrets/fee" };
    const shared = loadConfig(env, { readFile });
    expect(feePayerFor(shared, "mainnet")!.address).toBe(FEE_PAYER);
    expect(feePayerFor(shared, "nile")!.address).toBe(FEE_PAYER);
    expect(sharedFeeKeyWarning(shared)).toMatch(/mainnet and nile/);

    const split = loadConfig({ ...env, FEE_PAYER_PRIVATE_KEY_FILE_NILE: "/run/secrets/fee-nile" }, { readFile });
    expect(feePayerFor(split, "mainnet")!.address).toBe(FEE_PAYER);
    expect(feePayerFor(split, "nile")!.address).toBe(OTHER_ADDRESS);
    expect(feePayerFor(split, "shasta")!.address).toBe(FEE_PAYER);
    expect(sharedFeeKeyWarning(split)).toBeUndefined();
    expect(JSON.stringify(split)).not.toContain(OTHER_KEY);
    expect(JSON.stringify(split)).not.toContain(FEE_PAYER_KEY);

    // Only a per-network key: that network can sweep, the others have no fee wallet.
    const only = loadConfig(
      { ...base, DEPOSIT_MODE: "forwarder", MERCHANT_ADDRESS: MERCHANT, FORWARDER_FACTORY_NILE: FACTORY, FEE_PAYER_PRIVATE_KEY_FILE_NILE: "/run/secrets/fee-nile" },
      { readFile },
    );
    expect(feePayerFor(only, "nile")!.address).toBe(OTHER_ADDRESS);
    expect(feePayerFor(only, "mainnet")).toBeUndefined();
    // The collector must not be any network's fee wallet.
    expect(() =>
      loadConfig({ ...env, FEE_PAYER_PRIVATE_KEY_FILE_NILE: "/run/secrets/fee-nile", FEE_COLLECTOR_ADDRESS_MAINNET: OTHER_ADDRESS }, { readFile }),
    ).toThrow(/fee payer wallet/);

    let message = "";
    try {
      loadConfig(
        { ...env, FEE_PAYER_PRIVATE_KEY_FILE_NILE: "/run/secrets/bad" },
        { readFile: (path) => (path.endsWith("bad") ? "ab".repeat(31) + "zz" : readFile(path)) },
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/FEE_PAYER_PRIVATE_KEY_FILE_NILE/);
    expect(message).not.toContain("ab".repeat(31));
  });
});

describe("forwarder mode: customer addresses", () => {
  /** Turns customer addresses (and optionally deferred sweeping) on for the single-store project. */
  async function customers(extra: Record<string, unknown> = {}, env: Record<string, string> = {}) {
    const t = await withAdmin(env);
    const pid = t.projects.list()[0]!.id;
    const res = await t.dash(t.admin).patch(`/projects/${pid}/settings`, { customer_addresses: true, ...extra });
    expect(res.statusCode).toBe(200);
    return { ...t, pid };
  }
  const addressTxs = (t: T, depositAddressId: string) =>
    t.db.prepare("SELECT * FROM sweep_txs WHERE deposit_address_id = ? ORDER BY created_at").all(depositAddressId) as {
      status: string;
      deployed: number | null;
      fee_sun: number;
      payout_id: string | null;
    }[];

  it("a returning customer gets the same address: the first sweep deploys it, the next one only flushes", async () => {
    // A collector is configured, but customer addresses carry no fee (the v2 contract caps a fee once per address).
    const t = await customers({}, { FEE_COLLECTOR_ADDRESS: COLLECTOR, SWEEP_FEE_DEFAULT: "1.5" });
    const { status, body: a } = await t.createInvoice({ amount: "50", order_id: "C-1", customer_ref: "cust-1" });
    expect(status).toBe(201);
    expect(a).toMatchObject({ customer_ref: "cust-1", amount_due: "50", network_fee: null, amount_net: "50" });
    expect(a.forwarder).toEqual({
      factory: FACTORY,
      destination: MERCHANT,
      salt: forwarderSaltForCustomer(t.pid, "cust-1"),
      version: 2,
      collector: null,
      fee_token: null,
      fee_units: "0",
      address_scope: "customer",
    });
    expect(
      forwarderAddress({
        factory: FACTORY,
        cloneCodeHash: CLONE_CODE_HASH,
        destination: MERCHANT,
        collector: null,
        feeToken: null,
        fee: 0n,
        salt: forwarderSaltForCustomer(t.pid, "cust-1"),
      }),
    ).toBe(a.pay_address);

    t.chain.pay(a, "50");
    await cycle(t);
    const paidA = t.invoices.get(a.id)!;
    expect(paidA).toMatchObject({ status: "paid", sweep_status: "swept", amount_swept: 50_000_000 });
    const dep = paidA.deposit_address_id!;
    expect(addressTxs(t, dep)).toMatchObject([{ status: "success", deployed: 1 }]);

    // Same customer, next order: same address, no second deploy.
    t.clock.now += 10 * MIN;
    const { body: b } = await t.createInvoice({ amount: "20", order_id: "C-2", customer_ref: "cust-1" });
    expect(b.pay_address).toBe(a.pay_address);
    t.chain.pay(b, "20");
    await cycle(t);
    expect(t.invoices.get(b.id)).toMatchObject({ status: "paid", sweep_status: "swept", amount_received: 20_000_000, amount_swept: 20_000_000 });
    expect(t.invoices.get(a.id)).toMatchObject({ amount_received: 50_000_000, amount_swept: 50_000_000 });
    expect(addressTxs(t, dep)).toMatchObject([{ deployed: 1 }, { status: "success", deployed: 0 }]);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(70_000_000n);
    expect(t.chain.feePaid.get(a.pay_address) ?? 0n).toBe(0n);

    const sweeps = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${b.id}/sweeps`, headers: t.auth })).json();
    expect(sweeps.data.map((s: { deployed: boolean }) => s.deployed)).toEqual([true, false]);
    const types = (await events(t)).map((e) => `${e.type}:${e.data.invoice.id}`);
    expect(types).toEqual(expect.arrayContaining([`invoice.paid:${a.id}`, `invoice.swept:${a.id}`, `invoice.paid:${b.id}`, `invoice.swept:${b.id}`]));

    // Another customer gets another address; without customer_ref an invoice keeps its own address (and the fee).
    const { body: other } = await t.createInvoice({ amount: "5", customer_ref: "cust-2" });
    expect(other.pay_address).not.toBe(a.pay_address);
    const { body: plain } = await t.createInvoice({ amount: "50" });
    expect(plain.forwarder.address_scope).toBe("invoice");
    expect(plain.network_fee).toMatchObject({ amount: "1.5" });
    expect(plain.customer_ref).toBeNull();
  });

  it("customer_ref is ignored for the address when customer addresses are off, and is validated", async () => {
    const t = await forwarder();
    const { body: inv } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    expect(inv.customer_ref).toBe("cust-1");
    expect(inv.forwarder).toMatchObject({ address_scope: "invoice", salt: forwarderSaltForInvoice(inv.id) });
    expect((await t.createInvoice({ amount: "50", customer_ref: " padded" })).status).toBe(400);
    expect((await t.createInvoice({ amount: "50", customer_ref: "x".repeat(129) })).status).toBe(400);
  });

  it("one open invoice per customer address: a second one gets its own address until the first can no longer be paid", async () => {
    const t = await customers();
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    const { status, body: b } = await t.createInvoice({ amount: "30", customer_ref: "cust-1" });
    expect(status).toBe(201);
    expect(b.pay_address).not.toBe(a.pay_address);
    expect(b.forwarder.address_scope).toBe("invoice");
    expect(b.customer_ref).toBe("cust-1");

    // A expires unpaid; for the late-settlement hour its address still belongs to it.
    t.clock.now += 61 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(a.id)!.status).toBe("expired");
    const { body: c } = await t.createInvoice({ amount: "30", customer_ref: "cust-1" });
    expect(c.forwarder.address_scope).toBe("invoice");
    t.clock.now += 61 * MIN;
    const { body: d } = await t.createInvoice({ amount: "30", customer_ref: "cust-1" });
    expect(d.pay_address).toBe(a.pay_address);
    expect(d.forwarder.address_scope).toBe("customer");
    // The database refuses a second open invoice at the address whatever the code does.
    expect(() =>
      t.db.prepare("UPDATE invoices SET deposit_address_id = ?, status = 'pending' WHERE id = ?").run(t.invoices.get(d.id)!.deposit_address_id, b.id),
    ).toThrow(/UNIQUE/);
  });

  it("money with no open invoice is an unmatched receipt: held, listed, and attached only by an operator", async () => {
    const t = await customers();
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    t.chain.pay(a, "50");
    await cycle(t);
    expect(t.invoices.get(a.id)!.sweep_status).toBe("swept");
    const dep = t.invoices.get(a.id)!.deposit_address_id!;

    // The customer sends again two hours later, without an invoice.
    t.clock.now += 2 * 60 * MIN;
    const extra = t.chain.pay(a, "25");
    t.db.prepare("UPDATE deposit_addresses SET deposit_changed_at = ? WHERE id = ?").run(t.clock.now, dep);
    await cycle(t);
    expect(t.invoices.get(a.id)).toMatchObject({ status: "paid", amount_received: 50_000_000 });
    const row = t.db.prepare("SELECT * FROM deposit_addresses WHERE id = ?").get(dep) as { sweep_error: string };
    expect(row).toMatchObject({ amount_received: 75_000_000, amount_swept: 50_000_000, sweep_status: "skipped" });
    expect(row.sweep_error).toMatch(/paid no invoice/);
    expect(t.chain.balanceOf(a.pay_address, true)).toBe(25_000_000n);

    const unmatched = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(unmatched.data).toHaveLength(1);
    expect(unmatched.data[0]).toMatchObject({ tx_id: extra.txId, amount: "25", invoice_id: null, customer_address: { id: dep, customer_ref: "cust-1" } });
    const held = (await t.dash(t.admin).get(`/projects/${t.pid}/held`)).json();
    expect(held.addresses).toMatchObject([{ kind: "address", id: dep, customer_ref: "cust-1", held: "25", previous_wallet: false }]);

    // Attaching it to a later invoice of the same customer is outside that invoice's window: it needs force.
    t.clock.now += 10 * MIN;
    const { body: b } = await t.createInvoice({ amount: "25", customer_ref: "cust-1" });
    expect(b.pay_address).toBe(a.pay_address);
    const tid = unmatched.data[0].id;
    const ask = await t.app.inject({ method: "POST", url: `/api/v1/transfers/${tid}/assign`, headers: t.auth, payload: { invoice_id: b.id } });
    expect(ask.statusCode).toBe(409);
    expect(ask.json().error.code).toBe("needs_confirmation");
    const { body: elsewhere } = await t.createInvoice({ amount: "25" });
    const wrong = await t.app.inject({ method: "POST", url: `/api/v1/transfers/${tid}/assign`, headers: t.auth, payload: { invoice_id: elsewhere.id, force: true } });
    expect(wrong.statusCode).toBe(404);
    const ok = await t.app.inject({ method: "POST", url: `/api/v1/transfers/${tid}/assign`, headers: t.auth, payload: { invoice_id: b.id, force: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "paid", amount_received: "25" });
    await cycle(t);
    expect(t.invoices.get(b.id)!.sweep_status).toBe("swept");
    expect(t.chain.balanceOf(a.pay_address, true)).toBe(0n);
    expect(addressTxs(t, dep).map((x) => x.deployed)).toEqual([1, 0]);
  });

  it("after a wallet change, old customer addresses still sweep to the old wallet and returning customers get a new one", async () => {
    const t = await customers();
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    t.chain.pay(a, "50");
    await cycle(t);
    const oldDep = t.invoices.get(a.id)!.deposit_address_id!;

    t.projects.update(t.pid, { merchantAddress: OTHER_WALLET });
    t.clock.now += 10 * MIN;
    const { body: b } = await t.createInvoice({ amount: "10", customer_ref: "cust-1" });
    expect(b.pay_address).not.toBe(a.pay_address);
    expect(b.forwarder).toMatchObject({ destination: OTHER_WALLET, address_scope: "customer", salt: forwarderSaltForCustomer(t.pid, "cust-1") });

    // The customer pays the old address anyway (a saved address): it is held, and can only go to the old wallet.
    t.chain.pay(a, "7");
    t.db.prepare("UPDATE deposit_addresses SET deposit_changed_at = ? WHERE id = ?").run(t.clock.now, oldDep);
    await cycle(t);
    const held = (await t.dash(t.admin).get(`/projects/${t.pid}/held`)).json();
    expect(held.addresses).toMatchObject([{ id: oldDep, destination: MERCHANT, previous_wallet: true, held: "7" }]);
    expect((await t.dash(t.admin).post(`/projects/${t.pid}/deposit-addresses/${oldDep}/sweep`, {})).statusCode).toBe(200);
    await cycle(t);
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(57_000_000n);
    expect(t.chain.balanceOf(OTHER_WALLET, true)).toBe(0n);
  });
});

describe("forwarder mode: deferred sweeping and payouts", () => {
  async function deferred(extra: Record<string, unknown> = {}) {
    const t = await withAdmin();
    const pid = t.projects.list()[0]!.id;
    const res = await t.dash(t.admin).patch(`/projects/${pid}/settings`, { customer_addresses: true, sweep_policy: "deferred", ...extra });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ customer_addresses: true, sweep_policy: "deferred" });
    return { ...t, pid };
  }

  it("marks invoices paid at the same confirmations without sweeping, then a payout sweeps every held address", async () => {
    const t = await deferred();
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    const { body: b } = await t.createInvoice({ amount: "20" });
    const { body: c } = await t.createInvoice({ amount: "30", customer_ref: "cust-2" });
    t.chain.pay(a, "50");
    t.chain.pay(b, "20");
    t.chain.pay(c, "30");
    await cycle(t);
    for (const id of [a.id, b.id, c.id]) expect(t.invoices.get(id)).toMatchObject({ status: "paid", sweep_status: "skipped", sweep_error: HELD_DEFERRED_MESSAGE });
    expect(t.chain.broadcasts).toEqual([]);
    expect((await events(t)).filter((e) => e.type === "invoice.paid")).toHaveLength(3);
    const pub = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${a.id}`, headers: t.auth })).json();
    expect(pub.sweep).toMatchObject({ status: "skipped" });

    const held = (await t.dash(t.admin).get(`/projects/${t.pid}/held`)).json();
    expect(held).toMatchObject({ sweep_policy: "deferred", total_held: "100", payout_total: "100", payout_addresses: 3, running_payout: null, payouts: [] });

    // A payout is a dangerous action: it needs a fresh password.
    t.clock.now += 6 * MIN;
    const refused = await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {});
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("reauth_required");
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM payouts").get()).toEqual({ n: 0 });
    await t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers: t.admin, payload: { password: ADMIN.password } });
    const started = await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {});
    expect(started.statusCode).toBe(201);
    const payout = started.json();
    expect(payout).toMatchObject({ object: "payout", status: "running", trigger: "manual", actor_email: ADMIN.email, addresses_planned: 3, amount_held: "100" });
    const audit = t.db.prepare("SELECT * FROM audit_log WHERE action = 'project.payout_started'").all();
    expect(audit).toMatchObject([{ actor_email: ADMIN.email, target: payout.id }]);
    expect((await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {})).json().error.code).toBe("payout_running");

    await cycle(t);
    await t.sweeper.tick();
    expect(t.chain.broadcasts).toHaveLength(3);
    for (const id of [a.id, b.id, c.id]) expect(t.invoices.get(id)!.sweep_status).toBe("swept");
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(100_000_000n);

    const report = (await t.dash(t.admin).get(`/projects/${t.pid}/payouts/${payout.id}`)).json();
    expect(report).toMatchObject({ status: "done", swept: 3, in_flight: 0, amount_moved: "100", total_fee_trx: "36", fee_per_address_trx: "12", total_fee_value: null });
    expect(report.addresses).toHaveLength(3);
    for (const row of report.addresses) expect(row).toMatchObject({ status: "success", fee_trx: "12", deployed: true, transactions: 1 });
    expect((await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {})).json().error.code).toBe("nothing_held");

    // With the operator's TRX price the cost is also shown in USDT (display only, nothing is deducted).
    await t.dash(t.admin).put("/admin/settings", { trx_usdt_rate: "0.25" });
    const priced = (await t.dash(t.admin).get(`/projects/${t.pid}/payouts/${payout.id}`)).json();
    expect(priced).toMatchObject({ total_fee_value: "9", fee_per_address_value: "3" });
    expect(t.chain.balanceOf(MERCHANT, true)).toBe(100_000_000n);

    // The next payout of a returning customer is flush only.
    const { body: d } = await t.createInvoice({ amount: "10", customer_ref: "cust-1" });
    t.chain.pay(d, "10");
    await cycle(t);
    expect(t.invoices.get(d.id)!.sweep_error).toBe(HELD_DEFERRED_MESSAGE);
    const second = (await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {})).json();
    await cycle(t);
    await t.sweeper.tick();
    const r2 = (await t.dash(t.admin).get(`/projects/${t.pid}/payouts/${second.id}`)).json();
    expect(r2.addresses).toMatchObject([{ customer_ref: "cust-1", deployed: false, status: "success" }]);
  });

  it("starts a payout by itself at the threshold and records it in the audit log", async () => {
    const t = await deferred({ auto_payout_addresses: 2 });
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    t.chain.pay(a, "50");
    await cycle(t);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM payouts").get()).toEqual({ n: 0 });
    const { body: b } = await t.createInvoice({ amount: "50", customer_ref: "cust-2" });
    t.chain.pay(b, "50");
    await cycle(t);
    await cycle(t);
    const payouts = t.db.prepare("SELECT * FROM payouts").all();
    expect(payouts).toMatchObject([{ trigger: "auto", addresses: 2 }]);
    expect(t.db.prepare("SELECT actor_email FROM audit_log WHERE action = 'project.payout_started'").all()).toEqual([{ actor_email: null }]);
    expect(t.invoices.get(a.id)!.sweep_status).toBe("swept");
    expect(t.invoices.get(b.id)!.sweep_status).toBe("swept");
  });

  it("switching back to immediate sweeps what was waiting; immediate projects are unchanged", async () => {
    const t = await deferred();
    const { body: a } = await t.createInvoice({ amount: "50" });
    t.chain.pay(a, "50");
    await cycle(t);
    expect(t.invoices.get(a.id)!.sweep_error).toBe(HELD_DEFERRED_MESSAGE);
    expect((await t.dash(t.admin).patch(`/projects/${t.pid}/settings`, { sweep_policy: "immediate" })).statusCode).toBe(200);
    await cycle(t);
    expect(t.invoices.get(a.id)!.sweep_status).toBe("swept");
    expect(t.db.prepare("SELECT action FROM audit_log WHERE action = 'project.sweep_policy_changed'").all()).toHaveLength(2);

    // A plain immediate project: swept on the first cycle, no payout rows, nothing held.
    const p = await forwarder();
    const { body: inv } = await p.createInvoice({ amount: "50" });
    p.chain.pay(inv, "50");
    await cycle(p);
    expect(p.invoices.get(inv.id)!.sweep_status).toBe("swept");
    expect(p.projects.list()[0]).toMatchObject({ sweep_policy: "immediate", customer_addresses: 0 });
    expect(p.sweeper.held(p.projects.list()[0]!.id)).toEqual([]);
  });

  it("changing customer addresses or the sweep policy needs a fresh password", async () => {
    const t = await withAdmin();
    const pid = t.projects.list()[0]!.id;
    t.clock.now += 6 * MIN;
    for (const body of [{ customer_addresses: true }, { sweep_policy: "deferred" }]) {
      const res = await t.dash(t.admin).patch(`/projects/${pid}/settings`, body);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("reauth_required");
    }
    // The threshold alone is not dangerous: it only decides when a payout starts.
    expect((await t.dash(t.admin).patch(`/projects/${pid}/settings`, { auto_payout_amount: "500" })).json()).toMatchObject({ auto_payout_amount: "500" });
  });

  it("the fee wallet card shows staked resources and what a sweep really costs", async () => {
    const t = await deferred();
    t.chain.energyPerDeploy = 30_000;
    const { body: a } = await t.createInvoice({ amount: "50", customer_ref: "cust-1" });
    t.chain.pay(a, "50");
    await cycle(t);
    await t.dash(t.admin).post(`/projects/${t.pid}/payouts`, {});
    await cycle(t);
    t.chain.stakedEnergy = 500_000;
    await t.sweeper.tick();
    const nile = (await t.dash(t.admin).get("/admin/forwarder")).json().networks.nile;
    expect(nile.fee_wallet.resources).toMatchObject({ energy_limit: 500_000, free_bandwidth_limit: 600, staked_for_energy_trx: "1000" });
    expect(nile.fee_wallet.effective_cost).toMatchObject({
      energy_per_sweep: 150_000,
      burn_without_energy_trx: "15",
      next_sweep_burn_trx: "0",
      covered_by_staked_energy: true,
      sweeps_per_day_from_stake: 3,
    });
    expect(nile.sweep_costs).toMatchObject({ deploy: { sample: 1, avg_trx: "12", avg_energy: 150_000 }, flush: { sample: 0, avg_trx: null } });
  });
});
