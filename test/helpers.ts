import { loadConfig, type Network } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import type { PushSender } from "../src/push.js";
import { buildApp } from "../src/server.js";
import { fromHex, toHex } from "../src/tron/abi.js";
import { evmToTron, tronToEvm } from "../src/tron/address.js";
import { cloneCodeHash, forwarderAddress, type ForwarderTerms } from "../src/tron/create2.js";
import {
  FactoryVerificationError,
  type Asset,
  type FeeWalletStatus,
  type FlushRequest,
  type ForwarderChain,
  type PreparedFlush,
  type TxStatus,
} from "../src/tron/forwarder-chain.js";
import { TronRpcError, type SignedTx, type UnsignedTx } from "../src/tron/rpc.js";
import { encodeTriggerRaw } from "../src/tron/tx.js";
import type { TransferStatus, WithdrawalChain } from "../src/tron/withdraw-chain.js";
import { sha256 } from "@noble/hashes/sha2";
import { withIds, type Trc20Transfer, type TransferQuery, type TransferSource } from "../src/tron/trongrid.js";

type RawTransfer = Omit<Trc20Transfer, "id">;

export const MERCHANT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const CUSTOMER = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
export const API_KEY = "sk_test_0123456789abcdef0123456789";
export const WEBHOOK_SECRET = "whsec_0123456789abcdef0123456789";
export const USDT_NILE = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
/** Key 0x00…01 and its address: the fee payer in tests. Never funded anywhere real. */
export const FEE_PAYER_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
export const FEE_PAYER = "TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC";
/** Placeholder factory and logic contract addresses for the fake chain. */
export const FACTORY = evmToTron(fromHex("f0".repeat(20)));
export const IMPLEMENTATION = evmToTron(fromHex("e1".repeat(20)));
export const CLONE_CODE_HASH = "0x" + toHex(cloneCodeHash(tronToEvm(IMPLEMENTATION)));
/** The operator's fee collector in tests (a valid address that is nobody's wallet). */
export const COLLECTOR = evmToTron(fromHex("c0".repeat(20)));

interface FakeTx {
  req: FlushRequest;
  address: string;
  state: "pending" | "success" | "failed" | "dropped";
  /** What reached the destination. */
  moved: bigint;
  /** What reached the fee collector. */
  fee: bigint;
  feeSun: number;
  at: number;
}

/**
 * In-memory chain: push transfers, the watcher reads them. Also implements the forwarder port: the lens reads
 * balances from the transfer lists, sweeps are executed by mineSweeps(), and both sweeps and third-party flushes
 * appear as confirmed transfers from the deposit address to its destination.
 */
export class FakeChain implements TransferSource, ForwarderChain {
  confirmed: RawTransfer[] = [];
  unconfirmed: RawTransfer[] = [];
  /** Max transfers returned per query (simulates TronGrid's page cap). */
  pageLimit = Infinity;
  queries: TransferQuery[] = [];
  /** Set to simulate a TronGrid outage. */
  failWith?: Error;

  // --- forwarder port
  now: () => number = Date.now;
  feePayer: string | undefined = FEE_PAYER;
  feeBalanceSun = 1_000_000_000; // 1000 TRX
  sweepFeeSun = 12_000_000; // charged per mined sweep
  energyPerFlush = 120_000;
  energyPriceSun = 100;
  balanceCalls: { holders: number; solid: boolean }[] = [];
  estimateFailure?: string;
  broadcastError?: TronRpcError;
  /** With broadcastError: the node took the transaction anyway (fate unknown, but it lands). */
  acceptDespiteError = false;
  dropBroadcasts = false;
  revertSweeps = false;
  invalidFactory = false;
  lensFails = false;
  /** Solidified-balance lag: balances(solid) ignores transfers newer than this. */
  solidLagMs = 0;
  /** incomingTransfers hides transfers newer than this (late indexing). */
  historyLagMs = 0;
  chainTime?: number;
  /** Every flush estimate and every broadcast, for assertions. */
  estimates: FlushRequest[] = [];
  broadcasts: string[] = [];
  txs = new Map<string, FakeTx>();
  trxBalances = new Map<string, bigint>();
  /** The clones' `feePaid` storage: what each deposit address has paid its collector. */
  feePaid = new Map<string, bigint>();
  /** The collector cannot receive (blacklisted): the contract skips the fee instead of blocking the flush. */
  collectorBlocked = false;
  feeLensFails = false;
  feeLensCalls = 0;

  async incomingTransfers(q: TransferQuery) {
    this.queries.push(q);
    if (this.failWith) throw this.failWith;
    const visibleUntil = this.now() - this.historyLagMs;
    const list = (q.confirmed ? this.confirmed : this.unconfirmed)
      .filter((t) => t.to === q.address && t.tokenContract === q.tokenContract && t.blockTimestamp >= q.minTimestamp)
      .filter((t) => this.historyLagMs === 0 || t.blockTimestamp <= visibleUntil)
      .sort((a, b) => a.blockTimestamp - b.blockTimestamp);
    return { transfers: withIds(list.slice(0, this.pageLimit)), complete: list.length <= this.pageLimit };
  }

  send(opts: { value: string; at: number; txId?: string; confirmed?: boolean; token?: string; to?: string; from?: string }) {
    const t: RawTransfer = {
      txId: opts.txId ?? `tx${Math.random().toString(16).slice(2)}`,
      from: opts.from ?? CUSTOMER,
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

  /** A customer pays `value` (decimal, 6 decimals) to an invoice's address. */
  pay(invoice: { pay_address: string }, value: string, opts: { at?: number; confirmed?: boolean; txId?: string; from?: string } = {}): RawTransfer {
    return this.send({ value: toUnits(value), at: opts.at ?? this.now(), confirmed: opts.confirmed, txId: opts.txId, to: invoice.pay_address, from: opts.from });
  }

  /** Token balance: confirmed (+ unconfirmed when !solid) in, minus what left the address. */
  balanceOf(address: string, solid: boolean, token = USDT_NILE): bigint {
    const cutoff = solid && this.solidLagMs ? this.now() - this.solidLagMs : Infinity;
    let b = 0n;
    for (const t of this.confirmed) {
      if (t.tokenContract !== token) continue;
      if (t.to === address && t.blockTimestamp <= cutoff) b += BigInt(t.value);
      if (t.from === address) b -= BigInt(t.value);
    }
    if (!solid) for (const t of this.unconfirmed) if (t.to === address && t.tokenContract === token) b += BigInt(t.value);
    return b;
  }

  /**
   * Someone else flushes the address (permissionless): the funds arrive at the destination. Pass the address's
   * bound fee terms when it has any: the contract applies them whoever calls it.
   */
  thirdPartyFlush(address: string, destination = MERCHANT, at = this.now(), fee?: { collector: string; amount: bigint }) {
    const balance = this.balanceOf(address, false);
    if (balance === 0n) return;
    const txId = `stranger${Math.random().toString(16).slice(2)}`;
    const split = this.split(address, balance, fee ? { fee: fee.amount, feeToken: USDT_NILE } : { fee: 0n, feeToken: null }, USDT_NILE);
    if (split.fee > 0n) {
      this.flushTransfer(address, fee!.collector, split.fee, txId, at);
      this.feePaid.set(address, (this.feePaid.get(address) ?? 0n) + split.fee);
    }
    this.flushTransfer(address, destination, split.amount, txId, at);
  }

  /**
   * The contract's rule: the unpaid part of the bound fee goes to the collector, but only out of a balance larger
   * than it (dust rule), only for the fee token, and never when the collector cannot receive.
   */
  private split(address: string, balance: bigint, terms: Pick<ForwarderTerms, "fee" | "feeToken">, token: string): { amount: bigint; fee: bigint } {
    if (terms.fee === 0n || terms.feeToken !== token || this.collectorBlocked) return { amount: balance, fee: 0n };
    const due = terms.fee - (this.feePaid.get(address) ?? 0n);
    if (due > 0n && balance > due) return { amount: balance - due, fee: due };
    return { amount: balance, fee: 0n };
  }

  private flushTransfer(from: string, to: string, amount: bigint, txId: string, at: number) {
    this.confirmed.push({ txId, from, to, tokenContract: USDT_NILE, value: amount.toString(), blockTimestamp: at, type: "Transfer" });
  }

  private addressOf(req: ForwarderTerms & { factory: string }): string {
    return forwarderAddress({
      factory: req.factory,
      cloneCodeHash: CLONE_CODE_HASH,
      destination: req.destination,
      collector: req.collector,
      feeToken: req.feeToken,
      fee: req.fee,
      salt: req.salt,
    });
  }

  feePayerFor(): string | undefined {
    return this.feePayer;
  }

  async feesPaid(q: { network: Network; factory: string; forwarders: string[]; solid: boolean }): Promise<bigint[]> {
    this.feeLensCalls++;
    if (this.feeLensFails) throw new Error("fee lens reverted");
    return q.forwarders.map((f) => this.feePaid.get(f) ?? 0n);
  }

  /** What a flush of `req` would do right now: (to the destination, to the collector). */
  private outcome(req: FlushRequest, address: string): { amount: bigint; fee: bigint } {
    const balance = this.amountAt(address, req.asset);
    if (req.asset.kind === "trx") return { amount: balance, fee: 0n };
    return this.split(address, balance, req, req.asset.contract);
  }

  private amountAt(address: string, asset: Asset): bigint {
    return asset.kind === "trx" ? (this.trxBalances.get(address) ?? 0n) : this.balanceOf(address, true, asset.contract);
  }

  async balances(q: { network: Network; factory: string; token: string; holders: string[]; solid: boolean }): Promise<bigint[]> {
    this.balanceCalls.push({ holders: q.holders.length, solid: q.solid });
    if (this.lensFails) throw new Error("balance lens reverted: TG: balanceOf failed");
    return q.holders.map((h) => this.balanceOf(h, q.solid, q.token));
  }

  async estimateFlush(req: FlushRequest) {
    if (!this.feePayer) throw new Error("FEE_PAYER_PRIVATE_KEY is not set");
    this.estimates.push(req);
    if (this.estimateFailure) return { ok: false as const, reason: this.estimateFailure };
    const energy = this.energyPerFlush;
    return { ok: true as const, energy, energyPriceSun: this.energyPriceSun, feeSun: energy * this.energyPriceSun, ...this.outcome(req, this.addressOf(req)) };
  }

  async prepareFlush(req: FlushRequest, feeLimitSun: number): Promise<PreparedFlush> {
    const txId = toHex(fromHex(Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")));
    const expiration = this.now() + 60_000;
    this.txs.set(txId, { req, address: this.addressOf(req), state: "pending", moved: 0n, fee: 0n, feeSun: 0, at: -1 });
    return { txId, expiration, feeLimitSun, signed: { txID: txId, raw_data_hex: "", raw_data: {}, visible: true, signature: [] } };
  }

  async broadcast(_network: Network, tx: PreparedFlush): Promise<void> {
    const entry = this.txs.get(tx.txId)!;
    if (this.broadcastError) {
      if (this.acceptDespiteError) this.accept(tx.txId, entry);
      else this.txs.delete(tx.txId);
      throw this.broadcastError;
    }
    this.accept(tx.txId, entry);
  }

  private accept(txId: string, entry: FakeTx) {
    this.broadcasts.push(txId);
    entry.at = this.now();
    if (this.dropBroadcasts) entry.state = "dropped";
  }

  /** Executes broadcast sweeps: empties the address, records the transfer to the destination, charges the fee. */
  mineSweeps(): number {
    let n = 0;
    for (const [txId, tx] of this.txs) {
      if (tx.state !== "pending" || tx.at < 0) continue;
      n++;
      this.feeBalanceSun -= this.sweepFeeSun;
      tx.feeSun = this.sweepFeeSun;
      if (this.revertSweeps) {
        tx.state = "failed";
        continue;
      }
      tx.state = "success";
      const { amount, fee } = this.outcome(tx.req, tx.address);
      tx.moved = amount;
      tx.fee = fee;
      if (fee > 0n) {
        this.flushTransfer(tx.address, tx.req.collector!, fee, txId, this.now());
        this.feePaid.set(tx.address, (this.feePaid.get(tx.address) ?? 0n) + fee);
      }
      if (tx.moved > 0n) {
        if (tx.req.asset.kind === "trx") this.trxBalances.set(tx.address, 0n);
        else this.flushTransfer(tx.address, tx.req.destination, tx.moved, txId, this.now());
      }
    }
    return n;
  }

  async txStatus(_network: Network, txId: string): Promise<TxStatus> {
    const tx = this.txs.get(txId);
    if (!tx || tx.state === "dropped" || tx.at < 0) return { state: "unknown" };
    if (tx.state === "pending") return { state: "pending" };
    if (tx.state === "failed") return { state: "failed", reason: "REVERT: TG: token did not move", feeSun: tx.feeSun, energyUsed: this.energyPerFlush };
    return { state: "success", moved: tx.moved, fee: tx.fee, feeSun: tx.feeSun, energyUsed: this.energyPerFlush, blockTimestamp: this.now() };
  }

  async solidTime(): Promise<number> {
    return this.chainTime ?? this.now();
  }

  async feeWallet(): Promise<FeeWalletStatus> {
    if (!this.feePayer) throw new Error("FEE_PAYER_PRIVATE_KEY is not set");
    const b = this.feeBalanceSun;
    return {
      address: this.feePayer,
      exists: true,
      balanceSun: b,
      energyAvailable: 0,
      energyPriceSun: this.energyPriceSun,
      tokenBalance: 0n,
      level: b < 25_000_000 ? "empty" : b < 100_000_000 ? "low" : "ok",
    };
  }

  async verifyFactory(network: Network, address: string) {
    if (this.invalidFactory) throw new FactoryVerificationError(`factory ${address} on ${network}: runtime code differs from the artifact`);
    return { implementation: IMPLEMENTATION, cloneCodeHash: CLONE_CODE_HASH };
  }

  async forwarderAddressOnChain(q: { network: Network; factory: string } & ForwarderTerms) {
    return this.addressOf(q);
  }
}

/**
 * In-memory withdrawal port: builds canonical TRC-20 transfer transactions (so tx.ts accepts them), records what was
 * broadcast, and reports the fate a test assigns (success by default).
 */
export class FakeWithdrawalChain implements WithdrawalChain {
  now: () => number = Date.now;
  built: UnsignedTx[] = [];
  broadcasts: SignedTx[] = [];
  /** txId -> fate reported by transferStatus. Unset after a broadcast means success. */
  fates = new Map<string, TransferStatus>();
  broadcastError?: Error;
  /** When set, broadcast() waits for it first (simulates a slow node while something else happens). */
  broadcastGate?: Promise<void>;

  async buildTokenTransfer(p: { network: Network; owner: string; token: string; to: string; amount: bigint; feeLimitSun: number; data: Uint8Array }): Promise<UnsignedTx> {
    const timestamp = this.now();
    const raw = encodeTriggerRaw({
      refBlockBytes: Uint8Array.from([0x12, 0x34]),
      refBlockHash: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
      expiration: timestamp + 60_000,
      timestamp,
      feeLimit: BigInt(p.feeLimitSun),
      owner: p.owner,
      contract: p.token,
      data: p.data,
    });
    const tx: UnsignedTx = { txID: toHex(sha256(raw)), raw_data_hex: toHex(raw), raw_data: { fake: true }, visible: true };
    this.built.push(tx);
    return tx;
  }

  async broadcast(_network: Network, tx: SignedTx): Promise<void> {
    if (this.broadcastGate) await this.broadcastGate;
    if (this.broadcastError) throw this.broadcastError;
    this.broadcasts.push(tx);
  }

  async transferStatus(_network: Network, txId: string): Promise<TransferStatus> {
    const fate = this.fates.get(txId);
    if (fate) return fate;
    return this.broadcasts.some((b) => b.txID === txId) ? { state: "success" } : { state: "unknown" };
  }
}

function toUnits(amount: string): string {
  const [w, f = ""] = amount.split(".");
  return (BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString();
}

/** Env that turns the single-store project into a forwarder-mode project on Nile with the fake factory. */
export const FORWARDER_ENV: Record<string, string> = {
  FEE_PAYER_PRIVATE_KEY: FEE_PAYER_KEY,
  FORWARDER_FACTORY_NILE: FACTORY,
  DEPOSIT_MODE: "forwarder",
};

export async function setup(env: Record<string, string> = {}, opts: { forwarder?: boolean; pushSender?: PushSender } = {}) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const config = loadConfig({
    NETWORK: "nile",
    MERCHANT_ADDRESS: MERCHANT,
    API_SECRET_KEY: API_KEY,
    WEBHOOK_URL: "https://shop.example/webhooks/qirsh",
    WEBHOOK_SECRET,
    PUBLIC_URL: "https://pay.example.com",
    DATABASE_PATH: ":memory:",
    ALLOW_PRIVATE_WEBHOOKS: "true",
    ...(opts.forwarder ? FORWARDER_ENV : {}),
    ...env,
  });
  const db = openDatabase(":memory:");
  const chain = new FakeChain();
  chain.now = () => clock.now;
  const withdrawals = new FakeWithdrawalChain();
  withdrawals.now = () => clock.now;
  const delivered: { url: string; headers: Record<string, string>; body: string }[] = [];
  let webhookStatus = 200;
  const webhookFetch = (async (url: string | URL, init?: RequestInit) => {
    delivered.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response("ok", { status: webhookStatus });
  }) as typeof fetch;

  const built = await buildApp({
    config,
    db,
    transferSource: chain,
    forwarderChain: opts.forwarder ? chain : undefined,
    withdrawalChain: withdrawals,
    rpcFetch: (async () => {
      throw new Error("tests never hit TronGrid");
    }) as typeof fetch,
    webhookFetch,
    now: () => clock.now,
    logger: false,
    pushSender: opts.pushSender,
  });
  if (opts.forwarder) await built.forwarders.refresh();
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
    withdrawals,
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
