import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, sharedFeeKeyWarning } from "../src/config.js";
import { openDatabase, SCHEMA_VERSION } from "../src/db.js";
import { buildApp } from "../src/server.js";
import { forwarderAddress, forwarderSaltForInvoice } from "../src/tron/create2.js";
import { TronRpcError } from "../src/tron/rpc.js";
import { CLONE_CODE_HASH, FACTORY, FakeChain, FEE_PAYER, FEE_PAYER_KEY, MERCHANT, setup } from "./helpers.js";

const settle = () => new Promise((r) => setTimeout(r, 20));
const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const csrf = { "x-trongate-csrf": "1" };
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
    expect(inv.forwarder).toEqual({ factory: FACTORY, destination: MERCHANT, salt: forwarderSaltForInvoice(inv.id) });
    // Recomputable from the invoice id, the wallet and the factory alone.
    expect(forwarderAddress({ factory: FACTORY, cloneCodeHash: CLONE_CODE_HASH, destination: MERCHANT, salt: forwarderSaltForInvoice(inv.id) })).toBe(
      inv.pay_address,
    );

    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ deposit_mode: "forwarder", pay_address: inv.pay_address, amount_due: "49.9", amount_remaining: "49.9" });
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
  it("only admins switch the deposit mode, and enabling checks the requirements", async () => {
    const t = await withAdmin({ DEPOSIT_MODE: "amount" });
    const b = await t.createProject();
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
    const b = await t.createProject();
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
    const path = join(mkdtempSync(join(tmpdir(), "trongate-")), "v4.db");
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
});
