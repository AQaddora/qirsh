/**
 * TIP-191 message signatures, the kind TronLink and TronWeb produce with `signMessageV2`:
 *
 *   keccak256("\x19TRON Signed Message:\n" + byteLength(message) + message)
 *
 * signed with the account's secp256k1 key. The 65-byte signature (r ++ s ++ v) recovers to the signer's address.
 * The payer wallet uses this to prove control of a TRON address without any key reaching the server: the server
 * hands out a one-time challenge text, the wallet signs it, and the server checks the recovered address.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { fromHex, toHex } from "./abi.js";
import { addressFromPublicKey } from "./address.js";

const PREFIX = "\x19TRON Signed Message:\n";
const utf8 = (s: string) => new TextEncoder().encode(s);

/** The digest TronWeb signs for `message` (a UTF-8 string). */
export function hashMessageV2(message: string): Uint8Array {
  const body = utf8(message);
  const prefixed = utf8(`${PREFIX}${body.length}`);
  const out = new Uint8Array(prefixed.length + body.length);
  out.set(prefixed, 0);
  out.set(body, prefixed.length);
  return keccak_256(out);
}

/**
 * The address a signMessageV2 signature over `message` recovers to, or undefined when the signature is malformed.
 * Accepts the hex TronWeb returns (with or without 0x; v as 27/28 or 0/1).
 */
export function recoverMessageSigner(message: string, signature: string): string | undefined {
  let bytes: Uint8Array;
  try {
    bytes = fromHex(String(signature).trim(), 65);
  } catch {
    return undefined;
  }
  let v = bytes[64]!;
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return undefined;
  try {
    const sig = secp256k1.Signature.fromCompact(bytes.subarray(0, 64)).addRecoveryBit(v);
    return addressFromPublicKey(sig.recoverPublicKey(hashMessageV2(message)).toRawBytes(false));
  } catch {
    return undefined;
  }
}

/** True when `signature` over `message` was made by the key of `address`. Never throws. */
export function verifyMessageV2(message: string, signature: string, address: string): boolean {
  return recoverMessageSigner(message, signature) === address;
}

/**
 * Signs like TronWeb's signMessageV2 (hex, v = 27/28). For tests and tooling only: the gateway itself never signs
 * messages, and no payer key ever reaches it.
 */
export function signMessageV2(message: string, privateKey: Uint8Array): string {
  const sig = secp256k1.sign(hashMessageV2(message), privateKey, { lowS: true });
  return toHex(sig.toCompactRawBytes()) + (sig.recovery + 27).toString(16);
}
