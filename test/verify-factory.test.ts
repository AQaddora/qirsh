// verifyFactory against the real contracts executed on @ethereumjs/evm, with CREATE2 switched to the TVM's 0x41
// preimage so the factory calibrates itself exactly as it does on TRON. The node is a fake TronRpc backed by that EVM.
// Nothing here touches the network.

import { beforeAll, describe, expect, it } from "vitest";
import { createEVM, type EVM } from "@ethereumjs/evm";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { Address, createAddressFromString } from "@ethereumjs/util";
import { keccak_256 } from "@noble/hashes/sha3";
import { loadConfig } from "../src/config.js";
import { decodeRevertReason, fromHex, selector, toHex } from "../src/tron/abi.js";
import { evmToTron, tronToEvm } from "../src/tron/address.js";
import { forwardersArtifact } from "../src/tron/artifact.js";
import { TVM_CREATE2_PREFIX, create2Address } from "../src/tron/create2.js";
import { FactoryVerificationError, TronForwarderChain } from "../src/tron/forwarder-chain.js";
import type { TronRpc } from "../src/tron/rpc.js";
import { API_KEY, MERCHANT } from "./helpers.js";

const DEPLOYER = createAddressFromString("0x1000000000000000000000000000000000000001");

let evm: EVM;
let factory: Address;
let factoryTron: string;
let original: Uint8Array;

/** An EVM whose CREATE2 derives addresses like the TVM: keccak256(0x41 ++ deployer ++ salt ++ keccak256(code)). */
async function tvmLikeEvm(): Promise<EVM> {
  const e = await createEVM({ common: new Common({ chain: Mainnet, hardfork: Hardfork.London }) });
  const inner = e as unknown as { _generateAddress(m: { salt?: Uint8Array; caller: Address; code: Uint8Array }): Promise<Address> };
  const base = inner._generateAddress.bind(e);
  inner._generateAddress = async (m) =>
    m.salt ? new Address(create2Address(m.caller.bytes, m.salt, keccak_256(m.code), TVM_CREATE2_PREFIX)) : base(m);
  return e;
}

/** The parts of TronRpc that verifyFactory uses, answered by the EVM. Constant calls never change state. */
function fakeRpc(): TronRpc {
  return {
    async contractInfo(address: string) {
      const code = await evm.stateManager.getCode(new Address(tronToEvm(address)));
      return code.length ? { runtimeCode: toHex(code) } : undefined;
    },
    async callConstant(p: { owner: string; contract: string; selector: string; parameter: string }) {
      await evm.stateManager.checkpoint();
      try {
        const r = await evm.runCall({
          caller: new Address(tronToEvm(p.owner)),
          to: new Address(tronToEvm(p.contract)),
          data: Uint8Array.from([...selector(p.selector), ...fromHex(p.parameter)]),
          gasLimit: 5_000_000n,
        });
        const ex = r.execResult;
        const result = toHex(ex.returnValue);
        if (ex.exceptionError) return { ok: false, result, energyUsed: 0, revertReason: decodeRevertReason(result) ?? "reverted" };
        return { ok: true, result, energyUsed: Number(ex.executionGasUsed) };
      } finally {
        await evm.stateManager.revert();
      }
    },
  } as unknown as TronRpc;
}

function chain() {
  const config = loadConfig({
    NETWORK: "nile",
    MERCHANT_ADDRESS: MERCHANT,
    API_SECRET_KEY: API_KEY,
    DATABASE_PATH: ":memory:",
    PUBLIC_URL: "https://pay.example.com",
  });
  return new TronForwarderChain(config, { rpcFor: () => fakeRpc() });
}

async function patchFactory(offset: number, word: Uint8Array) {
  const code = Uint8Array.from(original);
  code.set(word, offset);
  await evm.stateManager.putCode(factory, code);
}

beforeAll(async () => {
  evm = await tvmLikeEvm();
  const r = await evm.runCall({ caller: DEPLOYER, data: fromHex(forwardersArtifact().contracts.TronGateForwarderFactory.bytecode), gasLimit: 10_000_000n });
  if (r.execResult.exceptionError || !r.createdAddress) throw new Error(`factory deploy failed: ${r.execResult.exceptionError?.error}`);
  factory = r.createdAddress;
  factoryTron = evmToTron(factory.bytes);
  original = await evm.stateManager.getCode(factory);
}, 60_000);

describe("verifyFactory (TVM-prefixed EVM)", () => {
  it("accepts the genuine factory, which calibrated itself to 0x41", async () => {
    const res = await chain().verifyFactory("nile", factoryTron);
    const impl = (await evm.runCall({ caller: DEPLOYER, to: factory, data: selector("implementation()"), gasLimit: 100_000n })).execResult.returnValue;
    expect(res.implementation).toBe(evmToTron(impl.slice(12)));
  });

  it("rejects a factory where any single reference of an immutable is patched (getters unchanged)", async () => {
    const { immutables } = forwardersArtifact().contracts.TronGateForwarderFactory;
    const refs = Object.entries(immutables).flatMap(([name, list]) => list.map((r) => ({ name, ...r })));
    expect(refs.length).toBe(8);
    const evil = new Uint8Array(32);
    evil.set(fromHex("66".repeat(20)), 12);
    try {
      for (const ref of refs) {
        await patchFactory(ref.start, evil);
        await expect(chain().verifyFactory("nile", factoryTron), `${ref.name}@${ref.start}`).rejects.toBeInstanceOf(FactoryVerificationError);
      }
    } finally {
      await evm.stateManager.putCode(factory, original);
    }
  });

  it("the reported attack: only deploy()'s copy of `implementation` is patched; the getters and probes still agree", async () => {
    const refs = forwardersArtifact().contracts.TronGateForwarderFactory.immutables.implementation!;
    const deployRef = refs[refs.length - 1]!; // the reference _cloneCode reads inside deploy()
    const evil = new Uint8Array(32);
    evil.set(fromHex("66".repeat(20)), 12);
    try {
      await patchFactory(deployRef.start, evil);
      const view = await evm.runCall({ caller: DEPLOYER, to: factory, data: selector("implementation()"), gasLimit: 100_000n });
      expect(toHex(view.execResult.returnValue)).toBe(toHex(original.subarray(refs[0]!.start, refs[0]!.start + 32)));
      await expect(chain().verifyFactory("nile", factoryTron)).rejects.toThrow(/immutable implementation at code offset/);
    } finally {
      await evm.stateManager.putCode(factory, original);
    }
    await expect(chain().verifyFactory("nile", factoryTron)).resolves.toBeDefined();
  });
});
