import { createHash } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ALPHABET_MAP = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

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

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();

/**
 * Validates a TRON base58check address (T...). Checks the alphabet, length,
 * the 0x41 network prefix and the double-SHA256 checksum.
 */
export function isValidTronAddress(address: unknown): address is string {
  if (typeof address !== "string" || address.length !== 34 || !address.startsWith("T")) return false;
  const decoded = base58Decode(address);
  if (!decoded || decoded.length !== 25 || decoded[0] !== 0x41) return false;
  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  return Buffer.compare(Buffer.from(checksum), expected) === 0;
}
