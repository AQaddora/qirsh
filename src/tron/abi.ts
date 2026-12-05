/**
 * The little bit of Solidity ABI encoding the forwarder factory needs. Static types only, plus one dynamic
 * address[] (balancesOf) and one dynamic bytes32[] (flushMany). Addresses are encoded as 12 zero bytes plus the
 * 20-byte form, never with TRON's 0x41 prefix.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { base58CheckDecode, evmToTron } from "./address.js";

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;

/** Strict hex to bytes. Accepts an optional 0x prefix; throws on odd length or a non-hex character. */
export function fromHex(hex: string, expectedLength?: number): Uint8Array {
  if (typeof hex !== "string") throw new Error("fromHex: expected a string");
  const h = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (!HEX_RE.test(h)) throw new Error("fromHex: invalid hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  if (expectedLength !== undefined && out.length !== expectedLength) {
    throw new Error(`fromHex: expected ${expectedLength} bytes, got ${out.length}`);
  }
  return out;
}

/** Bytes to lowercase hex without a prefix. */
export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** First 4 bytes of keccak256(signature), e.g. selector("flush(address,bytes32,address)") = 3ce3efa9. */
export function selector(signature: string): Uint8Array {
  return keccak_256(new TextEncoder().encode(signature)).slice(0, 4);
}

export function selectorHex(signature: string): string {
  return toHex(selector(signature));
}

const MAX_UINT256 = (1n << 256n) - 1n;

export function encodeUint(value: bigint | number): Uint8Array {
  const v = typeof value === "number" ? BigInt(value) : value;
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("encodeUint: not a safe integer");
  if (v < 0n || v > MAX_UINT256) throw new Error("encodeUint: out of range");
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0 && x > 0n; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** A T... address or its 20 raw bytes, as one ABI word. */
export function encodeAddress(address: string | Uint8Array): Uint8Array {
  const a20 = typeof address === "string" ? base58CheckDecode(address).subarray(1) : address;
  if (a20.length !== 20) throw new Error("encodeAddress: expected 20 bytes");
  const out = new Uint8Array(32);
  out.set(a20, 12);
  return out;
}

export function encodeBytes32(value: string | Uint8Array): Uint8Array {
  const b = typeof value === "string" ? fromHex(value, 32) : value;
  if (b.length !== 32) throw new Error("encodeBytes32: expected 32 bytes");
  return Uint8Array.from(b);
}

/** A dynamic array of static words (tail part only: length, then items). The caller writes the head offset. */
function encodeWordArray(words: Uint8Array[]): Uint8Array {
  return concatBytes(encodeUint(words.length), ...words);
}

/** Tail of an address[] (length, items). Pass it to encodeArgs as `{ dynamic }`, which writes the head offset. */
export function encodeAddressArray(addresses: (string | Uint8Array)[]): Uint8Array {
  return encodeWordArray(addresses.map(encodeAddress));
}

export function encodeBytes32Array(values: (string | Uint8Array)[]): Uint8Array {
  return encodeWordArray(values.map(encodeBytes32));
}

/**
 * Encodes arguments where each entry is either a static 32-byte word or a dynamic tail (`{ dynamic }`).
 * Dynamic entries get a head offset and their tail appended after the head, in order.
 */
export function encodeArgs(args: (Uint8Array | { dynamic: Uint8Array })[]): Uint8Array {
  const headSize = args.length * 32;
  const heads: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let tailOffset = headSize;
  for (const a of args) {
    if (a instanceof Uint8Array) {
      if (a.length !== 32) throw new Error("encodeArgs: static arguments must be 32 bytes");
      heads.push(a);
    } else {
      heads.push(encodeUint(tailOffset));
      tails.push(a.dynamic);
      tailOffset += a.dynamic.length;
    }
  }
  return concatBytes(...heads, ...tails);
}

function asBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? fromHex(data) : data;
}

function word(data: Uint8Array, index: number): Uint8Array {
  const start = index * 32;
  if (start + 32 > data.length) throw new Error("ABI decode: data too short");
  return data.subarray(start, start + 32);
}

function wordToBigInt(w: Uint8Array): bigint {
  let v = 0n;
  for (const b of w) v = (v << 8n) | BigInt(b);
  return v;
}

/** The uint256 at word `index` (default 0). */
export function decodeUint(data: string | Uint8Array, index = 0): bigint {
  return wordToBigInt(word(asBytes(data), index));
}

/** A T... address at word `index`. Throws when the 12 high bytes are not zero. */
export function decodeAddress(data: string | Uint8Array, index = 0): string {
  const w = word(asBytes(data), index);
  if (w.subarray(0, 12).some((b) => b !== 0)) throw new Error("ABI decode: not an address");
  return evmToTron(w.slice(12));
}

/** A uint256[] whose head offset is at word `index` (default 0, i.e. the only return value). */
export function decodeUintArray(data: string | Uint8Array, index = 0): bigint[] {
  const d = asBytes(data);
  const offset = wordToBigInt(word(d, index));
  if (offset % 32n !== 0n || offset > BigInt(d.length)) throw new Error("ABI decode: bad array offset");
  const base = Number(offset) / 32;
  const length = wordToBigInt(word(d, base));
  if (length > BigInt((d.length - Number(offset)) / 32)) throw new Error("ABI decode: bad array length");
  const out: bigint[] = [];
  for (let i = 0; i < Number(length); i++) out.push(wordToBigInt(word(d, base + 1 + i)));
  return out;
}

const ERROR_SELECTOR = "08c379a0";

/** The message of a Solidity `Error(string)` revert, or undefined for anything else. */
export function decodeRevertReason(data: string | Uint8Array | undefined): string | undefined {
  if (data === undefined) return undefined;
  let d: Uint8Array;
  try {
    d = asBytes(data);
  } catch {
    return undefined;
  }
  if (d.length < 4 + 64 || toHex(d.subarray(0, 4)) !== ERROR_SELECTOR) return undefined;
  try {
    const body = d.subarray(4);
    const offset = Number(wordToBigInt(word(body, 0)));
    const length = Number(wordToBigInt(word(body, offset / 32)));
    const start = offset + 32;
    if (!Number.isSafeInteger(length) || start + length > body.length) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(start, start + length));
  } catch {
    return undefined;
  }
}
