#!/usr/bin/env node
// Builds contracts/ with solc-js 0.8.19 and writes contracts/artifacts/forwarders.json.
// The runtime reads only that JSON, so solc stays a devDependency.
//
//   node scripts/compile-contracts.mjs           write the artifact
//   node scripts/compile-contracts.mjs --check   exit 1 if the committed artifact is stale
//
// test/contracts.test.ts imports compileContracts() and buildArtifact() to prove the committed file is honest.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CONTRACTS_DIR = join(ROOT, "contracts");
export const ARTIFACT_PATH = join(CONTRACTS_DIR, "artifacts", "forwarders.json");

/** Contract generation. v1 had no fee terms; v2 binds a fee collector and a fee cap into each deposit address. */
export const CONTRACTS_VERSION = 2;
export const SOLC_VERSION = "0.8.19+commit.7dd6d404";
export const SETTINGS = Object.freeze({
  evmVersion: "london",
  optimizer: { enabled: true, runs: 200 },
  metadata: { bytecodeHash: "none" },
});

/** The contracts that ship. Everything else under contracts/ (test/) is compiled only for tests. */
export const PRODUCTION = Object.freeze({
  "TronGateForwarder.sol": "TronGateForwarder",
  "TronGateForwarderFactory.sol": "TronGateForwarderFactory",
});

function listSources(dir, includeTests) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "artifacts") continue;
      if (entry.name === "test" && !includeTests) continue;
      out.push(...listSources(full, includeTests));
    } else if (entry.name.endsWith(".sol")) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Compiles every .sol file under contracts/ (sources keyed by their path relative to contracts/, so
 * `import "./TronGateForwarder.sol"` resolves). Returns solc's standard JSON output. Throws on any error.
 */
export function compileContracts({ includeTests = false } = {}) {
  const solc = require("solc");
  const version = solc.version();
  if (!version.startsWith(SOLC_VERSION)) throw new Error(`Expected solc ${SOLC_VERSION}, found ${version}`);
  const sources = {};
  for (const file of listSources(CONTRACTS_DIR, includeTests)) {
    sources[relative(CONTRACTS_DIR, file).split(sep).join("/")] = { content: readFileSync(file, "utf8") };
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      ...SETTINGS,
      outputSelection: {
        "*": { "": ["ast"], "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences", "evm.methodIdentifiers"] },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  return output;
}

/** AST id -> name of every variable declaration in solc's output (to name immutableReferences). */
function variableNames(output) {
  const names = new Map();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (node.nodeType === "VariableDeclaration" && typeof node.id === "number") names.set(String(node.id), node.name);
    for (const v of Object.values(node)) if (v && typeof v === "object") walk(v);
  };
  for (const src of Object.values(output.sources ?? {})) walk(src.ast);
  return names;
}

/** The committed artifact shape (design section 1.1), built from solc output. */
export function buildArtifact(output) {
  const names = variableNames(output);
  const contracts = {};
  for (const [file, name] of Object.entries(PRODUCTION)) {
    const c = output.contracts?.[file]?.[name];
    if (!c) throw new Error(`Missing ${name} in ${file}`);
    const refs = c.evm.deployedBytecode.immutableReferences ?? {};
    const immutableRanges = Object.values(refs)
      .flat()
      .map(({ start, length }) => ({ start, length }))
      .sort((a, b) => a.start - b.start);
    // Every code reference of each immutable, by variable name: verifyFactory checks each one, not only the getter.
    const immutables = Object.fromEntries(
      Object.entries(refs)
        .map(([id, list]) => {
          const varName = names.get(id);
          if (!varName) throw new Error(`${name}: no declaration for immutable AST id ${id}`);
          return [varName, list.map(({ start, length }) => ({ start, length })).sort((a, b) => a.start - b.start)];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    contracts[name] = {
      abi: c.abi,
      bytecode: c.evm.bytecode.object,
      deployedBytecode: c.evm.deployedBytecode.object,
      immutableRanges,
      immutables,
      methodIdentifiers: Object.fromEntries(
        Object.entries(c.evm.methodIdentifiers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    };
  }
  return {
    version: CONTRACTS_VERSION,
    compiler: {
      version: SOLC_VERSION,
      evmVersion: SETTINGS.evmVersion,
      optimizer: { ...SETTINGS.optimizer },
      bytecodeHash: SETTINGS.metadata.bytecodeHash,
    },
    contracts,
  };
}

export function serializeArtifact(artifact) {
  return JSON.stringify(artifact, null, 2) + "\n";
}

function main() {
  const text = serializeArtifact(buildArtifact(compileContracts()));
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(ARTIFACT_PATH, "utf8");
    } catch {}
    if (current !== text) {
      console.error(`${relative(ROOT, ARTIFACT_PATH)} is stale. Run: node scripts/compile-contracts.mjs`);
      process.exit(1);
    }
    console.log(`${relative(ROOT, ARTIFACT_PATH)} is up to date.`);
    return;
  }
  mkdirSync(dirname(ARTIFACT_PATH), { recursive: true });
  writeFileSync(ARTIFACT_PATH, text);
  const a = JSON.parse(text).contracts;
  for (const [name, c] of Object.entries(a)) {
    console.log(`${name}: creation ${c.bytecode.length / 2} bytes, runtime ${c.deployedBytecode.length / 2} bytes`);
  }
  console.log(`Wrote ${relative(ROOT, ARTIFACT_PATH)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
