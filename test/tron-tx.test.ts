import { inspect } from "node:util";
import { sha256 } from "@noble/hashes/sha2";
import { describe, expect, it } from "vitest";
import { base58CheckDecode, evmToTron } from "../src/tron/address.js";
import { fromHex, selectorHex, toHex } from "../src/tron/abi.js";
import type { UnsignedTx } from "../src/tron/rpc.js";
import { loadPrivateKey, parsePrivateKeyHex, recoverSignerAddress, TronSigner } from "../src/tron/signer.js";
import {
  CREATE_TYPE_URL,
  decodeTriggerRaw,
  deployedContractAddress,
  encodeTriggerRaw,
  isVerifiedTx,
  ALLOWED_FACTORY_SELECTORS,
  TRIGGER_TYPE_URL,
  TxVerificationError,
  verifyDeployTx,
  verifyTriggerTx,
  type VerifiedTx,
} from "../src/tron/tx.js";

// ---------------------------------------------------------------- the real Nile fixture (design 3.3)

const OWNER = "TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC"; // private key 0x00..01
const KEY1 = fromHex("00".repeat(31) + "01");
const CONTRACT = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
const DATA_HEX =
  "3ce3efa9000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05fabababababababababababababababababababababababababababababababab000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f";
const RAW_HEX =
  "0a028fd82208f763f8ba9621b80140e0bf96ada4345acf01081f12ca010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e74726163741294010a15417e5f4552091a69125d5dfcb7b8c2659029395bdf121541eca9bc828a3005b9a3b909f2cc5c2a54794de05f22643ce3efa9000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05fabababababababababababababababababababababababababababababababab000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f70c3f792ada434900180e1eb17";
const TXID = "ff669a50e7db71857638b4436c25b39ca422cf1c187e8080871471e17a22f583";
const SIGNATURE =
  "32333bbfe84cac887a8c29abbc0774bd05f6d4fe3789676addbe25e4f9b2c03f2bd671992fbdd9a1440a589a4624e5db00c797390729ccfdad90661cd80f6cbf00";
const RAW_DATA = JSON.parse(
  '{"ref_block_bytes":"8fd8","ref_block_hash":"f763f8ba9621b801","expiration":1796464812000,"contract":[{"parameter":{"value":{"owner_address":"TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC","contract_address":"TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf","data":"3ce3efa9000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05fabababababababababababababababababababababababababababababababab000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f"},"type_url":"type.googleapis.com/protocol.TriggerSmartContract"},"type":"TriggerSmartContract"}],"timestamp":1796464753603,"fee_limit":50000000}',
) as unknown;
const EXPIRATION = 1796464812000;
const TIMESTAMP = 1796464753603;
const FEE_LIMIT = 50_000_000;

const fixture = (): UnsignedTx => ({ txID: TXID, raw_data_hex: RAW_HEX, raw_data: RAW_DATA, visible: true });
/** The fixture was recorded with the v1 factory: its call is flush(address,bytes32,address). */
const V1_FLUSH = "3ce3efa9";
const expectation = (over: Partial<Parameters<typeof verifyTriggerTx>[1]> = {}) => ({
  owner: OWNER,
  contract: CONTRACT,
  data: fromHex(DATA_HEX),
  // The byte-level checks below do not depend on which factory call it is, so the v1 selector is allowed here.
  allowedSelectors: new Set([V1_FLUSH]),
  feeLimitSun: FEE_LIMIT,
  maxFeeLimitSun: 100_000_000,
  now: TIMESTAMP,
  ...over,
});

// ---------------------------------------------------------------- an independent protobuf writer for tampering

type PbField = [number, "v", bigint | number] | [number, "b", Uint8Array | string] | [number, "rawvarint", number[]];

function varint(v: bigint): number[] {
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

function pb(fields: PbField[]): Uint8Array {
  const out: number[] = [];
  for (const f of fields) {
    const [no, kind] = f;
    if (kind === "v") out.push(...varint(BigInt(no << 3)), ...varint(BigInt(f[2])));
    else if (kind === "rawvarint") out.push(...varint(BigInt(no << 3)), ...f[2]);
    else {
      const bytes = typeof f[2] === "string" ? new TextEncoder().encode(f[2]) : f[2];
      out.push(...varint(BigInt((no << 3) | 2)), ...varint(BigInt(bytes.length)), ...bytes);
    }
  }
  return Uint8Array.from(out);
}

const addr21 = (a: string) => base58CheckDecode(a);

interface TriggerParts {
  trigger: PbField[];
  contract: PbField[];
  raw: PbField[];
  typeUrl: string;
}

/** Builds the fixture's fields, lets a test tamper with them, and returns a tx with a VALID txID for the new bytes. */
function tampered(edit: (p: TriggerParts) => void): UnsignedTx {
  const p: TriggerParts = {
    trigger: [
      [1, "b", addr21(OWNER)],
      [2, "b", addr21(CONTRACT)],
      [4, "b", fromHex(DATA_HEX)],
    ],
    contract: [[1, "v", 31]],
    raw: [],
    typeUrl: TRIGGER_TYPE_URL,
  };
  const head: PbField[] = [
    [1, "b", fromHex("8fd8")],
    [4, "b", fromHex("f763f8ba9621b801")],
    [8, "v", EXPIRATION],
  ];
  const tail: PbField[] = [
    [14, "v", TIMESTAMP],
    [18, "v", FEE_LIMIT],
  ];
  p.raw = [...head, [11, "b", new Uint8Array()], ...tail];
  edit(p);
  const any = pb([
    [1, "b", p.typeUrl],
    [2, "b", pb(p.trigger)],
  ]);
  const contract = pb([...p.contract, [2, "b", any]]);
  const raw = pb(p.raw.map((f) => (f[0] === 11 && f[1] === "b" && f[2] instanceof Uint8Array && f[2].length === 0 ? [11, "b", contract] : f)));
  const rawHex = toHex(raw);
  return { txID: toHex(sha256(raw)), raw_data_hex: rawHex, raw_data: RAW_DATA, visible: true };
}

const rejects = (tx: UnsignedTx, exp = expectation()) => expect(() => verifyTriggerTx(tx, exp)).toThrow(TxVerificationError);

describe("verifyTriggerTx", () => {
  it("accepts the real fixture and its txID", () => {
    expect(toHex(sha256(fromHex(RAW_HEX)))).toBe(TXID);
    const v = verifyTriggerTx(fixture(), expectation());
    expect(v.txID).toBe(TXID);
    expect(v.expiration).toBe(EXPIRATION);
    expect(isVerifiedTx(v)).toBe(true);
    expect(isVerifiedTx(fixture())).toBe(false);
  });

  it("decodes the fixture strictly and re-encodes it byte for byte", () => {
    const d = decodeTriggerRaw(RAW_HEX);
    expect(d.owner).toBe(OWNER);
    expect(d.contract).toBe(CONTRACT);
    expect(toHex(d.data)).toBe(DATA_HEX);
    expect(d.feeLimit).toBe(50_000_000n);
    expect(d.expiration).toBe(EXPIRATION);
    expect(d.timestamp).toBe(TIMESTAMP);
    expect(toHex(encodeTriggerRaw(d))).toBe(RAW_HEX);
    // The test's own writer agrees with the fixture too.
    expect(tampered(() => {}).raw_data_hex).toBe(RAW_HEX);
  });

  it("knows the factory selectors", () => {
    expect(selectorHex("flush(address,address,address,uint256,bytes32,address)")).toBe("d8b21fe8");
    expect(selectorHex("flushTRX(address,address,address,uint256,bytes32)")).toBe("347aa805");
    expect(selectorHex("flushMany(address,address,address,uint256,bytes32[],address)")).toBe("90360a26");
    expect(selectorHex("deploy(address,address,address,uint256,bytes32)")).toBe("1767d7ea");
    expect([...ALLOWED_FACTORY_SELECTORS].sort()).toEqual(["1767d7ea", "347aa805", "90360a26", "d8b21fe8"]);
  });

  it("the default allow-list refuses the v1 factory calls (no v1 signing path is left)", () => {
    expect(selectorHex("flush(address,bytes32,address)")).toBe(V1_FLUSH);
    expect(() => verifyTriggerTx(fixture(), { ...expectation(), allowedSelectors: undefined })).toThrow(/selector is not allowed/);
    const v2 = fromHex(selectorHex("flush(address,address,address,uint256,bytes32,address)") + DATA_HEX.slice(8));
    const tx = tampered((p) => (p.trigger[2] = [4, "b", v2]));
    expect(verifyTriggerTx(tx, { ...expectation({ data: v2 }), allowedSelectors: undefined }).txID).toBe(tx.txID);
  });

  it("rejects a wrong txID", () => {
    rejects({ ...fixture(), txID: TXID.replace(/^f/, "e") });
    rejects({ ...fixture(), txID: "zz" });
    rejects({ ...fixture(), visible: false as unknown as true });
  });

  it("rejects another contract, another owner or other data", () => {
    rejects(fixture(), expectation({ contract: OWNER }));
    rejects(fixture(), expectation({ owner: CONTRACT }));
    const other = fromHex(DATA_HEX);
    other[other.length - 1] ^= 1;
    rejects(fixture(), expectation({ data: other }));
    rejects(tampered((p) => (p.trigger[1] = [2, "b", addr21(OWNER)])));
    rejects(tampered((p) => (p.trigger[0] = [1, "b", addr21(CONTRACT)])));
    rejects(tampered((p) => (p.trigger[2] = [4, "b", other])));
  });

  it("rejects a selector outside the allow-list even when the node built exactly that", () => {
    const transfer = fromHex(selectorHex("transfer(address,uint256)") + DATA_HEX.slice(8));
    const tx = tampered((p) => (p.trigger[2] = [4, "b", transfer]));
    rejects(tx, expectation({ data: transfer }));
  });

  it("rejects call_value, call_token_value and token_id", () => {
    rejects(tampered((p) => p.trigger.splice(2, 0, [3, "v", 1])));
    rejects(tampered((p) => p.trigger.push([5, "v", 1])));
    rejects(tampered((p) => p.trigger.push([6, "v", 1000001])));
  });

  it("rejects fee limit mismatches, including the 2^32 + x truncation case", () => {
    rejects(tampered((p) => (p.raw[p.raw.length - 1] = [18, "v", 60_000_000])));
    rejects(tampered((p) => (p.raw[p.raw.length - 1] = [18, "v", 2n ** 32n + 50_000_000n])));
    rejects(tampered((p) => (p.raw[p.raw.length - 1] = [18, "v", 2n ** 64n - 1n])));
    rejects(tampered((p) => p.raw.pop()));
    rejects(fixture(), expectation({ maxFeeLimitSun: 40_000_000 }));
    rejects(fixture(), expectation({ feeLimitSun: 0 }));
    rejects(fixture(), expectation({ feeLimitSun: 50_000_000.5 }));
    // Positive control: the tampering helper builds valid transactions when the expectation matches.
    const other = tampered((p) => (p.raw[p.raw.length - 1] = [18, "v", 60_000_000]));
    expect(verifyTriggerTx(other, expectation({ feeLimitSun: 60_000_000 })).txID).toBe(other.txID);
  });

  it("rejects a second contract, extra top-level fields and Permission_id", () => {
    rejects(tampered((p) => p.raw.splice(4, 0, [11, "b", pb([[1, "v", 1]])])));
    rejects(tampered((p) => p.raw.splice(3, 0, [9, "b", "memo"]))); // data (memo)
    rejects(tampered((p) => p.raw.splice(1, 0, [3, "v", 36824]))); // ref_block_num
    rejects(tampered((p) => p.contract.push([5, "v", 2]))); // Permission_id
  });

  it("rejects repeated and unknown fields inside the contract and inside TriggerSmartContract", () => {
    rejects(tampered((p) => p.contract.push([1, "v", 31])));
    rejects(tampered((p) => p.contract.push([3, "b", "provider"])));
    rejects(tampered((p) => p.trigger.push([4, "b", fromHex(DATA_HEX)])));
    rejects(tampered((p) => p.trigger.push([7, "v", 1])));
    rejects(tampered((p) => (p.typeUrl = "type.googleapis.com/protocol.TriggerSmartContractX")));
  });

  it("rejects a non-canonical varint and trailing bytes", () => {
    // expiration with a redundant continuation byte
    const exp = varint(BigInt(EXPIRATION));
    exp[exp.length - 1]! |= 0x80;
    rejects(tampered((p) => (p.raw[2] = [8, "rawvarint", [...exp, 0x00]])));
    const extra = fromHex(RAW_HEX + "00");
    rejects({ ...fixture(), raw_data_hex: toHex(extra), txID: toHex(sha256(extra)) });
    const extra2 = fromHex(RAW_HEX + "7801"); // field 15 varint
    rejects({ ...fixture(), raw_data_hex: toHex(extra2), txID: toHex(sha256(extra2)) });
  });

  it("rejects a TransferContract (type 1) with a valid hash", () => {
    const tx = tampered((p) => {
      p.contract = [[1, "v", 1]];
      p.typeUrl = "type.googleapis.com/protocol.TransferContract";
      p.trigger = [
        [1, "b", addr21(OWNER)],
        [2, "b", addr21(CONTRACT)],
        [3, "v", 1_000_000_000],
      ];
    });
    rejects(tx);
  });

  it("checks the time window but accepts an expired transaction", () => {
    rejects(fixture(), expectation({ now: EXPIRATION - 16 * 60_000 }));
    expect(() => verifyTriggerTx(fixture(), expectation({ now: EXPIRATION + 86_400_000 }))).not.toThrow();
    rejects(tampered((p) => (p.raw[2] = [8, "v", TIMESTAMP + 16 * 60_000])), expectation({ now: TIMESTAMP + 16 * 60_000 }));
    rejects(tampered((p) => (p.raw[2] = [8, "v", TIMESTAMP - 1])));
  });

  it("returns a frozen copy that cannot be edited after verification", () => {
    const v = verifyTriggerTx(fixture(), expectation());
    expect(() => {
      (v as { raw_data_hex: string }).raw_data_hex = "00";
    }).toThrow();
    expect(Object.isFrozen(v.raw_data)).toBe(true);
  });
});

// ---------------------------------------------------------------- signer

describe("TronSigner", () => {
  it("reproduces the fixture signature with key 0x00..01", () => {
    const signer = new TronSigner(KEY1);
    expect(signer.address).toBe(OWNER);
    const signed = signer.sign(verifyTriggerTx(fixture(), expectation()));
    expect(signed.signature).toEqual([SIGNATURE]);
    expect(signed.txID).toBe(TXID);
    expect(signed.raw_data_hex).toBe(RAW_HEX);
    expect(signed.visible).toBe(true);
    expect(recoverSignerAddress(TXID, SIGNATURE)).toBe(OWNER);
  });

  it("derives addresses from the design's key vectors", () => {
    expect(new TronSigner(parsePrivateKeyHex("0x" + "0123456789abcdef".repeat(4))).address).toBe("TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY");
  });

  it("refuses anything that did not pass tx.ts", () => {
    const signer = new TronSigner(KEY1);
    // @ts-expect-error a plain UnsignedTx is not a VerifiedTx
    expect(() => signer.sign(fixture())).toThrow(/did not verify/);
    const forged = { ...fixture(), expiration: EXPIRATION } as unknown as VerifiedTx;
    expect(() => signer.sign(forged)).toThrow(/did not verify/);
    // A spread copy of a verified transaction is not verified either.
    const copy = { ...verifyTriggerTx(fixture(), expectation()) } as VerifiedTx;
    expect(() => signer.sign(copy)).toThrow(/did not verify/);
  });

  it("never exposes the key", () => {
    const hex = "0123456789abcdef".repeat(4);
    const signer = new TronSigner(fromHex(hex));
    for (const s of [JSON.stringify(signer), JSON.stringify({ signer }), inspect(signer, { showHidden: true, depth: 5 }), String(Object.keys(signer))]) {
      expect(s).not.toContain(hex);
      expect(s).not.toContain("1,35,69"); // byte array form
    }
    expect(JSON.stringify(signer)).toBe('"[TronSigner TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY]"');
  });

  it("rejects invalid keys", () => {
    expect(() => new TronSigner(new Uint8Array(32))).toThrow();
    expect(() => new TronSigner(new Uint8Array(31).fill(1))).toThrow();
    const n = fromHex("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
    expect(() => new TronSigner(n)).toThrow();
    expect(() => parsePrivateKeyHex("zz".repeat(32))).toThrow();
    expect(() => parsePrivateKeyHex("01".repeat(31))).toThrow();
  });

  it("loads the key from a value or a file, never both", () => {
    const hex = "0123456789abcdef".repeat(4);
    expect(loadPrivateKey({})).toBeUndefined();
    expect(toHex(loadPrivateKey({ key: hex })!)).toBe(hex);
    expect(toHex(loadPrivateKey({ file: "/run/secrets/fee" }, () => `${hex}\n`)!)).toBe(hex);
    expect(() => loadPrivateKey({ key: hex, file: "/x" }, () => hex)).toThrow(/not both/);
    expect(() =>
      loadPrivateKey({ file: "/missing" }, () => {
        throw Object.assign(new Error("nope"), { code: "ENOENT" });
      }),
    ).toThrow(/ENOENT/);
    try {
      loadPrivateKey({ key: "secretvalue" });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("secretvalue");
    }
  });
});

// ---------------------------------------------------------------- deployments

const FACTORY_BYTECODE = fromHex("608060405234801561001057600080fd5b50" + "00".repeat(40));
const DEPLOY_FEE_LIMIT = 1_500_000_000;
const ORIGIN_ENERGY_LIMIT = 10_000_000;

function deployTx(edit: (sc: PbField[], create: PbField[], raw: PbField[], contract: PbField[]) => void = () => {}): UnsignedTx & {
  contract_address: string;
} {
  const sc: PbField[] = [
    [1, "b", addr21(OWNER)],
    [3, "b", pb([[1, "b", pb([[2, "b", "flush"]])]])], // opaque ABI
    [4, "b", FACTORY_BYTECODE],
    [6, "v", 100],
    [7, "b", "TronGateForwarderFactory"],
    [8, "v", ORIGIN_ENERGY_LIMIT],
  ];
  const create: PbField[] = [[1, "b", addr21(OWNER)]];
  const contract: PbField[] = [[1, "v", 30]];
  const raw: PbField[] = [
    [1, "b", fromHex("8fd8")],
    [4, "b", fromHex("f763f8ba9621b801")],
    [8, "v", EXPIRATION],
  ];
  const tail: PbField[] = [
    [14, "v", TIMESTAMP],
    [18, "v", DEPLOY_FEE_LIMIT],
  ];
  edit(sc, create, raw, contract);
  const any = pb([
    [1, "b", CREATE_TYPE_URL],
    [2, "b", pb([...create, [2, "b", pb(sc)]])],
  ]);
  const rawBytes = pb([...raw, [11, "b", pb([...contract, [2, "b", any]])], ...tail]);
  const txID = toHex(sha256(rawBytes));
  const contractAddress = "41" + toHex(base58CheckDecode(deployedContractAddress(txID, OWNER)).subarray(1));
  return { txID, raw_data_hex: toHex(rawBytes), raw_data: {}, visible: true, contract_address: contractAddress };
}

const deployExpect = (over: Partial<Parameters<typeof verifyDeployTx>[1]> = {}) => ({
  owner: OWNER,
  bytecode: FACTORY_BYTECODE,
  feeLimitSun: DEPLOY_FEE_LIMIT,
  originEnergyLimit: ORIGIN_ENERGY_LIMIT,
  now: TIMESTAMP,
  ...over,
});

describe("verifyDeployTx", () => {
  it("reproduces java-tron's contract address formula", () => {
    const a = deployedContractAddress("08ef158cd4a4d53c13c07548bb9098ce3fa931c793e0a39857f8abac19efbcf0", OWNER);
    expect(a).toBe(evmToTron(fromHex("de3cd07e63cebc686e0e3ac68a1bf3984509e1fc")));
  });

  it("accepts the artifact bytecode and signs it", () => {
    const tx = deployTx();
    const v = verifyDeployTx(tx, deployExpect());
    expect(v.contractAddress).toBe(deployedContractAddress(tx.txID, OWNER));
    // contract_address may also come back as base58
    expect(verifyDeployTx({ ...tx, contract_address: v.contractAddress }, deployExpect()).contractAddress).toBe(v.contractAddress);
    const signed = new TronSigner(KEY1).sign(v);
    expect(recoverSignerAddress(tx.txID, signed.signature[0]!)).toBe(OWNER);
  });

  it("rejects everything we did not ask for", () => {
    const bad = (tx: ReturnType<typeof deployTx>, exp = deployExpect()) => expect(() => verifyDeployTx(tx, exp)).toThrow(TxVerificationError);
    bad(deployTx(), deployExpect({ bytecode: fromHex("6080") }));
    bad(deployTx((sc) => (sc[2] = [4, "b", fromHex("60806040")])));
    bad({ ...deployTx(), contract_address: "41" + "00".repeat(20) });
    bad({ ...deployTx(), txID: "00".repeat(32) });
    bad(deployTx((sc) => (sc[3] = [6, "v", 0])));
    bad(deployTx((sc) => sc.splice(3, 0, [5, "v", 1])));
    bad(deployTx((sc) => (sc[5] = [8, "v", 1])));
    bad(deployTx((sc) => (sc[0] = [1, "b", addr21(CONTRACT)])));
    bad(deployTx((_sc, create) => (create[0] = [1, "b", addr21(CONTRACT)])));
    bad(deployTx((_sc, create) => create.push([3, "v", 5])));
    bad(deployTx((sc) => sc.splice(1, 0, [2, "b", addr21(CONTRACT)]))); // contract_address inside SmartContract
    bad(deployTx((sc) => sc.push([4, "b", FACTORY_BYTECODE]))); // repeated bytecode
    bad(deployTx((_sc, _c, _raw, contract) => (contract[0] = [1, "v", 31])));
    bad(deployTx((_sc, _c, _raw, contract) => contract.push([5, "v", 1])));
    bad(deployTx((_sc, _c, raw) => raw.push([9, "b", "memo"])));
    bad(deployTx(), deployExpect({ feeLimitSun: 1_000_000_000 }));
    bad(deployTx(), deployExpect({ feeLimitSun: 2_000_000_001 }));
    bad(deployTx(), deployExpect({ now: EXPIRATION - 16 * 60_000 }));
  });
});
