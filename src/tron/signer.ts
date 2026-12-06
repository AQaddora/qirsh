/**
 * The fee payer's signer. It can sign one thing: a transaction that tx.ts verified in this process.
 * There is no method that signs arbitrary bytes, and the key never leaves the #private field.
 *
 * The fee payer pays TRX for energy and bandwidth. It is not an owner of anything: the factory is ownerless, and
 * a flush can only pay the destination bound into the deposit address. The merchant wallet's key is never here.
 */
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { addressFromPrivateKey, addressFromPublicKey } from "./address.js";
import { fromHex, toHex } from "./abi.js";
import type { SignedTx } from "./rpc.js";
import { isVerifiedTx, type VerifiedTx } from "./tx.js";

/** 64 hex characters (optional 0x, surrounding whitespace ignored), a valid secp256k1 scalar. Throws otherwise. */
export function parsePrivateKeyHex(input: string): Uint8Array {
  const hex = String(input).trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("Private key must be 64 hex characters");
  const key = fromHex(hex, 32);
  if (!secp256k1.utils.isValidPrivateKey(key)) throw new Error("Private key is not a valid secp256k1 key");
  return key;
}

/**
 * Loads the fee payer key from FEE_PAYER_PRIVATE_KEY or FEE_PAYER_PRIVATE_KEY_FILE (set one, not both).
 * Returns undefined when neither is set. Error messages never contain the key.
 */
export function loadPrivateKey(source: { key?: string; file?: string }, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): Uint8Array | undefined {
  const key = source.key?.trim() || undefined;
  const file = source.file?.trim() || undefined;
  if (key && file) throw new Error("Set FEE_PAYER_PRIVATE_KEY or FEE_PAYER_PRIVATE_KEY_FILE, not both");
  if (key) return parsePrivateKeyHex(key);
  if (file) {
    let content: string;
    try {
      content = readFile(file);
    } catch (err) {
      throw new Error(`Cannot read FEE_PAYER_PRIVATE_KEY_FILE: ${(err as NodeJS.ErrnoException).code ?? "read error"}`);
    }
    return parsePrivateKeyHex(content);
  }
  return undefined;
}

export class TronSigner {
  readonly #key: Uint8Array;
  /** The fee payer's T... address. */
  readonly address: string;

  constructor(privateKey: Uint8Array) {
    if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) throw new Error("TronSigner: private key must be 32 bytes");
    if (!secp256k1.utils.isValidPrivateKey(privateKey)) throw new Error("TronSigner: private key out of range");
    this.#key = Uint8Array.from(privateKey);
    this.address = addressFromPrivateKey(this.#key);
  }

  /** Signs sha256(raw_data), i.e. the txID. Returns the transaction with one 65-byte signature (r ++ s ++ v, v = 0/1). */
  sign(tx: VerifiedTx): SignedTx {
    if (!isVerifiedTx(tx)) throw new Error("TronSigner: refusing to sign a transaction that tx.ts did not verify");
    const hash = sha256(fromHex(tx.raw_data_hex));
    if (toHex(hash) !== tx.txID.toLowerCase()) throw new Error("TronSigner: txID does not match raw_data_hex");

    const sig = secp256k1.sign(hash, this.#key, { lowS: true });
    const recovered = addressFromPublicKey(sig.recoverPublicKey(hash).toRawBytes(false));
    if (recovered !== this.address) throw new Error("TronSigner: signature does not recover to the signer address");
    const signature = toHex(sig.toCompactRawBytes()) + sig.recovery.toString(16).padStart(2, "0");

    return { txID: tx.txID, raw_data: tx.raw_data, raw_data_hex: tx.raw_data_hex, visible: true, signature: [signature] };
  }

  toJSON(): string {
    return `[TronSigner ${this.address}]`;
  }

  [inspect.custom](): string {
    return `[TronSigner ${this.address}]`;
  }
}

/** The address a 65-byte TRON signature over `txID` recovers to (for checks and tests). */
export function recoverSignerAddress(txID: string, signature: string): string {
  const sigBytes = fromHex(signature, 65);
  let v = sigBytes[64]!;
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error("recoverSignerAddress: bad recovery id");
  const sig = secp256k1.Signature.fromCompact(sigBytes.subarray(0, 64)).addRecoveryBit(v);
  return addressFromPublicKey(sig.recoverPublicKey(fromHex(txID, 32)).toRawBytes(false));
}
