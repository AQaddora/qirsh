import { readFileSync } from "node:fs";
import { FORWARDER_VERSION } from "./create2.js";

/** One contract in contracts/artifacts/forwarders.json (built by scripts/compile-contracts.mjs). */
export interface ContractArtifact {
  abi: unknown[];
  /** Creation code, hex without 0x. */
  bytecode: string;
  /** Runtime code with immutables zeroed, hex without 0x, as solc prints it. */
  deployedBytecode: string;
  /** Byte ranges of immutables in deployedBytecode, sorted by start. */
  immutableRanges: { start: number; length: number }[];
  /** The same ranges grouped by immutable variable name (each immutable can be referenced several times). */
  immutables: Record<string, { start: number; length: number }[]>;
  /** Function signature -> 4-byte selector, hex without 0x. */
  methodIdentifiers: Record<string, string>;
}

export interface ForwardersArtifact {
  /** Contract generation (scripts/compile-contracts.mjs CONTRACTS_VERSION). Must equal FORWARDER_VERSION. */
  version: number;
  compiler: {
    version: string;
    evmVersion: string;
    optimizer: { enabled: boolean; runs: number };
    bytecodeHash: string;
  };
  contracts: {
    TronGateForwarderFactory: ContractArtifact;
    TronGateForwarder: ContractArtifact;
  };
}

let cached: ForwardersArtifact | undefined;

/** The committed contract build. Read once; resolves from both src/tron/ (tsx) and dist/tron/ (build). */
export function forwardersArtifact(): ForwardersArtifact {
  if (!cached) {
    const text = readFileSync(new URL("../../contracts/artifacts/forwarders.json", import.meta.url), "utf8");
    const parsed = JSON.parse(text) as ForwardersArtifact;
    if (parsed.version !== FORWARDER_VERSION) {
      throw new Error(`contracts/artifacts/forwarders.json is version ${String(parsed.version)}, this build needs ${FORWARDER_VERSION}`);
    }
    for (const name of ["TronGateForwarderFactory", "TronGateForwarder"] as const) {
      const c = parsed.contracts?.[name];
      if (!c || !/^[0-9a-f]+$/.test(c.bytecode) || !/^[0-9a-f]+$/.test(c.deployedBytecode) || !c.immutables || typeof c.immutables !== "object") {
        throw new Error(`contracts/artifacts/forwarders.json: ${name} is missing or malformed`);
      }
    }
    cached = parsed;
  }
  return cached;
}

/** 4-byte selector (hex, no 0x) of a factory function, e.g. "flush(address,address,address,uint256,bytes32,address)". Throws if unknown. */
export function factorySelector(signature: string): string {
  const sel = forwardersArtifact().contracts.TronGateForwarderFactory.methodIdentifiers[signature];
  if (!sel) throw new Error(`Unknown factory function: ${signature}`);
  return sel;
}
