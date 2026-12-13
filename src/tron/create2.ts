import { keccak_256 } from "@noble/hashes/sha3";
import { evmToTron, tronToEvm } from "./address.js";

/**
 * Contract generation this build derives addresses for and flushes through. v1 (no fee terms, salt =
 * keccak256(abi.encode(destination, salt))) is not supported any more: v1 factories are never used for new invoices.
 */
export const FORWARDER_VERSION = 2;

/** TRON derives CREATE2 addresses with 0x41 where Ethereum uses 0xff. */
export const TVM_CREATE2_PREFIX = 0x41;
/** Ethereum's EIP-1014 prefix. Only used to cross-check the contracts on an EVM in tests. */
export const EVM_CREATE2_PREFIX = 0xff;

/** EIP-1167 creation code around the 20-byte implementation address. Must match the factory's _cloneCode. */
const CLONE_PREFIX = hexToBytes("3d602d80600a3d3981f3363d3d373d3d3d363d73");
const CLONE_SUFFIX = hexToBytes("5af43d82803e903d91602b57fd5bf3");

/** Domain separator for invoice salts (design D4). Changing it changes every deposit address, so it keeps the project's original name. */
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

const ZERO20 = new Uint8Array(20);
const MAX_UINT256 = (1n << 256n) - 1n;

function uint256Word(value: bigint, name: string): Uint8Array {
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT256) throw new Error(`${name} must be a uint256 bigint`);
  return hexToBytes(value.toString(16).padStart(64, "0"));
}

/**
 * keccak256(abi.encode(destination, collector, feeToken, fee, salt)): five 32-byte words, addresses left-padded.
 * A fee-less address uses 20 zero bytes for collector and feeToken and fee 0.
 */
export function forwarderCreate2Salt(
  destination20: Uint8Array,
  collector20: Uint8Array,
  feeToken20: Uint8Array,
  fee: bigint,
  salt32: Uint8Array,
): Uint8Array {
  requireBytes(destination20, 20, "destination");
  requireBytes(collector20, 20, "collector");
  requireBytes(feeToken20, 20, "feeToken");
  requireBytes(salt32, 32, "salt");
  const pad = new Uint8Array(12);
  return keccak_256(concat(pad, destination20, pad, collector20, pad, feeToken20, uint256Word(fee, "fee"), salt32));
}

/**
 * What is bound into a deposit address besides the factory. Funds can only go to `destination`, except for at most
 * `fee` base units of `feeToken` in total, which can only go to `collector`.
 */
export interface ForwarderTerms {
  /** Destination wallet, T... */
  destination: string;
  /** Fee collector, T..., or null when the address pays no fee. */
  collector: string | null;
  /** Token the fee is paid in, T..., or null when the address pays no fee. */
  feeToken: string | null;
  /** Total fee the address may ever pay, base units. 0n when it pays no fee. */
  fee: bigint;
  /** 0x + 64 hex */
  salt: string;
}

export interface ForwarderParams extends ForwarderTerms {
  /** Factory address, T... */
  factory: string;
  /** 0x + 64 hex, from forwarder_factories */
  cloneCodeHash: string;
}

/**
 * Throws unless the fee terms are in the one form the factory accepts: either no fee (collector and feeToken null,
 * fee 0n) or a fee with both addresses. The factory's deploy() has the same rule.
 */
export function assertCanonicalTerms(t: Pick<ForwarderTerms, "collector" | "feeToken" | "fee">): void {
  if (typeof t.fee !== "bigint" || t.fee < 0n || t.fee > MAX_UINT256) throw new Error("fee must be a uint256 bigint");
  const none = t.fee === 0n;
  if (none !== (t.collector === null) || none !== (t.feeToken === null)) {
    throw new Error("fee terms must be all set (collector, feeToken, fee > 0) or all empty");
  }
}

/** The deposit address (T...) for an invoice. Pure, no network. */
export function forwarderAddress(p: ForwarderParams, prefix: number = TVM_CREATE2_PREFIX): string {
  const factory = tronToEvm(p.factory);
  const destination = tronToEvm(p.destination);
  assertCanonicalTerms(p);
  const collector = p.collector === null ? ZERO20 : tronToEvm(p.collector);
  const feeToken = p.feeToken === null ? ZERO20 : tronToEvm(p.feeToken);
  const codeHash = hex32(p.cloneCodeHash, "cloneCodeHash");
  const salt = hex32(p.salt, "salt");
  return evmToTron(create2Address(factory, forwarderCreate2Salt(destination, collector, feeToken, p.fee, salt), codeHash, prefix));
}

/**
 * 0x + 64 hex: keccak256(utf8("TronGate forwarder salt v1:" + invoiceId)).
 * Deterministic and public on purpose (D4): an invoice id is enough to find and flush its address without the database.
 */
export function forwarderSaltForInvoice(invoiceId: string): string {
  if (typeof invoiceId !== "string" || invoiceId.length === 0) throw new Error("invoiceId must be a non-empty string");
  return "0x" + bytesToHex(keccak_256(new TextEncoder().encode(SALT_DOMAIN + invoiceId)));
}

/**
 * Domain separator for customer salts (a deposit address per customer). Different from SALT_DOMAIN, so a customer
 * salt can never equal an invoice salt. The contract never sees how a salt was made: this is not a contract change.
 */
const CUSTOMER_SALT_DOMAIN = "Qirsh customer deposit salt v1:";

/** What a store may send as `customer_ref`: 1 to 128 printable ASCII characters, no spaces at either end. */
export const CUSTOMER_REF_PATTERN = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/;

/**
 * 0x + 64 hex: keccak256(utf8("Qirsh customer deposit salt v1:" + projectId + "\n" + customerRef)).
 * Project ids never contain a newline and the customer reference is printable ASCII, so the encoding is unambiguous.
 * Like invoice salts it is public on purpose: the project id and the customer reference are enough to find and
 * flush the address without the database.
 */
export function forwarderSaltForCustomer(projectId: string, customerRef: string): string {
  if (typeof projectId !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(projectId)) throw new Error("projectId must be 1-64 letters, digits or _");
  if (typeof customerRef !== "string" || !CUSTOMER_REF_PATTERN.test(customerRef)) throw new Error("customerRef must be 1-128 printable ASCII characters");
  return "0x" + bytesToHex(keccak_256(new TextEncoder().encode(`${CUSTOMER_SALT_DOMAIN}${projectId}\n${customerRef}`)));
}
