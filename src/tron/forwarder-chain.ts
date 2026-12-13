/**
 * The port the watcher and the sweeper use to talk to the forwarder contracts. They never see protobuf or HTTP.
 * `TronForwarderChain` implements it with TronRpc + TronSigner + the committed artifact; tests use FakeChain.
 *
 * Reading needs no key: balances, transaction status, chain time and factory verification work without a fee payer.
 * Only estimateFlush / prepareFlush / broadcast need one.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3";
import type { Config, Network } from "../config.js";
import { evmToTron, tronToEvm } from "./address.js";
import {
  bytesEqual,
  concatBytes,
  decodeAddress,
  decodeUint,
  decodeUintArray,
  encodeAddress,
  encodeAddressArray,
  encodeArgs,
  encodeBytes32,
  encodeUint,
  fromHex,
  toHex,
} from "./abi.js";
import { forwardersArtifact } from "./artifact.js";
import {
  FORWARDER_VERSION,
  assertCanonicalTerms,
  cloneCodeHash as localCloneCodeHash,
  forwarderAddress as localForwarderAddress,
  type ForwarderTerms,
} from "./create2.js";
import { TronRpc, TronRpcError, type SignedTx } from "./rpc.js";
import { TronSigner } from "./signer.js";
import { verifyDeployTx, verifyTriggerTx } from "./tx.js";

export type Asset = { kind: "token"; contract: string } | { kind: "trx" };

/**
 * A flush of one deposit address. The terms (destination, collector, feeToken, fee, salt) are the invoice's
 * snapshot: they are what the address was derived from, so nothing else can be flushed with them.
 */
export interface FlushRequest extends ForwarderTerms {
  network: Network;
  /** invoice.forwarder_factory */
  factory: string;
  asset: Asset;
}

export interface FlushEstimate {
  energy: number;
  /** energy × energy price, sun. */
  feeSun: number;
  /** Sun per energy unit used for feeSun. */
  energyPriceSun: number;
  /** What the flush would send to the destination (first return value). */
  amount: bigint;
  /** What the flush would send to the fee collector (second return value; always 0 for TRX and other tokens). */
  fee: bigint;
}
export interface PreparedFlush {
  txId: string;
  expiration: number;
  feeLimitSun: number;
  signed: SignedTx;
}

export type TxStatus =
  | { state: "pending" }
  /** `moved` reached the destination, `fee` reached the fee collector; the address lost moved + fee. */
  /** `deployed`: the receipt holds the factory's ForwarderDeployed log for this address (a first sweep), else false. */
  | { state: "success"; moved: bigint; fee: bigint; feeSun: number; energyUsed: number; blockTimestamp: number; deployed?: boolean }
  | { state: "failed"; reason: string; feeSun: number; energyUsed: number }
  | { state: "unknown" };

export interface FeeWalletStatus {
  address: string;
  exists: boolean;
  balanceSun: number;
  energyAvailable: number;
  energyPriceSun: number;
  /** Balance of the network's payment token. Should be 0: the fee wallet is not a place to keep funds. */
  tokenBalance: bigint;
  level: "ok" | "low" | "empty";
  /** Staked and delegated resources (Stake 2.0). Absent when the node did not report them. */
  resources?: FeeWalletResources;
}

export interface FeeWalletResources {
  /** Energy per day from staking and delegations to this wallet, and what is used of it now. */
  energyLimit: number;
  energyUsed: number;
  /** Staked bandwidth per day, and what is used of it. */
  bandwidthLimit: number;
  bandwidthUsed: number;
  /** Free bandwidth every activated account gets per day (about 600 bytes), and what is used of it. */
  freeBandwidthLimit: number;
  freeBandwidthUsed: number;
  /** TRX the wallet staked for itself, per resource, in sun. */
  stakedEnergySun: number;
  stakedBandwidthSun: number;
  /** TRX behind resources other accounts delegated to this wallet, in sun. */
  delegatedInEnergySun: number;
  delegatedInBandwidthSun: number;
  /** TRX behind resources this wallet delegated away, in sun. */
  delegatedOutEnergySun: number;
  delegatedOutBandwidthSun: number;
}

export interface ForwarderChain {
  /** A fee payer's address (any network), or undefined when no key is configured at all. */
  readonly feePayer?: string;
  /** The fee payer that signs for `network`, or undefined when that network has no key. */
  feePayerFor(network: Network): string | undefined;
  /** Fee each deposit address has already paid (factory lens). 0 for an address that is not deployed yet. */
  feesPaid(q: { network: Network; factory: string; forwarders: string[]; solid: boolean }): Promise<bigint[]>;
  /** Token balances through the factory lens, one constant call per call (callers chunk). Throws on a revert. */
  balances(q: { network: Network; factory: string; token: string; holders: string[]; solid: boolean }): Promise<bigint[]>;
  /** Dry run with the fee payer as caller. A revert is returned, not thrown. */
  estimateFlush(req: FlushRequest): Promise<({ ok: true } & FlushEstimate) | { ok: false; reason: string }>;
  /** Build, verify, sign. Nothing is sent. */
  prepareFlush(req: FlushRequest, feeLimitSun: number): Promise<PreparedFlush>;
  /** Send a prepared transaction. Throws TronRpcError; `retryable` means "fate unknown". */
  broadcast(network: Network, tx: PreparedFlush): Promise<void>;
  txStatus(network: Network, txId: string, expect: { factory: string; forwarder: string; asset: Asset }): Promise<TxStatus>;
  /** Timestamp of the latest solidified block (chain time, not the server clock). */
  solidTime(network: Network): Promise<number>;
  /** Cached for 30 s. Throws when no fee payer is configured. */
  feeWallet(network: Network): Promise<FeeWalletStatus>;
  /** Checks the factory on-chain against the artifact (section 5.4). Throws FactoryVerificationError. */
  verifyFactory(network: Network, address: string): Promise<{ implementation: string; cloneCodeHash: string }>;
  /** factory.forwarderAddress(terms) read from the solidity node (requirements check). */
  forwarderAddressOnChain(q: { network: Network; factory: string } & ForwarderTerms): Promise<string>;
}

export class FactoryVerificationError extends Error {
  override name = "FactoryVerificationError";
}

/** keccak256("Flushed(address,address,address,uint256,uint256)"): data is (amount to destination, fee to collector). */
export const FLUSHED_TOPIC = toHex(keccak_256(new TextEncoder().encode("Flushed(address,address,address,uint256,uint256)")));
/** keccak256 of the factory's ForwarderDeployed event: topic 1 is the deposit address. */
export const DEPLOYED_TOPIC = toHex(keccak_256(new TextEncoder().encode("ForwarderDeployed(address,address,address,address,uint256,bytes32)")));
const ZERO_WORD = "0".repeat(64);
const ZERO_ADDRESS = new Uint8Array(20);

const addressWord = (a: string) => toHex(encodeAddress(a));

/** The five ABI words every factory entry point starts with: destination, collector, feeToken, fee, salt. */
export function termsWords(t: ForwarderTerms): Uint8Array[] {
  assertCanonicalTerms(t);
  return [
    encodeAddress(t.destination),
    encodeAddress(t.collector ?? ZERO_ADDRESS),
    encodeAddress(t.feeToken ?? ZERO_ADDRESS),
    encodeUint(t.fee),
    encodeBytes32(t.salt),
  ];
}

const TERMS_SIG = "address,address,address,uint256,bytes32";

/** ABI call data for a flush of `req` (flush for a token, flushTRX for TRX). */
export function flushCallData(req: FlushRequest): { signature: string; parameter: Uint8Array; data: Uint8Array } {
  const factory = forwardersArtifact().contracts.TronGateForwarderFactory.methodIdentifiers;
  if (req.asset.kind === "token") {
    const signature = `flush(${TERMS_SIG},address)`;
    const parameter = encodeArgs([...termsWords(req), encodeAddress(req.asset.contract)]);
    return { signature, parameter, data: concatBytes(fromHex(factory[signature]!), parameter) };
  }
  const signature = `flushTRX(${TERMS_SIG})`;
  const parameter = encodeArgs(termsWords(req));
  return { signature, parameter, data: concatBytes(fromHex(factory[signature]!), parameter) };
}

/** Zeroes the immutable ranges so code from the chain can be compared with solc's output. */
function maskImmutables(code: Uint8Array, ranges: { start: number; length: number }[]): Uint8Array {
  const out = Uint8Array.from(code);
  for (const r of ranges) out.fill(0, r.start, r.start + r.length);
  return out;
}

/** Every code reference of each named immutable must equal its expected word; unknown immutables fail closed. */
function checkImmutables(
  code: Uint8Array,
  immutables: Record<string, { start: number; length: number }[]>,
  expected: Record<string, Uint8Array>,
  fail: (m: string) => never,
): void {
  const names = Object.keys(immutables).sort();
  if (names.join(",") !== Object.keys(expected).sort().join(",")) fail(`unexpected immutables in the artifact: ${names.join(", ")}`);
  for (const name of names) {
    const want = expected[name]!;
    for (const r of immutables[name]!) {
      if (r.length !== want.length || r.start + r.length > code.length) fail(`immutable ${name} at ${r.start} is out of range`);
      if (!bytesEqual(code.subarray(r.start, r.start + r.length), want)) fail(`immutable ${name} at code offset ${r.start} does not hold the expected value`);
    }
  }
}

export interface TronForwarderChainOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** Per-network RPC override (tests). */
  rpcFor?: (network: Network) => TronRpc;
  /** Only flush through factories the gateway registered (forwarder_factories). Checked before signing. */
  isKnownFactory?: (network: Network, address: string) => boolean;
}

export class TronForwarderChain implements ForwarderChain {
  readonly feePayer?: string;
  /** One signer per network (several networks share one when only the general key is set). */
  private readonly signers = new Map<Network, TronSigner>();
  private readonly rpcs = new Map<Network, TronRpc>();
  private readonly feeCache = new Map<Network, { at: number; value: FeeWalletStatus }>();
  private readonly now: () => number;

  constructor(
    private readonly config: Config,
    private readonly opts: TronForwarderChainOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    const byAddress = new Map<string, TronSigner>();
    for (const [network, fp] of Object.entries(config.forwarder.feePayers) as [Network, NonNullable<Config["forwarder"]["feePayer"]>][]) {
      let signer = byAddress.get(fp.address);
      if (!signer) {
        signer = new TronSigner(fp.privateKey());
        if (signer.address !== fp.address) throw new Error("fee payer key does not match its address");
        byAddress.set(fp.address, signer);
      }
      this.signers.set(network, signer);
    }
    this.feePayer = (config.forwarder.feePayer ?? Object.values(config.forwarder.feePayers)[0])?.address;
  }

  feePayerFor(network: Network): string | undefined {
    return this.signers.get(network)?.address;
  }

  rpc(network: Network): TronRpc {
    if (this.opts.rpcFor) return this.opts.rpcFor(network);
    let rpc = this.rpcs.get(network);
    if (!rpc) {
      rpc = new TronRpc(this.config.networks[network].apiUrl, {
        apiKey: network === "mainnet" ? this.config.tronGridApiKey : undefined,
        fetch: this.opts.fetch,
        now: this.now,
      });
      this.rpcs.set(network, rpc);
    }
    return rpc;
  }

  private requireSigner(network: Network): TronSigner {
    const signer = this.signers.get(network);
    if (!signer) throw new Error(`FEE_PAYER_PRIVATE_KEY is not set (no fee payer key for ${network})`);
    return signer;
  }

  async feesPaid(q: { network: Network; factory: string; forwarders: string[]; solid: boolean }): Promise<bigint[]> {
    if (q.forwarders.length === 0) return [];
    const res = await this.rpc(q.network).callConstant({
      owner: q.factory,
      contract: q.factory,
      selector: "feesPaid(address[])",
      parameter: toHex(encodeArgs([{ dynamic: encodeAddressArray(q.forwarders) }])),
      solid: q.solid,
    });
    if (!res.ok) throw new Error(`fee lens reverted: ${res.revertReason ?? "unknown reason"}`);
    const values = decodeUintArray(res.result);
    if (values.length !== q.forwarders.length) throw new Error("fee lens returned the wrong number of values");
    return values;
  }

  async balances(q: { network: Network; factory: string; token: string; holders: string[]; solid: boolean }): Promise<bigint[]> {
    if (q.holders.length === 0) return [];
    const res = await this.rpc(q.network).callConstant({
      owner: q.factory,
      contract: q.factory,
      selector: "balancesOf(address,address[])",
      parameter: toHex(encodeArgs([encodeAddress(q.token), { dynamic: encodeAddressArray(q.holders) }])),
      solid: q.solid,
    });
    if (!res.ok) throw new Error(`balance lens reverted: ${res.revertReason ?? "unknown reason"}`);
    const values = decodeUintArray(res.result);
    if (values.length !== q.holders.length) throw new Error("balance lens returned the wrong number of balances");
    return values;
  }

  async estimateFlush(req: FlushRequest): Promise<({ ok: true } & FlushEstimate) | { ok: false; reason: string }> {
    const signer = this.requireSigner(req.network);
    const call = flushCallData(req);
    const rpc = this.rpc(req.network);
    const res = await rpc.callConstant({ owner: signer.address, contract: req.factory, selector: call.signature, parameter: toHex(call.parameter) });
    if (!res.ok) return { ok: false, reason: res.revertReason ?? "reverted" };
    const energyPriceSun = await rpc.energyPriceSun();
    // flush returns (amount, feeTaken); flushTRX returns only the amount.
    const fee = req.asset.kind === "token" ? decodeUint(res.result, 1) : 0n;
    return { ok: true, energy: res.energyUsed, energyPriceSun, feeSun: res.energyUsed * energyPriceSun, amount: decodeUint(res.result), fee };
  }

  async prepareFlush(req: FlushRequest, feeLimitSun: number): Promise<PreparedFlush> {
    const signer = this.requireSigner(req.network);
    if (this.opts.isKnownFactory && !this.opts.isKnownFactory(req.network, req.factory)) {
      throw new Error(`factory ${req.factory} is not a verified factory on ${req.network}`);
    }
    const call = flushCallData(req);
    const unsigned = await this.rpc(req.network).buildTrigger({
      owner: signer.address,
      contract: req.factory,
      selector: call.signature,
      parameter: toHex(call.parameter),
      feeLimitSun,
    });
    const verified = verifyTriggerTx(unsigned, {
      owner: signer.address,
      contract: req.factory,
      data: call.data,
      feeLimitSun,
      maxFeeLimitSun: this.config.forwarder.sweepFeeLimitSun,
      now: this.now(),
    });
    const signed = signer.sign(verified);
    return { txId: signed.txID.toLowerCase(), expiration: verified.expiration, feeLimitSun, signed };
  }

  async broadcast(network: Network, tx: PreparedFlush): Promise<void> {
    await this.rpc(network).broadcast(tx.signed);
  }

  async txStatus(network: Network, txId: string, expect: { factory: string; forwarder: string; asset: Asset }): Promise<TxStatus> {
    const rpc = this.rpc(network);
    const info = await rpc.transactionInfo(txId, true);
    if (!info) {
      const pending = await rpc.transactionInfo(txId, false);
      return pending ? { state: "pending" } : { state: "unknown" };
    }
    if (info.result !== "SUCCESS") {
      return { state: "failed", reason: [info.result, info.revertReason].filter(Boolean).join(": "), feeSun: info.feeSun, energyUsed: info.energyUsed };
    }
    const tokenWord = expect.asset.kind === "token" ? addressWord(expect.asset.contract) : ZERO_WORD;
    const forwarderWord = addressWord(expect.forwarder);
    // Only the Flushed log of the expected factory, forwarder and token counts. A re-entering token can make the
    // factory emit two logs for the same money, so the first match is taken, never the sum.
    const log = info.logs.find(
      (l) => l.address === expect.factory && l.topics[0] === FLUSHED_TOPIC && l.topics[1] === forwarderWord && l.topics[3] === tokenWord,
    );
    const ok = log !== undefined && /^[0-9a-f]{128}/.test(log.data);
    const moved = ok ? decodeUint(log.data.slice(0, 64)) : 0n;
    const fee = ok ? decodeUint(log.data.slice(64, 128)) : 0n;
    // A first sweep deploys the forwarder in the same transaction; later sweeps of the address are flush-only.
    const deployed = info.logs.some((l) => l.address === expect.factory && l.topics[0] === DEPLOYED_TOPIC && l.topics[1] === forwarderWord);
    return { state: "success", moved, fee, feeSun: info.feeSun, energyUsed: info.energyUsed, blockTimestamp: info.blockTimestamp, deployed };
  }

  async solidTime(network: Network): Promise<number> {
    return (await this.rpc(network).latestBlock(true)).timestamp;
  }

  async feeWallet(network: Network): Promise<FeeWalletStatus> {
    const signer = this.requireSigner(network);
    const cached = this.feeCache.get(network);
    if (cached && this.now() - cached.at < 30_000) return cached.value;
    const rpc = this.rpc(network);
    const [account, resource, price] = await Promise.all([rpc.account(signer.address), rpc.accountResource(signer.address), rpc.energyPriceSun()]);
    let tokenBalance = 0n;
    const token = this.config.networks[network].token.contract;
    const bal = await rpc
      .callConstant({ owner: signer.address, contract: token, selector: "balanceOf(address)", parameter: toHex(encodeAddress(signer.address)) })
      .catch(() => undefined);
    if (bal?.ok && bal.result.length >= 64) tokenBalance = decodeUint(bal.result);
    const value: FeeWalletStatus = {
      address: signer.address,
      exists: account.exists,
      balanceSun: account.balanceSun,
      energyAvailable: resource.energyAvailable,
      energyPriceSun: price,
      tokenBalance,
      level: feeWalletLevel(account.exists, account.balanceSun, resource.energyAvailable * price, this.config),
      resources: {
        energyLimit: resource.energyLimit,
        energyUsed: resource.energyUsed,
        bandwidthLimit: resource.netLimit,
        bandwidthUsed: resource.netUsed,
        freeBandwidthLimit: resource.freeNetLimit,
        freeBandwidthUsed: resource.freeNetUsed,
        stakedEnergySun: account.staked.energySun,
        stakedBandwidthSun: account.staked.bandwidthSun,
        delegatedInEnergySun: account.delegatedIn.energySun,
        delegatedInBandwidthSun: account.delegatedIn.bandwidthSun,
        delegatedOutEnergySun: account.delegatedOut.energySun,
        delegatedOutBandwidthSun: account.delegatedOut.bandwidthSun,
      },
    };
    this.feeCache.set(network, { at: this.now(), value });
    return value;
  }

  async verifyFactory(network: Network, address: string): Promise<{ implementation: string; cloneCodeHash: string }> {
    const art = forwardersArtifact();
    const rpc = this.rpc(network);
    const fail = (m: string): never => {
      throw new FactoryVerificationError(`factory ${address} on ${network}: ${m}`);
    };
    const call = async (selector: string, parameter = "") => {
      const res = await rpc.callConstant({ owner: address, contract: address, selector, parameter, solid: true });
      if (!res.ok) fail(`${selector} reverted (${res.revertReason ?? "no reason"})`);
      return res.result;
    };

    // 1. Runtime code equals the artifact's (immutables zeroed in both).
    const factoryArt = art.contracts.TronGateForwarderFactory;
    const code = await rpc.contractInfo(address);
    if (!code) fail("no contract at this address");
    const factoryCode = fromHex(code!.runtimeCode);
    const expected = maskImmutables(fromHex(factoryArt.deployedBytecode), factoryArt.immutableRanges);
    if (!bytesEqual(maskImmutables(factoryCode, factoryArt.immutableRanges), expected)) fail("runtime code differs from the artifact");

    // 2. The implementation's code is the artifact's forwarder, and its immutable `factory` is this factory.
    const implementation = decodeAddress(await call("implementation()"));
    const implArt = art.contracts.TronGateForwarder;
    const implCode = await rpc.contractInfo(implementation);
    if (!implCode) fail("implementation has no code");
    const implBytes = fromHex(implCode!.runtimeCode);
    if (!bytesEqual(maskImmutables(implBytes, implArt.immutableRanges), maskImmutables(fromHex(implArt.deployedBytecode), implArt.immutableRanges))) {
      fail("implementation code differs from the artifact");
    }
    checkImmutables(implBytes, implArt.immutables, { factory: encodeAddress(address) }, (m) => fail(`implementation: ${m}`));

    // 2b. Contract generation: a v1 factory (no fee terms) fails the code comparison above already; this says why.
    const version = decodeUint(await call("VERSION()"));
    if (version !== BigInt(FORWARDER_VERSION)) fail(`VERSION is ${version}, expected ${FORWARDER_VERSION}`);

    // 3. TVM prefix.
    const prefix = (await call("create2Prefix()")).slice(0, 2).toLowerCase();
    if (prefix !== "41") fail(`create2Prefix is 0x${prefix}, expected 0x41`);

    // 4. cloneCodeHash matches the local computation.
    const onChainHash = "0x" + (await call("cloneCodeHash()")).slice(0, 64).toLowerCase();
    const cloneCodeHash = "0x" + toHex(localCloneCodeHash(tronToEvm(implementation)));
    if (onChainHash !== cloneCodeHash) fail("cloneCodeHash differs from the local derivation");

    // 4b. Every code reference of every immutable holds the expected value. The getters above read only one
    //     reference each; deploy() reads `implementation` and the derivation through other copies in the code.
    const prefixWord = new Uint8Array(32);
    prefixWord[0] = 0x41;
    checkImmutables(
      factoryCode,
      factoryArt.immutables,
      { implementation: encodeAddress(implementation), cloneCodeHash: fromHex(cloneCodeHash.slice(2)), create2Prefix: prefixWord },
      fail,
    );

    // 5. Probes: random terms with a fee, terms without one, and one with leading zero bytes in every value.
    const randomAddress = () => evmToTron(randomBytes(20));
    const randomFee = () => BigInt("0x" + toHex(randomBytes(8))) + 1n;
    const probes: ForwarderTerms[] = [
      { destination: randomAddress(), collector: randomAddress(), feeToken: randomAddress(), fee: randomFee(), salt: "0x" + toHex(randomBytes(32)) },
      { destination: randomAddress(), collector: null, feeToken: null, fee: 0n, salt: "0x" + toHex(randomBytes(32)) },
      {
        destination: evmToTron(Uint8Array.from([0, 0, 0, ...randomBytes(17)])),
        collector: evmToTron(Uint8Array.from([0, 0, ...randomBytes(18)])),
        feeToken: evmToTron(Uint8Array.from([0, ...randomBytes(19)])),
        fee: 1n,
        salt: "0x" + "00".repeat(5) + toHex(randomBytes(27)),
      },
    ];
    const args = (p: ForwarderTerms) => toHex(encodeArgs(termsWords(p)));
    for (const p of probes) {
      const onChain = decodeAddress(await call(`forwarderAddress(${TERMS_SIG})`, args(p)));
      const local = localForwarderAddress({ factory: address, cloneCodeHash, ...p });
      if (onChain !== local) fail(`forwarderAddress(${JSON.stringify({ ...p, fee: p.fee.toString() })}) is ${onChain} on-chain but ${local} locally`);
    }
    // Changing only the collector or only the fee must change the address (they are part of the salt).
    const base = probes[0]!;
    const baseAddress = localForwarderAddress({ factory: address, cloneCodeHash, ...base });
    for (const variant of [{ ...base, collector: randomAddress() }, { ...base, fee: base.fee + 1n }]) {
      const onChain = decodeAddress(await call(`forwarderAddress(${TERMS_SIG})`, args(variant)));
      if (onChain === baseAddress) fail("the fee terms are not bound into the address");
    }

    // 6. The write path works: a dry run of deploy() creates the clone at the derived address, and a dry run of
    //    flushTRX() on that empty clone (deploy, delegatecall into the implementation) succeeds and moves nothing.
    //    Nothing is sent; constant calls are simulated by the node.
    for (const probe of [probes[0]!, probes[1]!]) {
      const deployed = decodeAddress(await call(`deploy(${TERMS_SIG})`, args(probe)));
      const probeAddress = localForwarderAddress({ factory: address, cloneCodeHash, ...probe });
      if (deployed !== probeAddress) fail(`a dry run of deploy() created ${deployed}, expected ${probeAddress}`);
      const flushed = decodeUint(await call(`flushTRX(${TERMS_SIG})`, args(probe)));
      if (flushed !== 0n) fail(`a dry run of flushTRX() on an empty address moved ${flushed}`);
    }
    // 7. The fee lens answers, and an address that was never deployed has paid nothing.
    const paid = decodeUintArray(await call("feesPaid(address[])", toHex(encodeArgs([{ dynamic: encodeAddressArray([baseAddress]) }]))));
    if (paid.length !== 1 || paid[0] !== 0n) fail("feesPaid() of an undeployed address is not 0");
    return { implementation, cloneCodeHash };
  }

  async forwarderAddressOnChain(q: { network: Network; factory: string } & ForwarderTerms): Promise<string> {
    const res = await this.rpc(q.network).callConstant({
      owner: q.factory,
      contract: q.factory,
      selector: `forwarderAddress(${TERMS_SIG})`,
      parameter: toHex(encodeArgs(termsWords(q))),
      solid: true,
    });
    if (!res.ok) throw new Error(`forwarderAddress reverted: ${res.revertReason ?? "unknown"}`);
    return decodeAddress(res.result);
  }

  /**
   * Deploys the factory from the committed artifact with the fee payer (CLI `deploy-factory`). Builds, verifies,
   * signs and broadcasts, then waits for the solidified receipt.
   */
  async deployFactory(
    network: Network,
    opts: { feeLimitSun: number; originEnergyLimit?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> },
  ): Promise<{ txId: string; address: string; feeSun: number; energyUsed: number }> {
    const signer = this.requireSigner(network);
    const art = forwardersArtifact().contracts.TronGateForwarderFactory;
    const rpc = this.rpc(network);
    const originEnergyLimit = opts.originEnergyLimit ?? 10_000_000;
    const unsigned = await rpc.buildDeploy({
      owner: signer.address,
      bytecode: art.bytecode,
      abi: JSON.stringify(art.abi),
      name: "TronGateForwarderFactory",
      feeLimitSun: opts.feeLimitSun,
      originEnergyLimit,
    });
    const verified = verifyDeployTx(unsigned, {
      owner: signer.address,
      bytecode: fromHex(art.bytecode),
      feeLimitSun: opts.feeLimitSun,
      originEnergyLimit,
      now: this.now(),
    });
    await rpc.broadcast(signer.sign(verified));
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = this.now() + (opts.timeoutMs ?? 180_000);
    for (;;) {
      const info = await rpc.transactionInfo(verified.txID, true).catch((err: unknown) => {
        if (err instanceof TronRpcError && err.retryable) return undefined;
        throw err;
      });
      if (info) {
        if (info.result !== "SUCCESS") throw new Error(`deployment failed: ${info.result} ${info.revertReason ?? ""}`.trim());
        return { txId: verified.txID, address: verified.contractAddress, feeSun: info.feeSun, energyUsed: info.energyUsed };
      }
      if (this.now() > deadline) throw new Error(`deployment ${verified.txID} not confirmed after the timeout; check it on Tronscan`);
      await sleep(3000);
    }
  }
}

export function feeWalletLevel(exists: boolean, balanceSun: number, energyValueSun: number, config: Config): FeeWalletStatus["level"] {
  if (!exists || balanceSun + energyValueSun < config.forwarder.sweepFeeLimitSun / 2) return "empty";
  if (balanceSun < config.forwarder.feeWalletMinSun) return "low";
  return "ok";
}

function randomBytes(n: number): Uint8Array {
  return Uint8Array.from(nodeRandomBytes(n));
}
