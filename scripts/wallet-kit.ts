// Browser wallet kit: creates a TRON wallet in the admin's browser. Bundled into public/vendor/wallet-kit.js by
// scripts/build-wallet-kit.mjs (no build step at runtime, no inline scripts). The server never imports this file.
//
// Derivation matches TronLink, Trust Wallet and Ledger:
//   BIP39 English mnemonic → seed (PBKDF2-HMAC-SHA512, empty passphrase)
//   → BIP32 m/44'/195'/0'/0/0 (195 is TRON's SLIP-44 coin type)
//   → secp256k1 public key (uncompressed) → keccak256(X ‖ Y)[12..32] → 0x41 prefix → base58check.
//
// Only audited libraries: @scure/bip39, @scure/bip32, @noble/curves, @noble/hashes.

import { HDKey } from "@scure/bip32";
import { entropyToMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

/** TRON's BIP44 path for the first account. TronLink's "account 1" and Trust Wallet's TRON address. */
export const TRON_PATH = "m/44'/195'/0'/0/0";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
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

function unbase58(s: string): Uint8Array | null {
  let num = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) return null;
    num = num * 58n + BigInt(v);
  }
  const out: number[] = [];
  while (num > 0n) {
    out.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

const checksum = (payload: Uint8Array) => sha256(sha256(payload)).subarray(0, 4);

/** T... address of a 32-byte secp256k1 private key. */
export function addressFromPrivateKey(key: Uint8Array): string {
  if (!(key instanceof Uint8Array) || key.length !== 32 || !secp256k1.utils.isValidPrivateKey(key)) throw new Error("Invalid private key");
  const pub = secp256k1.getPublicKey(key, false);
  const payload = new Uint8Array(25);
  payload[0] = 0x41;
  payload.set(keccak_256(pub.subarray(1)).subarray(12), 1);
  payload.set(checksum(payload.subarray(0, 21)), 21);
  return base58(payload);
}

/** Base58check, 34 characters, 0x41 prefix: the same rules as the server's src/tron/address.ts. */
export function isValidTronAddress(address: unknown): boolean {
  if (typeof address !== "string" || address.length !== 34 || address[0] !== "T") return false;
  const raw = unbase58(address);
  if (!raw || raw.length !== 25 || raw[0] !== 0x41) return false;
  const sum = checksum(raw.subarray(0, 21));
  return sum.every((b, i) => b === raw[21 + i]);
}

export interface Wallet {
  /** 12 (or 24) BIP39 English words. */
  mnemonic: string;
  /** 64 hex characters, no 0x: the format TronLink's "Import private key" accepts. */
  privateKeyHex: string;
  address: string;
  path: string;
}

/** Derives the TRON wallet at m/44'/195'/0'/0/0 from a BIP39 mnemonic (empty passphrase). */
export function walletFromMnemonic(mnemonic: string): Wallet {
  const words = mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
  if (!validateMnemonic(words, wordlist)) throw new Error("Invalid recovery phrase");
  const seed = mnemonicToSeedSync(words);
  const node = HDKey.fromMasterSeed(seed).derive(TRON_PATH);
  seed.fill(0);
  const key = node.privateKey;
  if (!key) throw new Error("Derivation failed");
  const wallet = { mnemonic: words, privateKeyHex: bytesToHex(key), address: addressFromPrivateKey(key), path: TRON_PATH };
  node.wipePrivateData();
  return wallet;
}

/**
 * Creates a new wallet from 128 bits (12 words) of crypto.getRandomValues entropy. Nothing leaves the browser:
 * this module has no network code, and the caller sends only `address` to the server.
 */
export function generateWallet(random: (bytes: Uint8Array) => Uint8Array = (b) => globalThis.crypto.getRandomValues(b)): Wallet {
  const entropy = random(new Uint8Array(16));
  if (entropy.length !== 16 || entropy.every((b) => b === 0)) throw new Error("No secure randomness available");
  try {
    return walletFromMnemonic(entropyToMnemonic(entropy, wordlist));
  } finally {
    entropy.fill(0);
  }
}

/** Address of a hex private key (TronLink export format), for checking an import by hand. */
export function addressFromPrivateKeyHex(hex: string): string {
  const key = hexToBytes(hex.trim().replace(/^0x/i, ""));
  try {
    return addressFromPrivateKey(key);
  } finally {
    key.fill(0);
  }
}

/** `count` distinct 1-based word positions, sorted, chosen with crypto.getRandomValues. */
export function pickWordPositions(wordCount = 12, count = 3, random: (bytes: Uint32Array) => Uint32Array = (b) => globalThis.crypto.getRandomValues(b)): number[] {
  const picked = new Set<number>();
  const buf = new Uint32Array(1);
  while (picked.size < Math.min(count, wordCount)) {
    random(buf);
    // Rejection sampling keeps every position equally likely.
    const limit = Math.floor(0x1_0000_0000 / wordCount) * wordCount;
    if (buf[0]! < limit) picked.add((buf[0]! % wordCount) + 1);
  }
  return [...picked].sort((a, b) => a - b);
}

/** True when every answer matches its word (case and surrounding spaces ignored). */
export function checkWords(mnemonic: string, answers: Record<number, string>): boolean {
  const words = mnemonic.split(" ");
  const entries = Object.entries(answers);
  return entries.length > 0 && entries.every(([pos, word]) => words[Number(pos) - 1] === String(word).trim().toLowerCase());
}

/** Plain-text backup for the "Download as text file" button. Built and saved locally (Blob), never uploaded. */
export function backupText(w: Wallet, label: string, network: string, createdAt = new Date()): string {
  const words = w.mnemonic.split(" ");
  return [
    `TRON wallet for ${label} (${network})`,
    `Created ${createdAt.toISOString()} in your browser by TronGate. The server never saw this file.`,
    "",
    "Anyone with the recovery phrase or the private key controls the funds in this wallet.",
    "Keep this file offline (or print it and delete it). TronGate cannot recover it for you.",
    "",
    `Address: ${w.address}`,
    `Derivation path: ${w.path}`,
    "",
    "Recovery phrase (BIP39, English):",
    ...words.map((word, i) => `${String(i + 1).padStart(2, " ")}. ${word}`),
    "",
    `Private key (hex): ${w.privateKeyHex}`,
    "",
    "Import into TronLink: Add wallet > Import wallet > Recovery phrase (or Private key).",
    "",
  ].join("\n");
}

/** Fields the dashboard may send when creating a project. Anything else is dropped, whatever the caller passes. */
const PROJECT_FIELDS = ["name", "network", "webhook_url", "allow_simulation", "owner_email", "owner_name", "brand_color", "invoice_ttl_minutes"] as const;

/**
 * Builds the POST /admin/projects body from the form fields and the wallet's public address only. It copies an
 * allow-list of fields, so a phrase or key can never ride along, and it refuses a body that still looks like one.
 */
export function projectPayload(fields: Record<string, unknown>, address: string): Record<string, unknown> {
  if (!isValidTronAddress(address)) throw new Error("A valid TRON address is required");
  const body: Record<string, unknown> = {};
  for (const k of PROJECT_FIELDS) if (fields[k] !== undefined && fields[k] !== "") body[k] = fields[k];
  body.merchant_address = address;
  assertNoSecrets(body);
  return body;
}

/** Throws when a request body contains something shaped like a recovery phrase or a raw private key. */
export function assertNoSecrets(body: unknown): void {
  const text = JSON.stringify(body ?? null);
  if (/(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/.test(text)) throw new Error("Refusing to send something that looks like a private key");
  const words = new Set(wordlist);
  const tokens = text.toLowerCase().match(/[a-z]+/g) ?? [];
  let run = 0;
  for (const t of tokens) {
    run = words.has(t) ? run + 1 : 0;
    if (run >= 12) throw new Error("Refusing to send something that looks like a recovery phrase");
  }
}
