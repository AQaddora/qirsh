/**
 * Decode and verify node-built TRON transactions before anything signs them.
 *
 * TronGrid builds the transaction (it knows the reference block), but we never sign what it says. For a contract
 * call we take only the block reference, expiration and timestamp from the node's `raw_data_hex`, re-encode the
 * whole transaction from what we asked for, and require the bytes to be identical. A memo, a second contract, a TRX
 * value, a token id, a permission id, a different fee limit or any unknown field changes the bytes and is refused,
 * whether or not this file knows about that field. Deployments cannot be rebuilt (the node encodes the ABI), so they
 * are decoded with a strict reader that rejects unknown and repeated fields at every level.
 *
 * Only objects returned by verifyTriggerTx / verifyDeployTx are accepted by TronSigner (checked at run time too).
 */
import { sha256 } from "@noble/hashes/sha2";
import { keccak_256 } from "@noble/hashes/sha3";
import { base58CheckDecode, evmToTron } from "./address.js";
import { bytesEqual, concatBytes, fromHex, selectorHex, toHex } from "./abi.js";
import type { UnsignedTx } from "./rpc.js";

declare const verified: unique symbol;

/** Only tx.ts can make one. The signer accepts nothing else. */
export type VerifiedTx = UnsignedTx & { readonly [verified]: true; readonly expiration: number };
export type VerifiedDeployTx = VerifiedTx & { readonly contract_address: string; readonly contractAddress: string };

export class TxVerificationError extends Error {
  override name = "TxVerificationError";
}

export const TRIGGER_SMART_CONTRACT_TYPE = 31;
export const CREATE_SMART_CONTRACT_TYPE = 30;
export const TRIGGER_TYPE_URL = "type.googleapis.com/protocol.TriggerSmartContract";
export const CREATE_TYPE_URL = "type.googleapis.com/protocol.CreateSmartContract";

/** Window for expiration - timestamp, and for expiration beyond our clock. */
export const MAX_TX_LIFETIME_MS = 15 * 60_000;
/** Hard cap for the factory deployment's fee limit: 2,000 TRX. */
export const MAX_DEPLOY_FEE_LIMIT_SUN = 2_000_000_000;

/** The factory entry points the fee payer may call. Anything else is refused before signing. */
export const ALLOWED_FACTORY_SELECTORS: ReadonlySet<string> = new Set(
  [
    "flush(address,address,address,uint256,bytes32,address)",
    "flushTRX(address,address,address,uint256,bytes32)",
    "flushMany(address,address,address,uint256,bytes32[],address)",
    "deploy(address,address,address,uint256,bytes32)",
  ].map(selectorHex),
);

const verifiedTxs = new WeakSet<object>();

/** True only for objects produced by verifyTriggerTx / verifyDeployTx in this process. */
export function isVerifiedTx(tx: unknown): tx is VerifiedTx {
  return typeof tx === "object" && tx !== null && verifiedTxs.has(tx);
}

// ------------------------------------------------------------------ strict protobuf reader / canonical writer

type WireType = 0 | 2;
type Schema = Readonly<Record<number, WireType>>;
type Fields = Map<number, bigint | Uint8Array>;

function fail(message: string): never {
  throw new TxVerificationError(message);
}

function readVarint(buf: Uint8Array, start: number): [bigint, number] {
  let pos = start;
  let result = 0n;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) fail("protobuf: truncated varint");
    const b = buf[pos++]!;
    result |= BigInt(b & 0x7f) << BigInt(7 * i);
    if ((b & 0x80) === 0) {
      if (i > 0 && b === 0) fail("protobuf: non-canonical varint");
      if (i === 9 && b > 1) fail("protobuf: varint overflows 64 bits");
      return [result, pos];
    }
  }
  fail("protobuf: varint longer than 10 bytes");
}

/** Decodes one message. Only the schema's fields, each with its wire type, each at most once, nothing left over. */
function decodeMessage(buf: Uint8Array, schema: Schema, name: string): Fields {
  const fields: Fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const [key, afterKey] = readVarint(buf, pos);
    pos = afterKey;
    if (key > 0xffffffffn) fail(`${name}: bad field key`);
    const fieldNo = Number(key >> 3n);
    const wire = Number(key & 7n);
    const expected = schema[fieldNo];
    if (expected === undefined) fail(`${name}: unexpected field ${fieldNo}`);
    if (wire !== expected) fail(`${name}: field ${fieldNo} has wire type ${wire}`);
    if (fields.has(fieldNo)) fail(`${name}: repeated field ${fieldNo}`);
    if (wire === 0) {
      const [v, next] = readVarint(buf, pos);
      fields.set(fieldNo, v);
      pos = next;
    } else {
      const [len, next] = readVarint(buf, pos);
      if (len > BigInt(buf.length - next)) fail(`${name}: field ${fieldNo} runs past the end`);
      fields.set(fieldNo, buf.subarray(next, next + Number(len)));
      pos = next + Number(len);
    }
  }
  return fields;
}

function getBytes(f: Fields, no: number): Uint8Array {
  const v = f.get(no);
  if (v === undefined) return new Uint8Array(0);
  if (!(v instanceof Uint8Array)) fail(`field ${no} is not bytes`);
  return v;
}

function getVarint(f: Fields, no: number): bigint {
  const v = f.get(no);
  if (v === undefined) return 0n;
  if (typeof v !== "bigint") fail(`field ${no} is not a varint`);
  return v;
}

function toSafeNumber(v: bigint, what: string): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what} is out of range`);
  return Number(v);
}

function encodeVarint(v: bigint): number[] {
  if (v < 0n || v >= 1n << 64n) throw new Error("protobuf: varint out of range");
  const out: number[] = [];
  let x = v;
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x > 0n) b |= 0x80;
    out.push(b);
  } while (x > 0n);
  return out;
}

/** Canonical encoding: fields in the order given (callers pass field-number order), zero values omitted. */
function encodeMessage(fields: [number, bigint | Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [no, value] of fields) {
    if (typeof value === "bigint") {
      if (value === 0n) continue;
      parts.push(Uint8Array.from([...encodeVarint(BigInt(no << 3)), ...encodeVarint(value)]));
    } else {
      if (value.length === 0) continue;
      parts.push(Uint8Array.from([...encodeVarint(BigInt((no << 3) | 2)), ...encodeVarint(BigInt(value.length))]), value);
    }
  }
  return concatBytes(...parts);
}

const RAW_SCHEMA: Schema = { 1: 2, 4: 2, 8: 0, 11: 2, 14: 0, 18: 0 };
const CONTRACT_SCHEMA: Schema = { 1: 0, 2: 2 };
const ANY_SCHEMA: Schema = { 1: 2, 2: 2 };
const TRIGGER_SCHEMA: Schema = { 1: 2, 2: 2, 3: 0, 4: 2, 5: 0, 6: 0 };
const CREATE_SCHEMA: Schema = { 1: 2, 2: 2, 3: 0, 4: 0 };
const SMART_CONTRACT_SCHEMA: Schema = { 1: 2, 3: 2, 4: 2, 5: 0, 6: 0, 7: 2, 8: 0 };

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The parts of a TriggerSmartContract transaction we produce. Addresses are T... strings. */
export interface TriggerRaw {
  refBlockBytes: Uint8Array; // 2 bytes
  refBlockHash: Uint8Array; // 8 bytes
  expiration: number;
  timestamp: number;
  feeLimit: bigint;
  owner: string;
  contract: string;
  data: Uint8Array;
}

/** Canonical `Transaction.raw` bytes for one TriggerSmartContract with call_value 0 and nothing else. */
export function encodeTriggerRaw(t: TriggerRaw): Uint8Array {
  const trigger = encodeMessage([
    [1, base58CheckDecode(t.owner)],
    [2, base58CheckDecode(t.contract)],
    [4, t.data],
  ]);
  const any = encodeMessage([
    [1, utf8(TRIGGER_TYPE_URL)],
    [2, trigger],
  ]);
  const contract = encodeMessage([
    [1, BigInt(TRIGGER_SMART_CONTRACT_TYPE)],
    [2, any],
  ]);
  return encodeMessage([
    [1, t.refBlockBytes],
    [4, t.refBlockHash],
    [8, BigInt(t.expiration)],
    [11, contract],
    [14, BigInt(t.timestamp)],
    [18, t.feeLimit],
  ]);
}

interface RawHeader {
  refBlockBytes: Uint8Array;
  refBlockHash: Uint8Array;
  expiration: number;
  timestamp: number;
  feeLimit: bigint;
  contract: Uint8Array;
}

function decodeRawHeader(raw: Uint8Array): RawHeader {
  const f = decodeMessage(raw, RAW_SCHEMA, "Transaction.raw");
  const refBlockBytes = getBytes(f, 1);
  const refBlockHash = getBytes(f, 4);
  if (refBlockBytes.length !== 2) fail("ref_block_bytes must be 2 bytes");
  if (refBlockHash.length !== 8) fail("ref_block_hash must be 8 bytes");
  return {
    refBlockBytes: Uint8Array.from(refBlockBytes),
    refBlockHash: Uint8Array.from(refBlockHash),
    expiration: toSafeNumber(getVarint(f, 8), "expiration"),
    timestamp: toSafeNumber(getVarint(f, 14), "timestamp"),
    feeLimit: getVarint(f, 18),
    contract: getBytes(f, 11),
  };
}

/** Strict full decode of a single-TriggerSmartContract transaction (any call_value etc. is refused). */
export function decodeTriggerRaw(rawHex: string): TriggerRaw {
  const raw = hexOrFail(rawHex, "raw_data_hex");
  const h = decodeRawHeader(raw);
  const c = decodeMessage(h.contract, CONTRACT_SCHEMA, "Transaction.Contract");
  if (getVarint(c, 1) !== BigInt(TRIGGER_SMART_CONTRACT_TYPE)) fail("not a TriggerSmartContract");
  const any = decodeMessage(getBytes(c, 2), ANY_SCHEMA, "Any");
  if (new TextDecoder().decode(getBytes(any, 1)) !== TRIGGER_TYPE_URL) fail("wrong type_url");
  const t = decodeMessage(getBytes(any, 2), TRIGGER_SCHEMA, "TriggerSmartContract");
  if (getVarint(t, 3) !== 0n || getVarint(t, 5) !== 0n || getVarint(t, 6) !== 0n) fail("call_value / token fields set");
  const out: TriggerRaw = {
    refBlockBytes: h.refBlockBytes,
    refBlockHash: h.refBlockHash,
    expiration: h.expiration,
    timestamp: h.timestamp,
    feeLimit: h.feeLimit,
    owner: addressFromBytes21(getBytes(t, 1), "owner_address"),
    contract: addressFromBytes21(getBytes(t, 2), "contract_address"),
    data: Uint8Array.from(getBytes(t, 4)),
  };
  if (!bytesEqual(encodeTriggerRaw(out), raw)) fail("transaction is not in canonical form");
  return out;
}

// ------------------------------------------------------------------ helpers

function hexOrFail(hex: unknown, what: string): Uint8Array {
  if (typeof hex !== "string" || hex.startsWith("0x")) fail(`${what} is not hex`);
  try {
    return fromHex(hex);
  } catch {
    fail(`${what} is not hex`);
  }
}

function addressFromBytes21(b: Uint8Array, what: string): string {
  if (b.length !== 21 || b[0] !== 0x41) fail(`${what} is not a TRON address`);
  return evmToTron(b.slice(1));
}

function checkTxId(tx: UnsignedTx): { raw: Uint8Array; txID: string } {
  if (typeof tx !== "object" || tx === null) fail("transaction missing");
  if (tx.visible !== true) fail("transaction must be built with visible: true");
  const raw = hexOrFail(tx.raw_data_hex, "raw_data_hex");
  if (raw.length === 0) fail("raw_data_hex is empty");
  if (typeof tx.txID !== "string" || !/^[0-9a-fA-F]{64}$/.test(tx.txID)) fail("txID is not 32 bytes of hex");
  const txID = toHex(sha256(raw));
  if (txID !== tx.txID.toLowerCase()) fail("txID does not match sha256(raw_data_hex)");
  return { raw, txID };
}

function checkTimes(h: { expiration: number; timestamp: number }, now: number): void {
  if (!Number.isFinite(now)) fail("now is not a number");
  if (h.timestamp > h.expiration) fail("timestamp is after expiration");
  if (h.expiration - h.timestamp > MAX_TX_LIFETIME_MS) fail("expiration is too far after timestamp");
  if (h.expiration > now + MAX_TX_LIFETIME_MS) fail("expiration is too far in the future");
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function brand<T extends object>(obj: T): T {
  deepFreeze(obj);
  verifiedTxs.add(obj);
  return obj;
}

function safeClone(raw: unknown): unknown {
  return raw === undefined ? undefined : (JSON.parse(JSON.stringify(raw)) as unknown);
}

// ------------------------------------------------------------------ public verifiers

export interface TriggerExpectation {
  /** Fee payer (T...). */
  owner: string;
  /** The contract we call, normally a factory from forwarder_factories (the caller checks that). */
  contract: string;
  /** selector ++ arguments we asked for. */
  data: Uint8Array;
  feeLimitSun: number;
  /** Hard cap, config.forwarder.sweepFeeLimitSun. */
  maxFeeLimitSun: number;
  /** Server clock, ms. */
  now: number;
  /** Selectors (8 hex chars) `data` may start with. Defaults to the factory's flush/deploy entry points. */
  allowedSelectors?: ReadonlySet<string>;
}

/**
 * Accepts a node-built TriggerSmartContract only when it is byte-for-byte the transaction we asked for.
 * Throws TxVerificationError otherwise.
 */
export function verifyTriggerTx(tx: UnsignedTx, expect: TriggerExpectation): VerifiedTx {
  const { raw, txID } = checkTxId(tx);
  const { feeLimitSun, maxFeeLimitSun } = expect;
  if (!Number.isSafeInteger(maxFeeLimitSun) || maxFeeLimitSun <= 0) fail("maxFeeLimitSun must be a positive integer");
  if (!Number.isSafeInteger(feeLimitSun) || feeLimitSun <= 0) fail("fee limit must be a positive integer");
  if (feeLimitSun > maxFeeLimitSun) fail(`fee limit ${feeLimitSun} is above the cap ${maxFeeLimitSun}`);
  if (!(expect.data instanceof Uint8Array) || expect.data.length < 4) fail("call data missing");
  const allowed = expect.allowedSelectors ?? ALLOWED_FACTORY_SELECTORS;
  if (!allowed.has(toHex(expect.data.subarray(0, 4)))) fail("selector is not allowed");

  const h = decodeRawHeader(raw);
  let rebuilt: Uint8Array;
  try {
    rebuilt = encodeTriggerRaw({
      refBlockBytes: h.refBlockBytes,
      refBlockHash: h.refBlockHash,
      expiration: h.expiration,
      timestamp: h.timestamp,
      feeLimit: BigInt(feeLimitSun),
      owner: expect.owner,
      contract: expect.contract,
      data: expect.data,
    });
  } catch (err) {
    fail(`cannot rebuild the expected transaction: ${(err as Error).message}`);
  }
  if (!bytesEqual(rebuilt, raw)) fail("transaction differs from the one we asked for");
  checkTimes(h, expect.now);

  return brand({
    txID,
    raw_data_hex: toHex(raw),
    raw_data: safeClone(tx.raw_data),
    visible: true as const,
    expiration: h.expiration,
  }) as unknown as VerifiedTx;
}

export interface DeployExpectation {
  /** Fee payer (T...), also the contract's origin. */
  owner: string;
  /** Exact creation code, from the committed artifact. */
  bytecode: Uint8Array;
  feeLimitSun: number;
  originEnergyLimit: number;
  now: number;
}

/** 0x41 ++ keccak256(txID ++ owner21)[12..32], as T...: the address java-tron gives a deployed contract. */
export function deployedContractAddress(txID: string, owner: string): string {
  const hash = keccak_256(concatBytes(fromHex(txID, 32), base58CheckDecode(owner)));
  return evmToTron(hash.slice(12));
}

function normalizeAddress(a: unknown): string | undefined {
  if (typeof a !== "string") return undefined;
  if (/^41[0-9a-fA-F]{40}$/.test(a)) return evmToTron(fromHex(a.slice(2)));
  try {
    base58CheckDecode(a);
    return a;
  } catch {
    return undefined;
  }
}

/** Accepts a node-built CreateSmartContract for exactly our factory bytecode, owner and limits. */
export function verifyDeployTx(tx: UnsignedTx & { contract_address: string }, expect: DeployExpectation): VerifiedDeployTx {
  const { raw, txID } = checkTxId(tx);
  const { feeLimitSun } = expect;
  if (!Number.isSafeInteger(feeLimitSun) || feeLimitSun <= 0) fail("fee limit must be a positive integer");
  if (feeLimitSun > MAX_DEPLOY_FEE_LIMIT_SUN) fail("deployment fee limit is above 2,000 TRX");
  if (!Number.isSafeInteger(expect.originEnergyLimit) || expect.originEnergyLimit <= 0) fail("bad origin energy limit");

  const h = decodeRawHeader(raw);
  if (h.feeLimit !== BigInt(feeLimitSun)) fail("fee limit differs from the one we asked for");
  const c = decodeMessage(h.contract, CONTRACT_SCHEMA, "Transaction.Contract");
  if (getVarint(c, 1) !== BigInt(CREATE_SMART_CONTRACT_TYPE)) fail("not a CreateSmartContract");
  const any = decodeMessage(getBytes(c, 2), ANY_SCHEMA, "Any");
  if (new TextDecoder().decode(getBytes(any, 1)) !== CREATE_TYPE_URL) fail("wrong type_url");
  const create = decodeMessage(getBytes(any, 2), CREATE_SCHEMA, "CreateSmartContract");
  const owner21 = base58CheckDecode(expect.owner);
  if (!bytesEqual(getBytes(create, 1), owner21)) fail("owner_address is not the fee payer");
  if (getVarint(create, 3) !== 0n || getVarint(create, 4) !== 0n) fail("call_token_value / token_id set");
  const sc = decodeMessage(getBytes(create, 2), SMART_CONTRACT_SCHEMA, "SmartContract");
  if (!bytesEqual(getBytes(sc, 1), owner21)) fail("origin_address is not the fee payer");
  if (!bytesEqual(getBytes(sc, 4), expect.bytecode)) fail("bytecode is not the factory artifact");
  if (getVarint(sc, 5) !== 0n) fail("call_value set");
  if (getVarint(sc, 6) !== 100n) fail("consume_user_resource_percent must be 100");
  if (getVarint(sc, 8) !== BigInt(expect.originEnergyLimit)) fail("origin_energy_limit differs from the one we asked for");
  checkTimes(h, expect.now);

  const contractAddress = deployedContractAddress(txID, expect.owner);
  if (normalizeAddress(tx.contract_address) !== contractAddress) fail("contract_address does not match the deployment formula");

  return brand({
    txID,
    raw_data_hex: toHex(raw),
    raw_data: safeClone(tx.raw_data),
    visible: true as const,
    expiration: h.expiration,
    contract_address: tx.contract_address,
    contractAddress,
  }) as unknown as VerifiedDeployTx;
}

// ------------------------------------------------------------------ HD mode (issue #19)
//
// HD mode signs four more transaction shapes, all rebuilt byte for byte like a trigger above:
// a TRX transfer from the fee wallet (activation or top-up) or from a deposit address back to the fee wallet,
// DelegateResource / UnDelegateResource of ENERGY from the fee wallet to a deposit address (never locked), and a TRC-20
// transfer(address,uint256) from a deposit address (verifyTriggerTx with HD_TOKEN_SELECTORS).

export const TRANSFER_CONTRACT_TYPE = 1;
export const DELEGATE_RESOURCE_TYPE = 57;
export const UNDELEGATE_RESOURCE_TYPE = 58;
export const TRANSFER_TYPE_URL = "type.googleapis.com/protocol.TransferContract";
export const DELEGATE_TYPE_URL = "type.googleapis.com/protocol.DelegateResourceContract";
export const UNDELEGATE_TYPE_URL = "type.googleapis.com/protocol.UnDelegateResourceContract";
/** core/contract/common.proto ResourceCode. */
export const RESOURCE_ENERGY = 1;
/** The only call a deposit address may make: the token's transfer. */
export const HD_TOKEN_SELECTORS: ReadonlySet<string> = new Set([selectorHex("transfer(address,uint256)")]);

export type HdSystemTx =
  | { kind: "trx"; owner: string; to: string; amountSun: number }
  | { kind: "delegate"; owner: string; receiver: string; balanceSun: number }
  | { kind: "undelegate"; owner: string; receiver: string; balanceSun: number };

interface SystemHeader {
  refBlockBytes: Uint8Array;
  refBlockHash: Uint8Array;
  expiration: number;
  timestamp: number;
}

/** Canonical `Transaction.raw` for one system contract (no fee_limit, no memo, nothing else). */
export function encodeSystemRaw(h: SystemHeader, t: HdSystemTx): Uint8Array {
  let type: number;
  let typeUrl: string;
  let param: Uint8Array;
  if (t.kind === "trx") {
    type = TRANSFER_CONTRACT_TYPE;
    typeUrl = TRANSFER_TYPE_URL;
    param = encodeMessage([
      [1, base58CheckDecode(t.owner)],
      [2, base58CheckDecode(t.to)],
      [3, BigInt(t.amountSun)],
    ]);
  } else {
    type = t.kind === "delegate" ? DELEGATE_RESOURCE_TYPE : UNDELEGATE_RESOURCE_TYPE;
    typeUrl = t.kind === "delegate" ? DELEGATE_TYPE_URL : UNDELEGATE_TYPE_URL;
    // lock (5) and lock_period (6) are absent: an unlocked delegation, which the fee wallet can take back at once.
    param = encodeMessage([
      [1, base58CheckDecode(t.owner)],
      [2, BigInt(RESOURCE_ENERGY)],
      [3, BigInt(t.balanceSun)],
      [4, base58CheckDecode(t.receiver)],
    ]);
  }
  const any = encodeMessage([
    [1, utf8(typeUrl)],
    [2, param],
  ]);
  const contract = encodeMessage([
    [1, BigInt(type)],
    [2, any],
  ]);
  return encodeMessage([
    [1, h.refBlockBytes],
    [4, h.refBlockHash],
    [8, BigInt(h.expiration)],
    [11, contract],
    [14, BigInt(h.timestamp)],
  ]);
}

export interface SystemExpectation {
  tx: HdSystemTx;
  /** Hard cap on amountSun / balanceSun, from the signer's own policy. */
  maxSun: number;
  now: number;
}

const verifiedOwners = new WeakMap<object, string>();

/** The owner (signing address) a verified HD transaction was checked against. */
export function verifiedOwner(tx: VerifiedTx): string | undefined {
  return verifiedOwners.get(tx);
}

/** Accepts a node-built TransferContract / DelegateResource / UnDelegateResource only when it is exactly `expect.tx`. */
export function verifySystemTx(tx: UnsignedTx, expect: SystemExpectation): VerifiedTx {
  const { raw, txID } = checkTxId(tx);
  const t = expect.tx;
  const amount = t.kind === "trx" ? t.amountSun : t.balanceSun;
  if (!Number.isSafeInteger(expect.maxSun) || expect.maxSun <= 0) fail("maxSun must be a positive integer");
  if (!Number.isSafeInteger(amount) || amount <= 0) fail("amount must be a positive integer of sun");
  if (amount > expect.maxSun) fail(`amount ${amount} sun is above the cap ${expect.maxSun}`);
  if (t.kind === "delegate" && amount < 1_000_000) fail("a delegation is at least 1 TRX");
  const other = t.kind === "trx" ? t.to : t.receiver;
  if (other === t.owner) fail("owner and receiver are the same address");

  const h = decodeRawHeader(raw);
  if (h.feeLimit !== 0n) fail("a system contract carries no fee limit");
  let rebuilt: Uint8Array;
  try {
    rebuilt = encodeSystemRaw(h, t);
  } catch (err) {
    fail(`cannot rebuild the expected transaction: ${(err as Error).message}`);
  }
  if (!bytesEqual(rebuilt, raw)) fail("transaction differs from the one we asked for");
  checkTimes(h, expect.now);

  const out = brand({
    txID,
    raw_data_hex: toHex(raw),
    raw_data: safeClone(tx.raw_data),
    visible: true as const,
    expiration: h.expiration,
  }) as unknown as VerifiedTx;
  verifiedOwners.set(out, t.owner);
  return out;
}

/** verifyTriggerTx for a deposit address's token transfer, recording its owner for the HD signer. */
export function verifyHdTokenTransfer(tx: UnsignedTx, expect: Omit<TriggerExpectation, "allowedSelectors">): VerifiedTx {
  const out = verifyTriggerTx(tx, { ...expect, allowedSelectors: HD_TOKEN_SELECTORS });
  verifiedOwners.set(out, expect.owner);
  return out;
}
