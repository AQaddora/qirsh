import { describe, expect, it } from "vitest";
import { constructWebhookEvent, TronGate, TronGateError } from "../sdk/src/index.js";
import { signPayload } from "../src/webhooks.js";
import { API_KEY, setup, WEBHOOK_SECRET } from "./helpers.js";

describe("SDK", () => {
  it("creates and fetches invoices against a real gateway instance", async () => {
    const t = await setup();
    const inject: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const res = await t.app.inject({
        method: (init?.method ?? "GET") as "GET",
        url: url.pathname + url.search,
        headers: init?.headers as Record<string, string>,
        payload: init?.body as string | undefined,
      });
      return new Response(res.body, { status: res.statusCode, headers: { "content-type": "application/json" } });
    };
    const client = new TronGate({ baseUrl: "https://pay.example.com/", apiKey: API_KEY, fetch: inject });
    const inv = await client.createInvoice({ amount: "42", order_id: "SDK-1" });
    expect(inv.status).toBe("pending");
    expect((await client.getInvoice("SDK-1")).id).toBe(inv.id);
    expect((await client.listInvoices({ status: "pending" })).data).toHaveLength(1);

    const bad = new TronGate({ baseUrl: "https://pay.example.com", apiKey: "nope", fetch: inject });
    await expect(bad.createInvoice({ amount: "1" })).rejects.toBeInstanceOf(TronGateError);
  });

  it("verifies webhooks signed by the gateway", () => {
    const body = JSON.stringify({ id: "evt_1", type: "invoice.paid", created_at: "", data: { invoice: { id: "inv_1" } } });
    const header = signPayload(body, WEBHOOK_SECRET);
    expect(constructWebhookEvent(body, header, WEBHOOK_SECRET).type).toBe("invoice.paid");
    expect(() => constructWebhookEvent(body + " ", header, WEBHOOK_SECRET)).toThrow(/signature/);
  });
});

describe("coversOrderTotal", () => {
  it("compares amounts as integers", async () => {
    const { coversOrderTotal } = await import("../sdk/src/index.js");
    expect(coversOrderTotal({ amount: "49.9", amount_paid: "49.904213" }, "49.90")).toBe(true);
    expect(coversOrderTotal({ amount: "49.9", amount_paid: null }, "49.90")).toBe(true);
    expect(coversOrderTotal({ amount: "49.9", amount_paid: "45" }, "49.90")).toBe(false);
    expect(coversOrderTotal({ amount: "0.3", amount_paid: null }, "0.30")).toBe(true);
  });
});
