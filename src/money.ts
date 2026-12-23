/**
 * Token amounts are handled as integer "base units" (e.g. USDT has 6 decimals,
 * so 1.5 USDT === 1_500_000 units). Never use floating point for money.
 */

const DECIMAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

export function parseAmount(input: string | number, decimals: number): number {
  return toSafeUnits(parseBaseUnits(input, decimals));
}

export function parseBaseUnits(input: string | number, decimals: number): bigint {
  const text = typeof input === "number" ? String(input) : input.trim();
  if (!DECIMAL_RE.test(text)) {
    throw new AmountError(`Invalid amount "${input}". Use a positive decimal like "19.99".`);
  }
  const [whole = "0", frac = ""] = text.split(".");
  if (frac.length > decimals) {
    throw new AmountError(`Amount "${input}" has more than ${decimals} decimal places.`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return units;
}

export function formatAmount(units: number | bigint, decimals: number): string {
  const value = BigInt(units);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Convert an on-chain integer string (e.g. TronGrid `value`) into safe JS units. */
export function unitsFromChain(value: string): number {
  if (!/^\d+$/.test(value)) throw new AmountError(`Invalid on-chain value "${value}"`);
  return toSafeUnits(BigInt(value));
}

export function ledgerUnits(units: bigint, decimals: number, ledgerDecimals: number): number {
  const scale = 10n ** BigInt(decimals - ledgerDecimals);
  if (units % scale !== 0n) throw new AmountError("Amount exceeds ledger precision.");
  return toSafeUnits(units / scale);
}

function toSafeUnits(units: bigint): number {
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new AmountError("Amount is too large.");
  return Number(units);
}

/** A non-negative decimal string as an exact fraction (no floats): "0.285" -> 285 / 1000. */
export interface Rate {
  num: bigint;
  den: bigint;
}

/** Parses a positive decimal rate such as "0.285" (token units per 1 TRX). At most 18 decimals. */
export function parseRate(input: string): Rate {
  const text = String(input).trim();
  if (!DECIMAL_RE.test(text)) throw new AmountError(`Invalid rate "${input}". Use a positive decimal like "0.28".`);
  const [whole = "0", frac = ""] = text.split(".");
  if (frac.length > 18 || whole.length > 18) throw new AmountError(`Rate "${input}" has too many digits.`);
  const num = BigInt(whole + frac);
  if (num === 0n) throw new AmountError("The rate must be greater than zero.");
  return { num, den: 10n ** BigInt(frac.length) };
}

/**
 * Converts an amount of sun (1 TRX = 1,000,000 sun) into token base units at `rate` token units per TRX, rounded
 * up. Integers only: sun * num * 10^decimals / (den * 10^6).
 */
export function sunToTokenUnits(sun: bigint | number, rate: Rate, tokenDecimals: number): bigint {
  const s = BigInt(sun);
  if (s <= 0n) return 0n;
  const numerator = s * rate.num * 10n ** BigInt(tokenDecimals);
  const denominator = rate.den * 1_000_000n;
  return (numerator + denominator - 1n) / denominator;
}

export class AmountError extends Error {}
