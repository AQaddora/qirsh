/**
 * HD mode, public half (issue #19). Turns a project's account xpub into per-invoice deposit addresses.
 *
 * Path: m/44'/195'/<account>'/0/<index>. The server stores only the xpub of m/44'/195'/<account>', so it can work out
 * every address of that account and nothing else: no private key, no mnemonic. This file refuses an xprv outright.
 * Private keys are derived only by the signer (src/tron/hd-signer.ts), which never runs inside the gateway server.
 */
import { HDKey } from "@scure/bip32";
import { secp256k1 } from "@noble/curves/secp256k1";
import { addressFromPublicKey } from "./address.js";

/** SLIP-44 coin type for TRON. */
export const TRON_COIN_TYPE = 195;
/** Account 0 of the mnemonic is the fee wallet; projects use 1 and up. */
export const FEE_WALLET_ACCOUNT = 0;
/** Highest non-hardened child index (BIP-32). */
export const MAX_HD_INDEX = 0x7fffffff;
/** Highest account number: hardened, so below 2^31. */
export const MAX_HD_ACCOUNT = 0x7fffffff;

export class HdKeyError extends Error {
  override name = "HdKeyError";
}

export function hdAccountPath(account: number): string {
  checkAccount(account);
  return `m/44'/${TRON_COIN_TYPE}'/${account}'`;
}

export function hdAddressPath(account: number, index: number): string {
  checkIndex(index);
  return `${hdAccountPath(account)}/0/${index}`;
}

export function checkAccount(account: number): void {
  if (!Number.isSafeInteger(account) || account < 0 || account > MAX_HD_ACCOUNT) throw new HdKeyError("HD account must be an integer from 0 to 2^31-1");
}

export function checkIndex(index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_HD_INDEX) throw new HdKeyError("HD index must be an integer from 0 to 2^31-1");
}

/** Parses an account xpub. Throws on anything that carries a private key, or is not an account-level key. */
export function parseAccountXpub(xpub: string): HDKey {
  if (typeof xpub !== "string" || !/^xpub[1-9A-HJ-NP-Za-km-z]{100,112}$/.test(xpub.trim())) {
    // The message never echoes the input: an operator could paste an xprv here by mistake.
    throw new HdKeyError("Expected an account xpub (starts with xpub). Private keys are refused.");
  }
  let key: HDKey;
  try {
    key = HDKey.fromExtendedKey(xpub.trim());
  } catch {
    throw new HdKeyError("The xpub does not decode (bad checksum or version)");
  }
  if (key.privateKey) throw new HdKeyError("Private keys are refused");
  // m/44'/195'/<account>' is depth 3, and its own index is hardened.
  if (key.depth !== 3 || key.index < 0x80000000) throw new HdKeyError("The xpub must be an account key (m/44'/195'/<account>')");
  return key;
}

/** 33-byte compressed public key to the TRON address (keccak of the uncompressed X ++ Y). */
export function addressFromCompressedPublicKey(pub33: Uint8Array): string {
  return addressFromPublicKey(secp256k1.ProjectivePoint.fromHex(pub33).toRawBytes(false));
}

/** The deposit address for `index` of the account behind `xpub`: m/44'/195'/<account>'/0/<index>. */
export function hdDepositAddress(xpub: string | HDKey, index: number): string {
  checkIndex(index);
  const account = typeof xpub === "string" ? parseAccountXpub(xpub) : xpub;
  if (account.privateKey) throw new HdKeyError("Private keys are refused");
  const child = account.deriveChild(0).deriveChild(index);
  if (!child.publicKey) throw new HdKeyError("Derivation produced no public key");
  return addressFromCompressedPublicKey(child.publicKey);
}
