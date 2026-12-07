import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { describe, expect, it } from "vitest";
import { fromHex, toHex } from "../src/tron/abi.js";
import { addressFromPrivateKey } from "../src/tron/address.js";
import { hashMessageV2, recoverMessageSigner, signMessageV2, verifyMessageV2 } from "../src/tron/message.js";

const KEY = fromHex("0000000000000000000000000000000000000000000000000000000000000002", 32);
const ADDRESS = addressFromPrivateKey(KEY);

describe("TIP-191 message signatures (signMessageV2)", () => {
  it("hashes with the TRON prefix and the byte length of the message", () => {
    // keccak256("\x19TRON Signed Message:\n5hello"): the prefix, then the byte length, then the message.
    expect(toHex(hashMessageV2("hello"))).toBe(toHex(keccak_256(new TextEncoder().encode("\x19TRON Signed Message:\n5hello"))));
    // Multi-byte characters count bytes, not code points.
    const ar = "قرش";
    expect(new TextEncoder().encode(ar).length).toBe(6);
    expect(toHex(hashMessageV2(ar))).not.toBe(toHex(hashMessageV2("abc")));
  });

  it("recovers the signer's address, with v as 27/28 or 0/1, with or without 0x", () => {
    const msg = "Qirsh wallet sign-in\nnonce: abc";
    const sig = signMessageV2(msg, KEY);
    expect(sig).toMatch(/^[0-9a-f]{130}$/);
    expect(["1b", "1c"]).toContain(sig.slice(128));
    expect(recoverMessageSigner(msg, sig)).toBe(ADDRESS);
    expect(recoverMessageSigner(msg, `0x${sig}`)).toBe(ADDRESS);
    const v01 = sig.slice(0, 128) + (parseInt(sig.slice(128), 16) - 27).toString(16).padStart(2, "0");
    expect(recoverMessageSigner(msg, v01)).toBe(ADDRESS);
    expect(verifyMessageV2(msg, sig, ADDRESS)).toBe(true);
  });

  it("rejects another message, another key, and malformed input without throwing", () => {
    const msg = "challenge 1";
    const sig = signMessageV2(msg, KEY);
    expect(verifyMessageV2("challenge 2", sig, ADDRESS)).toBe(false);
    const other = secp256k1.utils.randomPrivateKey();
    expect(verifyMessageV2(msg, signMessageV2(msg, other), ADDRESS)).toBe(false);
    expect(recoverMessageSigner(msg, "zz")).toBeUndefined();
    expect(recoverMessageSigner(msg, sig.slice(0, 128) + "05")).toBeUndefined();
    expect(recoverMessageSigner(msg, "")).toBeUndefined();
    expect(verifyMessageV2(msg, sig, "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf")).toBe(false);
  });
});
