/**
 * HD mode (issue #19): derivation, index allocation, sweep plans, the HD signer's refusals, and full sweeps on a fake
 * TRON ledger. No network. Every mnemonic here is made inside the test with generateMnemonic and thrown away.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, promisify } from "node:util";
import { sha256 } from "@noble/hashes/sha2";
import { HDKey } from "@scure/bip32";
import { generateMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, openDatabase, type DB } from "../src/db.js";
import { HdAddressBook, HdAddressError } from "../src/hd-addresses.js";
import { toHex } from "../src/tron/abi.js";
import { addressFromPrivateKey, base58CheckDecode } from "../src/tron/address.js";
import { hdAccountPath, hdAddressPath, hdDepositAddress, HdKeyError, parseAccountXpub } from "../src/tron/hd.js";
import { HdSigner, HdSignerError, tokenTransferData, type HdSignerPolicy } from "../src/tron/hd-signer.js";
import {
  ACCOUNT_CREATION_FEE_SUN,
  bandwidthOf,
  energyWithMargin,
  planHdSweep,
  runHdSweep,
  stakeForEnergy,
  HdPlanError,
  type HdChain,
  type HdPlanInput,
  type HdStep,
  type HdSweepPlan,
} from "../src/tron/hd-sweep.js";
import type { SignedTx, UnsignedTx } from "../src/tron/rpc.js";
import { recoverSignerAddress } from "../src/tron/signer.js";
import { encodeSystemRaw, encodeTriggerRaw, TxVerificationError, type HdSystemTx } from "../src/tron/tx.js";
import { MERCHANT, USDT_NILE } from "./helpers.js";

const NOW = 1_760_000_000_000;
const TOKEN = USDT_NILE;
const WALLET = MERCHANT;
const ATTACKER = "TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC";

function freshSigner(mnemonic = generateMnemonic(wordlist, 128), caps: Partial<HdSignerPolicy["caps"]> = {}) {
  const policy: HdSignerPolicy = {
    projects: new Map([[1, { wallet: WALLET, token: TOKEN }]]),
    caps: { maxActivationSun: 1_000, maxTopupSun: 20_000_000, maxDelegateSun: 20_000_000_000, maxFeeLimitSun: 50_000_000, ...caps },
  };
  return { mnemonic, signer: new HdSigner(mnemonic, policy, { now: () => NOW }) };
}

/** The account key the slow way: private derivation from the seed, for cross-checking the xpub path. */
function privateAddress(mnemonic: string, account: number, index: number): string {
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic));
  return addressFromPrivateKey(root.derive(hdAddressPath(account, index)).privateKey!);
}

// ---------------------------------------------------------------- derivation

describe("HD derivation from an xpub", () => {
  it("matches private derivation from the mnemonic, for the same index every time", () => {
    const { mnemonic, signer } = freshSigner();
    const xpub = signer.xpub(1);
    for (const i of [0, 1, 2, 7, 1000, 2 ** 31 - 1]) {
      const a = hdDepositAddress(xpub, i);
      expect(a).toBe(hdDepositAddress(xpub, i));
      expect(a).toBe(privateAddress(mnemonic, 1, i));
      expect(a).toMatch(/^T[1-9A-HJ-NP-Za-km-z]{33}$/);
    }
    expect(hdDepositAddress(xpub, 0)).not.toBe(hdDepositAddress(xpub, 1));
    expect(signer.feeWallet).toBe(privateAddress(mnemonic, 0, 0));
    // Different accounts never share addresses.
    expect(hdDepositAddress(signer.xpub(2), 0)).not.toBe(hdDepositAddress(xpub, 0));
  });

  it("refuses an xprv, a non-account key, and junk, without echoing the input", () => {
    const mnemonic = generateMnemonic(wordlist, 128);
    const root = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic));
    const account = root.derive(hdAccountPath(1));
    const xprv = account.privateExtendedKey;
    for (const bad of [xprv, root.publicExtendedKey, root.derive("m/44'/195'").publicExtendedKey, account.deriveChild(0).publicExtendedKey, "xpub123", ""]) {
      let err: unknown;
      try {
        parseAccountXpub(bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HdKeyError);
      if (bad) expect(String((err as Error).message)).not.toContain(bad);
    }
    expect(() => hdDepositAddress(account.publicExtendedKey, -1)).toThrow(HdKeyError);
    expect(() => hdDepositAddress(account.publicExtendedKey, 2 ** 31)).toThrow(HdKeyError);
  });
});

// ---------------------------------------------------------------- index allocation

function addProject(db: DB, id: string) {
  db.prepare(
    `INSERT INTO projects (id, name, network, merchant_address, webhook_secret, created_at, updated_at) VALUES (?, ?, 'nile', ?, 'whsec_x', 0, 0)`,
  ).run(id, id, `${WALLET}-${id}`);
}

describe("HD index allocation", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qirsh-hd-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("hands out 0, 1, 2 ... with the derived address, and never reuses an index after a delete or a restart", () => {
    const path = join(dir, "q.db");
    const { signer } = freshSigner();
    let db = openDatabase(path);
    addProject(db, "p1");
    const book = new HdAddressBook(db, () => NOW);
    book.register("p1", "nile", 1, signer.xpub(1));
    const a = [book.allocate("p1", "inv_a"), book.allocate("p1", "inv_b")];
    expect(a.map((x) => x.index)).toEqual([0, 1]);
    expect(a[1]!.address).toBe(hdDepositAddress(signer.xpub(1), 1));
    expect(book.byAddress(a[0]!.address)).toMatchObject({ projectId: "p1", index: 0, invoiceId: "inv_a" });

    // Rows and counters can't be deleted or wound back, even by hand.
    expect(() => db.prepare(`DELETE FROM hd_addresses WHERE idx = 1`).run()).toThrow(/never deleted/);
    expect(() => db.prepare(`UPDATE hd_accounts SET next_index = 0`).run()).toThrow(/only grows/);
    expect(() => db.prepare(`UPDATE hd_accounts SET xpub = 'x'`).run()).toThrow(/fixed/);
    expect(() => db.prepare(`DELETE FROM hd_accounts`).run()).toThrow(/never deleted/);

    // A rolled-back allocation leaves a gap, never a repeat.
    expect(() =>
      db.transaction(() => {
        book.allocate("p1");
        throw new Error("rollback");
      })(),
    ).toThrow("rollback");
    db.close();

    db = openDatabase(path);
    const again = new HdAddressBook(db, () => NOW);
    const next = again.allocate("p1", "inv_c");
    expect(next.index).toBeGreaterThanOrEqual(2);
    const all = db.prepare(`SELECT idx FROM hd_addresses ORDER BY idx`).all() as { idx: number }[];
    expect(new Set(all.map((r) => r.idx)).size).toBe(all.length);
    db.close();
  });

  it("the HD migration is safe to replay (it may be renumbered when it merges)", () => {
    const db = openDatabase(":memory:");
    const v = db.pragma("user_version", { simple: true }) as number;
    db.pragma(`user_version = ${v - 1}`);
    expect(() => migrate(db)).not.toThrow();
    expect(db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'hd_%'`).get()).toEqual({ n: 6 });
    db.close();
  });

  it("binds a project once, and no two projects share an account or an xpub", () => {
    const db = openDatabase(":memory:");
    const { signer } = freshSigner();
    addProject(db, "p1");
    addProject(db, "p2");
    const book = new HdAddressBook(db, () => NOW);
    book.register("p1", "nile", 1, signer.xpub(1));
    expect(book.register("p1", "nile", 1, signer.xpub(1)).account).toBe(1); // idempotent
    expect(() => book.register("p1", "nile", 2, signer.xpub(2))).toThrow(HdAddressError);
    expect(() => book.register("p2", "nile", 1, signer.xpub(1))).toThrow(HdAddressError);
    expect(() => book.register("p2", "nile", 3, signer.xpub(2))).toThrow(/another account/);
    expect(() => book.allocate("nope")).toThrow(/no HD account/);
    db.close();
  });

  it("never gives the same index to two processes allocating at once", async () => {
    const path = join(dir, "race.db");
    const { signer } = freshSigner();
    const db = openDatabase(path);
    addProject(db, "p1");
    new HdAddressBook(db).register("p1", "nile", 1, signer.xpub(1));
    db.close();

    const run = promisify(execFile);
    const workers = 4;
    const each = 25;
    const outs = await Promise.all(
      Array.from({ length: workers }, (_, w) =>
        run(process.execPath, ["--import", "tsx", "test/fixtures/hd-allocate-worker.ts", path, "p1", String(each), `w${w}`], {
          cwd: join(import.meta.dirname, ".."),
        }),
      ),
    );
    const got = outs.flatMap((o) => JSON.parse(o.stdout) as { index: number; address: string }[]);
    expect(got).toHaveLength(workers * each);
    expect(new Set(got.map((g) => g.index)).size).toBe(workers * each);
    expect(new Set(got.map((g) => g.address)).size).toBe(workers * each);
    expect(Math.max(...got.map((g) => g.index))).toBe(workers * each - 1);
    for (const g of got.slice(0, 5)) expect(g.address).toBe(hdDepositAddress(signer.xpub(1), g.index));
  });
});

// ---------------------------------------------------------------- sweep plans

const NET = { totalEnergyLimit: 90_000_000_000, totalEnergyWeight: 9_000_000_000 }; // 10 energy per staked TRX

function planInput(over: Partial<HdPlanInput> = {}): HdPlanInput {
  return {
    deposit: { account: 1, index: 0, address: "TJRabPrwbZy45sbavfcjinPJC18kjpRTv8", activated: false },
    destination: WALLET,
    token: TOKEN,
    amount: 25_000_000n,
    energy: 65_000,
    energyPriceSun: 100,
    feeWallet: { address: ATTACKER, balanceSun: 100_000_000, delegatableEnergySun: 10_000_000_000 },
    network: NET,
    caps: { maxDelegateSun: 20_000_000_000, maxTopupSun: 20_000_000, maxFeeLimitSun: 50_000_000 },
    ...over,
  };
}

describe("HD sweep plan", () => {
  it("activates, delegates, transfers and takes the energy back when there is stake", () => {
    const p = planHdSweep(planInput());
    expect(p.strategy).toBe("delegate");
    expect(p.steps.map((s) => s.kind)).toEqual(["activate", "delegate", "transfer", "undelegate"]);
    const stake = (p.steps[1] as Extract<HdStep, { kind: "delegate" }>).balanceSun;
    // 65,000 energy plus 30%, at 10 energy per TRX.
    expect(stake).toBe(8_450_000_000);
    expect(stake / 1e6 * 10).toBeGreaterThanOrEqual(65_000);
    expect(p.maxTrxSpentSun).toBe(ACCOUNT_CREATION_FEE_SUN + 1);
  });

  it("skips activation for an activated address", () => {
    const p = planHdSweep(planInput({ deposit: { ...planInput().deposit, activated: true } }));
    expect(p.steps.map((s) => s.kind)).toEqual(["delegate", "transfer", "undelegate"]);
    expect(p.maxTrxSpentSun).toBe(0);
  });

  it("falls back to a top-up and a return when the stake is short", () => {
    const p = planHdSweep(planInput({ feeWallet: { address: ATTACKER, balanceSun: 100_000_000, delegatableEnergySun: 1_000_000 } }));
    expect(p.strategy).toBe("topup");
    expect(p.steps.map((s) => s.kind)).toEqual(["topup", "transfer", "return"]);
    expect((p.steps[0] as Extract<HdStep, { kind: "topup" }>).amountSun).toBe(8_450_000);
  });

  it("never delegates below 1 TRX, and refuses what it cannot pay", () => {
    expect(stakeForEnergy(1n, NET.totalEnergyLimit, NET.totalEnergyWeight)).toBe(1_000_000);
    expect(energyWithMargin(65_000)).toBe(84_500n);
    expect(() => planHdSweep(planInput({ amount: 0n }))).toThrow(HdPlanError);
    expect(() => planHdSweep(planInput({ energy: 1_000_000 }))).toThrow(/fee limit/);
    expect(() => planHdSweep(planInput({ destination: ATTACKER }))).toThrow(/project wallet/);
    expect(() =>
      planHdSweep(planInput({ feeWallet: { address: ATTACKER, balanceSun: 1_000, delegatableEnergySun: 0 } })),
    ).toThrow(/cannot pay/);
  });
});

// ---------------------------------------------------------------- a fake TRON ledger

type Pending =
  | { kind: "trx"; owner: string; to: string; amount: number }
  | { kind: "delegate" | "undelegate"; owner: string; receiver: string; balance: number }
  | { kind: "token"; owner: string; token: string; to: string; amount: bigint; feeLimit: number };

/**
 * Just enough of TRON for a sweep: activation and its fee, 600 free bandwidth a day, DelegateResource energy, energy
 * burned at 100 sun, USDT balances. Every broadcast must carry a signature that recovers to the owner.
 */
class FakeTron implements HdChain {
  trx = new Map<string, number>();
  usdt = new Map<string, bigint>();
  activated = new Set<string>();
  stake = new Map<string, number>(); // staked sun available to lend
  lent = new Map<string, number>(); // receiver -> delegated sun
  usedBandwidth = new Map<string, number>();
  burned = 0;
  pending = new Map<string, Pending>();
  confirmed = new Set<string>();
  /** Lets a test swap what the "node" builds. */
  tamper?: (p: Pending) => Pending;
  private n = 0;

  energyOf(stakeSun: number) {
    return Math.floor((stakeSun / 1e6) * (NET.totalEnergyLimit / NET.totalEnergyWeight));
  }
  transferEnergy(to: string) {
    return (this.usdt.get(to) ?? 0n) > 0n ? 65_000 : 130_000;
  }

  private header() {
    this.n++;
    return {
      refBlockBytes: Uint8Array.of(0, this.n & 0xff),
      refBlockHash: Uint8Array.from({ length: 8 }, (_, i) => (this.n + i) & 0xff),
      timestamp: NOW,
      expiration: NOW + 60_000,
    };
  }
  private make(p: Pending): UnsignedTx {
    const q = this.tamper ? this.tamper(p) : p;
    const h = this.header();
    let raw: Uint8Array;
    if (q.kind === "token") {
      raw = encodeTriggerRaw({ ...h, feeLimit: BigInt(q.feeLimit), owner: q.owner, contract: q.token, data: tokenTransferData(q.to, q.amount) });
    } else {
      const t: HdSystemTx =
        q.kind === "trx"
          ? { kind: "trx", owner: q.owner, to: q.to, amountSun: q.amount }
          : { kind: q.kind, owner: q.owner, receiver: q.receiver, balanceSun: q.balance };
      raw = encodeSystemRaw(h, t);
    }
    const txID = toHex(sha256(raw));
    this.pending.set(txID, q);
    return { txID, raw_data_hex: toHex(raw), raw_data: {}, visible: true };
  }

  async buildTrxTransfer(from: string, to: string, amountSun: number) {
    return this.make({ kind: "trx", owner: from, to, amount: amountSun });
  }
  async buildDelegate(from: string, receiver: string, balanceSun: number) {
    return this.make({ kind: "delegate", owner: from, receiver, balance: balanceSun });
  }
  async buildUndelegate(from: string, receiver: string, balanceSun: number) {
    return this.make({ kind: "undelegate", owner: from, receiver, balance: balanceSun });
  }
  async buildTokenTransfer(from: string, token: string, to: string, amount: bigint, feeLimitSun: number) {
    return this.make({ kind: "token", owner: from, token, to, amount, feeLimit: feeLimitSun });
  }
  async trxBalanceSun(a: string) {
    return this.trx.get(a) ?? 0;
  }
  async freeBandwidth(a: string) {
    return this.activated.has(a) ? Math.max(0, 600 - (this.usedBandwidth.get(a) ?? 0)) : 0;
  }
  async bandwidthPriceSun() {
    return 1_000;
  }
  async waitConfirmed(txId: string) {
    if (!this.confirmed.has(txId)) throw new Error("not confirmed");
  }

  private pay(a: string, sun: number) {
    const bal = this.trx.get(a) ?? 0;
    if (bal < sun) throw new Error(`balance is not sufficient at ${a}`);
    this.trx.set(a, bal - sun);
  }
  private bandwidth(owner: string, rawLen: number) {
    const bw = bandwidthOf(rawLen);
    const used = this.usedBandwidth.get(owner) ?? 0;
    if (used + bw <= 600) this.usedBandwidth.set(owner, used + bw);
    else {
      this.pay(owner, bw * 1_000);
      this.burned += bw * 1_000;
    }
  }

  async broadcast(tx: SignedTx) {
    const p = this.pending.get(tx.txID);
    if (!p) throw new Error("unknown transaction");
    expect(recoverSignerAddress(tx.txID, tx.signature[0]!)).toBe(p.owner);
    if (!this.activated.has(p.owner)) throw new Error("account does not exist");
    const rawLen = tx.raw_data_hex.length / 2;
    if (p.kind === "trx") {
      if (!this.activated.has(p.to)) {
        this.pay(p.owner, ACCOUNT_CREATION_FEE_SUN);
        this.burned += ACCOUNT_CREATION_FEE_SUN;
        this.activated.add(p.to);
      } else this.bandwidth(p.owner, rawLen);
      this.pay(p.owner, p.amount);
      this.trx.set(p.to, (this.trx.get(p.to) ?? 0) + p.amount);
    } else if (p.kind === "delegate") {
      if (!this.activated.has(p.receiver)) throw new Error("receiver not activated");
      if (p.balance < 1_000_000) throw new Error("delegate at least 1 TRX");
      const s = this.stake.get(p.owner) ?? 0;
      if (s < p.balance) throw new Error("not enough stake");
      this.bandwidth(p.owner, rawLen);
      this.stake.set(p.owner, s - p.balance);
      this.lent.set(p.receiver, (this.lent.get(p.receiver) ?? 0) + p.balance);
    } else if (p.kind === "undelegate") {
      const l = this.lent.get(p.receiver) ?? 0;
      if (l < p.balance) throw new Error("not delegated");
      this.bandwidth(p.owner, rawLen);
      this.lent.set(p.receiver, l - p.balance);
      this.stake.set(p.owner, (this.stake.get(p.owner) ?? 0) + p.balance);
    } else {
      this.bandwidth(p.owner, rawLen);
      const need = this.transferEnergy(p.to);
      const free = this.energyOf(this.lent.get(p.owner) ?? 0);
      const burn = Math.max(0, need - free) * 100;
      if (burn > p.feeLimit) throw new Error("OUT_OF_ENERGY");
      this.pay(p.owner, burn);
      this.burned += burn;
      const bal = this.usdt.get(p.owner) ?? 0n;
      if (bal < p.amount) throw new Error("REVERT");
      this.usdt.set(p.owner, bal - p.amount);
      this.usdt.set(p.to, (this.usdt.get(p.to) ?? 0n) + p.amount);
    }
    this.confirmed.add(tx.txID);
  }
}

function ledgerFor(signer: HdSigner, stakeSun: number) {
  const chain = new FakeTron();
  chain.activated.add(signer.feeWallet);
  chain.trx.set(signer.feeWallet, 100_000_000);
  chain.stake.set(signer.feeWallet, stakeSun);
  chain.activated.add(WALLET);
  chain.usdt.set(WALLET, 1n); // the project wallet already holds USDT
  return chain;
}

async function planFor(chain: FakeTron, signer: HdSigner, index: number): Promise<HdSweepPlan> {
  const address = hdDepositAddress(signer.xpub(1), index);
  return planHdSweep({
    deposit: { account: 1, index, address, activated: chain.activated.has(address) },
    destination: WALLET,
    token: TOKEN,
    amount: chain.usdt.get(address) ?? 0n,
    energy: chain.transferEnergy(WALLET),
    energyPriceSun: 100,
    feeWallet: { address: signer.feeWallet, balanceSun: chain.trx.get(signer.feeWallet)!, delegatableEnergySun: chain.stake.get(signer.feeWallet)! },
    network: NET,
    caps: { maxDelegateSun: 20_000_000_000, maxTopupSun: 20_000_000, maxFeeLimitSun: 50_000_000 },
  });
}

describe("HD sweep on a fake ledger", () => {
  it("delegate strategy: moves all the USDT, burns only the activation, and takes the whole stake back", async () => {
    const { signer } = freshSigner();
    const chain = ledgerFor(signer, 10_000_000_000);
    const dep = hdDepositAddress(signer.xpub(1), 3);
    chain.usdt.set(dep, 25_000_000n);

    const plan = await planFor(chain, signer, 3);
    expect(plan.strategy).toBe("delegate");
    const res = await runHdSweep(plan, chain, signer);
    expect(res.txIds.map((t) => t.kind)).toEqual(["activate", "delegate", "transfer", "undelegate"]);
    expect(chain.usdt.get(dep)).toBe(0n);
    expect(chain.usdt.get(WALLET)).toBe(25_000_001n);
    expect(chain.lent.get(dep)).toBe(0);
    expect(chain.stake.get(signer.feeWallet)).toBe(10_000_000_000);
    expect(chain.trx.get(dep)).toBe(1); // the activation sun
    expect(chain.burned).toBe(ACCOUNT_CREATION_FEE_SUN);
  });

  it("top-up strategy: pays the energy in TRX and sends the leftover back, leaving nothing at the address", async () => {
    const { signer } = freshSigner();
    const chain = ledgerFor(signer, 0);
    const dep = hdDepositAddress(signer.xpub(1), 4);
    chain.usdt.set(dep, 7_000_000n);

    const plan = await planFor(chain, signer, 4);
    expect(plan.strategy).toBe("topup");
    const res = await runHdSweep(plan, chain, signer);
    expect(res.txIds.map((t) => t.kind)).toEqual(["topup", "transfer", "return"]);
    expect(chain.usdt.get(dep)).toBe(0n);
    expect(chain.trx.get(dep)).toBe(0);
    // Burned: activation, 65,000 energy, and the return's own bandwidth. The rest came back.
    expect(chain.burned).toBeGreaterThan(ACCOUNT_CREATION_FEE_SUN + 6_500_000);
    expect(chain.burned).toBeLessThan(ACCOUNT_CREATION_FEE_SUN + 6_500_000 + 300_000);
    expect(chain.trx.get(signer.feeWallet)! + chain.burned).toBe(100_000_000);
  });

  it("takes the stake back even when the transfer fails", async () => {
    const { signer } = freshSigner();
    const chain = ledgerFor(signer, 10_000_000_000);
    const dep = hdDepositAddress(signer.xpub(1), 5);
    chain.usdt.set(dep, 5_000_000n);
    const plan = await planFor(chain, signer, 5);
    chain.usdt.set(dep, 0n); // the balance moved before the sweep ran: the transfer reverts
    await expect(runHdSweep(plan, chain, signer)).rejects.toThrow("REVERT");
    expect(chain.lent.get(dep)).toBe(0);
    expect(chain.stake.get(signer.feeWallet)).toBe(10_000_000_000);
  });

  it("refuses a node that swaps the destination, the amount or the owner", async () => {
    const { signer } = freshSigner();
    for (const tamper of [
      (p: Pending) => (p.kind === "token" ? { ...p, to: ATTACKER } : p),
      (p: Pending) => (p.kind === "delegate" ? { ...p, balance: p.balance + 1 } : p),
      (p: Pending) => (p.kind === "trx" ? { ...p, to: ATTACKER } : p),
    ]) {
      const chain = ledgerFor(signer, 10_000_000_000);
      const dep = hdDepositAddress(signer.xpub(1), 6);
      chain.usdt.set(dep, 5_000_000n);
      const plan = await planFor(chain, signer, 6);
      chain.tamper = tamper;
      await expect(runHdSweep(plan, chain, signer)).rejects.toThrow(TxVerificationError);
      expect(chain.usdt.get(dep)).toBe(5_000_000n);
    }
  });
});

// ---------------------------------------------------------------- the signer's own checks

describe("HdSigner refusals", () => {
  async function setupPlan() {
    const { mnemonic, signer } = freshSigner();
    const chain = ledgerFor(signer, 10_000_000_000);
    const dep = hdDepositAddress(signer.xpub(1), 9);
    chain.usdt.set(dep, 5_000_000n);
    const plan = await planFor(chain, signer, 9);
    return { mnemonic, signer, chain, plan, dep };
  }
  const errors: unknown[] = [];
  function refuse(fn: () => unknown, kind: new (...a: never[]) => Error = HdSignerError) {
    let err: unknown;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    errors.push(err);
    expect(err).toBeInstanceOf(kind);
  }

  it("refuses a destination that is not the project wallet, even when the server plans it", async () => {
    const { signer, chain, plan, dep } = await setupPlan();
    const evil: HdSweepPlan = {
      ...plan,
      destination: ATTACKER,
      steps: plan.steps.map((s) => (s.kind === "transfer" ? { ...s, to: ATTACKER } : s)),
    };
    const step = evil.steps.find((s) => s.kind === "transfer")! as Extract<HdStep, { kind: "transfer" }>;
    const tx = await chain.buildTokenTransfer(dep, TOKEN, ATTACKER, step.amount, step.feeLimitSun);
    refuse(() => signer.signStep(evil, step, tx));
    // Another token, same wallet.
    const other = { ...step, token: ATTACKER, to: WALLET };
    refuse(() => signer.signStep({ ...plan, steps: [other] }, other, tx));
  });

  it("refuses caps, locks, unknown accounts, a wrong index, a step outside the plan and an unverified build", async () => {
    const { signer, chain, plan, dep } = await setupPlan();
    const fw = signer.feeWallet;
    // Delegation above the cap.
    const big: HdStep = { kind: "delegate", from: fw, to: dep, balanceSun: 30_000_000_000 };
    const bigTx = chain_sync(chain, { kind: "delegate", owner: fw, receiver: dep, balance: 30_000_000_000 });
    refuse(() => signer.signStep({ ...plan, steps: [big] }, big, bigTx), TxVerificationError);
    expect((errors.at(-1) as Error).message).toMatch(/above the cap/);
    // TRX transfer above the top-up cap.
    const topup: HdStep = { kind: "topup", from: fw, to: dep, amountSun: 50_000_000 };
    refuse(() => signer.signStep({ ...plan, steps: [topup] }, topup, chain_sync(chain, { kind: "trx", owner: fw, to: dep, amount: 50_000_000 })), TxVerificationError);
    expect((errors.at(-1) as Error).message).toMatch(/above the cap/);
    // A locked delegation: field 5 (lock) set, so the rebuild differs.
    const del = plan.steps.find((s) => s.kind === "delegate")! as Extract<HdStep, { kind: "delegate" }>;
    const locked = lockedDelegate(fw, dep, del.balanceSun);
    refuse(() => signer.signStep(plan, del, locked), TxVerificationError);
    expect((errors.at(-1) as Error).message).toMatch(/differs/);
    // An account the signer does not know.
    refuse(() => signer.signStep({ ...plan, deposit: { ...plan.deposit, account: 2, address: hdDepositAddress(signer.xpub(2), 9) } }, del, locked));
    // An index whose address is not the plan's address.
    refuse(() => signer.signStep({ ...plan, deposit: { ...plan.deposit, index: 10 } }, del, locked));
    // A step that is not in the plan.
    refuse(() => signer.signStep(plan, { ...del }, locked));
    // A return to anywhere but the fee wallet.
    const ret: HdStep = { kind: "return", from: dep, to: ATTACKER, maxSun: 1_000_000 };
    refuse(() => signer.signStep({ ...plan, steps: [ret] }, ret, chain_sync(chain, { kind: "trx", owner: dep, to: ATTACKER, amount: 1_000 }), { returnAmountSun: 1_000 }));
    // A tampered raw (txID no longer matches).
    const good = chain_sync(chain, { kind: "delegate", owner: fw, receiver: dep, balance: del.balanceSun });
    refuse(() => signer.signStep(plan, del, { ...good, raw_data_hex: good.raw_data_hex.replace(/.$/, "0") }), TxVerificationError);
  });

  it("refuses an invalid mnemonic, never exports keys, and no error or dump contains the mnemonic", async () => {
    const { mnemonic, signer } = await setupPlan();
    refuse(() => new HdSigner(mnemonic.split(" ").reverse().join(" ") + " zoo", { projects: new Map(), caps: { maxActivationSun: 1, maxTopupSun: 1, maxDelegateSun: 1, maxFeeLimitSun: 1 } }));
    refuse(() => signer.xpub(0));
    const root = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic));
    const secrets = [mnemonic, root.privateExtendedKey, root.derive(hdAccountPath(1)).privateExtendedKey, toHex(root.derive(hdAddressPath(1, 9)).privateKey!)];
    const dumps = [
      JSON.stringify(signer),
      inspect(signer, { showHidden: true, depth: 10 }),
      String(signer),
      JSON.stringify(Object.getOwnPropertyNames(Object.getPrototypeOf(signer))),
      ...errors.map((e) => `${(e as Error).message}\n${(e as Error).stack}`),
    ];
    const words = mnemonic.split(" ");
    for (const d of dumps) {
      for (const s of secrets) expect(d).not.toContain(s);
      // No run of three mnemonic words in a row.
      for (let i = 0; i + 2 < words.length; i++) expect(d).not.toContain(words.slice(i, i + 3).join(" "));
    }
    expect(Object.keys(signer)).toEqual(["feeWallet"]);
  });
});

/** Builds a node-style tx synchronously through the ledger (the build methods are async only for the port). */
function chain_sync(chain: FakeTron, p: Pending): UnsignedTx {
  return (chain as unknown as { make(p: Pending): UnsignedTx }).make(p);
}

/** Minimal protobuf writer for hand-built hostile transactions. */
function pb(fields: [number, bigint | Uint8Array][]): Uint8Array {
  const out: number[] = [];
  const varint = (v: bigint) => {
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
  };
  for (const [n, v] of fields) {
    if (typeof v === "bigint") {
      varint(BigInt(n << 3));
      varint(v);
    } else {
      varint(BigInt((n << 3) | 2));
      varint(BigInt(v.length));
      out.push(...v);
    }
  }
  return Uint8Array.from(out);
}

/** A DelegateResource with lock = true and a lock period: tx.ts must refuse it. */
function lockedDelegate(owner: string, receiver: string, balance: number): UnsignedTx {
  const param = pb([
    [1, base58CheckDecode(owner)],
    [2, 1n],
    [3, BigInt(balance)],
    [4, base58CheckDecode(receiver)],
    [5, 1n],
    [6, 86_400n],
  ]);
  const any = pb([
    [1, new TextEncoder().encode("type.googleapis.com/protocol.DelegateResourceContract")],
    [2, param],
  ]);
  const raw = pb([
    [1, Uint8Array.of(0, 1)],
    [4, new Uint8Array(8)],
    [8, BigInt(NOW + 60_000)],
    [11, pb([[1, 57n], [2, any]])],
    [14, BigInt(NOW)],
  ]);
  return { txID: toHex(sha256(raw)), raw_data_hex: toHex(raw), raw_data: {}, visible: true };
}
