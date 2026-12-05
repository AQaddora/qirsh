import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ALPHABET_MAP = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

/** The first byte of every TRON account address. */
export const TRON_ADDRESS_PREFIX = 0x41;

function base58Decode(input: string): Uint8Array | null {
  let num = 0n;
  for (const char of input) {
    const v = ALPHABET_MAP.get(char);
    if (v === undefined) return null;
    num = num * 58n + v;
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const char of input) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

function base58Encode(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) | BigInt(b);
  let out = "";
  while (num > 0n) {
    out = ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());

function checksum(payload: Uint8Array): Uint8Array {
  return sha256(sha256(payload)).subarray(0, 4);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Base58check of a 21-byte payload (0x41 ++ 20 address bytes). */
export function base58CheckEncode(payload: Uint8Array): string {
  if (!(payload instanceof Uint8Array) || payload.length !== 21 || payload[0] !== TRON_ADDRESS_PREFIX) {
    throw new Error("base58CheckEncode: payload must be 21 bytes starting with 0x41");
  }
  const full = new Uint8Array(25);
  full.set(payload, 0);
  full.set(checksum(payload), 21);
  return base58Encode(full);
}

/** Decodes a T... address to its 21-byte payload (0x41 ++ 20 bytes). Throws on a bad alphabet, length, prefix or checksum. */
export function base58CheckDecode(address: string): Uint8Array {
  if (typeof address !== "string" || address.length !== 34 || !address.startsWith("T")) {
    throw new Error("Invalid TRON address: expected 34 characters starting with T");
  }
  const decoded = base58Decode(address);
  if (!decoded || decoded.length !== 25) throw new Error("Invalid TRON address: bad encoding");
  const payload = decoded.subarray(0, 21);
  if (payload[0] !== TRON_ADDRESS_PREFIX) throw new Error("Invalid TRON address: bad network prefix");
  if (!bytesEqual(decoded.subarray(21), checksum(payload))) throw new Error("Invalid TRON address: bad checksum");
  return Uint8Array.from(payload);
}

/**
 * Validates a TRON base58check address (T...). Checks the alphabet, length,
 * the 0x41 network prefix and the double-SHA256 checksum.
 */
export function isValidTronAddress(address: unknown): address is string {
  if (typeof address !== "string") return false;
  try {
    base58CheckDecode(address);
    return true;
  } catch {
    return false;
  }
}

/** T... address to its 20 EVM-style address bytes. */
export function tronToEvm(address: string): Uint8Array {
  return base58CheckDecode(address).subarray(1);
}

/** 20 address bytes to a T... address. */
export function evmToTron(addr20: Uint8Array): string {
  if (!(addr20 instanceof Uint8Array) || addr20.length !== 20) throw new Error("evmToTron: expected 20 bytes");
  const payload = new Uint8Array(21);
  payload[0] = TRON_ADDRESS_PREFIX;
  payload.set(addr20, 1);
  return base58CheckEncode(payload);
}

/** TRON address of an uncompressed secp256k1 public key (0x04 ++ X ++ Y): keccak256(X ++ Y)[12..32]. */
export function addressFromPublicKey(uncompressed65: Uint8Array): string {
  if (!(uncompressed65 instanceof Uint8Array) || uncompressed65.length !== 65 || uncompressed65[0] !== 0x04) {
    throw new Error("addressFromPublicKey: expected a 65-byte uncompressed public key");
  }
  return evmToTron(keccak_256(uncompressed65.subarray(1)).subarray(12));
}

/** TRON address of a 32-byte secp256k1 private key. Throws on an out-of-range key. */
export function addressFromPrivateKey(key: Uint8Array): string {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error("addressFromPrivateKey: expected 32 bytes");
  if (!secp256k1.utils.isValidPrivateKey(key)) throw new Error("addressFromPrivateKey: key out of range");
  return addressFromPublicKey(secp256k1.getPublicKey(key, false));
}
