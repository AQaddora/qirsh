import { keccak_256 } from "@noble/hashes/sha3";
import { evmToTron, tronToEvm } from "./address.js";

/** TRON derives CREATE2 addresses with 0x41 where Ethereum uses 0xff. */
export const TVM_CREATE2_PREFIX = 0x41;
/** Ethereum's EIP-1014 prefix. Only used to cross-check the contracts on an EVM in tests. */
export const EVM_CREATE2_PREFIX = 0xff;

/** EIP-1167 creation code around the 20-byte implementation address. Must match the factory's _cloneCode. */
const CLONE_PREFIX = hexToBytes("3d602d80600a3d3981f3363d3d373d3d3d363d73");
const CLONE_SUFFIX = hexToBytes("5af43d82803e903d91602b57fd5bf3");

/** Domain separator for invoice salts (design D4). Changing it changes every deposit address. */
const SALT_DOMAIN = "TronGate forwarder salt v1:";

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("Invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function requireBytes(value: unknown, length: number, name: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error(`${name} must be ${length} bytes`);
  return value;
}

function hex32(value: unknown, name: string): Uint8Array {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${name} must be 0x + 64 hex`);
  return hexToBytes(value.slice(2));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** keccak256(prefix ++ deployer20 ++ salt32 ++ initCodeHash32)[12..32] */
export function create2Address(
  deployer20: Uint8Array,
  salt32: Uint8Array,
  initCodeHash32: Uint8Array,
  prefix: number = TVM_CREATE2_PREFIX,
): Uint8Array {
  requireBytes(deployer20, 20, "deployer");
  requireBytes(salt32, 32, "salt");
  requireBytes(initCodeHash32, 32, "initCodeHash");
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 0xff) throw new Error("prefix must be one byte");
  return keccak_256(concat(Uint8Array.of(prefix), deployer20, salt32, initCodeHash32)).slice(12);
}

/** EIP-1167 creation code for `implementation20` (55 bytes). Must stay byte-identical to the factory's _cloneCode. */
export function cloneInitCode(implementation20: Uint8Array): Uint8Array {
  requireBytes(implementation20, 20, "implementation");
  return concat(CLONE_PREFIX, implementation20, CLONE_SUFFIX);
}

/** keccak256 of the clone creation code: what the factory exposes as cloneCodeHash(). */
export function cloneCodeHash(implementation20: Uint8Array): Uint8Array {
  return keccak_256(cloneInitCode(implementation20));
}

/** keccak256(abi.encode(destination, salt)): 12 zero bytes ++ destination20 ++ salt32 */
export function forwarderCreate2Salt(destination20: Uint8Array, salt32: Uint8Array): Uint8Array {
  requireBytes(destination20, 20, "destination");
  requireBytes(salt32, 32, "salt");
  return keccak_256(concat(new Uint8Array(12), destination20, salt32));
}

export interface ForwarderParams {
  /** Factory address, T... */
  factory: string;
  /** 0x + 64 hex, from forwarder_factories */
  cloneCodeHash: string;
  /** Destination wallet, T... */
  destination: string;
  /** 0x + 64 hex */
  salt: string;
}

/** The deposit address (T...) for an invoice. Pure, no network. */
export function forwarderAddress(p: ForwarderParams, prefix: number = TVM_CREATE2_PREFIX): string {
  const factory = tronToEvm(p.factory);
  const destination = tronToEvm(p.destination);
  const codeHash = hex32(p.cloneCodeHash, "cloneCodeHash");
  const salt = hex32(p.salt, "salt");
  return evmToTron(create2Address(factory, forwarderCreate2Salt(destination, salt), codeHash, prefix));
}

/**
 * 0x + 64 hex: keccak256(utf8("TronGate forwarder salt v1:" + invoiceId)).
 * Deterministic and public on purpose (D4): an invoice id is enough to find and flush its address without the database.
 */
export function forwarderSaltForInvoice(invoiceId: string): string {
  if (typeof invoiceId !== "string" || invoiceId.length === 0) throw new Error("invoiceId must be a non-empty string");
  return "0x" + bytesToHex(keccak_256(new TextEncoder().encode(SALT_DOMAIN + invoiceId)));
}
