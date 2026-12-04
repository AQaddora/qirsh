import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Unguessable, URL-safe id such as `inv_3fK9...` (~131 bits of entropy). */
export function newId(prefix: string, length = 22): string {
  const bytes = randomBytes(length * 2);
  let out = "";
  for (let i = 0; out.length < length && i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b < 248) out += ALPHABET[b % 62]; // rejection sampling keeps the distribution uniform
  }
  return out.length === length ? `${prefix}_${out}` : newId(prefix, length);
}
