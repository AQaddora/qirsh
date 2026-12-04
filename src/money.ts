/**
 * Token amounts are handled as integer "base units" (e.g. USDT has 6 decimals,
 * so 1.5 USDT === 1_500_000 units). Never use floating point for money.
 */

const DECIMAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

export function parseAmount(input: string | number, decimals: number): number {
  const text = typeof input === "number" ? numberToPlainString(input) : input.trim();
  if (!DECIMAL_RE.test(text)) {
    throw new AmountError(`Invalid amount "${input}". Use a positive decimal like "19.99".`);
  }
  const [whole = "0", frac = ""] = text.split(".");
  if (frac.length > decimals) {
    throw new AmountError(`Amount "${input}" has more than ${decimals} decimal places.`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return toSafeUnits(units);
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

function toSafeUnits(units: bigint): number {
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new AmountError("Amount is too large.");
  return Number(units);
}

function numberToPlainString(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new AmountError(`Invalid amount "${n}"`);
  // toString() can produce exponents (1e-7); toFixed(12) then trim is precise enough for input parsing.
  return n.toFixed(12).replace(/\.?0+$/, "");
}

export class AmountError extends Error {}
