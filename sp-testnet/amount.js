/** Accept a canonical decimal between 0.01 and 99 USDSP, inclusive. */
export function validAmount(text) {
  if (typeof text !== "string" || !/^(0|[1-9]\d?)(\.\d{1,6})?$/.test(text)) return false;
  const [whole, fraction = ""] = text.split(".");
  const units = BigInt(whole + fraction.padEnd(6, "0"));
  return units >= 10_000n && units <= 99_000_000n;
}
