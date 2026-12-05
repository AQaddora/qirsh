// Offline vectors for the TVM CREATE2 derivation (design section 2.3). Nothing here touches the network.

import { describe, expect, it } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  EVM_CREATE2_PREFIX,
  TVM_CREATE2_PREFIX,
  cloneCodeHash,
  cloneInitCode,
  create2Address,
  forwarderAddress,
  forwarderCreate2Salt,
  forwarderSaltForInvoice,
} from "../src/tron/create2.js";
import {
  addressFromPrivateKey,
  addressFromPublicKey,
  base58CheckDecode,
  base58CheckEncode,
  evmToTron,
  isValidTronAddress,
  tronToEvm,
} from "../src/tron/address.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const pad = (h: string, bytes: number) => unhex(h.padStart(bytes * 2, "0"));
const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");

describe("create2Address: EIP-1014 vectors with the 0xff prefix", () => {
  const vectors: [string, string, string, string][] = [
    ["00", "00", "00", "4D1A2e2bB4F88F0250f26Ffff098B0b30B26BF38"],
    ["deadbeef" + "00".repeat(16), "00", "00", "B928f69Bb1D91Cd65274e3c79d8986362984fDA3"],
    ["deadbeef", "cafebabe", "deadbeef", "60f3f640a8508fC6a86d45DF051962668E1e8AC7"],
    ["00", "00", "", "E33C0C7F7df4809055C3ebA6c09CFe4BaF1BD9e0"],
  ];
  for (const [deployer, salt, initCode, expected] of vectors) {
    it(`(${deployer}, ${salt}, 0x${initCode}) -> 0x${expected}`, () => {
      const out = create2Address(pad(deployer, 20), pad(salt, 32), keccak_256(unhex(initCode)), EVM_CREATE2_PREFIX);
      expect(hex(out)).toBe(expected.toLowerCase());
    });
  }
});

describe("create2Address: hand-computed TVM vectors (0x41)", () => {
  const vectors: [string, string, string, string, string][] = [
    ["00", "00", "00", "65a4f4773d93d98362d0dc131dd51ada88c34f7f", "TKEerhofQTEicnAHg9HWdsMzm1mA6dBDwM"],
    ["deadbeef" + "00".repeat(16), "00", "00", "29a2574c282a56ab6d8e12c922a0d63625a243ef", "TDmMBaJ8s3pjwH6voNuYDQVMhgQNsMgaL6"],
    ["deadbeef", "cafebabe", "deadbeef", "ece484536af6315b7af4b9f5ad31eb684e1b3aa4", "TXZnDxq7amkCpeghQYbqj74vba2nTktxRV"],
    ["00", "00", "", "fb3a2d661eb5d8b080361a50803c425352242465", "TYsaJSXG8yHSd7V1NaGYQmLjsPyG4VoDhM"],
  ];
  for (const [deployer, salt, initCode, address20, base58] of vectors) {
    it(`(${deployer}, ${salt}, 0x${initCode}) -> ${base58}`, () => {
      const out = create2Address(pad(deployer, 20), pad(salt, 32), keccak_256(unhex(initCode)));
      expect(hex(out)).toBe(address20);
      expect(evmToTron(out)).toBe(base58);
    });
  }

  it("defaults to the TVM prefix", () => {
    expect(TVM_CREATE2_PREFIX).toBe(0x41);
    const a = create2Address(pad("00", 20), pad("00", 32), keccak_256(unhex("00")));
    const b = create2Address(pad("00", 20), pad("00", 32), keccak_256(unhex("00")), 0x41);
    expect(hex(a)).toBe(hex(b));
  });
});

describe("create2Address: a real mainnet CREATE2 contract (SunSwap V2 USDT/WTRX pair)", () => {
  const factory = tronToEvm("TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY");
  const token0 = unhex("891cdb91d149f23b1a45d9c5ca78a88d0cb44c18");
  const token1 = unhex("a614f803b6fd780986a42c78ec9c7f77e6ded13c");
  const salt = keccak_256(Buffer.concat([token0, token1]));
  const codeHash = unhex("6d3f89421f83e4b62e628de8fc7ff2b014a79bf8fd8e8b0ea46e4a1d9409b67d");

  it("the inputs are what the design says", () => {
    expect(hex(factory)).toBe("689abaeeed3f0bb3585773192e23224cac25dd41");
    expect(evmToTron(token0)).toBe("TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR");
    expect(evmToTron(token1)).toBe("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
    expect(hex(salt)).toBe("a3180ab4660d65d7ba55bb4d985a145099e89c1e70c28311c89054447e3c4aee");
  });

  it("0x41 reproduces the pair address, 0xff does not", () => {
    const pair = create2Address(factory, salt, codeHash);
    expect(hex(pair)).toBe("3a10321a4e97a64d9376af42ec07d5fa50294b35");
    expect(evmToTron(pair)).toBe("TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ");
    expect(hex(create2Address(factory, salt, codeHash, EVM_CREATE2_PREFIX))).not.toBe(hex(pair));
  });
});

describe("forwarder addresses", () => {
  const factory = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
  const implementation = tronToEvm("TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs");
  const destination = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
  const codeHash = "0x739a5a69a0731e55054c9def8ef3447fa6af82cd86d8e14e0afc4199ed203a80";

  it("builds the EIP-1167 creation code and its hash", () => {
    expect(hex(implementation)).toBe("42a1e39aefa49290f2b3f9ed688d7cecf86cd6e0");
    expect(hex(tronToEvm(destination))).toBe("eca9bc828a3005b9a3b909f2cc5c2a54794de05f");
    const init = cloneInitCode(implementation);
    expect(init.length).toBe(55);
    expect(hex(init)).toBe(
      "3d602d80600a3d3981f3363d3d373d3d3d363d7342a1e39aefa49290f2b3f9ed688d7cecf86cd6e05af43d82803e903d91602b57fd5bf3",
    );
    expect("0x" + hex(cloneCodeHash(implementation))).toBe(codeHash);
  });

  const vectors: [string, string, string, string][] = [
    [destination, word(1), "bb4917527175d79adc10f5ad0bdde214064235a7bc323416c96384b149071487", "TYxsZkcLMXpVdEsJfrdXZUc1MPWBxWG8rJ"],
    [destination, "0x" + "ab".repeat(32), "e25816637dda9e8cac6aa6d56e8b14892bbe69e1a97b1e8d9b7006c2fd51d2f1", "TFoBfPJV98xmcv5nJegNxPayRoZtSg4R1T"],
    // A destination with leading zero bytes.
    ["T9yD14Nj9j7xAB4dbGeiX9h8unkp2kApxw", word(2), "16ed800b3553d170d9b9afe6d01a73447a37318a016996524f15d95a2ceafbc3", "TYBKytF5kG87FHyUoVps5Yv4XvHtQ8wPmy"],
  ];
  for (const [dest, salt, create2Salt, expected] of vectors) {
    it(`${dest} / ${salt.slice(0, 10)}… -> ${expected}`, () => {
      expect(hex(forwarderCreate2Salt(tronToEvm(dest), unhex(salt)))).toBe(create2Salt);
      expect(forwarderAddress({ factory, cloneCodeHash: codeHash, destination: dest, salt })).toBe(expected);
    });
  }

  it("keeps a leading zero byte in the derived address", () => {
    const out = forwarderAddress({ factory, cloneCodeHash: codeHash, destination, salt: word(0x3e) });
    expect(out).toBe("TA1V1sjtcBtQKX8GP2R7V12HppVkMTnK6K");
    expect(hex(tronToEvm(out))).toBe("006e33265feb5b7ec26c96d3236b1703d6ef048b");
  });

  it("T9yD14Nj9j7xAB4dbGeiX9h8unkp2kApxw is 00…00ff", () => {
    expect(hex(tronToEvm("T9yD14Nj9j7xAB4dbGeiX9h8unkp2kApxw"))).toBe("00".repeat(19) + "ff");
  });

  it("a different destination with the same salt is a different address", () => {
    const a = forwarderAddress({ factory, cloneCodeHash: codeHash, destination, salt: word(1) });
    const b = forwarderAddress({ factory, cloneCodeHash: codeHash, destination: factory, salt: word(1) });
    expect(a).not.toBe(b);
  });

  it("derives the salt from the invoice id", () => {
    const salt = forwarderSaltForInvoice("inv_0000000000000000000000");
    expect(salt).toBe("0x081f687806b7d82a03000de41bf1cda7c870aedd113f3479fc1c8c0ff82f5109");
    expect(hex(forwarderCreate2Salt(tronToEvm(destination), unhex(salt)))).toBe(
      "b6464dd5ca6fc74d5dfcb166102b627d28b098de683ff0075fc091086e9b87be",
    );
    expect(forwarderAddress({ factory, cloneCodeHash: codeHash, destination, salt })).toBe(
      "TVH4Ax5pjcVd8twezNGtv6Xy4c3iBq7AD9",
    );
    expect(forwarderSaltForInvoice("inv_0000000000000000000001")).not.toBe(salt);
  });

  it("accepts upper-case hex and rejects malformed parameters", () => {
    const ok = { factory, cloneCodeHash: codeHash, destination, salt: word(1) };
    expect(forwarderAddress({ ...ok, cloneCodeHash: codeHash.toUpperCase().replace("0X", "0x") })).toBe(
      "TYxsZkcLMXpVdEsJfrdXZUc1MPWBxWG8rJ",
    );
    expect(() => forwarderAddress({ ...ok, salt: "0x01" })).toThrow(/salt/);
    expect(() => forwarderAddress({ ...ok, salt: word(1).slice(2) })).toThrow(/salt/);
    expect(() => forwarderAddress({ ...ok, salt: "0x" + "zz".repeat(32) })).toThrow(/salt/);
    expect(() => forwarderAddress({ ...ok, cloneCodeHash: "0x1234" })).toThrow(/cloneCodeHash/);
    expect(() => forwarderAddress({ ...ok, destination: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBg" })).toThrow(/checksum/);
    expect(() => forwarderAddress({ ...ok, factory: "0x" + "00".repeat(20) })).toThrow();
    expect(() => forwarderSaltForInvoice("")).toThrow();
  });
});

describe("input validation", () => {
  const z = (n: number) => new Uint8Array(n);
  it("create2Address checks every length and the prefix", () => {
    expect(() => create2Address(z(19), z(32), z(32))).toThrow(/deployer/);
    expect(() => create2Address(z(21), z(32), z(32))).toThrow(/deployer/);
    expect(() => create2Address(z(20), z(31), z(32))).toThrow(/salt/);
    expect(() => create2Address(z(20), z(32), z(33))).toThrow(/initCodeHash/);
    expect(() => create2Address(z(20), z(32), z(32), 256)).toThrow(/prefix/);
    expect(() => create2Address(z(20), z(32), z(32), -1)).toThrow(/prefix/);
  });
  it("the clone and salt helpers check lengths", () => {
    expect(() => cloneInitCode(z(21))).toThrow(/implementation/);
    expect(() => cloneCodeHash(z(0))).toThrow(/implementation/);
    expect(() => forwarderCreate2Salt(z(32), z(32))).toThrow(/destination/);
    expect(() => forwarderCreate2Salt(z(20), z(20))).toThrow(/salt/);
  });
});

describe("base58check addresses", () => {
  const known = [
    "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
    "T9yD14Nj9j7xAB4dbGeiX9h8unkp2kApxw",
    "TA1V1sjtcBtQKX8GP2R7V12HppVkMTnK6K",
  ];

  it("round-trips", () => {
    for (const a of known) {
      const payload = base58CheckDecode(a);
      expect(payload.length).toBe(21);
      expect(payload[0]).toBe(0x41);
      expect(base58CheckEncode(payload)).toBe(a);
      expect(evmToTron(tronToEvm(a))).toBe(a);
      expect(isValidTronAddress(a)).toBe(true);
    }
    for (const bytes of [z(20), Uint8Array.from({ length: 20 }, () => 0xff), pad("01", 20)]) {
      expect(hex(tronToEvm(evmToTron(bytes)))).toBe(hex(bytes));
    }
  });

  it("rejects bad checksums, prefixes, lengths and alphabets", () => {
    for (const bad of [
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u",
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6",
      "0R7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLjOt",
      "",
    ]) {
      expect(() => base58CheckDecode(bad)).toThrow();
      expect(isValidTronAddress(bad)).toBe(false);
    }
    expect(isValidTronAddress(42)).toBe(false);
    expect(() => base58CheckEncode(z(21))).toThrow(/0x41/);
    expect(() => base58CheckEncode(Uint8Array.of(0x41, ...z(19)))).toThrow();
    expect(() => evmToTron(z(21))).toThrow();
  });

  function z(n: number) {
    return new Uint8Array(n);
  }
});

describe("addresses from keys", () => {
  it("matches the known vectors", () => {
    const one = pad("01", 32);
    expect(addressFromPrivateKey(one)).toBe("TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC");
    expect(hex(tronToEvm("TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC"))).toBe("7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    expect(addressFromPrivateKey(unhex("0123456789abcdef".repeat(4)))).toBe("TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY");
  });

  it("rejects bad keys", () => {
    expect(() => addressFromPrivateKey(new Uint8Array(32))).toThrow();
    expect(() => addressFromPrivateKey(new Uint8Array(31))).toThrow();
    expect(() => addressFromPrivateKey(unhex("ff".repeat(32)))).toThrow();
    expect(() => addressFromPublicKey(new Uint8Array(65))).toThrow();
    expect(() => addressFromPublicKey(new Uint8Array(33))).toThrow();
  });
});
