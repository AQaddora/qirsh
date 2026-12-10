// The Qirsh iOS apps API (/app/v1), the wallet fields on /pay/:id/status, the AASA file and push.
import { createServer, type Http2ServerRequest } from "node:http2";
import { generateKeyPairSync, sign, verify, createPublicKey, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { startOfLocalDay } from "../src/app-reads.js";
import { formatAmount } from "../src/money.js";
import { refreshMessage } from "../src/app-auth.js";
import { ApnsSender, apnsJwt, pushPayload, type PushMessage, type PushResult, type PushSender } from "../src/push.js";
import { MERCHANT, setup } from "./helpers.js";

const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const MEMBER = { email: "member@example.com", password: "member-password-123" };
const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const MIN = 60_000;
const settle = () => new Promise((r) => setTimeout(r, 20));

/** A device key pair made for this test run, like the Secure Enclave key on a phone. */
function deviceKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    sign: (message: string) => sign("sha256", Buffer.from(message), { key: privateKey, dsaEncoding: "der" }).toString("base64"),
  };
}

class MockSender implements PushSender {
  sent: PushMessage[] = [];
  reply: PushResult = { ok: true };
  async send(msg: PushMessage) {
    this.sent.push(msg);
    return this.reply;
  }
}

async function appSetup(env: Record<string, string> = {}, opts: { forwarder?: boolean; push?: boolean } = {}) {
  const sender = new MockSender();
  const built = await setup({ ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env }, { forwarder: opts.forwarder, pushSender: opts.push ? sender : undefined });
  const shopA = built.projects.list()[0]!;
  const shopB = built.projects.create({ name: "Shop B", network: "nile", merchantAddress: OTHER_WALLET });
  await built.users.create({ email: MEMBER.email, password: MEMBER.password, role: "member", projectIds: [shopA.id] });

  const inject = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, opts: { token?: string; payload?: object } = {}) =>
    built.app.inject({ method, url: `/app/v1${url}`, headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {}, payload: opts.payload });

  async function login(who = MEMBER, app: "business" | "wallet" = "business") {
    const key = deviceKey();
    const res = await inject("POST", "/login", { payload: { email: who.email, password: who.password, device: { name: "iPhone", platform: "ios", app, public_key: key.publicKey } } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { access_token: string; refresh_token: string; device_id: string; access_expires_at: string; user: { email: string } };
    return { ...body, key };
  }

  async function refresh(s: { device_id: string; refresh_token: string; key: ReturnType<typeof deviceKey> }, overrides: Record<string, string> = {}) {
    const n = await inject("GET", `/token/nonce?device_id=${s.device_id}`);
    if (n.statusCode !== 200) return n;
    const nonce = (n.json() as { nonce: string }).nonce;
    return inject("POST", "/token", { payload: { device_id: s.device_id, refresh_token: s.refresh_token, nonce, signature: s.key.sign(refreshMessage(s.device_id, nonce)), ...overrides } });
  }

  const auditRows = () => built.db.prepare("SELECT action, actor_email, target FROM audit_log ORDER BY created_at, rowid").all() as { action: string; actor_email: string; target: string }[];
  return { ...built, sender, shopA, shopB, inject, login, refresh, auditRows };
}

describe("app auth", () => {
  it("signs in with a device key, returns the user and short-lived tokens, and writes audit rows", async () => {
    const t = await appSetup();
    const s = await t.login();
    expect(s.access_token).toMatch(/^qa_/);
    expect(s.refresh_token).toMatch(/^qr_/);
    expect(s.access_expires_at).toBe(new Date(t.clock.now + 15 * MIN).toISOString());
    expect(s.user).toMatchObject({ email: MEMBER.email, role: "member" });
    // Tokens are stored hashed only.
    const dump = JSON.stringify([t.db.prepare("SELECT * FROM app_devices").all(), t.db.prepare("SELECT * FROM app_access_tokens").all()]);
    expect(dump).not.toContain(s.access_token);
    expect(dump).not.toContain(s.refresh_token);
    expect(t.auditRows().map((r) => r.action)).toEqual(["app.login", "app.device_linked"]);

    const me = await t.inject("GET", "/me", { token: s.access_token });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: { id: expect.any(String), email: MEMBER.email, name: null, role: "member" },
      projects: [{ id: t.shopA.id, name: t.shopA.name, role: "member", network: "nile", status: "active" }],
    });
  });

  it("refuses a wrong password, an unknown email, a non-P-256 key and extra fields", async () => {
    const t = await appSetup();
    const key = deviceKey();
    const device = { name: "iPhone", platform: "ios", app: "business", public_key: key.publicKey };
    const wrong = await t.inject("POST", "/login", { payload: { email: MEMBER.email, password: "not-the-password", device } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe("invalid_credentials");
    expect((await t.inject("POST", "/login", { payload: { email: "nobody@example.com", password: "x", device } })).statusCode).toBe(401);
    const ed = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
    expect((await t.inject("POST", "/login", { payload: { email: MEMBER.email, password: MEMBER.password, device: { ...device, public_key: ed } } })).statusCode).toBe(400);
    expect((await t.inject("POST", "/login", { payload: { email: MEMBER.email, password: MEMBER.password, device: { ...device, platform: "android" } } })).statusCode).toBe(400);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM app_devices").get()).toEqual({ n: 0 });
  });

  it("expires access tokens after 15 minutes", async () => {
    const t = await appSetup();
    const s = await t.login();
    t.clock.now += 15 * MIN - 1000;
    expect((await t.inject("GET", "/me", { token: s.access_token })).statusCode).toBe(200);
    t.clock.now += 2000;
    const res = await t.inject("GET", "/me", { token: s.access_token });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthorized");
    expect((await t.inject("GET", "/me")).statusCode).toBe(401);
    expect((await t.inject("GET", "/me", { token: "qa_made_up" })).statusCode).toBe(401);
  });

  it("rotates the refresh token on every refresh and voids the old one", async () => {
    const t = await appSetup();
    const s = await t.login();
    t.clock.now += 20 * MIN;
    const r1 = await t.refresh(s);
    expect(r1.statusCode).toBe(200);
    const next = r1.json() as { access_token: string; refresh_token: string; device_id: string; user: { email: string } };
    expect(next.device_id).toBe(s.device_id);
    expect(next.refresh_token).not.toBe(s.refresh_token);
    expect(next.user.email).toBe(MEMBER.email);
    expect((await t.inject("GET", "/me", { token: next.access_token })).statusCode).toBe(200);
    // The old refresh token is void, even with a valid nonce and signature.
    expect((await t.refresh(s)).statusCode).toBe(401);
    expect((await t.refresh({ ...s, refresh_token: next.refresh_token })).statusCode).toBe(200);
  });

  it("needs a single-use nonce signed by the device key", async () => {
    const t = await appSetup();
    const s = await t.login();
    const nonce = (await t.inject("GET", `/token/nonce?device_id=${s.device_id}`)).json().nonce as string;
    const body = { device_id: s.device_id, refresh_token: s.refresh_token, nonce, signature: s.key.sign(refreshMessage(s.device_id, nonce)) };
    // Another key's signature fails, and spends the nonce.
    const thief = deviceKey();
    expect((await t.inject("POST", "/token", { payload: { ...body, signature: thief.sign(refreshMessage(s.device_id, nonce)) } })).statusCode).toBe(401);
    expect((await t.inject("POST", "/token", { payload: body })).statusCode).toBe(401);

    // A good refresh cannot be replayed.
    const n2 = (await t.inject("GET", `/token/nonce?device_id=${s.device_id}`)).json().nonce as string;
    const good = { device_id: s.device_id, refresh_token: s.refresh_token, nonce: n2, signature: s.key.sign(refreshMessage(s.device_id, n2)) };
    const ok = await t.inject("POST", "/token", { payload: good });
    expect(ok.statusCode).toBe(200);
    expect((await t.inject("POST", "/token", { payload: { ...good, refresh_token: ok.json().refresh_token } })).statusCode).toBe(401);

    // Nonces last 2 minutes.
    const n3 = (await t.inject("GET", `/token/nonce?device_id=${s.device_id}`)).json().nonce as string;
    t.clock.now += 2 * MIN + 1;
    const late = { device_id: s.device_id, refresh_token: ok.json().refresh_token, nonce: n3, signature: s.key.sign(refreshMessage(s.device_id, n3)) };
    expect((await t.inject("POST", "/token", { payload: late })).statusCode).toBe(401);
    // A nonce for another device does not work for this one.
    const other = await t.login();
    const n4 = (await t.inject("GET", `/token/nonce?device_id=${other.device_id}`)).json().nonce as string;
    expect((await t.inject("POST", "/token", { payload: { ...late, nonce: n4, signature: s.key.sign(refreshMessage(s.device_id, n4)) } })).statusCode).toBe(401);
  });

  it("refuses refresh tokens older than 30 days", async () => {
    const t = await appSetup();
    const s = await t.login();
    t.clock.now += 30 * 24 * 60 * MIN + 1;
    expect((await t.refresh(s)).statusCode).toBe(401);
  });

  it("unlinks a device: its tokens stop working, and an audit row is written", async () => {
    const t = await appSetup();
    const s = await t.login();
    const other = await t.login();
    expect((await t.inject("DELETE", "/devices/me", { token: s.access_token })).statusCode).toBe(204);
    expect((await t.inject("GET", "/me", { token: s.access_token })).statusCode).toBe(401);
    expect((await t.refresh(s)).statusCode).toBe(401);
    expect((await t.inject("GET", `/token/nonce?device_id=${s.device_id}`)).statusCode).toBe(401);
    // Other devices of the same user are untouched.
    expect((await t.inject("GET", "/me", { token: other.access_token })).statusCode).toBe(200);
    expect(t.auditRows().filter((r) => r.action === "app.device_unlinked")).toEqual([{ action: "app.device_unlinked", actor_email: MEMBER.email, target: s.device_id }]);
  });

  it("locks out a disabled user at once, and a password reset unlinks their devices", async () => {
    const t = await appSetup();
    const s = await t.login();
    const member = t.users.getByEmail(MEMBER.email)!;
    t.users.update(member.id, { disabled: true });
    expect((await t.inject("GET", "/me", { token: s.access_token })).statusCode).toBe(401);
    expect((await t.refresh(s)).statusCode).toBe(401);
    t.users.update(member.id, { disabled: false });
    // Disabling revoked the device: re-enabling the user does not bring it back.
    expect((await t.inject("GET", "/me", { token: s.access_token })).statusCode).toBe(401);

    const s2 = await t.login();
    await t.users.setPassword(member.id, "a-brand-new-password");
    expect((await t.inject("GET", "/me", { token: s2.access_token })).statusCode).toBe(401);
  });

  it("re-authenticates a device for 5 minutes", async () => {
    const t = await appSetup();
    const s = await t.login();
    const wrong = await t.inject("POST", "/me/reauth", { token: s.access_token, payload: { password: "wrong-password" } });
    expect(wrong.statusCode).toBe(401);
    expect(t.appAuth.isReauthFresh(s.device_id)).toBe(false);
    const ok = await t.inject("POST", "/me/reauth", { token: s.access_token, payload: { password: MEMBER.password } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, until: new Date(t.clock.now + 5 * MIN).toISOString() });
    expect(t.appAuth.isReauthFresh(s.device_id)).toBe(true);
    t.clock.now += 5 * MIN + 1;
    expect(t.appAuth.isReauthFresh(s.device_id)).toBe(false);
    expect(t.auditRows().some((r) => r.action === "app.reauth_failed")).toBe(true);
  });

  it("rate limits /login to 10 a minute per IP", async () => {
    const t = await appSetup();
    const device = { name: "iPhone", platform: "ios", app: "business", public_key: deviceKey().publicKey };
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await t.inject("POST", "/login", { payload: { email: MEMBER.email, password: "wrong-password", device } })).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

describe("app merchant reads", () => {
  it("keeps members to their own projects; admins see every project", async () => {
    const t = await appSetup();
    const s = await t.login();
    const invB = t.invoices.create(t.shopB, { amount: "5" }).invoice;
    for (const path of ["/summary", "/invoices", `/invoices/${invB.id}`, "/transactions"]) {
      const res = await t.inject("GET", `/projects/${t.shopB.id}${path}`, { token: s.access_token });
      expect(res.statusCode, path).toBe(404);
    }
    expect((await t.inject("POST", `/projects/${t.shopB.id}/invoices`, { token: s.access_token, payload: { amount: "1" } })).statusCode).toBe(404);
    // An invoice of B is not found through A either.
    expect((await t.inject("GET", `/projects/${t.shopA.id}/invoices/${invB.id}`, { token: s.access_token })).statusCode).toBe(404);

    const admin = await t.login(ADMIN);
    expect((await t.inject("GET", `/projects/${t.shopB.id}/invoices/${invB.id}`, { token: admin.access_token })).statusCode).toBe(200);
    const me = (await t.inject("GET", "/me", { token: admin.access_token })).json() as { projects: { id: string; role: string }[] };
    expect(me.projects.map((p) => p.id).sort()).toEqual([t.shopA.id, t.shopB.id].sort());
    expect(me.projects.every((p) => p.role === "admin")).toBe(true);
  });

  it("creates a point-of-sale invoice through InvoiceService.create, idempotent on order_id", async () => {
    const t = await appSetup();
    const s = await t.login();
    const res = await t.inject("POST", `/projects/${t.shopA.id}/invoices`, { token: s.access_token, payload: { amount: "12.5", order_id: "POS-1", description: "Coffee" } });
    expect(res.statusCode).toBe(201);
    const inv = res.json();
    expect(inv).toMatchObject({ object: "invoice", amount: "12.5", order_id: "POS-1", description: "Coffee", display_status: "pending", project_id: t.shopA.id });
    expect(inv.checkout_url).toBe(`https://pay.example.com/pay/${inv.id}`);
    // The same unique-amount allocation as the API.
    expect(inv.amount_due).not.toBe("12.5");
    const again = await t.inject("POST", `/projects/${t.shopA.id}/invoices`, { token: s.access_token, payload: { amount: "12.5", order_id: "POS-1" } });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(inv.id);
    expect((await t.inject("POST", `/projects/${t.shopA.id}/invoices`, { token: s.access_token, payload: { amount: "1", success_url: "https://x.example" } })).statusCode).toBe(400);
    expect((await t.inject("POST", `/projects/${t.shopA.id}/invoices`, { token: s.access_token, payload: { amount: "-1" } })).statusCode).toBe(400);
  });

  it("shows display_status pending, confirming, paid and expired in unique-amount mode", async () => {
    const t = await appSetup();
    let s = await t.login();
    const get = async (id: string) => (await t.inject("GET", `/projects/${t.shopA.id}/invoices/${id}`, { token: s.access_token })).json();

    const pending = t.invoices.create(t.shopA, { amount: "10" }).invoice;
    expect((await get(pending.id)).display_status).toBe("pending");

    const confirming = t.invoices.create(t.shopA, { amount: "11" }).invoice;
    t.chain.send({ value: String(confirming.amount_due), at: t.clock.now, txId: "tx-confirming", confirmed: false });
    const paid = t.invoices.create(t.shopA, { amount: "12" }).invoice;
    t.chain.send({ value: String(paid.amount_due), at: t.clock.now, txId: "tx-paid" });
    await t.watcher.tick();
    expect((await get(confirming.id)).display_status).toBe("confirming");
    const paidJson = await get(paid.id);
    expect(paidJson.display_status).toBe("paid");
    expect(paidJson.events.map((e: { type: string }) => e.type)).toEqual(["created", "payment", "paid"]);
    expect(paidJson.events[1]).toMatchObject({ tx_id: "tx-paid", amount: paidJson.amount_due, confirmed: true });

    t.clock.now += 31 * MIN;
    t.invoices.expireOverdue();
    s = await t.login(); // the first access token ran out with the clock
    const expired = await get(pending.id);
    expect(expired.display_status).toBe("expired");
    expect(expired.events.map((e: { type: string }) => e.type)).toEqual(["created", "expired"]);

    // Filters use the same rule.
    const list = async (status: string) =>
      ((await t.inject("GET", `/projects/${t.shopA.id}/invoices?status=${status}`, { token: s.access_token })).json() as { data: { id: string }[] }).data.map((i) => i.id);
    expect(await list("paid")).toEqual([paid.id]);
    expect(await list("expired")).toEqual([pending.id]);
    expect(await list("confirming")).toEqual([confirming.id]);
    expect(await list("refunded")).toEqual([]);
    expect((await t.inject("GET", `/projects/${t.shopA.id}/invoices?status=bogus`, { token: s.access_token })).statusCode).toBe(400);
  });

  it("shows display_status partial and overpaid in forwarder mode", async () => {
    const t = await appSetup({}, { forwarder: true });
    const s = await t.login();
    const get = async (id: string) => (await t.inject("GET", `/projects/${t.shopA.id}/invoices/${id}`, { token: s.access_token })).json();
    const inv = t.invoices.create(t.shopA, { amount: "10" }).invoice;
    t.chain.pay(inv, "4");
    await t.watcher.tick();
    expect((await get(inv.id)).display_status).toBe("partial");
    // Unconfirmed and still short: partial while confirming too.
    t.chain.pay(inv, "3", { confirmed: false });
    await t.watcher.tick();
    expect((await get(inv.id)).display_status).toBe("partial");
    t.chain.pay(inv, "8");
    await t.watcher.tick();
    const over = await get(inv.id);
    expect(over.display_status).toBe("overpaid");
    expect(over.amount_paid).toBe("12");

    const exact = t.invoices.create(t.shopA, { amount: "5" }).invoice;
    t.chain.pay(exact, "5", { confirmed: false });
    await t.watcher.tick();
    expect((await get(exact.id)).display_status).toBe("confirming");
  });

  it("searches order ids and descriptions, and pages with a cursor", async () => {
    const t = await appSetup();
    const s = await t.login();
    for (let i = 1; i <= 5; i++) {
      t.invoices.create(t.shopA, { amount: String(i), orderId: `ORD-${i}`, description: i === 3 ? "Blue 100% cotton_shirt" : "Mug" });
      t.clock.now += 1000;
    }
    const url = (q: string) => `/projects/${t.shopA.id}/invoices${q}`;
    const p1 = (await t.inject("GET", url("?limit=2"), { token: s.access_token })).json() as { data: { order_id: string }[]; next_cursor: string };
    expect(p1.data.map((i) => i.order_id)).toEqual(["ORD-5", "ORD-4"]);
    const p2 = (await t.inject("GET", url(`?limit=2&cursor=${p1.next_cursor}`), { token: s.access_token })).json() as typeof p1;
    expect(p2.data.map((i) => i.order_id)).toEqual(["ORD-3", "ORD-2"]);
    const p3 = (await t.inject("GET", url(`?limit=2&cursor=${p2.next_cursor}`), { token: s.access_token })).json() as typeof p1;
    expect(p3.data.map((i) => i.order_id)).toEqual(["ORD-1"]);
    expect(p3.next_cursor).toBeNull();

    const search = async (q: string) =>
      ((await t.inject("GET", url(`?q=${encodeURIComponent(q)}`), { token: s.access_token })).json() as typeof p1).data.map((i) => i.order_id);
    expect(await search("ORD-2")).toEqual(["ORD-2"]);
    expect(await search("100%")).toEqual(["ORD-3"]);
    expect(await search("n_s")).toEqual(["ORD-3"]);
    expect(await search("%")).toEqual(["ORD-3"]);
    expect((await t.inject("GET", url("?cursor=nonsense"), { token: s.access_token })).statusCode).toBe(400);
  });

  it("sums today's sales in the merchant's time zone", async () => {
    const t = await appSetup();
    // Amman is UTC+3 all year. Today there starts at 2026-01-01T21:00Z.
    t.clock.now = Date.parse("2026-01-01T22:30:00Z"); // 01:30 on 2 January in Amman
    const today = t.invoices.create(t.shopA, { amount: "7" }).invoice;
    t.invoices.markPaid(today.id, "tx-today", MERCHANT);
    t.clock.now = Date.parse("2026-01-01T20:30:00Z"); // 23:30 on 1 January in Amman
    const yesterday = t.invoices.create(t.shopA, { amount: "3" }).invoice;
    t.invoices.markPaid(yesterday.id, "tx-yesterday", MERCHANT);
    t.clock.now = Date.parse("2026-01-02T08:00:00Z");
    t.invoices.create(t.shopA, { amount: "1" });
    const s = await t.login();

    const amman = (await t.inject("GET", `/projects/${t.shopA.id}/summary?tz=Asia/Amman`, { token: s.access_token })).json();
    expect(amman.today).toEqual({ paid_count: 1, paid_total: formatAmount(today.amount_due, 6), pending_count: 1 });
    expect(amman).toMatchObject({ currency: "USDT", network: "nile", day_start: "2026-01-01T21:00:00.000Z" });
    const utc = (await t.inject("GET", `/projects/${t.shopA.id}/summary`, { token: s.access_token })).json();
    expect(utc.today.paid_count).toBe(0);
    expect((await t.inject("GET", `/projects/${t.shopA.id}/summary?tz=Mars/Base`, { token: s.access_token })).statusCode).toBe(400);
  });

  it("finds local midnight across a DST change", () => {
    // New York, 8 March 2026: clocks go forward at 02:00 local.
    expect(new Date(startOfLocalDay(Date.parse("2026-03-08T18:00:00Z"), "America/New_York")).toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(new Date(startOfLocalDay(Date.parse("2026-03-09T18:00:00Z"), "America/New_York")).toISOString()).toBe("2026-03-09T04:00:00.000Z");
    expect(new Date(startOfLocalDay(Date.parse("2026-03-09T00:30:00Z"), "UTC")).toISOString()).toBe("2026-03-09T00:00:00.000Z");
  });

  it("lists payments and sweeps as transactions, newest first", async () => {
    const t = await appSetup();
    const s = await t.login();
    const inv = t.invoices.create(t.shopA, { amount: "10" }).invoice;
    t.chain.send({ value: String(inv.amount_due), at: t.clock.now - 5000, txId: "tx-a" });
    t.chain.send({ value: "1234567", at: t.clock.now - 1000, txId: "tx-stray" });
    await t.watcher.tick();
    // A sweep row of this project (forwarder mode writes these): what the wallet got is moved minus the fee.
    t.db
      .prepare(
        `INSERT INTO sweep_txs (tx_id, invoice_id, project_id, network, asset, reason, status, amount_expected, amount_moved, fee_taken, fee_limit_sun, expiration, created_at, resolved_at)
         VALUES ('tx-sweep', ?, ?, 'nile', ?, 'paid', 'success', '10000000', '10000000', '1000000', 1, 1, ?, ?)`,
      )
      .run(inv.id, t.shopA.id, inv.token_contract, t.clock.now, t.clock.now);
    const res = await t.inject("GET", `/projects/${t.shopA.id}/transactions?limit=2`, { token: s.access_token });
    const body = res.json() as { data: Record<string, unknown>[]; next_cursor: string };
    expect(body.data).toEqual([
      { kind: "sweep", invoice_id: inv.id, amount: "9", tx_id: "tx-sweep", tx_url: "https://nile.tronscan.org/#/transaction/tx-sweep", at: new Date(t.clock.now).toISOString(), status: "success" },
      { kind: "payment", invoice_id: null, amount: "1.234567", tx_id: "tx-stray", tx_url: "https://nile.tronscan.org/#/transaction/tx-stray", at: new Date(t.clock.now - 1000).toISOString(), status: "confirmed" },
    ]);
    const next = (await t.inject("GET", `/projects/${t.shopA.id}/transactions?cursor=${body.next_cursor}`, { token: s.access_token })).json() as typeof body;
    expect(next.data).toMatchObject([{ kind: "payment", invoice_id: inv.id, tx_id: "tx-a" }]);
    expect(next.next_cursor).toBeNull();
  });
});

describe("checkout for wallets", () => {
  it("adds the network, token contract and decimals to /pay/:id/status", async () => {
    const t = await appSetup();
    const inv = t.invoices.create(t.shopA, { amount: "10" }).invoice;
    const res = await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` });
    expect(res.json()).toMatchObject({ id: inv.id, tron_network: "nile", token_contract: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf", token_decimals: 6 });
  });

  it("serves the apple-app-site-association file from APPLE_APP_IDS, and 404 without it", async () => {
    const t = await appSetup({ APPLE_APP_IDS: "32TFJ9ARXT.online.qirsh.wallet, 32TFJ9ARXT.online.qirsh.business" });
    const res = await t.app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.json()).toEqual({ applinks: { details: [{ appIDs: ["32TFJ9ARXT.online.qirsh.wallet", "32TFJ9ARXT.online.qirsh.business"], components: [{ "/": "/pay/*" }] }] } });
    const off = await appSetup();
    expect((await off.app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" })).statusCode).toBe(404);
    await expect(appSetup({ APPLE_APP_IDS: "online.qirsh.wallet" })).rejects.toThrow(/APPLE_APP_IDS/);
  });
});

describe("push", () => {
  const TOKEN = "ab".repeat(32);

  it("sends paid and overpaid with no amount or address, once, to members who asked", async () => {
    const t = await appSetup({}, { push: true, forwarder: true });
    const member = await t.login();
    const admin = await t.login(ADMIN, "wallet");
    const outsider = await t.users.create({ email: "b@example.com", password: "outsider-password", role: "member", projectIds: [t.shopB.id] });
    const b = await t.login({ email: outsider.user.email, password: "outsider-password" });
    expect((await t.inject("PUT", "/devices/me/push", { token: member.access_token, payload: { apns_token: TOKEN, environment: "sandbox", topics: ["invoice.paid", "invoice.overpaid", "invoice.partial"] } })).json()).toEqual({
      ok: true,
      push_enabled: true,
      topics: ["invoice.paid", "invoice.overpaid", "invoice.partial"],
    });
    await t.inject("PUT", "/devices/me/push", { token: admin.access_token, payload: { apns_token: "cd".repeat(32), environment: "production", topics: ["invoice.paid"] } });
    await t.inject("PUT", "/devices/me/push", { token: b.access_token, payload: { apns_token: "ef".repeat(32), environment: "production" } });

    const inv = t.invoices.create(t.shopA, { amount: "10" }).invoice;
    t.chain.pay(inv, "4");
    await t.watcher.tick();
    await settle();
    expect(t.sender.sent.map((m) => [m.token, m.payload.q.type])).toEqual([[TOKEN, "invoice.partial"]]);
    // The same partial amount seen again is not pushed again.
    await t.watcher.tick();
    await settle();
    expect(t.sender.sent).toHaveLength(1);

    t.chain.pay(inv, "7");
    await t.watcher.tick();
    await settle();
    const over = t.sender.sent.slice(1);
    expect(over.map((m) => m.payload.q.type)).toEqual(["invoice.overpaid"]); // the admin asked for invoice.paid only
    expect(over[0]).toMatchObject({ token: TOKEN, environment: "sandbox", topic: "online.qirsh.business" });

    const exact = t.invoices.create(t.shopA, { amount: "5" }).invoice;
    t.chain.pay(exact, "5");
    await t.watcher.tick();
    await settle();
    const paid = t.sender.sent.filter((m) => m.payload.q.invoice_id === exact.id);
    expect(paid.map((m) => [m.token, m.topic]).sort()).toEqual([
      [TOKEN, "online.qirsh.business"],
      ["cd".repeat(32), "online.qirsh.wallet"],
    ]);
    expect(paid.find((m) => m.token === TOKEN)!.payload).toEqual({
      aps: { alert: { "title-loc-key": "PUSH_INVOICE_PAID_TITLE", "loc-key": "PUSH_INVOICE_PAID_BODY" }, "mutable-content": 1 },
      q: { type: "invoice.paid", project_id: t.shopA.id, invoice_id: exact.id },
    });
    // Nothing about money or addresses, in any payload.
    for (const m of t.sender.sent) {
      const json = JSON.stringify(m.payload);
      expect(json).not.toMatch(/T[1-9A-HJ-NP-Za-km-z]{33}/);
      expect(json).not.toMatch(/\d+\.\d+|amount|address/);
    }
    // Shop B's member got nothing.
    expect(t.sender.sent.some((m) => m.token === "ef".repeat(32))).toBe(false);
  });

  it("drops a token APNs no longer accepts, and stops with the device", async () => {
    const t = await appSetup({}, { push: true });
    const s = await t.login();
    await t.inject("PUT", "/devices/me/push", { token: s.access_token, payload: { apns_token: TOKEN, environment: "sandbox" } });
    t.sender.reply = { ok: false, status: 410, reason: "Unregistered" };
    const inv = t.invoices.create(t.shopA, { amount: "1" }).invoice;
    t.invoices.markPaid(inv.id, "tx1", MERCHANT);
    await settle();
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM app_push_tokens").get()).toEqual({ n: 0 });

    t.sender.reply = { ok: true };
    await t.inject("PUT", "/devices/me/push", { token: s.access_token, payload: { apns_token: TOKEN, environment: "sandbox" } });
    await t.inject("DELETE", "/devices/me", { token: s.access_token });
    const inv2 = t.invoices.create(t.shopA, { amount: "2" }).invoice;
    t.invoices.markPaid(inv2.id, "tx2", MERCHANT);
    await settle();
    expect(t.sender.sent).toHaveLength(1); // only the first, refused one
  });

  it("is a quiet no-op without APNs settings, and refuses bad tokens", async () => {
    const t = await appSetup();
    expect(t.push.enabled).toBe(false);
    const s = await t.login();
    const res = await t.inject("PUT", "/devices/me/push", { token: s.access_token, payload: { apns_token: TOKEN, environment: "production" } });
    expect(res.json()).toMatchObject({ ok: true, push_enabled: false });
    const inv = t.invoices.create(t.shopA, { amount: "1" }).invoice;
    t.invoices.markPaid(inv.id, "tx1", MERCHANT);
    await settle();
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM app_push_sent").get()).toEqual({ n: 0 });
    expect((await t.inject("PUT", "/devices/me/push", { token: s.access_token, payload: { apns_token: "not hex", environment: "production" } })).statusCode).toBe(400);
    expect((await t.inject("PUT", "/devices/me/push", { token: s.access_token, payload: { apns_token: TOKEN, environment: "staging" } })).statusCode).toBe(400);
  });

  it("signs an ES256 provider token APNs can verify", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwt = apnsJwt(privateKey, "KEY123", "32TFJ9ARXT", Date.parse("2026-12-10T00:00:00Z"));
    const [h, c, sig] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY123" });
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ iss: "32TFJ9ARXT", iat: Date.parse("2026-12-10T00:00:00Z") / 1000 });
    expect(Buffer.from(sig, "base64url")).toHaveLength(64);
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
  });

  it("posts to APNs over HTTP/2 with the right headers", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const seen: { headers: Http2ServerRequest["headers"]; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        seen.push({ headers: req.headers, body });
        if (req.url.endsWith("dead".repeat(16))) {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ reason: "Unregistered" }));
        } else {
          res.writeHead(200);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sender = new ApnsSender(privateKey as KeyObject, "KEY123", "32TFJ9ARXT", { origins: { sandbox: origin } });
    try {
      const payload = pushPayload("invoice.paid", { id: "inv_1", project_id: "prj_1" });
      expect(await sender.send({ token: TOKEN, environment: "sandbox", topic: "online.qirsh.business", payload, collapseId: "inv_1:invoice.paid" })).toEqual({ ok: true });
      expect(await sender.send({ token: "dead".repeat(16), environment: "sandbox", topic: "online.qirsh.business", payload, collapseId: "x" })).toEqual({
        ok: false,
        status: 410,
        reason: "Unregistered",
      });
      expect(await sender.send({ token: "zz", environment: "sandbox", topic: "t", payload, collapseId: "x" })).toMatchObject({ ok: false, reason: "BadDeviceToken" });
      const first = seen[0]!;
      expect(first.headers[":path"]).toBe(`/3/device/${TOKEN}`);
      expect(first.headers["apns-topic"]).toBe("online.qirsh.business");
      expect(first.headers["apns-push-type"]).toBe("alert");
      expect(first.headers["apns-collapse-id"]).toBe("inv_1:invoice.paid");
      expect(JSON.parse(first.body)).toEqual(payload);
      const jwt = String(first.headers.authorization).replace(/^bearer /, "");
      const [h, c, sig] = jwt.split(".") as [string, string, string];
      expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(publicKey.export({ format: "pem", type: "spki" })), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
    } finally {
      sender.close();
      await new Promise((r) => server.close(r));
    }
  });
});
