// Where the app API meets the payer ledger: refunds for Qirsh Business, display_status "refunded", overpaid with
// credit applied, and the payer's push when an overpayment becomes credit.
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fromHex, toHex } from "../src/tron/abi.js";
import { addressFromPrivateKey } from "../src/tron/address.js";
import { signMessageV2 } from "../src/tron/message.js";
import type { PushMessage, PushSender } from "../src/push.js";
import type { SignedTx, UnsignedTx } from "../src/tron/rpc.js";
import { setup } from "./helpers.js";

// Well-known test keys (0x...02, 0x...03), never funded anywhere real.
const MERCHANT_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000002", 32);
const MERCHANT_WITH_KEY = addressFromPrivateKey(MERCHANT_KEY);
const PAYER_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000003", 32);
const PAYER = addressFromPrivateKey(PAYER_KEY);
const EXTERNAL = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const MEMBER = { email: "member@example.com", password: "member-password-123" };
const csrf = { "x-qirsh-csrf": "1" };
const settle = () => new Promise((r) => setTimeout(r, 20));
const WALLET_TOKEN = "ab".repeat(32);

class MockSender implements PushSender {
  sent: PushMessage[] = [];
  async send(msg: PushMessage) {
    this.sent.push(msg);
    return { ok: true as const };
  }
}

function signTx(tx: UnsignedTx, key: Uint8Array): SignedTx {
  const sig = secp256k1.sign(sha256(fromHex(tx.raw_data_hex)), key, { lowS: true });
  return { ...tx, signature: [toHex(sig.toCompactRawBytes()) + sig.recovery.toString(16).padStart(2, "0")] };
}

async function ledgerSetup() {
  const sender = new MockSender();
  const t = await setup(
    { MERCHANT_ADDRESS: MERCHANT_WITH_KEY, WALLET_WITHDRAW_FEE: "0.5", ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password },
    { forwarder: true, pushSender: sender },
  );
  const shop = t.projects.list()[0]!;
  const shopB = t.projects.create({ name: "Shop B", network: "nile", merchantAddress: OTHER_WALLET });
  await t.users.create({ email: MEMBER.email, password: MEMBER.password, role: "member", projectIds: [shop.id] });

  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const login = await t.app.inject({
    method: "POST",
    url: "/app/v1/login",
    payload: { ...MEMBER, device: { name: "iPhone", platform: "ios", app: "business", public_key: publicKey.export({ format: "der", type: "spki" }).toString("base64") } },
  });
  const bearer = { authorization: `Bearer ${login.json().access_token as string}` };
  const business = (url: string) => t.app.inject({ method: "GET", url: `/app/v1${url}`, headers: bearer });

  const ch = (await t.app.inject({ method: "POST", url: "/app/v1/wallet/challenge", payload: { address: PAYER } })).json() as { nonce: string; message: string };
  const ses = (await t.app.inject({ method: "POST", url: "/app/v1/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: signMessageV2(ch.message, PAYER_KEY) } })).json();
  const payerHeaders = { authorization: `Bearer ${ses.session_token as string}` };
  const payer = (method: "GET" | "POST" | "PUT", url: string, payload?: object) => t.app.inject({ method, url, headers: payerHeaders, payload });

  const dashLogin = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: ADMIN });
  const dash = { cookie: String(dashLogin.headers["set-cookie"] ?? "").split(";")[0]!, ...csrf };
  const dashPost = (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/dashboard/api${url}`, headers: dash, payload });

  async function overpay(amount: string, paid: string) {
    const inv = t.invoices.create(shop, { amount }).invoice;
    t.chain.pay(inv, paid, { from: PAYER });
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
    return inv;
  }
  return { ...t, sender, shop, shopB, business, payer, payerHeaders, dashPost, overpay };
}

describe("app API with the payer ledger", () => {
  it("shows refunds to members, marks a fully refunded overpayment, and notifies the payer of credit", async () => {
    const t = await ledgerSetup();
    expect((await t.payer("PUT", "/app/v1/wallet/push", { apns_token: WALLET_TOKEN, environment: "sandbox" })).json()).toEqual({ ok: true, push_enabled: true });

    const a = await t.overpay("10", "12.5");
    await settle();
    const credit = t.sender.sent.filter((m) => m.payload.q.type === "wallet.credit");
    expect(credit).toEqual([
      {
        token: WALLET_TOKEN,
        environment: "sandbox",
        topic: "online.qirsh.wallet",
        collapseId: `${a.id}:wallet.credit`,
        payload: { aps: { alert: { "title-loc-key": "PUSH_WALLET_CREDIT_TITLE", "loc-key": "PUSH_WALLET_CREDIT_BODY" }, "mutable-content": 1 }, q: { type: "wallet.credit", project_id: t.shop.id, invoice_id: a.id } },
      },
    ]);
    expect((await t.business(`/projects/${t.shop.id}/invoices/${a.id}`)).json().display_status).toBe("overpaid");

    // The payer asks for the whole credit back.
    const w = (await t.payer("POST", "/app/v1/wallet/withdrawals", { project_id: t.shop.id, amount: "2.5", to_address: EXTERNAL })).json();
    const refunds = (await t.business(`/projects/${t.shop.id}/refunds`)).json();
    expect(refunds).toEqual({
      data: [
        {
          id: w.id,
          invoice_id: null,
          amount: "2.5",
          fee: "0.5",
          net: "2",
          currency: "USDT",
          payer_address: PAYER,
          to_address: EXTERNAL,
          status: "requested",
          tx_id: null,
          tx_url: null,
          created_at: expect.any(String),
          updated_at: expect.any(String),
        },
      ],
      next_cursor: null,
    });
    expect((await t.business(`/projects/${t.shop.id}/refunds?status=sent`)).json().data).toEqual([]);
    expect((await t.business(`/projects/${t.shopB.id}/refunds`)).statusCode).toBe(404);
    // Requested is not refunded yet.
    expect((await t.business(`/projects/${t.shop.id}/invoices/${a.id}`)).json().display_status).toBe("overpaid");

    // The store sends it (dashboard, TronLink-signed), the chain confirms it.
    await t.dashPost("/me/reauth", { password: ADMIN.password });
    const { tx } = (await t.dashPost(`/projects/${t.shop.id}/wallet/withdrawals/${w.id}/prepare`)).json() as { tx: UnsignedTx };
    expect((await t.dashPost(`/projects/${t.shop.id}/wallet/withdrawals/${w.id}/submit`, { tx: signTx(tx, MERCHANT_KEY) })).statusCode).toBe(200);
    await t.wallet.poll();
    expect((await t.business(`/projects/${t.shop.id}/refunds?status=sent`)).json().data.map((r: { id: string }) => r.id)).toEqual([w.id]);

    expect((await t.business(`/projects/${t.shop.id}/invoices/${a.id}`)).json().display_status).toBe("refunded");
    const ids = async (status: string) => (await t.business(`/projects/${t.shop.id}/invoices?status=${status}`)).json().data.map((i: { id: string }) => i.id);
    expect(await ids("refunded")).toEqual([a.id]);
    expect(await ids("overpaid")).toEqual([]);
  });

  it("does not call an invoice paid partly from credit overpaid, and credit spent at checkout is not refunded", async () => {
    const t = await ledgerSetup();
    const c = await t.overpay("5", "8"); // 3 of credit
    const d = t.invoices.create(t.shop, { amount: "10" }).invoice;
    const applied = await t.app.inject({ method: "POST", url: `/pay/${d.id}/wallet/apply`, headers: t.payerHeaders });
    expect(applied.statusCode).toBe(200);
    expect(applied.json().amount_due).toBe("7");
    t.chain.pay(t.invoices.get(d.id)!, "7", { from: PAYER });
    await t.watcher.tick();
    await settle();
    const paid = (await t.business(`/projects/${t.shop.id}/invoices/${d.id}`)).json();
    expect(paid).toMatchObject({ status: "paid", amount_paid: "10", wallet_applied: "3", display_status: "paid" });
    expect(t.sender.sent.filter((m) => m.payload.q.invoice_id === d.id).map((m) => m.payload.q.type)).toEqual([]); // no device asked for pushes
    expect((await t.business(`/projects/${t.shop.id}/invoices/${c.id}`)).json().display_status).toBe("overpaid");

    // Today's sales do not count the credit twice: 8 came in for c, 7 on-chain for d.
    const summary = (await t.business(`/projects/${t.shop.id}/summary`)).json();
    expect(summary.today).toMatchObject({ paid_count: 2, paid_total: "15" });
  });
});
