// Executes the forwarder contracts on @ethereumjs/evm (London). Nothing here touches the network.
// ethereumjs uses Ethereum's 0xff CREATE2 prefix, so the factory calibrates itself to 0xff here; the TVM formula
// (0x41) is cross-checked through forwarderAddressWithPrefix and the vectors in test/create2.test.ts.

import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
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

const FLUSHED = topic("Flushed(address,address,address,uint256)");
const DEPLOYED = topic("ForwarderDeployed(address,address,bytes32)");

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

async function predicted(destination: Address, s: Uint8Array): Promise<Address> {
  return asAddress(await chain.view(factory, call("forwarderAddress(address,bytes32)", destination, s)));
}

const tsPredicted = (destination: Address, s: Uint8Array, prefix: number) =>
  new Address(create2Address(factory.bytes, forwarderCreate2Salt(destination.bytes, s), codeHash, prefix));

let nextSalt = 1000n;
const freshSalt = () => salt(nextSalt++);

beforeAll(async () => {
  output = compileContracts({ includeTests: true });
  chain = await Chain.create();
  factory = await chain.deploy(forwardersArtifact().contracts.TronGateForwarderFactory.bytecode, DEPLOYER);
  implementation = asAddress(await chain.view(factory, call("implementation()")));
  codeHash = await chain.view(factory, call("cloneCodeHash()"));
}, 60_000);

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
    expect(forwardersArtifact().contracts.TronGateForwarderFactory.methodIdentifiers).toEqual({
      "balancesOf(address,address[])": "e098e844",
      "cloneCodeHash()": "3fefc032",
      "create2Prefix()": "f6e9e41b",
      "deploy(address,bytes32)": "32c02a14",
      "flush(address,bytes32,address)": "3ce3efa9",
      "flushMany(address,bytes32[],address)": "7b93fc7f",
      "flushTRX(address,bytes32)": "ecbd6eee",
      "forwarderAddress(address,bytes32)": "19e8131e",
      "forwarderAddressWithPrefix(bytes1,address,bytes32)": "514ab65d",
      "implementation()": "5c60da1b",
      "isDeployed(address,bytes32)": "4d16a9fa",
    });
    expect(FLUSHED).toBe("f5c342afbc0fd5497d66d2246a8208902c06a969755b7f7c415041a67d222caf");
    expect(DEPLOYED).toBe("2211fc4e7096d5cc5ab1fcc4fbaec5de042ca727561d98d410ce9583b9ccc137");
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

  it("derives addresses exactly like src/tron/create2.ts, for both prefixes", async () => {
    for (const [dest, s] of [
      [WALLET, salt(1)],
      [WALLET2, salt(1)],
      [WALLET, unhex("ab".repeat(32))],
      [createAddressFromString("0x00000000000000000000000000000000000000ff"), salt(2)],
    ] as const) {
      expect((await predicted(dest, s)).toString()).toBe(tsPredicted(dest, s, EVM_CREATE2_PREFIX).toString());
      const tvm = asAddress(
        await chain.view(
          factory,
          call("forwarderAddressWithPrefix(bytes1,address,bytes32)", Uint8Array.of(0x41), dest, s),
        ),
      );
      expect(tvm.toString()).toBe(tsPredicted(dest, s, TVM_CREATE2_PREFIX).toString());
      expect(tvm.toString()).not.toBe((await predicted(dest, s)).toString());
      // The T... form agrees with forwarderAddress() too.
      expect(
        forwarderAddress({
          factory: evmToTron(factory.bytes),
          cloneCodeHash: "0x" + hex(codeHash),
          destination: evmToTron(dest.bytes),
          salt: "0x" + hex(s),
        }),
      ).toBe(evmToTron(tvm.bytes));
    }
  });

  it("deploys a clone whose runtime is exactly the EIP-1167 proxy for the implementation", async () => {
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    expect(asUint(await chain.view(factory, call("isDeployed(address,bytes32)", WALLET, s)))).toBe(0n);
    const r = await chain.send(factory, call("deploy(address,bytes32)", WALLET, s), STRANGER);
    expect(r.ok).toBe(true);
    expect(asAddress(r.ret).toString()).toBe(addr.toString());
    expect(await chain.code(addr)).toBe(
      "363d3d373d3d3d363d73" + hex(implementation.bytes) + "5af43d82803e903d91602b57fd5bf3",
    );
    expect(asUint(await chain.view(factory, call("isDeployed(address,bytes32)", WALLET, s)))).toBe(1n);
    expect(r.logs.map((l) => l.topics[0])).toEqual([DEPLOYED]);
    // Idempotent: a second deploy is a no-op that returns the same address.
    const again = await chain.send(factory, call("deploy(address,bytes32)", WALLET, s), ATTACKER);
    expect(again.ok).toBe(true);
    expect(asAddress(again.ret).toString()).toBe(addr.toString());
    expect(again.logs).toEqual([]);
  });

  it("rejects the zero destination", async () => {
    for (const data of [
      call("deploy(address,bytes32)", ZERO, salt(1)),
      call("flushTRX(address,bytes32)", ZERO, salt(1)),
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
      const addr = await predicted(WALLET, s);
      await mint(token, addr, 49_900_000n);
      expect(await chain.code(addr)).toBe("");

      // Anyone may call flush; the fee payer is just another caller.
      const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), FEE_PAYER);
      expect(r.ok).toBe(true);
      expect(asUint(r.ret)).toBe(49_900_000n);
      expect(await tokenBalance(token, addr)).toBe(0n);
      expect(await tokenBalance(token, WALLET)).toBe(49_900_000n);

      const factoryLogs = r.logs.filter((l) => l.address === hex(factory.bytes));
      expect(factoryLogs.map((l) => l.topics[0])).toEqual([DEPLOYED, FLUSHED]);
      const flushed = factoryLogs[1]!;
      expect(flushed.topics.slice(1)).toEqual([hex(word(addr)), hex(word(WALLET)), hex(word(token))]);
      expect(asUint(flushed.data)).toBe(49_900_000n);

      // Re-flush is harmless: returns 0, emits nothing, does not revert.
      const again = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
      expect(again.ok).toBe(true);
      expect(asUint(again.ret)).toBe(0n);
      expect(again.logs).toEqual([]);

      // A top-up to the now deployed address is flushed the same way.
      await mint(token, addr, 5_000_000n);
      const topUp = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
      expect(topUp.ok).toBe(true);
      expect(asUint(topUp.ret)).toBe(5_000_000n);
      expect(await tokenBalance(token, WALLET)).toBe(54_900_000n);
    });
  }

  it("a stranger's flush still pays only the bound destination", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    await mint(token, addr, 10n ** 9n);
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), ATTACKER);
    expect(r.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(10n ** 9n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("cannot redirect: another destination with the same salt is a different, empty address", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const victim = await predicted(WALLET, s);
    await mint(token, victim, 7_000_000n);
    const other = await predicted(ATTACKER, s);
    expect(other.toString()).not.toBe(victim.toString());

    const r = await chain.send(factory, call("flush(address,bytes32,address)", ATTACKER, s, token), ATTACKER);
    expect(r.ok).toBe(true);
    expect(asUint(r.ret)).toBe(0n);
    expect(await tokenBalance(token, victim)).toBe(7_000_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("direct calls to a clone or to the logic contract revert", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const clone = await predicted(WALLET, s);
    await mint(token, clone, 1_000n);
    await chain.setBalance(clone, 1_000n);
    expect((await chain.send(factory, call("deploy(address,bytes32)", WALLET, s), STRANGER)).ok).toBe(true);
    await mint(token, implementation, 1_000n);
    await chain.setBalance(implementation, 1_000n);

    for (const target of [clone, implementation]) {
      for (const caller of [ATTACKER, FEE_PAYER]) {
        const t = await chain.send(target, call("flushToken(address,address)", token, ATTACKER), caller);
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
    const addr = await predicted(WALLET, s);
    await mint(token, addr, 1_000_000n);
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(1_000_000n);
    expect(await chain.code(addr)).toBe(""); // the whole call reverted, including the deployment
  });

  it("reverts when the token refuses the transfer (frozen), and the funds can be flushed later", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    await mint(token, addr, 3_000_000n);
    await chain.send(token, call("setFrozen(address,bool)", WALLET, 1n), DEPLOYER);
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: token did not move");
    expect(await tokenBalance(token, addr)).toBe(3_000_000n);

    await chain.send(token, call("setFrozen(address,bool)", WALLET, 0n), DEPLOYER);
    const later = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(later.ok).toBe(true);
    expect(await tokenBalance(token, WALLET)).toBe(3_000_000n);
  });

  it("reverts when the token's balanceOf fails", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    await mint(token, await predicted(WALLET, s), 1n);
    await chain.send(token, call("setBalanceOfReverts(bool)", 1n), DEPLOYER);
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: balanceOf failed");
  });

  it("a token that re-enters flush cannot move funds anywhere but the destination", async () => {
    const token = await deployMock("ReentrantToken");
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    await mint(token, addr, 8_000_000n);

    // Re-enter with the attacker as destination and the victim's salt: a different, empty clone.
    await chain.send(token, call("setAttack(address,address,bytes32)", factory, ATTACKER, s), DEPLOYER);
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(asUint(await chain.view(token, call("reentryAttempts()")))).toBe(1n);
    expect(await tokenBalance(token, WALLET)).toBe(8_000_000n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
    expect(await tokenBalance(token, addr)).toBe(0n);

    // Re-enter with the same (destination, salt): the inner flush empties the address first.
    // The funds still end at the destination and the outer flush does not revert.
    const s2 = freshSalt();
    const addr2 = await predicted(WALLET2, s2);
    await mint(token, addr2, 2_000_000n);
    await chain.send(token, call("setAttack(address,address,bytes32)", factory, WALLET2, s2), DEPLOYER);
    const r2 = await chain.send(factory, call("flush(address,bytes32,address)", WALLET2, s2, token), STRANGER);
    expect(r2.ok).toBe(true);
    expect(await tokenBalance(token, WALLET2)).toBe(2_000_000n);
    expect(await tokenBalance(token, addr2)).toBe(0n);
    expect(await tokenBalance(token, ATTACKER)).toBe(0n);
  });

  it("flushMany flushes funded addresses and skips empty ones", async () => {
    const token = await deployMock("MockUSDT");
    const salts = [freshSalt(), freshSalt(), freshSalt()];
    const addrs = await Promise.all(salts.map((s) => predicted(WALLET2, s)));
    const before = await tokenBalance(token, WALLET2);
    await mint(token, addrs[0]!, 1_000_000n);
    await mint(token, addrs[2]!, 2_500_000n);
    // Deploy the empty one too, so the batch covers deployed-and-empty as well.
    await chain.send(factory, call("deploy(address,bytes32)", WALLET2, salts[1]!), STRANGER);
    const r = await chain.send(factory, call("flushMany(address,bytes32[],address)", WALLET2, salts, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(asUint(r.ret)).toBe(3_500_000n);
    expect((await tokenBalance(token, WALLET2)) - before).toBe(3_500_000n);
    expect(r.logs.filter((l) => l.topics[0] === FLUSHED)).toHaveLength(2);
  });

  it("flushing an empty undeployed address deploys the clone and returns 0 (cost the sweeper avoids)", async () => {
    const token = await deployMock("MockUSDT");
    const s = freshSalt();
    const r = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), STRANGER);
    expect(r.ok).toBe(true);
    expect(asUint(r.ret)).toBe(0n);
    expect((await chain.code(await predicted(WALLET, s))).length).toBeGreaterThan(0);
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
    const addr = await predicted(WALLET, s);
    await mint(token, addr, 1_000_000n);
    const first = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), FEE_PAYER);
    expect(first.ok).toBe(true);
    await mint(token, addr, 1_000_000n);
    const second = await chain.send(factory, call("flush(address,bytes32,address)", WALLET, s, token), FEE_PAYER);
    expect(second.ok).toBe(true);
    expect(first.gas).toBeLessThan(70_000n);
    expect(second.gas).toBeLessThan(15_000n);
  });
});

// ---------------------------------------------------------------- TRX

describe("flushTRX", () => {
  it("recovers TRX sent before deployment and TRX sent to a deployed clone", async () => {
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    await chain.setBalance(addr, 5_000_000n);
    const before = await chain.balance(WALLET);

    const r = await chain.send(factory, call("flushTRX(address,bytes32)", WALLET, s), STRANGER);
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
    const again = await chain.send(factory, call("flushTRX(address,bytes32)", WALLET, s), ATTACKER);
    expect(again.ok).toBe(true);
    expect(asUint(again.ret)).toBe(2_000_000n);
    expect((await chain.balance(WALLET)) - before).toBe(7_000_000n);

    const empty = await chain.send(factory, call("flushTRX(address,bytes32)", WALLET, s), STRANGER);
    expect(empty.ok).toBe(true);
    expect(asUint(empty.ret)).toBe(0n);
    expect(empty.logs).toEqual([]);
  });

  it("reverts when the destination rejects TRX, and the TRX stays", async () => {
    const rejecting = await deployMock("RejectingReceiver");
    const s = freshSalt();
    const addr = await predicted(rejecting, s);
    await chain.setBalance(addr, 1_000n);
    const r = await chain.send(factory, call("flushTRX(address,bytes32)", rejecting, s), STRANGER);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("TG: TRX send failed");
    expect(await chain.balance(addr)).toBe(1_000n);
  });

  it("cannot send TRX to another destination", async () => {
    const s = freshSalt();
    const addr = await predicted(WALLET, s);
    await chain.setBalance(addr, 9_000n);
    const r = await chain.send(factory, call("flushTRX(address,bytes32)", ATTACKER, s), ATTACKER);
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
