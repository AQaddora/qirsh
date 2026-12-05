import { describe, expect, it } from "vitest";
import { formatAmount, parseAmount, parseRate, sunToTokenUnits, unitsFromChain } from "../src/money.js";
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

describe("TRX price arithmetic (fee recommendation)", () => {
  it("parses a rate into an exact fraction", () => {
    expect(parseRate("0.28")).toEqual({ num: 28n, den: 100n });
    expect(parseRate("1")).toEqual({ num: 1n, den: 1n });
    expect(parseRate(" 0.2871 ")).toEqual({ num: 2871n, den: 10_000n });
    expect(parseRate("0.000000000000000001")).toEqual({ num: 1n, den: 10n ** 18n });
    for (const bad of ["", "0", "0.0", "-1", "abc", "1e3", "1.", ".5", "0.0000000000000000001", "1234567890123456789"]) {
      expect(() => parseRate(bad), bad).toThrow();
    }
  });

  it("converts sun to token units with integers only, rounding up", () => {
    const rate = parseRate("0.28");
    expect(sunToTokenUnits(12_000_000n, rate, 6)).toBe(3_360_000n); // 12 TRX x 0.28 = 3.36
    expect(sunToTokenUnits(1n, rate, 6)).toBe(1n); // 0.00000028 rounds up to one base unit
    expect(sunToTokenUnits(0n, rate, 6)).toBe(0n);
    expect(sunToTokenUnits(-5n, rate, 6)).toBe(0n);
    expect(sunToTokenUnits(13_844_850, parseRate("0.2871"), 6)).toBe(3_974_857n); // 3.974856435 -> up
    expect(sunToTokenUnits(3_000_000n, parseRate("0.1"), 6)).toBe(300_000n);
    expect(sunToTokenUnits(10n ** 15n, parseRate("0.3"), 18)).toBe(3n * 10n ** 26n);
    expect(typeof sunToTokenUnits(1n, rate, 6)).toBe("bigint");
  });
});
