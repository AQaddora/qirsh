// Executes the forwarder contracts on @ethereumjs/evm (London). Nothing here touches the network.
// ethereumjs uses Ethereum's 0xff CREATE2 prefix, so the factory calibrates itself to 0xff here; the TVM formula
// (0x41) is cross-checked through forwarderAddressWithPrefix and the vectors in test/create2.test.ts.

import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createEVM, type EVM } from "@ethereumjs/evm";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { Address, createAccount, createAddressFromString } from "@ethereumjs/util";
import { keccak_256 } from "@noble/hashes/sha3";
import { ARTIFACT_PATH, buildArtifact, compileContracts, serializeArtifact } from "../scripts/compile-contracts.mjs";
import { forwardersArtifact } from "../src/tron/artifact.js";
import {
  EVM_CREATE2_PREFIX,
  TVM_CREATE2_PREFIX,
  cloneCodeHash,
  create2Address,
  forwarderAddress,
  forwarderCreate2Salt,
} from "../src/tron/create2.js";
import { evmToTron } from "../src/tron/address.js";
import { FLUSHED_TOPIC } from "../src/tron/forwarder-chain.js";

// solc and a JavaScript EVM are slow on a busy machine; the default 5 s is not a correctness bound here.
vi.setConfig({ testTimeout: 120_000 });

// ---------------------------------------------------------------- encoding helpers

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const utf8 = (s: string) => new TextEncoder().encode(s);
const selector = (sig: string) => keccak_256(utf8(sig)).slice(0, 4);
const topic = (sig: string) => hex(keccak_256(utf8(sig)));

type Arg = Address | bigint | Uint8Array | Arg[];

function word(a: Exclude<Arg, Arg[]>): Uint8Array {
  const w = new Uint8Array(32);
  if (a instanceof Address) w.set(a.bytes, 12);
  else if (typeof a === "bigint") w.set(unhex(a.toString(16).padStart(64, "0")));
  else if (a.length === 32) w.set(a);
  else if (a.length === 1) w.set(a, 0); // bytes1: left-aligned
  else throw new Error("bad word");
  return w;
}

function encodeArgs(args: Arg[]): Uint8Array {
  const head: Uint8Array[] = [];
  const tail: Uint8Array[] = [];
  let tailLen = 0;
  for (const a of args) {
    if (Array.isArray(a)) {
      head.push(word(BigInt(args.length * 32 + tailLen)));
      const items = [word(BigInt(a.length)), ...a.map((x) => word(x as Exclude<Arg, Arg[]>))];
      tail.push(...items);
      tailLen += items.length * 32;
    } else head.push(word(a));
  }
  return Buffer.concat([...head, ...tail]);
}

const call = (sig: string, ...args: Arg[]) => Buffer.concat([selector(sig), encodeArgs(args)]);
const salt = (n: number | bigint) => word(BigInt(n));

function revertReason(ret: Uint8Array): string | undefined {
  if (ret.length < 68 || hex(ret.subarray(0, 4)) !== "08c379a0") return undefined;
  const len = Number(BigInt("0x" + hex(ret.subarray(36, 68))));
  return Buffer.from(ret.subarray(68, 68 + len)).toString("utf8");
}

const asUint = (ret: Uint8Array) => BigInt("0x" + (hex(ret) || "0"));
const asAddress = (ret: Uint8Array) => new Address(ret.slice(12, 32));

/** Walks code, skipping PUSH data, and returns the opcodes. Strips the trailing CBOR metadata first. */
function opcodes(codeHex: string): number[] {
  const code = unhex(codeHex);
  const cborLen = (code[code.length - 2]! << 8) | code[code.length - 1]!;
  const end = code.length - cborLen - 2;
  const ops: number[] = [];
  for (let i = 0; i < end; i++) {
    const op = code[i]!;
    ops.push(op);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return ops;
}

// ---------------------------------------------------------------- a tiny EVM harness

interface Result {
  ok: boolean;
  ret: Uint8Array;
  reason?: string;
  gas: bigint;
  logs: { address: string; topics: string[]; data: Uint8Array }[];
}

class Chain {
  constructor(readonly evm: EVM) {}

  static async create() {
    return new Chain(await createEVM({ common: new Common({ chain: Mainnet, hardfork: Hardfork.London }) }));
  }

  async deploy(bytecodeHex: string, from: Address): Promise<Address> {
    const r = await this.evm.runCall({ caller: from, data: unhex(bytecodeHex), gasLimit: 10_000_000n });
    if (r.execResult.exceptionError || !r.createdAddress) {
      throw new Error(`deploy failed: ${r.execResult.exceptionError?.error} ${revertReason(r.execResult.returnValue)}`);
    }
    return r.createdAddress;
  }

  async send(to: Address, data: Uint8Array, from: Address, value = 0n): Promise<Result> {
    const r = await this.evm.runCall({ caller: from, to, data, value, gasLimit: 5_000_000n });
    const ex = r.execResult;
    return {
      ok: !ex.exceptionError,
      ret: ex.returnValue,
      reason: ex.exceptionError ? revertReason(ex.returnValue) : undefined,
      gas: ex.executionGasUsed,
      logs: (ex.logs ?? []).map(([address, topics, data]) => ({
        address: hex(address),
        topics: topics.map((t) => hex(t)),
        data,
      })),
    };
  }

  async view(to: Address, data: Uint8Array): Promise<Uint8Array> {
    const r = await this.send(to, data, STRANGER);
    if (!r.ok) throw new Error(`call reverted: ${r.reason}`);
    return r.ret;
  }

  async setBalance(addr: Address, wei: bigint) {
    const existing = await this.evm.stateManager.getAccount(addr);
    const account = existing ?? createAccount({});
    account.balance = wei;
    await this.evm.stateManager.putAccount(addr, account);
  }

  async balance(addr: Address): Promise<bigint> {
    return (await this.evm.stateManager.getAccount(addr))?.balance ?? 0n;
  }

  async code(addr: Address): Promise<string> {
    return hex(await this.evm.stateManager.getCode(addr));
  }
}

const DEPLOYER = createAddressFromString("0x1000000000000000000000000000000000000001");
const FEE_PAYER = createAddressFromString("0x1000000000000000000000000000000000000002");
const STRANGER = createAddressFromString("0x1000000000000000000000000000000000000003");
const WALLET = createAddressFromString("0x2000000000000000000000000000000000000001");
const WALLET2 = createAddressFromString("0x2000000000000000000000000000000000000002");
const ATTACKER = createAddressFromString("0x3000000000000000000000000000000000000666");
const ZERO = createAddressFromString("0x0000000000000000000000000000000000000000");

const COLLECTOR = createAddressFromString("0x2000000000000000000000000000000000000fee");

const FLUSHED = topic("Flushed(address,address,address,uint256,uint256)");
const DEPLOYED = topic("ForwarderDeployed(address,address,address,address,uint256,bytes32)");

/** The terms hashed into a deposit address, besides the salt. */
interface Terms {
  destination: Address;
  collector: Address;
  feeToken: Address;
  fee: bigint;
}
const plain = (destination: Address): Terms => ({ destination, collector: ZERO, feeToken: ZERO, fee: 0n });
const withFee = (destination: Address, feeToken: Address, fee: bigint, collector: Address = COLLECTOR): Terms => ({
  destination,
  collector,
  feeToken,
  fee,
});
const T = (t: Terms): Arg[] => [t.destination, t.collector, t.feeToken, t.fee];
const TERMS = "address,address,address,uint256";
const deployCall = (t: Terms, s: Uint8Array) => call(`deploy(${TERMS},bytes32)`, ...T(t), s);
const flushCall = (t: Terms, s: Uint8Array, token: Address) => call(`flush(${TERMS},bytes32,address)`, ...T(t), s, token);
const flushTrxCall = (t: Terms, s: Uint8Array) => call(`flushTRX(${TERMS},bytes32)`, ...T(t), s);
const flushManyCall = (t: Terms, salts: Uint8Array[], token: Address) =>
  call(`flushMany(${TERMS},bytes32[],address)`, ...T(t), salts, token);
const isDeployedCall = (t: Terms, s: Uint8Array) => call(`isDeployed(${TERMS},bytes32)`, ...T(t), s);
/** flush() and flushMany() return (amount to the destination, fee to the collector). */
const amountOf = (r: { ret: Uint8Array }) => asUint(r.ret.subarray(0, 32));
const feeOf = (r: { ret: Uint8Array }) => asUint(r.ret.subarray(32, 64));

// ---------------------------------------------------------------- fixtures

type Solc = ReturnType<typeof compileContracts>;
let output: Solc;
let chain: Chain;
let factory: Address;
let implementation: Address;
let codeHash: Uint8Array;

const bytecodeOf = (file: string, name: string): string => output.contracts[file][name].evm.bytecode.object;

async function deployMock(name: string): Promise<Address> {
  return chain.deploy(bytecodeOf("test/Mocks.sol", name), DEPLOYER);
}

async function tokenBalance(token: Address, holder: Address): Promise<bigint> {
  return asUint(await chain.view(token, call("balanceOf(address)", holder)));
}

async function mint(token: Address, to: Address, amount: bigint) {
  const r = await chain.send(token, call("mint(address,uint256)", to, amount), DEPLOYER);
  expect(r.ok).toBe(true);
}

async function predicted(t: Terms, s: Uint8Array): Promise<Address> {
  return asAddress(await chain.view(factory, call(`forwarderAddress(${TERMS},bytes32)`, ...T(t), s)));
}

const tsPredicted = (t: Terms, s: Uint8Array, prefix: number) =>
  new Address(
    create2Address(factory.bytes, forwarderCreate2Salt(t.destination.bytes, t.collector.bytes, t.feeToken.bytes, t.fee, s), codeHash, prefix),
  );

async function feePaid(forwarder: Address): Promise<bigint> {
  return asUint(await chain.view(forwarder, call("feePaid()")));
}

/** The factory's fee lens: (offset, length, items...). */
async function feesPaid(forwarders: Address[]): Promise<bigint[]> {
  const ret = await chain.view(factory, call("feesPaid(address[])", forwarders));
  return forwarders.map((_, i) => asUint(ret.subarray(64 + i * 32, 96 + i * 32)));
}

let nextSalt = 1000n;
const freshSalt = () => salt(nextSalt++);

beforeAll(async () => {
  output = compileContracts({ includeTests: true });
  chain = await Chain.create();
  factory = await chain.deploy(forwardersArtifact().contracts.TronGateForwarderFactory.bytecode, DEPLOYER);
  implementation = asAddress(await chain.view(factory, call("implementation()")));
  codeHash = await chain.view(factory, call("cloneCodeHash()"));
}, 240_000);

// ---------------------------------------------------------------- build

describe("build", () => {
  // A full solc compile: seconds on a quiet machine, much longer on a busy CI runner.
  it("the committed artifact equals a fresh compile", { timeout: 60_000 }, () => {
    const fresh = serializeArtifact(buildArtifact(compileContracts()));
    expect(readFileSync(ARTIFACT_PATH, "utf8")).toBe(fresh);
    const a = forwardersArtifact();
    expect(a.compiler).toEqual({
      version: "0.8.19+commit.7dd6d404",
      evmVersion: "london",
      optimizer: { enabled: true, runs: 200 },
      bytecodeHash: "none",
    });
  });

  it("has the selectors the rest of the code relies on", () => {
    const a = forwardersArtifact();
    expect(a.version).toBe(2);
    expect(a.contracts.TronGateForwarderFactory.methodIdentifiers).toEqual({
      "VERSION()": "ffa1ad74",
      "balancesOf(address,address[])": "e098e844",
      "cloneCodeHash()": "3fefc032",
      "create2Prefix()": "f6e9e41b",
      "deploy(address,address,address,uint256,bytes32)": "1767d7ea",
      "feesPaid(address[])": "3a28687d",
      "flush(address,address,address,uint256,bytes32,address)": "d8b21fe8",
      "flushMany(address,address,address,uint256,bytes32[],address)": "90360a26",
      "flushTRX(address,address,address,uint256,bytes32)": "347aa805",
      "forwarderAddress(address,address,address,uint256,bytes32)": "a186771b",
      "forwarderAddressWithPrefix(bytes1,address,address,address,uint256,bytes32)": "a24ca862",
      "implementation()": "5c60da1b",
      "isDeployed(address,address,address,uint256,bytes32)": "a7077f8b",
    });
    // The forwarder has no setter of any kind: two views and the two factory-only flushes.
    expect(a.contracts.TronGateForwarder.methodIdentifiers).toEqual({
      "factory()": "c45a0155",
      "feePaid()": "ac7c5780",
      "flushTRX(address)": "48bbb1e5",
      "flushToken(address,address,address,uint256)": "08115d07",
    });
    expect(FLUSHED).toBe("b09c95c962a24e9cb0b2e81af563fe0372965df3e00417dade6b4e8d67384d3a");
    expect(FLUSHED).toBe(FLUSHED_TOPIC);
    expect(DEPLOYED).toBe("320e9fd7e001ced93004d845f3ebcec6f4ec1c4af5cf0e98e9290e578362577f");
  });

  it("reports version 2", async () => {
    expect(asUint(await chain.view(factory, call("VERSION()")))).toBe(2n);
  });

  it("contains no PUSH0, and the forwarder has no SELFDESTRUCT or DELEGATECALL", () => {
    const { contracts } = forwardersArtifact();
    for (const c of Object.values(contracts)) {
      expect(opcodes(c.bytecode)).not.toContain(0x5f);
      expect(opcodes(c.deployedBytecode)).not.toContain(0x5f);
      expect(opcodes(c.deployedBytecode)).not.toContain(0xff);
    }
    const fwd = contracts.TronGateForwarder;
    for (const code of [fwd.bytecode, fwd.deployedBytecode]) {
      expect(opcodes(code)).not.toContain(0xff);
      expect(opcodes(code)).not.toContain(0xf4);
    }
  });
});

// ---------------------------------------------------------------- factory and addresses

describe("factory", () => {
  it("calibrates the CREATE2 prefix to 0xff on the EVM and leaves the probe clone deployed", async () => {
    const prefix = await chain.view(factory, call("create2Prefix()"));
    expect(prefix[0]).toBe(0xff);
    expect(hex(codeHash)).toBe(hex(cloneCodeHash(implementation.bytes)));
    const probe = new Address(create2Address(factory.bytes, new Uint8Array(32), codeHash, EVM_CREATE2_PREFIX));
    expect((await chain.code(probe)).length).toBeGreaterThan(0);
  });

  it("derives addresses exactly like src/tron/create2.ts, for both prefixes, with and without a fee", async () => {
    const lowAddress = createAddressFromString("0x00000000000000000000000000000000000000ff");
    const token = createAddressFromString("0xa614f803b6fd780986a42c78ec9c7f77e6ded13c");
    const cases: [Terms, Uint8Array][] = [
      [plain(WALLET), salt(1)],
      [plain(WALLET2), salt(1)],
      [plain(WALLET), unhex("ab".repeat(32))],
      [plain(lowAddress), salt(2)],
      [withFee(WALLET, token, 1_500_000n), salt(1)],
      [withFee(WALLET, token, 1_500_001n), salt(1)],
      [withFee(WALLET, token, 1_500_000n, ATTACKER), salt(1)],
      [withFee(WALLET, WALLET2, 1_500_000n), salt(1)],
      [withFee(lowAddress, lowAddress, 1n, lowAddress), salt(2)],
      [withFee(WALLET, token, (1n << 256n) - 1n), salt(3)],
    ];
    const seen = new Set<string>();
    for (const [t, s] of cases) {
      const onChain = await predicted(t, s);
      expect(onChain.toString()).toBe(tsPredicted(t, s, EVM_CREATE2_PREFIX).toString());
      const tvm = asAddress(
        await chain.view(factory, call(`forwarderAddressWithPrefix(bytes1,${TERMS},bytes32)`, Uint8Array.of(0x41), ...T(t), s)),
      );
      expect(tvm.toString()).toBe(tsPredicted(t, s, TVM_CREATE2_PREFIX).toString());
      expect(tvm.toString()).not.toBe(onChain.toString());
      // The T... form agrees with forwarderAddress() too.
      expect(
        forwarderAddress({
          factory: evmToTron(factory.bytes),
          cloneCodeHash: "0x" + hex(codeHash),
          destination: evmToTron(t.destination.bytes),
          collector: t.fee > 0n ? evmToTron(t.collector.bytes) : null,
          feeToken: t.fee > 0n ? evmToTron(t.feeToken.bytes) : null,
          fee: t.fee,
          salt: "0x" + hex(s),
        }),
      ).toBe(evmToTron(tvm.bytes));
      seen.add(onChain.toString());
    }
    // Every bound value (destination, collector, fee token, fee, salt) gives another address.
    expect(seen.size).toBe(cases.length);
  });

  it("deploys a clone whose runtime is exactly the EIP-1167 proxy for the implementation", async () => {
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    expect(asUint(await chain.view(factory, isDeployedCall(plain(WALLET), s)))).toBe(0n);
    const r = await chain.send(factory, deployCall(plain(WALLET), s), STRANGER);
    expect(r.ok).toBe(true);
    expect(asAddress(r.ret).toString()).toBe(addr.toString());
    expect(await chain.code(addr)).toBe(
      "363d3d373d3d3d363d73" + hex(implementation.bytes) + "5af43d82803e903d91602b57fd5bf3",
    );
    expect(asUint(await chain.view(factory, isDeployedCall(plain(WALLET), s)))).toBe(1n);
    expect(r.logs.map((l) => l.topics[0])).toEqual([DEPLOYED]);
    // Idempotent: a second deploy is a no-op that returns the same address.
    const again = await chain.send(factory, deployCall(plain(WALLET), s), ATTACKER);
    expect(again.ok).toBe(true);
    expect(asAddress(again.ret).toString()).toBe(addr.toString());
    expect(again.logs).toEqual([]);
  });

  it("rejects fee terms that are not all set or all empty", async () => {
    const token = await deployMock("MockUSDT");
    const bad: Terms[] = [
      { destination: WALLET, collector: ZERO, feeToken: token, fee: 1n },
      { destination: WALLET, collector: COLLECTOR, feeToken: ZERO, fee: 1n },
      { destination: WALLET, collector: ZERO, feeToken: ZERO, fee: 1n },
      { destination: WALLET, collector: COLLECTOR, feeToken: token, fee: 0n },
      { destination: WALLET, collector: COLLECTOR, feeToken: ZERO, fee: 0n },
      { destination: WALLET, collector: ZERO, feeToken: token, fee: 0n },
    ];
    for (const t of bad) {
      const s = freshSalt();
      await mint(token, await predicted(t, s), 5_000_000n);
      for (const data of [deployCall(t, s), flushCall(t, s, token), flushTrxCall(t, s), flushManyCall(t, [s], token)]) {
        const r = await chain.send(factory, data, STRANGER);
        expect(r.ok).toBe(false);
        expect(r.reason).toBe("TG: bad fee terms");
      }
    }
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
    expect(await tokenBalance(token, WALLET)).toBe(0n);
  });

  it("rejects the zero destination", async () => {
    for (const data of [
      deployCall(plain(ZERO), salt(1)),
      flushTrxCall(plain(ZERO), salt(1)),
    ]) {
      const r = await chain.send(factory, data, STRANGER);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe("TG: zero destination");
    }
  });
});

// ---------------------------------------------------------------- token flushes

describe("flush", () => {
  for (const kind of ["MockUSDT", "MockERC20"] as const) {
    it(`flushes a counterfactual address to the destination (${kind}: transfer returns ${kind === "MockUSDT" ? "false" : "true"})`, async () => {
      const token = await deployMock(kind);
      const s = freshSalt();
      const addr = await predicted(plain(WALLET), s);
      await mint(token, addr, 49_900_000n);
      expect(await chain.code(addr)).toBe("");

      // Anyone may call flush; the fee payer is just another caller.
      const r = await chain.send(factory, flushCall(plain(WALLET), s, token), FEE_PAYER);
      expect(r.ok).toBe(true);
      expect(amountOf(r)).toBe(49_900_000n);
      expect(await tokenBalance(token, addr)).toBe(0n);
      expect(await tokenBalance(token, WALLET)).toBe(49_900_000n);

      const factoryLogs = r.logs.filter((l) => l.address === hex(factory.bytes));
      expect(factoryLogs.map((l) => l.topics[0])).toEqual([DEPLOYED, FLUSHED]);
      const flushed = factoryLogs[1]!;
      expect(flushed.topics.slice(1)).toEqual([hex(word(addr)), hex(word(WALLET)), hex(word(token))]);
      expect(asUint(flushed.data.subarray(0, 32))).toBe(49_900_000n);
      expect(asUint(flushed.data.subarray(32, 64))).toBe(0n);
      expect(feeOf(r)).toBe(0n);

      // Re-flush is harmless: returns 0, emits nothing, does not revert.
      const again = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
      expect(again.ok).toBe(true);
      expect(amountOf(again)).toBe(0n);
      expect(again.logs).toEqual([]);

      // A top-up to the now deployed address is flushed the same way.
      await mint(token, addr, 5_000_000n);
      const topUp = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
      expect(topUp.ok).toBe(true);
      expect(amountOf(topUp)).toBe(5_000_000n);
      expect(await tokenBalance(token, WALLET)).toBe(54_900_000n);
    });
  }

  it("a stranger's flush still pays only the bound destination", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await mint(token, addr, 10n ** 9n);
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), ATTACKER);
    expect(r.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(10n ** 9n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("cannot redirect: another destination with the same salt is a different, empty address", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const victim = await predicted(plain(WALLET), s);
    await mint(token, victim, 7_000_000n);
    const other = await predicted(plain(ATTACKER), s);
    expect(other.toString()).not.toBe(victim.toString());

    const r = await chain.send(factory, flushCall(plain(ATTACKER), s, token), ATTACKER);
    expect(r.ok).toBe(true);
    expect(amountOf(r)).toBe(0n);
    expect(await tokenBalance(token, victim)).toBe(7_000_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("direct calls to a clone or to the logic contract revert", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const clone = await predicted(plain(WALLET), s);
    await mint(token, clone, 1_000n);
    await chain.setBalance(clone, 1_000n);
    expect((await chain.send(factory, deployCall(plain(WALLET), s), STRANGER)).ok).toBe(true);
    await mint(token, implementation, 1_000n);
    await chain.setBalance(implementation, 1_000n);

    for (const target of [clone, implementation]) {
      for (const caller of [ATTACKER, FEE_PAYER]) {
        const t = await chain.send(target, call("flushToken(address,address,address,uint256)", token, ATTACKER, ATTACKER, 1n), caller);
        expect(t.ok).toBe(false);
        expect(t.reason).toBe("TG: only factory");
        const x = await chain.send(target, call("flushTRX(address)", ATTACKER), caller);
        expect(x.ok).toBe(false);
        expect(x.reason).toBe("TG: only factory");
      }
    }
    expect(await tokenBalance(token, clone)).toBe(1_000n);
    expect(await chain.balance(clone)).toBe(1_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("reverts when a token claims success but moves nothing, and the balance stays", async () => {
    const token = await deployMock("LyingToken");
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await mint(token, addr, 1_000_000n);
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(1_000_000n);
    expect(await chain.code(addr)).toBe(""); // the whole call reverted, including the deployment
  });

  it("reverts when the token refuses the transfer (frozen), and the funds can be flushed later", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await mint(token, addr, 3_000_000n);
    await chain.send(token, call("setFrozen(address,bool)", WALLET, 1n), DEPLOYER);
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(3_000_000n);

    await chain.send(token, call("setFrozen(address,bool)", WALLET, 0n), DEPLOYER);
    const later = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(later.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(3_000_000n);
  });

  it("reverts when the token's balanceOf fails", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    await mint(token, await predicted(plain(WALLET), s), 1n);
    await chain.send(token, call("setBalanceOfReverts(bool)", 1n), DEPLOYER);
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: balanceOf failed");
  });

  it("a token that re-enters flush cannot move funds anywhere but the destination", async () => {
    const token = await deployMock("ReentrantToken");
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await mint(token, addr, 8_000_000n);

    // Re-enter with the attacker as destination and the victim's salt: a different, empty clone.
    await chain.send(token, call("setAttack(address,address,address,uint256,bytes32)", factory, ATTACKER, ZERO, 0n, s), DEPLOYER);
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(asUint(await chain.view(token, call("reentryAttempts()")))).toBe(1n);
    expect(await tokenBalance(token, WALLET)).toBe(8_000_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
    expect(await tokenBalance(token, addr)).toBe(0n);

    // Re-enter with the same (destination, salt): the inner flush empties the address first.
    // The funds still end at the destination and the outer flush does not revert.
    const s2 = freshSalt();
    const addr2 = await predicted(plain(WALLET2), s2);
    await mint(token, addr2, 2_000_000n);
    await chain.send(token, call("setAttack(address,address,address,uint256,bytes32)", factory, WALLET2, ZERO, 0n, s2), DEPLOYER);
    const r2 = await chain.send(factory, flushCall(plain(WALLET2), s2, token), STRANGER);
    expect(r2.ok).toBe(true);
    expect(await tokenBalance(token, WALLET2)).toBe(2_000_000n);
    expect(await tokenBalance(token, addr2)).toBe(0n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("flushMany flushes funded addresses and skips empty ones", async () => {
    const token = await deployMock("MockUSDT");
    const salts = [freshSalt(), freshSalt(), freshSalt()];
    const addrs = await Promise.all(salts.map((s) => predicted(plain(WALLET2), s)));
    const before = await tokenBalance(token, WALLET2);
    await mint(token, addrs[0]!, 1_000_000n);
    await mint(token, addrs[2]!, 2_500_000n);
    // Deploy the empty one too, so the batch covers deployed-and-empty as well.
    await chain.send(factory, deployCall(plain(WALLET2), salts[1]!), STRANGER);
    const r = await chain.send(factory, flushManyCall(plain(WALLET2), salts, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(amountOf(r)).toBe(3_500_000n);
    expect((await tokenBalance(token, WALLET2)) - before).toBe(3_500_000n);
    expect(r.logs.filter((l) => l.topics[0] === FLUSHED)).toHaveLength(2);
  });

  it("flushing an empty undeployed address deploys the clone and returns 0 (cost the sweeper avoids)", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const r = await chain.send(factory, flushCall(plain(WALLET), s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(amountOf(r)).toBe(0n);
    expect((await chain.code(await predicted(plain(WALLET), s))).length).toBeGreaterThan(0);
    expect(r.logs.map((l) => l.topics[0])).toEqual([DEPLOYED]);
    // About 52k on the design's measurements; recorded so the number stays documented.
    expect(r.gas).toBeGreaterThan(40_000n);
    expect(r.gas).toBeLessThan(70_000n);
  });

  it("stays within the gas budget", async () => {
    const token = await deployMock("MockUSDT");
    // Destination already holds the token, so the mock's own storage writes are warm-ish and comparable.
    await mint(token, WALLET, 1n);
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await mint(token, addr, 1_000_000n);
    const first = await chain.send(factory, flushCall(plain(WALLET), s, token), FEE_PAYER);
    expect(first.ok).toBe(true);
    await mint(token, addr, 1_000_000n);
    const second = await chain.send(factory, flushCall(plain(WALLET), s, token), FEE_PAYER);
    expect(second.ok).toBe(true);
    expect(first.gas).toBeLessThan(70_000n);
    expect(second.gas).toBeLessThan(15_000n);
  });
});

// ---------------------------------------------------------------- fees

describe("fees", () => {
  const FEE = 1_500_000n;

  for (const kind of ["MockUSDT", "MockERC20"] as const) {
    it(`takes the fee once, however many times the address is flushed (${kind})`, async () => {
      const token = await deployMock(kind);
      const t = withFee(WALLET, token, FEE);
      const s = freshSalt();
      const addr = await predicted(t, s);
      await mint(token, addr, 50_000_000n);
      expect(await feesPaid([addr])).toEqual([0n]); // not deployed yet: nothing paid

      const r = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
      expect(r.ok).toBe(true);
      expect(amountOf(r)).toBe(48_500_000n);
      expect(feeOf(r)).toBe(FEE);
      expect(await tokenBalance(token, WALLET)).toBe(48_500_000n);
      expect(await tokenBalance(token, COLLECTOR)).toBe(FEE);
      expect(await tokenBalance(token, addr)).toBe(0n);
      expect(await tokenBalance(token, FEE_PAYER)).toBe(0n);
      expect(await feePaid(addr)).toBe(FEE);

      const logs = r.logs.filter((l) => l.address === hex(factory.bytes));
      expect(logs.map((l) => l.topics[0])).toEqual([DEPLOYED, FLUSHED]);
      expect(logs[0]!.topics.slice(1)).toEqual([hex(word(addr)), hex(word(WALLET)), hex(word(COLLECTOR))]);
      expect(hex(logs[0]!.data)).toBe(hex(Buffer.concat([word(token), word(FEE), s])));
      expect(logs[1]!.topics.slice(1)).toEqual([hex(word(addr)), hex(word(WALLET)), hex(word(token))]);
      expect(hex(logs[1]!.data)).toBe(hex(Buffer.concat([word(48_500_000n), word(FEE)])));

      // A top-up, a late payment, an overpayment: whoever flushes them, the collector gets nothing more.
      for (const [caller, amount] of [
        [STRANGER, 5_000_000n],
        [FEE_PAYER, 1n],
        [ATTACKER, FEE],
        [FEE_PAYER, FEE + 1n],
        [FEE_PAYER, 900_000_000n],
      ] as const) {
        await mint(token, addr, amount);
        const before = await tokenBalance(token, WALLET);
        const again = await chain.send(factory, flushCall(t, s, token), caller);
        expect(again.ok).toBe(true);
        expect(amountOf(again)).toBe(amount);
        expect(feeOf(again)).toBe(0n);
        expect((await tokenBalance(token, WALLET)) - before).toBe(amount);
        expect(await tokenBalance(token, COLLECTOR)).toBe(FEE);
        expect(await feePaid(addr)).toBe(FEE);
      }
      // An empty re-flush changes nothing and emits nothing.
      const empty = await chain.send(factory, flushCall(t, s, token), STRANGER);
      expect(empty.ok).toBe(true);
      expect([amountOf(empty), feeOf(empty)]).toEqual([0n, 0n]);
      expect(empty.logs).toEqual([]);
      expect(await feesPaid([addr, WALLET, addr])).toEqual([FEE, 0n, FEE]);
    });
  }

  it("dust rule: a balance not larger than the unpaid fee goes to the destination whole, and the fee stays owed", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);

    let wallet = 0n;
    for (const dust of [1n, FEE - 1n, FEE]) {
      await mint(token, addr, dust);
      const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
      expect(r.ok).toBe(true);
      expect(amountOf(r)).toBe(dust);
      expect(feeOf(r)).toBe(0n);
      wallet += dust;
      expect(await tokenBalance(token, WALLET)).toBe(wallet);
      expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
      expect(await feePaid(addr)).toBe(0n);
      const flushed = r.logs.find((l) => l.topics[0] === FLUSHED)!;
      expect(hex(flushed.data)).toBe(hex(Buffer.concat([word(dust), word(0n)])));
    }

    // One base unit more than the fee: the fee is taken in full and the destination gets the rest.
    await mint(token, addr, FEE + 1n);
    const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect([amountOf(r), feeOf(r)]).toEqual([1n, FEE]);
    expect(await tokenBalance(token, WALLET)).toBe(wallet + 1n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(FEE);
    expect(await feePaid(addr)).toBe(FEE);
  });

  it("a flush never pays the collector without paying the destination", async () => {
    // Exactly the fee sits on the address: the destination gets it, not the collector.
    const token = await deployMock("MockERC20");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    await mint(token, await predicted(t, s), FEE);
    const r = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect(r.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(FEE);
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
  });

  it("the cap holds across many addresses and callers: no address ever pays more than its bound fee", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET2, token, FEE);
    const salts = [freshSalt(), freshSalt(), freshSalt(), freshSalt()];
    const addrs = await Promise.all(salts.map((s) => predicted(t, s)));
    const before = await tokenBalance(token, WALLET2);
    await mint(token, addrs[0]!, 10_000_000n);
    await mint(token, addrs[1]!, FEE); // dust: pays no fee
    await mint(token, addrs[3]!, 2_000_000n);

    const r = await chain.send(factory, flushManyCall(t, salts, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(amountOf(r)).toBe(10_000_000n - FEE + FEE + 2_000_000n - FEE);
    expect(feeOf(r)).toBe(2n * FEE);
    expect(await tokenBalance(token, COLLECTOR)).toBe(2n * FEE);
    expect(await feesPaid(addrs)).toEqual([FEE, 0n, 0n, FEE]);

    // Thirty more rounds of deposits and flushes by anyone: the collector's total can only reach fee x addresses.
    for (let i = 0; i < 30; i++) {
      await mint(token, addrs[i % 4]!, BigInt(1 + i) * 700_000n);
      const caller = [STRANGER, ATTACKER, FEE_PAYER][i % 3]!;
      const again = await chain.send(factory, i % 2 ? flushManyCall(t, salts, token) : flushCall(t, salts[i % 4]!, token), caller);
      expect(again.ok).toBe(true);
      expect(await tokenBalance(token, COLLECTOR)).toBeLessThanOrEqual(4n * FEE);
      for (const paid of await feesPaid(addrs)) expect(paid === 0n || paid === FEE).toBe(true);
    }
    expect(await tokenBalance(token, COLLECTOR)).toBe(4n * FEE);
    expect(await feesPaid(addrs)).toEqual([FEE, FEE, FEE, FEE]);
    const minted = 10_000_000n + FEE + 2_000_000n + Array.from({ length: 30 }, (_, i) => BigInt(1 + i) * 700_000n).reduce((a, b) => a + b, 0n);
    expect((await tokenBalance(token, WALLET2)) - before).toBe(minted - 4n * FEE);
    for (const a of addrs) expect(await tokenBalance(token, a)).toBe(0n);
  });

  it("the collector is immutable: naming another collector, fee or fee token is another, empty address", async () => {
    const token = await deployMock("MockUSDT");
    const other = await deployMock("MockUSDT");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const victim = await predicted(t, s);
    await mint(token, victim, 20_000_000n);

    const attempts: Terms[] = [
      withFee(WALLET, token, FEE, ATTACKER), // the attacker as collector
      withFee(WALLET, token, 20_000_000n - 1n), // a bigger fee to the real collector
      withFee(WALLET, token, FEE + 1n),
      withFee(WALLET, other, FEE), // another fee token
      withFee(ATTACKER, token, FEE), // another destination
      withFee(ATTACKER, token, FEE, ATTACKER),
      plain(ATTACKER),
      plain(WALLET), // no fee at all: still not this address
    ];
    for (const bad of attempts) {
      expect((await predicted(bad, s)).toString()).not.toBe(victim.toString());
      for (const data of [flushCall(bad, s, token), flushManyCall(bad, [s], token)]) {
        const r = await chain.send(factory, data, ATTACKER);
        expect(r.ok).toBe(true);
        expect([amountOf(r), feeOf(r)]).toEqual([0n, 0n]);
      }
    }
    expect(await tokenBalance(token, victim)).toBe(20_000_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);

    // The real terms still work afterwards, and pay exactly the bound fee to the bound collector.
    const r = await chain.send(factory, flushCall(t, s, token), ATTACKER);
    expect(r.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(20_000_000n - FEE);
    expect(await tokenBalance(token, COLLECTOR)).toBe(FEE);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("the fee is only ever taken in the fee token: other tokens and TRX go to the destination whole", async () => {
    const token = await deployMock("MockUSDT");
    const stray = await deployMock("MockERC20");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(stray, addr, 9_000_000n);
    await chain.setBalance(addr, 4_000_000n);
    const trxBefore = await chain.balance(WALLET);

    const r = await chain.send(factory, flushCall(t, s, stray), STRANGER);
    expect(r.ok).toBe(true);
    expect([amountOf(r), feeOf(r)]).toEqual([9_000_000n, 0n]);
    expect(await tokenBalance(stray, WALLET)).toBe(9_000_000n);
    expect(await tokenBalance(stray, COLLECTOR)).toBe(0n);

    const x = await chain.send(factory, flushTrxCall(t, s), STRANGER);
    expect(x.ok).toBe(true);
    expect(asUint(x.ret)).toBe(4_000_000n);
    expect((await chain.balance(WALLET)) - trxBefore).toBe(4_000_000n);
    expect(await chain.balance(COLLECTOR)).toBe(0n);
    const flushed = x.logs.find((l) => l.topics[0] === FLUSHED)!;
    expect(hex(flushed.data)).toBe(hex(Buffer.concat([word(4_000_000n), word(0n)])));

    // Neither counted against the fee: the fee token still owes it.
    expect(await feePaid(addr)).toBe(0n);
    await mint(token, addr, 3_000_000n);
    const f = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect([amountOf(f), feeOf(f)]).toEqual([1_500_000n, FEE]);
  });

  it("a collector that cannot receive never blocks the destination: the fee is skipped and stays owed", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 6_000_000n);
    await chain.send(token, call("setFrozen(address,bool)", COLLECTOR, 1n), DEPLOYER);

    const r = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect(r.ok).toBe(true);
    expect([amountOf(r), feeOf(r)]).toEqual([6_000_000n, 0n]);
    expect(await tokenBalance(token, WALLET)).toBe(6_000_000n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
    expect(await feePaid(addr)).toBe(0n);

    // Once it can receive again, the next payment larger than the fee pays it, once.
    await chain.send(token, call("setFrozen(address,bool)", COLLECTOR, 0n), DEPLOYER);
    await mint(token, addr, 2_000_000n);
    const later = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect([amountOf(later), feeOf(later)]).toEqual([500_000n, FEE]);
    expect(await feePaid(addr)).toBe(FEE);
  });

  it("a destination that cannot receive reverts the whole flush, fee included", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 6_000_000n);
    await chain.send(token, call("setFrozen(address,bool)", WALLET, 1n), DEPLOYER);

    const r = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(6_000_000n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
    expect(await chain.code(addr)).toBe("");

    await chain.send(token, call("setFrozen(address,bool)", WALLET, 0n), DEPLOYER);
    const later = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect([amountOf(later), feeOf(later)]).toEqual([4_500_000n, FEE]);
  });

  it("a token that claims success but moves nothing pays nobody", async () => {
    const token = await deployMock("LyingToken");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 6_000_000n);
    const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(6_000_000n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(0n);
  });

  it("a token that re-enters during the fee transfer cannot be charged twice or redirected", async () => {
    const token = await deployMock("ReentrantToken");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 8_000_000n);

    // Re-enter with the attacker as destination and collector: a different, empty clone. The outer flush is unaffected.
    await chain.send(token, call("setAttack(address,address,address,uint256,bytes32)", factory, ATTACKER, ATTACKER, FEE, s), DEPLOYER);
    const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect(r.ok).toBe(true);
    // Both of the flush's transfers (to the collector, then to the destination) re-entered.
    expect(asUint(await chain.view(token, call("reentryAttempts()")))).toBe(2n);
    expect([amountOf(r), feeOf(r)]).toEqual([8_000_000n - FEE, FEE]);
    expect(await tokenBalance(token, WALLET)).toBe(8_000_000n - FEE);
    expect(await tokenBalance(token, COLLECTOR)).toBe(FEE);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);

    // Re-enter with the same terms from inside the fee transfer. The inner flush sees the fee as already paid and
    // empties the address to the destination; the outer flush then finds neither "fee moved" nor "nothing moved"
    // and reverts everything. Nothing is paid twice and nothing leaves for anyone else.
    const t2 = withFee(WALLET2, token, FEE);
    const s2 = freshSalt();
    const addr2 = await predicted(t2, s2);
    await mint(token, addr2, 5_000_000n);
    const collectorBefore = await tokenBalance(token, COLLECTOR);
    await chain.send(token, call("setAttack(address,address,address,uint256,bytes32)", factory, WALLET2, COLLECTOR, FEE, s2), DEPLOYER);
    const r2 = await chain.send(factory, flushCall(t2, s2, token), STRANGER);
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe("TG: fee transfer mismatch");
    expect(await tokenBalance(token, addr2)).toBe(5_000_000n);
    expect(await tokenBalance(token, WALLET2)).toBe(0n);
    expect(await tokenBalance(token, COLLECTOR)).toBe(collectorBefore);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("nobody but the factory can touch a clone's fee state, and the logic contract's own storage is unused", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 4_000_000n);
    expect((await chain.send(factory, deployCall(t, s), STRANGER)).ok).toBe(true);

    for (const caller of [ATTACKER, FEE_PAYER, COLLECTOR, WALLET]) {
      // A direct call that names a huge fee cap and the attacker as collector.
      const direct = await chain.send(addr, call("flushToken(address,address,address,uint256)", token, ATTACKER, ATTACKER, 4_000_000n - 1n), caller);
      expect(direct.ok).toBe(false);
      expect(direct.reason).toBe("TG: only factory");
    }
    expect(await tokenBalance(token, addr)).toBe(4_000_000n);
    expect(await feePaid(addr)).toBe(0n);

    const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect([amountOf(r), feeOf(r)]).toEqual([2_500_000n, FEE]);
    expect(await feePaid(addr)).toBe(FEE);
    expect(await feePaid(implementation)).toBe(0n); // the fee state lives in each clone
    const sibling = await predicted(t, freshSalt());
    expect(await feesPaid([sibling])).toEqual([0n]);
  });

  it("the collector may be the destination itself (everything lands in one wallet)", async () => {
    const token = await deployMock("MockUSDT");
    const t = withFee(WALLET2, token, FEE, WALLET2);
    const s = freshSalt();
    const before = await tokenBalance(token, WALLET2);
    await mint(token, await predicted(t, s), 3_000_000n);
    const r = await chain.send(factory, flushCall(t, s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect([amountOf(r), feeOf(r)]).toEqual([1_500_000n, FEE]);
    expect((await tokenBalance(token, WALLET2)) - before).toBe(3_000_000n);
  });

  it("stays within the gas budget with a fee", async () => {
    const token = await deployMock("MockUSDT");
    await mint(token, WALLET, 1n);
    await mint(token, COLLECTOR, 1n);
    const t = withFee(WALLET, token, FEE);
    const s = freshSalt();
    const addr = await predicted(t, s);
    await mint(token, addr, 10_000_000n);
    const first = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect(first.ok).toBe(true);
    expect(feeOf(first)).toBe(FEE);
    await mint(token, addr, 1_000_000n);
    const second = await chain.send(factory, flushCall(t, s, token), FEE_PAYER);
    expect(second.ok).toBe(true);
    // Deploy + fee transfer + one storage write + transfer, then a plain transfer on later flushes.
    expect(first.gas).toBeLessThan(110_000n);
    expect(second.gas).toBeLessThan(20_000n);
  });
});

// ---------------------------------------------------------------- TRX

describe("flushTRX", () => {
  it("recovers TRX sent before deployment and TRX sent to a deployed clone", async () => {
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await chain.setBalance(addr, 5_000_000n);
    const before = await chain.balance(WALLET);

    const r = await chain.send(factory, flushTrxCall(plain(WALLET), s), STRANGER);
    expect(r.ok).toBe(true);
    expect(asUint(r.ret)).toBe(5_000_000n);
    expect(await chain.balance(addr)).toBe(0n);
    expect((await chain.balance(WALLET)) - before).toBe(5_000_000n);
    const flushed = r.logs.find((l) => l.topics[0] === FLUSHED)!;
    expect(flushed.topics[3]).toBe(hex(word(ZERO)));

    // Value sent to the deployed clone goes through receive().
    await chain.setBalance(STRANGER, 10n ** 18n);
    const pay = await chain.send(addr, new Uint8Array(), STRANGER, 2_000_000n);
    expect(pay.ok).toBe(true);
    expect(await chain.balance(addr)).toBe(2_000_000n);
    const again = await chain.send(factory, flushTrxCall(plain(WALLET), s), ATTACKER);
    expect(again.ok).toBe(true);
    expect(asUint(again.ret)).toBe(2_000_000n);
    expect((await chain.balance(WALLET)) - before).toBe(7_000_000n);

    const empty = await chain.send(factory, flushTrxCall(plain(WALLET), s), STRANGER);
    expect(empty.ok).toBe(true);
    expect(asUint(empty.ret)).toBe(0n);
    expect(empty.logs).toEqual([]);
  });

  it("reverts when the destination rejects TRX, and the TRX stays", async () => {
    const rejecting = await deployMock("RejectingReceiver");
    const s = freshSalt();
    const addr = await predicted(plain(rejecting), s);
    await chain.setBalance(addr, 1_000n);
    const r = await chain.send(factory, flushTrxCall(plain(rejecting), s), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: TRX send failed");
    expect(await chain.balance(addr)).toBe(1_000n);
  });

  it("cannot send TRX to another destination", async () => {
    const s = freshSalt();
    const addr = await predicted(plain(WALLET), s);
    await chain.setBalance(addr, 9_000n);
    const r = await chain.send(factory, flushTrxCall(plain(ATTACKER), s), ATTACKER);
    expect(r.ok).toBe(true);
    expect(asUint(r.ret)).toBe(0n);
    expect(await chain.balance(addr)).toBe(9_000n);
    expect(await chain.balance(ATTACKER)).toBe(0n);
  });
});

// ---------------------------------------------------------------- lens

describe("balancesOf", () => {
  it("returns balances in order", async () => {
    const token = await deployMock("MockUSDT");
    const holders = [
      createAddressFromString("0x4000000000000000000000000000000000000001"),
      createAddressFromString("0x4000000000000000000000000000000000000002"),
      createAddressFromString("0x4000000000000000000000000000000000000003"),
    ];
    await mint(token, holders[0]!, 11n);
    await mint(token, holders[2]!, 33n);
    const ret = await chain.view(factory, call("balancesOf(address,address[])", token, holders));
    // (offset, length, items...)
    expect(asUint(ret.subarray(32, 64))).toBe(3n);
    const items = [0, 1, 2].map((i) => asUint(ret.subarray(64 + i * 32, 96 + i * 32)));
    expect(items).toEqual([11n, 0n, 33n]);

    const empty = await chain.view(factory, call("balancesOf(address,address[])", token, []));
    expect(asUint(empty.subarray(32, 64))).toBe(0n);
  });

  it("reverts instead of reporting 0 when balanceOf fails or the token has no code", async () => {
    const token = await deployMock("MockUSDT");
    await chain.send(token, call("setBalanceOfReverts(bool)", 1n), DEPLOYER);
    const r = await chain.send(factory, call("balancesOf(address,address[])", token, [WALLET]), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: balanceOf failed");

    const noCode = createAddressFromString("0x5000000000000000000000000000000000000005");
    const r2 = await chain.send(factory, call("balancesOf(address,address[])", noCode, [WALLET]), STRANGER);
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe("TG: balanceOf failed");
  });
});
