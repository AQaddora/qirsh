// The payer ledger as JSON for the Qirsh Wallet app (/app/v1/wallet). Same TIP-191 session and WalletService as
// the /wallet page: these tests check the JSON shapes and that nothing new writes to the ledger.
import { describe, expect, it } from "vitest";
import { fromHex } from "../src/tron/abi.js";
import { addressFromPrivateKey } from "../src/tron/address.js";
import { signMessageV2 } from "../src/tron/message.js";
import { setup } from "./helpers.js";

// Well-known test keys (0x...03, 0x...04), never funded anywhere real.
const PAYER_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000003", 32);
const PAYER = addressFromPrivateKey(PAYER_KEY);
const STRANGER_KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000004", 32);
const EXTERNAL = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const MIN = 60_000;

type T = Awaited<ReturnType<typeof setup>>;

async function walletSetup(env: Record<string, string> = {}) {
  const t = await setup({ WALLET_WITHDRAW_FEE: "0.5", ...env }, { forwarder: true });
  const project = t.projects.list()[0]!;
  return { ...t, project };
}

async function session(t: T, key = PAYER_KEY) {
  const address = addressFromPrivateKey(key);
  const ch = await t.app.inject({ method: "POST", url: "/app/v1/wallet/challenge", payload: { address } });
  expect(ch.statusCode).toBe(200);
  const { nonce, message } = ch.json() as { nonce: string; message: string };
  const res = await t.app.inject({ method: "POST", url: "/app/v1/wallet/session", payload: { address, nonce, signature: signMessageV2(message, key) } });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { session_token: string; expires_at: string };
  const headers = { authorization: `Bearer ${body.session_token}` };
  return {
    ...body,
    get: (url: string) => t.app.inject({ method: "GET", url: `/app/v1${url}`, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/app/v1${url}`, headers, payload }),
  };
}

async function overpay(t: T, amount: string, paid: string) {
  const { body: inv } = await t.createInvoice({ amount });
  t.chain.pay(inv, paid, { from: PAYER });
  await t.watcher.tick();
  expect(t.invoices.get(inv.id)!.status).toBe("paid");
  return inv as { id: string };
}

const ledgerCount = (t: T) => ({
  entries: (t.db.prepare("SELECT COUNT(*) AS n FROM wallet_entries").get() as { n: number }).n,
  withdrawals: (t.db.prepare("SELECT COUNT(*) AS n FROM wallet_withdrawals").get() as { n: number }).n,
});

describe("app wallet API", () => {
  it("opens a 30-minute session with a TIP-191 signature, and refuses a wrong signer", async () => {
    const t = await walletSetup();
    const s = await session(t);
    expect(s.session_token).toBeTruthy();
    expect(s.expires_at).toBe(new Date(t.clock.now + 30 * MIN).toISOString());

    const ch = (await t.app.inject({ method: "POST", url: "/app/v1/wallet/challenge", payload: { address: PAYER } })).json() as { nonce: string; message: string };
    const bad = await t.app.inject({ method: "POST", url: "/app/v1/wallet/session", payload: { address: PAYER, nonce: ch.nonce, signature: signMessageV2(ch.message, STRANGER_KEY) } });
    expect(bad.statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/app/v1/wallet/balances" })).statusCode).toBe(401);
    t.clock.now += 30 * MIN + 1;
    expect((await s.get("/wallet/balances")).statusCode).toBe(401);
  });

  it("lists balances per store and the history", async () => {
    const t = await walletSetup();
    const inv = await overpay(t, "10", "12.5");
    const s = await session(t);
    const balances = (await s.get("/wallet/balances")).json();
    expect(balances).toEqual({
      address: PAYER,
      data: [
        {
          project_id: t.project.id,
          store_name: t.project.name,
          balance: "2.5",
          currency: "USDT",
          network: "nile",
          token_contract: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
          withdraw_fee: "0.5",
          updated_at: expect.any(String),
        },
      ],
    });
    const history = (await s.get(`/wallet/history?project_id=${t.project.id}`)).json();
    expect(history.data).toEqual([
      { id: expect.any(String), project_id: t.project.id, kind: "overpayment", amount: "2.5", balance_after: "2.5", invoice_id: inv.id, withdrawal_id: null, at: expect.any(String) },
    ]);
    expect((await s.get("/wallet/history?project_id=prj_other")).json().data).toEqual([]);
  });

  it("quotes a withdrawal without storing anything, then requests and cancels it", async () => {
    const t = await walletSetup();
    await overpay(t, "10", "12.5");
    const s = await session(t);
    const before = ledgerCount(t);
    const quote = await s.post("/wallet/withdrawals?quote=1", { project_id: t.project.id, amount: "2", to_address: EXTERNAL });
    expect(quote.statusCode).toBe(200);
    expect(quote.json()).toMatchObject({ quote: true, amount: "2", fee: "0.5", net: "1.5", currency: "USDT", balance: "2.5" });
    expect(ledgerCount(t)).toEqual(before);
    expect((await s.post("/wallet/withdrawals?quote=1", { project_id: t.project.id, amount: "2", to_address: "nope" })).statusCode).toBe(400);

    const made = await s.post("/wallet/withdrawals", { project_id: t.project.id, amount: "2", to_address: EXTERNAL });
    expect(made.statusCode).toBe(201);
    const w = made.json();
    expect(w).toMatchObject({ id: expect.any(String), fee: "0.5", status: "requested", amount: "2", net: "1.5", to_address: EXTERNAL });
    expect(t.wallet.balance(t.project, PAYER)).toBe(500_000);
    expect((await s.get("/wallet/withdrawals")).json().data.map((x: { id: string }) => x.id)).toEqual([w.id]);

    const cancelled = await s.post(`/wallet/withdrawals/${w.id}/cancel`);
    expect(cancelled.json().status).toBe("cancelled");
    expect(t.wallet.balance(t.project, PAYER)).toBe(2_500_000);
    expect((await s.post(`/wallet/withdrawals/${w.id}/cancel`)).statusCode).toBe(409);

    // Someone else's session cannot see or cancel it.
    const other = await session(t, STRANGER_KEY);
    expect((await other.get("/wallet/balances")).json().data).toEqual([]);
    expect((await other.post(`/wallet/withdrawals/${w.id}/cancel`)).statusCode).toBe(404);
    expect((await other.post("/wallet/withdrawals", { project_id: t.project.id, amount: "2", to_address: EXTERNAL })).statusCode).toBe(400);
  });

  it("is off with the payer wallet", async () => {
    const t = await walletSetup({ PAYER_WALLET: "false" });
    expect((await t.app.inject({ method: "POST", url: "/app/v1/wallet/challenge", payload: { address: PAYER } })).statusCode).toBe(404);
  });
});
