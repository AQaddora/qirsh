import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/server.js";
import { withIds, type Trc20Transfer, type TransferQuery, type TransferSource } from "../src/tron/trongrid.js";

type RawTransfer = Omit<Trc20Transfer, "id">;

export const MERCHANT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const CUSTOMER = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
export const API_KEY = "sk_test_0123456789abcdef0123456789";
export const WEBHOOK_SECRET = "whsec_0123456789abcdef0123456789";

/** In-memory chain: push transfers, the watcher reads them. */
export class FakeChain implements TransferSource {
  confirmed: RawTransfer[] = [];
  unconfirmed: RawTransfer[] = [];
  /** Max transfers returned per query (simulates TronGrid's page cap). */
  pageLimit = Infinity;
  queries: TransferQuery[] = [];
  /** Set to simulate a TronGrid outage. */
  failWith?: Error;

  async incomingTransfers(q: TransferQuery) {
    this.queries.push(q);
    if (this.failWith) throw this.failWith;
    const list = (q.confirmed ? this.confirmed : this.unconfirmed)
      .filter((t) => t.to === q.address && t.tokenContract === q.tokenContract && t.blockTimestamp >= q.minTimestamp)
      .sort((a, b) => a.blockTimestamp - b.blockTimestamp);
    return { transfers: withIds(list.slice(0, this.pageLimit)), complete: list.length <= this.pageLimit };
  }

  send(opts: { value: string; at: number; txId?: string; confirmed?: boolean; token?: string; to?: string }) {
    const t: RawTransfer = {
      txId: opts.txId ?? `tx${Math.random().toString(16).slice(2)}`,
      from: CUSTOMER,
      to: opts.to ?? MERCHANT,
      tokenContract: opts.token ?? "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
      value: opts.value,
      blockTimestamp: opts.at,
      type: "Transfer",
    };
    (opts.confirmed === false ? this.unconfirmed : this.confirmed).push(t);
    return t;
  }

  confirm(txId: string) {
    const i = this.unconfirmed.findIndex((t) => t.txId === txId);
    if (i >= 0) this.confirmed.push(...this.unconfirmed.splice(i, 1));
  }
}

export async function setup(env: Record<string, string> = {}) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const config = loadConfig({
    NETWORK: "nile",
    MERCHANT_ADDRESS: MERCHANT,
    API_SECRET_KEY: API_KEY,
    WEBHOOK_URL: "https://shop.example/webhooks/trongate",
    WEBHOOK_SECRET,
    PUBLIC_URL: "https://pay.example.com",
    DATABASE_PATH: ":memory:",
    ALLOW_PRIVATE_WEBHOOKS: "true",
    ...env,
  });
  const db = openDatabase(":memory:");
  const chain = new FakeChain();
  const delivered: { url: string; headers: Record<string, string>; body: string }[] = [];
  let webhookStatus = 200;
  const webhookFetch = (async (url: string | URL, init?: RequestInit) => {
    delivered.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response("ok", { status: webhookStatus });
  }) as typeof fetch;

  const built = await buildApp({ config, db, transferSource: chain, webhookFetch, now: () => clock.now, logger: false });
  const auth = { authorization: `Bearer ${API_KEY}` };

  async function createInvoice(payload: Record<string, unknown>) {
    const res = await built.app.inject({ method: "POST", url: "/api/v1/invoices", headers: auth, payload });
    return { status: res.statusCode, body: res.json() };
  }

  return {
    ...built,
    config,
    db,
    chain,
    clock,
    auth,
    delivered,
    setWebhookStatus: (s: number) => (webhookStatus = s),
    createInvoice,
    /** Converts "10.004213" to on-chain units for USDT (6 decimals). */
    units: (amount: string) => {
      const [w, f = ""] = amount.split(".");
      return (BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString();
    },
  };
}
