import { describe, expect, it } from "vitest";
import { formatAmount, parseAmount, unitsFromChain } from "../src/money.js";
import { isValidTronAddress } from "../src/tron/address.js";

describe("money", () => {
  it("parses decimal strings into integer units without float error", () => {
    expect(parseAmount("19.99", 6)).toBe(19_990_000);
    expect(parseAmount("0.1", 6)).toBe(100_000);
    expect(parseAmount(0.3, 6)).toBe(300_000);
    expect(parseAmount("1000000", 6)).toBe(1_000_000_000_000);
  });

  it("rejects bad input", () => {
    for (const bad of ["", "abc", "-1", "1.", ".5", "01", "1.0000001", "1e3", " 1 2"]) {
      expect(() => parseAmount(bad, 6), bad).toThrow();
    }
  });

  it("formats units back to a trimmed decimal", () => {
    expect(formatAmount(19_990_000, 6)).toBe("19.99");
    expect(formatAmount(10_004_213, 6)).toBe("10.004213");
    expect(formatAmount(5_000_000, 6)).toBe("5");
  });

  it("parses on-chain values", () => {
    expect(unitsFromChain("10004213")).toBe(10_004_213);
    expect(() => unitsFromChain("-1")).toThrow();
    expect(() => unitsFromChain("99999999999999999999")).toThrow();
  });
});

describe("tron address", () => {
  it("accepts valid base58check addresses", () => {
    expect(isValidTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t")).toBe(true);
    expect(isValidTronAddress("TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf")).toBe(true);
  });
  it("rejects typos, wrong prefixes and garbage", () => {
    expect(isValidTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u")).toBe(false);
    expect(isValidTronAddress("0x742d35Cc6634C0532925a3b844Bc454e4438f44e")).toBe(false);
    expect(isValidTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6")).toBe(false);
    expect(isValidTronAddress(undefined)).toBe(false);
  });
});
