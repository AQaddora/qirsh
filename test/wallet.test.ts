// The payer wallet: overpayments become a balance at the store, spendable at the next checkout and withdrawable
// with the network fee taken from the balance. Owner decision of 2026-12-06.
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { describe, expect, it } from "vitest";
import { fromHex, toHex } from "../src/tron/abi.js";
import { addressFromPrivateKey } from "../src/tron/address.js";
import { signMessageV2 } from "../src/tron/message.js";
import type { SignedTx, UnsignedTx } from "../src/tron/rpc.js";
import { TronRpcError } from "../src/tron/rpc.js";
import { CUSTOMER, setup } from "./helpers.js";

/** The store's wallet in these tests has a key, so a withdrawal can be signed the way TronLink would. */
const MERCHANT_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000002", 32);
const MERCHANT_WITH_KEY = addressFromPrivateKey(MERCHANT_KEY);
const PAYER_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000003", 32);
const PAYER = addressFromPrivateKey(PAYER_KEY);
const STRANGER_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000004", 32);
const STRANGER = addressFromPrivateKey(STRANGER_KEY);
const EXTERNAL = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const csrf = { "x-qirsh-csrf": "1" };
const MIN = 60_000;
const settle = () => new Promise((r) => setTimeout(r, 20));

type T = Awaited<ReturnType<typeof setup>>;

async function walletSetup(env: Record<string, string> = {}, opts: { forwarder?: boolean } = { forwarder: true }) {
  const t = await setup({ MERCHANT_ADDRESS: MERCHANT_WITH_KEY, WALLET_WITHDRAW_FEE: "0.5", ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env }, opts);
  const projectId = t.projects.list()[0]!.id;
  return { ...t, projectId };
}

/** Signs the challenge like TronLink's signMessageV2 and opens a payer session. */
async function payerSession(t: T, key = PAYER_KEY) {
  const address = addressFromPrivateKey(key);
  const ch = await t.app.inject({ method: "POST", url: "/wallet/challenge", payload: { address } });
  expect(ch.statusCode).toBe(200);
  const { nonce, message } = ch.json() as { nonce: string; message: string };
  expect(message).toContain(address);
  const res = await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address, nonce, signature: signMessageV2(message, key) } });
  expect(res.statusCode).toBe(200);
  const token = (res.json() as { token: string }).token;
  const headers = { authorization: `Bearer ${token}` };
  return {
    headers,
    get: (url: string) => t.app.inject({ method: "GET", url, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url, headers, payload }),
  };
}

/** Overpays a fresh invoice from PAYER and settles it. Returns the paid invoice JSON. */
async function overpay(t: T & { projectId: string }, amount: string, paid: string, orderId?: string) {
  const { body: inv } = await t.createInvoice({ amount, order_id: orderId });
  t.chain.pay(inv, paid, { from: PAYER });
  await t.watcher.tick();
  const row = t.invoices.get(inv.id)!;
  expect(row.status).toBe("paid");
  return (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
}

const balanceOf = (t: T & { projectId: string }, address = PAYER) => t.wallet.balance(t.projects.get(t.projectId)!, address);

/** Signs a prepared withdrawal transaction the way TronLink's `tronWeb.trx.sign` does. */
function signTx(tx: UnsignedTx, key: Uint8Array): SignedTx {
  const hash = sha256(fromHex(tx.raw_data_hex));
  const sig = secp256k1.sign(hash, key, { lowS: true });
  return { ...tx, signature: [toHex(sig.toCompactRawBytes()) + sig.recovery.toString(16).padStart(2, "0")] };
}

async function dashboard(t: T) {
  const res = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: ADMIN });
  expect(res.statusCode).toBe(200);
  const headers = { cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, ...csrf };
  const d = {
    get: (url: string) => t.app.inject({ method: "GET", url: `/dashboard/api${url}`, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/dashboard/api${url}`, headers, payload }),
    reauth: () => t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers, payload: { password: ADMIN.password } }),
  };
  return d;
}

describe("overpayments are credited to the payer's wallet", () => {
  it("credits the surplus of an overpaid deposit-address invoice, once, to the sender's address at that store", async () => {
    const t = await walletSetup();
    const inv = await overpay(t, "10", "12.5", "ORD-1");
    expect(inv.amount_paid).toBe("12.5");
    expect(inv.amount_overpaid).toBe("2.5");
    expect(inv.wallet_applied).toBe("0");
    expect(balanceOf(t)).toBe(2_500_000);

    // A second scan of the same invoice does not credit it again.
    await t.watcher.tick();
    await t.watcher.tick();
    expect(balanceOf(t)).toBe(2_500_000);
    const entries = t.wallet.entries(t.projectId, PAYER);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "overpayment", amount: 2_500_000, balance_after: 2_500_000, invoice_id: inv.id });

    // The webhook carries the overpaid amount so the store knows it owes nothing on-chain.
    await t.webhooks.flush();
    await settle();
    const paidEvent = t.delivered.map((d) => JSON.parse(d.body)).find((e) => e.type === "invoice.paid");
    expect(paidEvent.data.invoice.amount_overpaid).toBe("2.5");
  });

  it("credits nothing for an exact payment or a simulated one", async () => {
    const t = await walletSetup({ ALLOW_SIMULATION: "true" });
    await overpay(t, "10", "10");
    expect(balanceOf(t)).toBe(0);
    const { body: inv } = await t.createInvoice({ amount: "3" });
    // Simulated payments have no real sender.
    const sim = await t.app.inject({ method: "POST", url: `/api/v1/invoices/${inv.id}/simulate-payment`, headers: t.auth });
    expect(sim.statusCode).toBe(200);
    expect(t.wallet.accounts(t.projects.get(t.projectId)!)).toHaveLength(0);
  });

  it("does not credit a deposit address that several senders paid: the surplus is nobody's in particular", async () => {
    const t = await walletSetup();
    const { body: inv } = await t.createInvoice({ amount: "10" });
    t.chain.pay(inv, "5", { from: CUSTOMER });
    t.chain.pay(inv, "10", { from: PAYER, at: t.clock.now + 1000 });
    await t.watcher.tick();
    const row = t.invoices.get(inv.id)!;
    expect(row.status).toBe("paid");
    expect(row.amount_paid).toBe(15_000_000);
    expect(balanceOf(t)).toBe(0);
    expect(balanceOf(t, CUSTOMER)).toBe(0);
  });

  it("keeps a balance on the network and token it was earned on", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const project = t.projects.get(t.projectId)!;
    expect(t.wallet.accounts(project)).toHaveLength(1);
    // The store moves to mainnet: test USDT credit must not pay for or withdraw real USDT.
    expect(t.wallet.balance({ id: project.id, network: "mainnet" }, PAYER)).toBe(0);
    expect(t.wallet.accounts({ id: project.id, network: "mainnet" })).toEqual([]);
    const s = await payerSession(t);
    const me = (await s.get("/wallet/me")).json();
    expect(me.accounts[0].network).toBe("tron-nile"); // still visible to the payer, labelled with its network
  });

  it("credits a unique-amount invoice settled by hand with a larger transfer", async () => {
    const t = await walletSetup({}, { forwarder: false });
    const { body: inv } = await t.createInvoice({ amount: "20" });
    const tx = t.chain.send({ value: t.units("25"), at: t.clock.now + 1000, from: PAYER, to: MERCHANT_WITH_KEY });
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("pending");
    const transfers = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json().data;
    expect(transfers).toHaveLength(1);
    const assign = await t.app.inject({
      method: "POST",
      url: `/api/v1/transfers/${encodeURIComponent(transfers[0].id)}/assign`,
      headers: t.auth,
      payload: { invoice_id: inv.id, force: true },
    });
    expect(assign.statusCode).toBe(200);
    expect(t.invoices.get(inv.id)!.tx_id).toBe(tx.txId);
    // 25 paid against a due of 20.00xxxx: the surplus is what exceeds the unique amount.
    const due = t.invoices.get(inv.id)!.amount_due;
    expect(balanceOf(t)).toBe(25_000_000 - due);
  });
});

describe("proving control of an address", () => {
  it("opens a session only for a signature over the server's challenge by that address", async () => {
    const t = await walletSetup();
    const ch = (await t.app.inject({ method: "POST", url: "/wallet/challenge", payload: { address: PAYER } })).json();
    // Another key signing the same challenge.
    const wrongKey = await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: signMessageV2(ch.message, STRANGER_KEY) } });
    expect(wrongKey.statusCode).toBe(401);
    // The right key over a different text.
    const wrongText = await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: signMessageV2("something else", PAYER_KEY) } });
    expect(wrongText.statusCode).toBe(401);
    // A made-up nonce.
    const noNonce = await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: "nope", signature: signMessageV2(ch.message, PAYER_KEY) } });
    expect(noNonce.statusCode).toBe(401);
    // The real thing, once: the nonce is spent.
    const sig = signMessageV2(ch.message, PAYER_KEY);
    expect((await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: sig } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: sig } })).statusCode).toBe(401);
    // Bad input.
    expect((await t.app.inject({ method: "POST", url: "/wallet/challenge", payload: { address: "not-an-address" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "GET", url: "/wallet/me" })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/wallet/me", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
  });

  it("expires challenges and sessions", async () => {
    const t = await walletSetup();
    const ch = (await t.app.inject({ method: "POST", url: "/wallet/challenge", payload: { address: PAYER } })).json();
    t.clock.now += 11 * MIN;
    const late = await t.app.inject({ method: "POST", url: "/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: signMessageV2(ch.message, PAYER_KEY) } });
    expect(late.statusCode).toBe(401);
    const s = await payerSession(t);
    expect((await s.get("/wallet/me")).statusCode).toBe(200);
    t.clock.now += 31 * MIN;
    expect((await s.get("/wallet/me")).statusCode).toBe(401);
  });

  it("shows the payer their balances, history and the withdrawal fee per store", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "11");
    const s = await payerSession(t);
    const me = (await s.get("/wallet/me")).json();
    expect(me.address).toBe(PAYER);
    expect(me.accounts).toHaveLength(1);
    expect(me.accounts[0]).toMatchObject({ project_id: t.projectId, store: t.projects.get(t.projectId)!.name, network: "tron-nile", currency: "USDT", balance: "1", withdraw_fee: "0.5" });
    expect(me.entries).toHaveLength(1);
    expect(me.entries[0]).toMatchObject({ kind: "overpayment", amount: "1", balance_after: "1" });
    expect(me.withdrawals).toEqual([]);
    // A stranger sees an empty wallet, not the payer's.
    const other = await payerSession(t, STRANGER_KEY);
    expect((await other.get("/wallet/me")).json().accounts).toEqual([]);
  });
});

describe("paying from the wallet at checkout", () => {
  it("covers part of the next invoice: the on-chain amount due shrinks and the rest settles the invoice", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const { body: inv } = await t.createInvoice({ amount: "5", order_id: "ORD-2" });
    const s = await payerSession(t);

    const offer = (await s.get(`/pay/${inv.id}/wallet`)).json();
    expect(offer).toMatchObject({ balance: "2.5", applicable: "2.5", remaining: "2.5" });

    const applied = await s.post(`/pay/${inv.id}/wallet/apply`);
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({ status: "pending", amount_due: "2.5", wallet_applied: "2.5", amount_remaining: "2.5" });
    expect(balanceOf(t)).toBe(0);
    expect(t.wallet.entries(t.projectId, PAYER).map((e) => e.kind)).toEqual(["overpayment", "payment"]);

    // It cannot be applied twice, and an empty wallet has nothing to offer.
    expect((await s.post(`/pay/${inv.id}/wallet/apply`)).statusCode).toBe(409);
    expect((await s.get(`/pay/${inv.id}/wallet`)).json().applicable).toBe("0");

    // The customer sends the remaining 2.5 on-chain.
    t.chain.pay(inv, "2.5", { from: PAYER });
    await t.watcher.tick();
    const paid = (await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth })).json();
    expect(paid).toMatchObject({ status: "paid", amount: "5", amount_due: "2.5", amount_paid: "5", wallet_applied: "2.5", amount_overpaid: "0", amount_received: "2.5" });
    expect(balanceOf(t)).toBe(0); // nothing was overpaid this time
    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub).toMatchObject({ status: "paid", amount: "5", amount_paid: "5", wallet_applied: "2.5" });
  });

  it("settles an invoice at once when the balance covers it, with no transaction", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const { body: inv } = await t.createInvoice({ amount: "2", order_id: "ORD-3" });
    const s = await payerSession(t);
    expect((await s.get(`/pay/${inv.id}/wallet`)).json()).toMatchObject({ balance: "2.5", applicable: "2", remaining: "0" });
    const res = await s.post(`/pay/${inv.id}/wallet/apply`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "paid", amount_due: "0", wallet_applied: "2", tx_id: null });
    const row = t.invoices.get(inv.id)!;
    expect(row).toMatchObject({ status: "paid", amount_paid: 2_000_000, wallet_applied: 2_000_000, from_address: PAYER, tx_id: null });
    expect(balanceOf(t)).toBe(500_000);

    await t.webhooks.flush();
    await settle();
    const paidEvents = t.delivered.map((d) => JSON.parse(d.body)).filter((e) => e.type === "invoice.paid");
    expect(paidEvents).toHaveLength(2);
    expect(paidEvents[1].data.invoice).toMatchObject({ id: inv.id, order_id: "ORD-3", amount_paid: "2", wallet_applied: "2", tx_id: null });
    // The checkout page renders the paid view.
    const page = await t.app.inject({ method: "GET", url: `/pay/${inv.id}` });
    expect(page.body).toContain('data-status="paid"');
  });

  it("re-allocates a unique amount for the on-chain remainder in unique-amount mode", async () => {
    const t = await walletSetup({}, { forwarder: false });
    const { body: first } = await t.createInvoice({ amount: "20" });
    t.chain.send({ value: t.units("25"), at: t.clock.now + 1000, from: PAYER, to: MERCHANT_WITH_KEY });
    t.clock.now += 5000;
    await t.watcher.tick();
    const transfers = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json().data;
    await t.app.inject({ method: "POST", url: `/api/v1/transfers/${encodeURIComponent(transfers[0].id)}/assign`, headers: t.auth, payload: { invoice_id: first.id, force: true } });
    const credit = balanceOf(t);
    expect(credit).toBeGreaterThan(4_990_000);

    const { body: inv } = await t.createInvoice({ amount: "7" });
    const s = await payerSession(t);
    const res = await s.post(`/pay/${inv.id}/wallet/apply`);
    expect(res.statusCode).toBe(200);
    const row = t.invoices.get(inv.id)!;
    expect(row.wallet_applied).toBe(credit);
    const remainingBase = 7_000_000 - credit;
    expect(row.amount_due).toBeGreaterThan(remainingBase);
    expect(row.amount_due).toBeLessThanOrEqual(remainingBase + t.config.uniqueAmountSlots);
    // Paying the new unique amount settles it, and the total paid is the order amount plus the dust offset.
    t.chain.send({ value: String(row.amount_due), at: t.clock.now + 1000, from: PAYER, to: MERCHANT_WITH_KEY });
    t.clock.now += 5000;
    await t.watcher.tick();
    const paid = t.invoices.get(inv.id)!;
    expect(paid.status).toBe("paid");
    expect(paid.amount_paid).toBe(row.amount_due + credit);
    expect(balanceOf(t)).toBe(0);
  });

  it("returns the credit when the invoice expires unpaid, once it can no longer settle", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const { body: inv } = await t.createInvoice({ amount: "5", ttl_minutes: 5 });
    const s = await payerSession(t);
    expect((await s.post(`/pay/${inv.id}/wallet/apply`)).statusCode).toBe(200);
    expect(balanceOf(t)).toBe(0);
    t.clock.now += 6 * MIN;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("expired");
    // Within the late-settlement window a transfer sent in time can still settle it, so the credit stays.
    await t.wallet.poll();
    expect(balanceOf(t)).toBe(0);
    t.clock.now += 61 * MIN;
    await t.wallet.poll();
    expect(balanceOf(t)).toBe(2_500_000);
    expect(t.invoices.get(inv.id)!.wallet_applied).toBe(0);
    const last = t.wallet.entries(t.projectId, PAYER).at(-1)!;
    expect(last).toMatchObject({ kind: "reversal", amount: 2_500_000, invoice_id: inv.id, note: "expired" });
    // Running again changes nothing.
    await t.wallet.poll();
    expect(balanceOf(t)).toBe(2_500_000);
    expect(t.wallet.entries(t.projectId, PAYER)).toHaveLength(3);
  });

  it("refuses to apply to invoices that are not open, already partly paid, or of another store", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const s = await payerSession(t);
    // Partly paid on-chain already.
    const { body: partial } = await t.createInvoice({ amount: "5" });
    t.chain.pay(partial, "1", { from: PAYER });
    await t.watcher.tick();
    expect((await s.post(`/pay/${partial.id}/wallet/apply`)).statusCode).toBe(409);
    // Expired.
    const { body: old } = await t.createInvoice({ amount: "5", ttl_minutes: 5 });
    t.clock.now += 6 * MIN;
    await t.watcher.tick();
    expect((await s.post(`/pay/${old.id}/wallet/apply`)).statusCode).toBe(409);
    // Unknown invoice.
    expect((await s.post(`/pay/inv_nope/wallet/apply`)).statusCode).toBe(404);
    // No session.
    const { body: fresh } = await t.createInvoice({ amount: "5" });
    expect((await t.app.inject({ method: "POST", url: `/pay/${fresh.id}/wallet/apply` })).statusCode).toBe(401);
    // A stranger with no balance.
    const other = await payerSession(t, STRANGER_KEY);
    expect((await other.post(`/pay/${fresh.id}/wallet/apply`)).statusCode).toBe(409);
    expect(balanceOf(t)).toBe(2_500_000);
  });
});

describe("withdrawing the balance", () => {
  it("quotes the fee, debits amount and fee from the balance, and lists the request for the store", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "13");
    const s = await payerSession(t);
    const quote = (await s.get(`/wallet/withdrawals/quote?project_id=${t.projectId}&amount=2`)).json();
    expect(quote).toEqual({ amount: "2", fee: "0.5", net: "1.5", currency: "USDT", balance: "3" });

    expect((await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "0.5" })).statusCode).toBe(400); // nothing left after the fee
    expect((await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "3.5" })).statusCode).toBe(400); // more than the balance
    expect((await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: MERCHANT_WITH_KEY, amount: "2" })).statusCode).toBe(400); // the store's own wallet
    expect((await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: "TXYZ", amount: "2" })).statusCode).toBe(400);

    const res = await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "2" });
    expect(res.statusCode).toBe(201);
    const w = res.json();
    expect(w).toMatchObject({ status: "requested", amount: "2", fee: "0.5", net: "1.5", to_address: EXTERNAL, tx_id: null });
    expect(balanceOf(t)).toBe(1_000_000);
    const kinds = t.wallet.entries(t.projectId, PAYER).map((e) => [e.kind, e.amount]);
    expect(kinds).toEqual([
      ["overpayment", 3_000_000],
      ["withdrawal", -1_500_000],
      ["withdrawal_fee", -500_000],
    ]);
    const me = (await s.get("/wallet/me")).json();
    expect(me.withdrawals[0]).toMatchObject({ id: w.id, status: "requested" });
  });

  it("is sent by the store: a TRC-20 transfer signed by the project wallet, verified and broadcast by the gateway", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "13");
    const s = await payerSession(t);
    const w = (await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "2" })).json();
    const d = await dashboard(t);

    const list = (await d.get(`/projects/${t.projectId}/wallet`)).json();
    expect(list.accounts[0]).toMatchObject({ address: PAYER, balance: "1" });
    expect(list.withdrawals[0]).toMatchObject({ id: w.id, status: "requested", net: "1.5" });

    // Sending money needs a fresh password.
    const denied = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`);
    expect(denied.statusCode).toBe(403);
    expect((await d.reauth()).statusCode).toBe(200);

    const prepared = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`);
    expect(prepared.statusCode).toBe(200);
    const { tx } = prepared.json() as { tx: UnsignedTx };
    expect(tx.visible).toBe(true);
    expect(t.withdrawals.built).toHaveLength(1);

    // A signature by someone other than the project wallet is refused, and so is a tampered transaction.
    const bySomeoneElse = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, STRANGER_KEY) });
    expect(bySomeoneElse.statusCode).toBe(400);
    const tampered = signTx({ ...tx, raw_data_hex: tx.raw_data_hex.replace(/.$/, (c) => (c === "0" ? "1" : "0")) }, MERCHANT_KEY);
    expect((await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: tampered })).statusCode).toBe(400);
    expect(t.withdrawals.broadcasts).toHaveLength(0);

    const sent = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ status: "broadcast", tx_id: tx.txID });
    expect(t.withdrawals.broadcasts).toHaveLength(1);

    // Once the chain confirms it, the withdrawal is done. The payer paid the fee: 2 left the balance, 1.5 arrived.
    await t.wallet.poll();
    const done = (await s.get("/wallet/me")).json();
    expect(done.withdrawals[0]).toMatchObject({ status: "sent", tx_id: tx.txID, amount: "2", fee: "0.5", net: "1.5" });
    expect(done.withdrawals[0].tx_url).toContain(tx.txID);
    expect(balanceOf(t)).toBe(1_000_000);
    const audit = t.db.prepare("SELECT action, target, new_value FROM audit_log WHERE action LIKE 'wallet.%'").all() as { action: string; target: string; new_value: string }[];
    expect(audit).toEqual([{ action: "wallet.withdrawal_sent", target: w.id, new_value: `1.5 USDT to ${EXTERNAL}` }]);
    // Nothing more to do with it.
    expect((await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`)).statusCode).toBe(409);
  });

  it("returns the balance when the transfer fails on-chain, when the store rejects it, or when the payer cancels", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "16");
    const s = await payerSession(t);
    const d = await dashboard(t);
    await d.reauth();
    const request = async () => (await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "2" })).json();

    // Failed on-chain.
    const a = await request();
    const { tx } = (await d.post(`/projects/${t.projectId}/wallet/withdrawals/${a.id}/prepare`)).json();
    await d.post(`/projects/${t.projectId}/wallet/withdrawals/${a.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) });
    t.withdrawals.fates.set(tx.txID, { state: "failed", reason: "OUT_OF_ENERGY" });
    await t.wallet.poll();
    expect(t.wallet.getWithdrawal(a.id)).toMatchObject({ status: "failed", error: "OUT_OF_ENERGY" });
    expect(balanceOf(t)).toBe(6_000_000);

    // Rejected by the store.
    const b = await request();
    expect(balanceOf(t)).toBe(4_000_000);
    const rejected = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${b.id}/reject`, { reason: "Address looks like an exchange" });
    expect(rejected.statusCode).toBe(200);
    expect(balanceOf(t)).toBe(6_000_000);
    expect((await s.get("/wallet/me")).json().withdrawals.find((x: { id: string }) => x.id === b.id)).toMatchObject({ status: "rejected", error: "Address looks like an exchange" });

    // Cancelled by the payer, but only while it is still a request.
    const c = await request();
    expect((await s.post(`/wallet/withdrawals/${c.id}/cancel`)).statusCode).toBe(200);
    expect(balanceOf(t)).toBe(6_000_000);
    const e = await request();
    const prep = (await d.post(`/projects/${t.projectId}/wallet/withdrawals/${e.id}/prepare`)).json();
    await d.post(`/projects/${t.projectId}/wallet/withdrawals/${e.id}/submit`, { tx: signTx(prep.tx, MERCHANT_KEY) });
    expect((await s.post(`/wallet/withdrawals/${e.id}/cancel`)).statusCode).toBe(409);
    // Another payer cannot cancel it either.
    const other = await payerSession(t, STRANGER_KEY);
    expect((await other.post(`/wallet/withdrawals/${e.id}/cancel`)).statusCode).toBe(404);

    // A broadcast whose fate stays unknown for too long is treated as failed and refunded.
    t.withdrawals.fates.set(prep.tx.txID, { state: "unknown" });
    await t.wallet.poll();
    expect(t.wallet.getWithdrawal(e.id)!.status).toBe("broadcast");
    t.clock.now += 31 * MIN;
    await t.wallet.poll();
    expect(t.wallet.getWithdrawal(e.id)!.status).toBe("failed");
    expect(balanceOf(t)).toBe(6_000_000);
    const entries = t.wallet.entries(t.projectId, PAYER);
    expect(entries.at(-1)!.balance_after).toBe(6_000_000);
    expect(entries.map((x) => x.kind)).toContain("reversal");
  });

  it("claims the withdrawal before the node call, so a cancel or a second send during the broadcast loses", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "13");
    const s = await payerSession(t);
    const d = await dashboard(t);
    await d.reauth();
    const w = (await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "2" })).json();
    const { tx } = (await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`)).json();
    let release!: () => void;
    t.withdrawals.broadcastGate = new Promise<void>((r) => (release = r));
    const inFlight = d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) });
    await new Promise((r) => setTimeout(r, 10));
    expect(t.wallet.getWithdrawal(w.id)!.status).toBe("broadcast");
    expect((await s.post(`/wallet/withdrawals/${w.id}/cancel`)).statusCode).toBe(409);
    expect((await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/reject`)).statusCode).toBe(409);
    expect((await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) })).statusCode).toBe(409);
    release();
    expect((await inFlight).statusCode).toBe(200);
    expect(t.withdrawals.broadcasts).toHaveLength(1);
    await t.wallet.poll();
    expect(t.wallet.getWithdrawal(w.id)!.status).toBe("sent");
    expect(balanceOf(t)).toBe(1_000_000);
  });

  it("returns a refused transaction to requested, and keeps an unanswered one as broadcast", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "13");
    const s = await payerSession(t);
    const d = await dashboard(t);
    await d.reauth();
    const w = (await s.post("/wallet/withdrawals", { project_id: t.projectId, to_address: EXTERNAL, amount: "2" })).json();
    const { tx } = (await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`)).json();
    // The node refused it: nothing is in flight.
    t.withdrawals.broadcastError = new TronRpcError("broadcast CONTRACT_VALIDATE_ERROR: balance is not sufficient", "CONTRACT_VALIDATE_ERROR", false);
    const refused = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) });
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error.code).toBe("broadcast_failed");
    expect(t.wallet.getWithdrawal(w.id)).toMatchObject({ status: "requested", tx_id: null });
    // The node did not answer: the transaction may be in the pool, so it is followed rather than re-sent.
    t.withdrawals.broadcastError = new TronRpcError("TronGrid request failed: timeout", "network", true);
    const unknown = await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) });
    expect(unknown.statusCode).toBe(502);
    expect(unknown.json().error.code).toBe("broadcast_unknown");
    expect(t.wallet.getWithdrawal(w.id)).toMatchObject({ status: "broadcast", tx_id: tx.txID });
    expect((await d.post(`/projects/${t.projectId}/wallet/withdrawals/${w.id}/prepare`)).statusCode).toBe(409);
    expect(balanceOf(t)).toBe(1_000_000);
    // Never seen on chain: the balance comes back after the timeout.
    t.clock.now += 31 * MIN;
    await t.wallet.poll();
    expect(t.wallet.getWithdrawal(w.id)!.status).toBe("failed");
    expect(balanceOf(t)).toBe(3_000_000);
  });

  it("can be turned off", async () => {
    const t = await walletSetup({ PAYER_WALLET: "false" });
    await overpay(t, "10", "13");
    expect(t.wallet.accounts(t.projects.get(t.projectId)!)).toHaveLength(0);
    expect((await t.app.inject({ method: "GET", url: "/wallet" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: "/wallet/challenge", payload: { address: PAYER } })).statusCode).toBe(404);
    const page = await t.app.inject({ method: "GET", url: `/pay/${(await t.createInvoice({ amount: "1" })).body.id}` });
    expect(page.body).not.toContain('id="wallet-pay"');
  });
});

describe("the payer wallet page", () => {
  it("is served with the strict CSP and its script, and the checkout offers to pay from the wallet", async () => {
    const t = await walletSetup();
    const page = await t.app.inject({ method: "GET", url: "/wallet" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(page.body).toContain('<script src="/assets/wallet-app.js" defer></script>');
    expect(page.body).not.toMatch(/<script>/);
    expect((await t.app.inject({ method: "GET", url: "/assets/wallet-app.js" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/assets/wallet-app.css" })).statusCode).toBe(200);
    const { body: inv } = await t.createInvoice({ amount: "1" });
    const checkout = await t.app.inject({ method: "GET", url: `/pay/${inv.id}` });
    expect(checkout.body).toContain('id="wallet-pay"');
    expect(checkout.body).toContain('href="/wallet"');
  });
});
