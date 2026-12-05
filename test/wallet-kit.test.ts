// The browser wallet kit (scripts/wallet-kit.ts → public/vendor/wallet-kit.js).
//
// Derivation vectors: BIP39 phrase → m/44'/195'/0'/0/0 → TRON address. They were cross-checked independently by
// scripts/verify-tron-vector.py, which uses only Python's hashlib/hmac plus its own secp256k1 and Keccak-256
// (itself checked against the published Keccak, BIP39 "TREZOR" and Ethereum m/44'/60' values of the same phrase).
// TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH for "abandon … about" is also the address TronLink and Trust Wallet show.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs build script without types
import { buildWalletKit, BUNDLE_PATH } from "../scripts/build-wallet-kit.mjs";
import * as kit from "../scripts/wallet-kit.js";
import { addressFromPrivateKey, isValidTronAddress } from "../src/tron/address.js";
import { FEE_PAYER, FEE_PAYER_KEY, MERCHANT } from "./helpers.js";

const ABANDON = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const LEGAL = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const VECTORS = [
  { mnemonic: ABANDON, key: "b5a4cea271ff424d7c31dc12a3e43e401df7a40d7412a15750f3f0b6b5449a28", address: "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH" },
  { mnemonic: LEGAL, key: "abde94314a030ae8860a58db8adde7fc962cca2455db9d2979e480038c49dcbc", address: "TUJ2YbSDGtCqzRz7quPQidRCMC98jDAPXc" },
];

describe("wallet kit: derivation", () => {
  it("derives the published TRON vectors at m/44'/195'/0'/0/0", () => {
    for (const v of VECTORS) {
      const w = kit.walletFromMnemonic(v.mnemonic);
      expect(w).toEqual({ mnemonic: v.mnemonic, privateKeyHex: v.key, address: v.address, path: "m/44'/195'/0'/0/0" });
      // The server's own private key → address code agrees.
      expect(addressFromPrivateKey(Buffer.from(v.key, "hex"))).toBe(v.address);
    }
  });

  it("normalises spacing and case, and rejects a bad checksum word", () => {
    expect(kit.walletFromMnemonic(`  ${ABANDON.toUpperCase().replace(/ /g, "   ")} `).address).toBe(VECTORS[0]!.address);
    expect(() => kit.walletFromMnemonic(ABANDON.replace(/about$/, "abandon"))).toThrow(/Invalid recovery phrase/);
  });

  it("private key → address matches src/tron/address.ts on random keys", () => {
    expect(kit.addressFromPrivateKeyHex(FEE_PAYER_KEY)).toBe(FEE_PAYER);
    for (let i = 0; i < 50; i++) {
      const key = randomBytes(32);
      expect(kit.addressFromPrivateKey(Uint8Array.from(key))).toBe(addressFromPrivateKey(Uint8Array.from(key)));
    }
  });

  it("validates addresses exactly like the server", () => {
    const good = [MERCHANT, FEE_PAYER, ...VECTORS.map((v) => v.address)];
    const bad = [
      MERCHANT.slice(0, -1) + (MERCHANT.endsWith("t") ? "u" : "t"), // checksum
      MERCHANT.slice(1),
      "0x" + "ab".repeat(20),
      "T" + "0".repeat(33),
      "",
      null,
    ];
    for (const a of [...good, ...bad]) expect(kit.isValidTronAddress(a)).toBe(isValidTronAddress(a));
  });
});

describe("wallet kit: generation", () => {
  it("uses 128 bits of entropy for 12 words, from crypto.getRandomValues by default", () => {
    // Entropy 0x7f × 16 is the BIP39 "legal winner" vector.
    expect(kit.generateWallet((b) => b.fill(0x7f)).address).toBe(VECTORS[1]!.address);
    let asked = 0;
    const original = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    const spy = <T extends ArrayBufferView | null>(b: T) => {
      asked += (b as unknown as Uint8Array).length;
      return original(b as unknown as Uint8Array) as unknown as T;
    };
    const desc = Object.getOwnPropertyDescriptor(globalThis.crypto, "getRandomValues");
    Object.defineProperty(globalThis.crypto, "getRandomValues", { value: spy, configurable: true });
    try {
      const w = kit.generateWallet();
      expect(w.mnemonic.split(" ")).toHaveLength(12);
      expect(asked).toBe(16);
      expect(kit.walletFromMnemonic(w.mnemonic)).toEqual(w);
    } finally {
      if (desc) Object.defineProperty(globalThis.crypto, "getRandomValues", desc);
      else delete (globalThis.crypto as { getRandomValues?: unknown }).getRandomValues;
    }
    expect(kit.generateWallet().address).not.toBe(kit.generateWallet().address);
    expect(() => kit.generateWallet((b) => b)).toThrow(/randomness/);
  });

  it("asks for 3 distinct word positions and checks the answers", () => {
    for (let i = 0; i < 50; i++) {
      const p = kit.pickWordPositions(12, 3);
      expect(new Set(p).size).toBe(3);
      expect(p).toEqual([...p].sort((a, b) => a - b));
      expect(p.every((n) => n >= 1 && n <= 12)).toBe(true);
    }
    expect(kit.checkWords(LEGAL, { 1: "legal", 5: " Wave ", 12: "yellow" })).toBe(true);
    expect(kit.checkWords(LEGAL, { 1: "legal", 5: "wave", 12: "winner" })).toBe(false);
    expect(kit.checkWords(LEGAL, {})).toBe(false);
  });

  it("writes a text backup with the phrase, key and address", () => {
    const w = kit.walletFromMnemonic(LEGAL);
    const text = kit.backupText(w, "Shop", "nile", new Date(0));
    expect(text).toContain(" 1. legal");
    expect(text).toContain("12. yellow");
    expect(text).toContain(w.privateKeyHex);
    expect(text).toContain(w.address);
  });
});

describe("wallet kit: nothing secret reaches the server", () => {
  it("the create-project payload carries the address and an allow-list of fields only", () => {
    const w = kit.generateWallet();
    const form = {
      name: "Shop",
      network: "nile",
      webhook_url: "",
      owner_email: "o@shop.example",
      // Whatever a buggy caller passes, none of this may be copied.
      mnemonic: w.mnemonic,
      private_key: w.privateKeyHex,
      wallet: w,
      merchant_address: "TSomethingElse",
    };
    const body = kit.projectPayload(form, w.address);
    expect(body).toEqual({ name: "Shop", network: "nile", owner_email: "o@shop.example", merchant_address: w.address });
    const json = JSON.stringify(body);
    expect(json).not.toContain(w.privateKeyHex);
    expect(json).not.toContain(w.mnemonic);
    expect(() => kit.projectPayload({ name: "x" }, "Tnotanaddress")).toThrow();
  });

  it("refuses a request body that contains a phrase or a raw key, wherever it is", () => {
    const w = kit.generateWallet();
    expect(() => kit.assertNoSecrets({ note: w.mnemonic })).toThrow(/recovery phrase/);
    expect(() => kit.assertNoSecrets({ nested: [{ k: w.privateKeyHex }] })).toThrow(/private key/);
    expect(() => kit.assertNoSecrets({ k: `0x${w.privateKeyHex.toUpperCase()}` })).toThrow(/private key/);
    expect(() => kit.assertNoSecrets({ name: "My Store", merchant_address: w.address, confirm_suffix: w.address.slice(-4), password: "correct-horse-battery" })).not.toThrow();
  });

  it("every dashboard request goes through a wrapper that runs assertNoSecrets, and the wallet code sends only addresses", () => {
    const admin = readFileSync(new URL("../public/admin.js", import.meta.url), "utf8");
    const security = readFileSync(new URL("../public/security.js", import.meta.url), "utf8");
    const wallet = readFileSync(new URL("../public/wallet.js", import.meta.url), "utf8");
    // admin.js: one JSON fetch wrapper (plus GET-only health/CSV), guarded.
    expect(admin).toMatch(/async function api\(path, opts = \{\}\) \{\n\s+if \(opts\.body\) window\.TronGateWalletKit\?\.assertNoSecrets\(opts\.body\);/);
    expect([...admin.matchAll(/fetch\(/g)]).toHaveLength(3);
    expect(admin).toMatch(/TronGateWalletKit\.projectPayload\(/);
    // security.js: the wrapper wallet.js uses is guarded; its only other fetch posts the password for reauth.
    expect(security).toMatch(/async function call\(path, opts = \{\}, retried = false\) \{\n\s+if \(opts\.body\) window\.TronGateWalletKit\?\.assertNoSecrets\(opts\.body\);/);
    expect([...security.matchAll(/fetch\(/g)]).toHaveLength(2);
    // wallet.js has no network code of its own: one call, whose body is the address and its last 4 characters.
    expect(wallet).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\bapi\(/);
    const calls = [...wallet.matchAll(/TGSecurity\.call\(([\s\S]*?)\}\);/g)].map((m) => m[1]!);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/body: \{ merchant_address: candidate, confirm_suffix: suffix \}/);
    expect(calls[0]).not.toMatch(/secret|mnemonic|privateKey/);
    // generate() hands back the address only.
    expect(wallet).toMatch(/ok \? resolve\(address\) : reject\(cancelled\(\)\)/);
  });
});

describe("wallet kit: committed bundle", () => {
  it("public/vendor/wallet-kit.js is exactly what npm run wallet-kit:build produces", async () => {
    const fresh: string = await buildWalletKit();
    expect(readFileSync(BUNDLE_PATH, "utf8") === fresh, "public/vendor/wallet-kit.js is stale: run npm run wallet-kit:build").toBe(true);
  }, 30_000);

  it("has no network code and works in a bare browser-like context", () => {
    const src = readFileSync(BUNDLE_PATH, "utf8");
    expect(src).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\(|navigator\./);
    const sandbox: Record<string, unknown> = { crypto: globalThis.crypto, TextEncoder, TextDecoder };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    runInNewContext(src, sandbox);
    const k = sandbox.TronGateWalletKit as typeof kit;
    expect(Object.isFrozen(k)).toBe(true);
    expect(k.walletFromMnemonic(ABANDON).address).toBe(VECTORS[0]!.address);
    expect(k.isValidTronAddress(MERCHANT)).toBe(true);
    expect(k.generateWallet().mnemonic.split(" ")).toHaveLength(12);
  });
});
