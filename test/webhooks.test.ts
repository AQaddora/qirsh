import { describe, expect, it } from "vitest";
import { signPayload, verifySignature } from "../src/webhooks.js";

const secret = "whsec_0123456789abcdef0123456789";
const body = JSON.stringify({ id: "evt_1", type: "invoice.paid" });

describe("webhook signatures", () => {
  it("round-trips", () => {
    const header = signPayload(body, secret, 1_700_000_000);
    expect(verifySignature(body, header, secret, 300, 1_700_000_100)).toBe(true);
  });
  it("rejects a tampered body, wrong secret, stale timestamp or missing header", () => {
    const header = signPayload(body, secret, 1_700_000_000);
    expect(verifySignature(body.replace("paid", "expired"), header, secret, 300, 1_700_000_000)).toBe(false);
    expect(verifySignature(body, header, "whsec_wrong_wrong_wrong_wrong", 300, 1_700_000_000)).toBe(false);
    expect(verifySignature(body, header, secret, 300, 1_700_000_301)).toBe(false);
    expect(verifySignature(body, undefined, secret)).toBe(false);
    expect(verifySignature(body, "t=abc,v1=zz", secret)).toBe(false);
  });
});
