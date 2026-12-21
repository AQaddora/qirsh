import { invoiceChain } from "../src/chains.js";
import { parseBaseUnits } from "../src/money.js";
import { describe, expect, it } from "vitest";
import { verifySignature } from "../src/webhooks.js";
import { API_KEY, COLLECTOR, FakeChain, setup, WEBHOOK_SECRET } from "./helpers.js";

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("API auth", () => {
  it("rejects missing and wrong keys", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/v1/invoices" })).statusCode).toBe(401);
    const wrong = await t.app.inject({ method: "GET", url: "/api/v1/invoices", headers: { authorization: `Bearer ${API_KEY}x` } });
    expect(wrong.statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/v1/invoices", headers: t.auth })).statusCode).toBe(200);
  });
});

describe("invoice creation", () => {
  it("creates an invoice with a unique amount and a checkout URL", async () => {
    const t = await setup();
    const { status, body } = await t.createInvoice({ amount: "25", order_id: "A-1", metadata: { cart: 7 } });
    expect(status).toBe(201);
    expect(body).toMatchObject({ status: "pending", amount: "25", currency: "USDT", order_id: "A-1", network: "tron-nile" });
    expect(Number(body.amount_due)).toBeGreaterThan(25);
    expect(Number(body.amount_due)).toBeLessThan(25.01);
    expect(body.checkout_url).toBe(`https://pay.example.com/pay/${body.id}`);
  });

  it("never hands out the same amount twice while invoices are open", async () => {
    const t = await setup({ UNIQUE_AMOUNT_SLOTS: "50" });
    const amounts = new Set<string>();
    for (let i = 0; i < 50; i++) amounts.add((await t.createInvoice({ amount: "10" })).body.amount_due);
    expect(amounts.size).toBe(50);
    const full = await t.createInvoice({ amount: "10" });
    expect(full.status).toBe(503);
    expect(full.body.error.code).toBe("amount_slots_exhausted");
  });

  it("is idempotent on order_id and refuses a conflicting amount", async () => {
    const t = await setup();
    const a = await t.createInvoice({ amount: "5", order_id: "ORD-9" });
    const b = await t.createInvoice({ amount: "5", order_id: "ORD-9" });
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    const c = await t.createInvoice({ amount: "6", order_id: "ORD-9" });
    expect(c.status).toBe(409);
  });

  it("validates input", async () => {
    const t = await setup();
    expect((await t.createInvoice({ amount: "-1" })).status).toBe(400);
    expect((await t.createInvoice({ amount: "1.1234567" })).status).toBe(400);
    expect((await t.createInvoice({ amount: "1", success_url: "javascript:alert(1)" })).status).toBe(400);
    expect((await t.createInvoice({})).status).toBe(400);
  });
});

describe("payment detection", () => {
  it("moves pending → confirming → paid and sends signed webhooks", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "12.5", order_id: "W-1" });

    const tx = t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 30_000, confirmed: false });
    t.clock.now += 35_000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("confirming");

    t.chain.confirm(tx.txId);
    t.clock.now += 60_000;
    await t.watcher.tick();
    const paid = t.invoices.get(inv.id)!;
    expect(paid.status).toBe("paid");
    expect(paid.tx_id).toBe(tx.txId);

    await t.webhooks.flush();
    await settle();
    const types = t.delivered.map((d) => JSON.parse(d.body).type);
    expect(types).toEqual(["invoice.confirming", "invoice.paid"]);
    for (const d of t.delivered) {
      expect(verifySignature(d.body, d.headers["Qirsh-Signature"], WEBHOOK_SECRET, 300, Math.floor(Date.now() / 1000))).toBe(true);
    }
    const paidEvent = JSON.parse(t.delivered[1]!.body);
    expect(paidEvent.data.invoice).toMatchObject({ id: inv.id, order_id: "W-1", status: "paid", tx_id: tx.txId });
  });

  it("ignores wrong amounts, other tokens, and transfers sent before the invoice existed", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "8" });
    t.chain.send({ value: t.units("8"), at: t.clock.now + 1000 }); // base amount, not the unique one
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000, token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" });
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now - 3 * 60_000 }); // before the invoice existed
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("pending");

    const res = await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth });
    expect(res.json().data.length).toBe(2); // the fake-token transfer is never even seen
  });

  it("processes each transaction once even if the API returns it repeatedly", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "3" });
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    await t.watcher.tick();
    await t.webhooks.flush();
    await settle();
    expect(t.delivered.filter((d) => JSON.parse(d.body).type === "invoice.paid")).toHaveLength(1);
  });

  it("expires unpaid invoices, but still credits a transfer that was sent before the deadline", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "10" });
    const { body: inv } = await t.createInvoice({ amount: "20" });
    t.clock.now += 11 * 60_000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("expired");

    // Sent at minute 9, but only observed now.
    t.chain.send({ value: t.units(inv.amount_due), at: Date.parse(inv.created_at) + 9 * 60_000 });
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
  });

  it("does not credit a transfer sent after expiry", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "10" });
    const { body: inv } = await t.createInvoice({ amount: "20" });
    t.clock.now += 12 * 60_000;
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now - 30_000 });
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("expired");
  });
});

describe("network fee fields in unique-amount mode", () => {
  it("invoices and webhooks carry network_fee: null and amount_net, even when a fee collector is configured", async () => {
    const t = await setup({ FEE_COLLECTOR_ADDRESS: COLLECTOR, SWEEP_FEE_DEFAULT: "1.5" });
    const { body: inv } = await t.createInvoice({ amount: "25" });
    expect(inv.network_fee).toBeNull();
    expect(inv.amount_net).toBe(inv.amount_due);
    expect(Number(inv.amount_due)).toBeLessThan(25.01); // no fee was added

    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    await t.webhooks.flush();
    await settle();
    const paid = t.delivered.map((d) => JSON.parse(d.body)).find((e) => e.type === "invoice.paid");
    expect(paid.data.invoice).toMatchObject({ status: "paid", network_fee: null, amount_net: inv.amount_due, amount_paid: inv.amount_due, sweep: null, forwarder: null });
    const pub = (await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` })).json();
    expect(pub.network_fee).toBeNull();
  });
});

describe("webhook retries", () => {
  it("retries failed deliveries with backoff", async () => {
    const t = await setup();
    t.setWebhookStatus(500);
    const { body: inv } = await t.createInvoice({ amount: "1" });
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    await t.webhooks.flush();
    await settle();
    let [evt] = t.webhooks.list();
    expect(evt).toMatchObject({ status: "pending", attempts: 1, last_status_code: 500 });

    t.setWebhookStatus(200);
    await t.webhooks.flush(); // not due yet
    expect(t.webhooks.list()[0]!.attempts).toBe(1);
    t.clock.now += 11_000;
    await t.webhooks.flush();
    [evt] = t.webhooks.list();
    expect(evt).toMatchObject({ status: "delivered", attempts: 2 });
  });
});

describe("public checkout", () => {
  it("renders the hosted page, escapes user content and exposes no metadata", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "9.99", description: `<img src=x onerror=alert(1)>`, metadata: { secret: "s3" } });
    const page = await t.app.inject({ method: "GET", url: `/pay/${inv.id}` });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(page.body).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(page.body).not.toContain("<img src=x");

    const status = await t.app.inject({ method: "GET", url: `/pay/${inv.id}/status` });
    expect(status.json()).toMatchObject({ id: inv.id, status: "pending", amount_due: inv.amount_due });
    expect(status.body).not.toContain("s3");

    const qr = await t.app.inject({ method: "GET", url: `/pay/${inv.id}/qr.svg` });
    expect(qr.headers["content-type"]).toContain("image/svg+xml");
    expect((await t.app.inject({ method: "GET", url: "/pay/inv_nope" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/assets/..%2Fpackage.json" })).statusCode).toBe(404);
  });
  it("credits Qirsh in the footer of every checkout page, in every language, with no way to turn it off", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "5" });
    const credit = /<footer class="foot">[\s\S]*href="https:\/\/github\.com\/AQaddora\/qirsh"[\s\S]*Qirsh<\/a>/;
    for (const url of [`/pay/${inv.id}`, `/pay/${inv.id}?lang=ar`, "/pay/inv_nope", "/pay/inv_nope?lang=ar"]) {
      const page = await t.app.inject({ method: "GET", url });
      expect(page.body, url).toMatch(credit);
    }
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}` })).body).toContain("Powered by");
    expect((await t.app.inject({ method: "GET", url: `/pay/${inv.id}?lang=ar` })).body).toContain("مدعوم من");
  });
});

describe("simulation", () => {
  it("is off by default and works on testnet when enabled", async () => {
    const off = await setup();
    const a = (await off.createInvoice({ amount: "1" })).body;
    expect((await off.app.inject({ method: "POST", url: `/api/v1/invoices/${a.id}/simulate-payment`, headers: off.auth })).statusCode).toBe(403);

    const on = await setup({ ALLOW_SIMULATION: "true" });
    const b = (await on.createInvoice({ amount: "1" })).body;
    const res = await on.app.inject({ method: "POST", url: `/api/v1/invoices/${b.id}/simulate-payment`, headers: on.auth });
    expect(res.json().status).toBe("paid");
  });

  it("cannot be enabled on mainnet", async () => {
    await expect(setup({ NETWORK: "mainnet", ALLOW_SIMULATION: "true" })).rejects.toThrow(/mainnet/);
  });
});

describe("manual reconciliation", () => {
  it("assigns an unmatched transfer to an invoice and records what was actually received", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "30", order_id: "R-1" });
    const tx = t.chain.send({ value: t.units("30"), at: t.clock.now + 1000 }); // customer rounded the amount
    t.clock.now += 5000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("pending");

    const { data } = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(data).toHaveLength(1);
    const assign = (invoice_id: string) =>
      t.app.inject({ method: "POST", url: `/api/v1/transfers/${encodeURIComponent(data[0].id)}/assign`, headers: t.auth, payload: { invoice_id } });

    expect((await assign("inv_missing")).statusCode).toBe(404);
    const res = await assign("R-1"); // order_id works too
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "paid", tx_id: tx.txId, amount_paid: "30", settled_manually: true });
    expect((await assign("R-1")).statusCode).toBe(409); // already assigned

    await t.webhooks.flush();
    await settle();
    const paid = t.delivered.map((d) => JSON.parse(d.body)).find((e) => e.type === "invoice.paid");
    expect(paid.data.invoice).toMatchObject({ order_id: "R-1", amount_paid: "30", settled_manually: true });
  });

  it("refuses unconfirmed transfers", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "30" });
    t.chain.send({ value: t.units("31"), at: t.clock.now + 1000, confirmed: false });
    t.clock.now += 5000;
    await t.watcher.tick();
    const { data } = (await t.app.inject({ method: "GET", url: "/api/v1/transfers", headers: t.auth })).json();
    const res = await t.app.inject({ method: "POST", url: `/api/v1/transfers/${encodeURIComponent(data[0].id)}/assign`, headers: t.auth, payload: { invoice_id: inv.id } });
    expect(res.statusCode).toBe(409);
  });

  it("records amount_paid for automatically matched payments", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "7" });
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    const res = await t.app.inject({ method: "GET", url: `/api/v1/invoices/${inv.id}`, headers: t.auth });
    expect(res.json()).toMatchObject({ amount_paid: inv.amount_due, settled_manually: false });
  });
});

describe("health", () => {
  it("reports a failing chain watcher after a grace period, and recovers", async () => {
    const t = await setup();
    await t.createInvoice({ amount: "1" });
    const health = async () => {
      const r = await t.app.inject({ method: "GET", url: "/health" });
      return { code: r.statusCode, body: r.json() };
    };
    await t.watcher.tick();
    expect((await health()).code).toBe(200);

    t.chain.failWith = new Error("TronGrid HTTP 503");
    t.clock.now += 60_000;
    await t.watcher.tick();
    expect((await health()).code).toBe(200); // brief blips are tolerated
    t.clock.now += 3 * 60_000;
    await t.watcher.tick();
    const down = await health();
    expect(down.code).toBe(503);
    expect(down.body.watcher.last_error).toContain("503");

    t.chain.failWith = undefined;
    await t.watcher.tick();
    expect((await health()).code).toBe(200);
  });
});

describe("CSV export", () => {
  it("exports invoices and neutralises spreadsheet formulas", async () => {
    const t = await setup();
    await t.createInvoice({ amount: "5", order_id: "=HYPERLINK(\"http://evil\")", description: 'say "hi", ok' });
    expect((await t.app.inject({ method: "GET", url: "/api/v1/exports/invoices.csv" })).statusCode).toBe(401);
    const res = await t.app.inject({ method: "GET", url: "/api/v1/exports/invoices.csv", headers: t.auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    const [header, row] = res.body.trim().split("\r\n");
    expect(header).toMatch(/^id,order_id,status,amount/);
    expect(row).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(row).toContain(`"say ""hi"", ok"`);
  });
});

describe("checkout localisation", () => {
  it("serves Arabic right-to-left via ?lang, invoice locale or Accept-Language", async () => {
    const t = await setup();
    const { body: plain } = await t.createInvoice({ amount: "5" });
    const { body: arInv } = await t.createInvoice({ amount: "5", locale: "ar" });
    const get = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers }).then((r) => r.body);

    expect(await get(`/pay/${plain.id}`)).toContain('<html lang="en" dir="ltr">');
    const ar = await get(`/pay/${plain.id}?lang=ar`);
    expect(ar).toContain('<html lang="ar" dir="rtl">');
    expect(ar).toContain("أرسل المبلغ بالضبط");
    expect(await get(`/pay/${arInv.id}`)).toContain('dir="rtl"');
    expect(await get(`/pay/${plain.id}`, { "accept-language": "ar-JO,ar;q=0.9,en;q=0.8" })).toContain('dir="rtl"');
    expect(await get(`/pay/${arInv.id}?lang=en`)).toContain('dir="ltr"');
    expect(await get(`/pay/${plain.id}?lang=xx`)).toContain('dir="ltr"');
    expect((await t.createInvoice({ amount: "5", locale: "xx" })).status).toBe(400);
  });
});

describe("review regressions", () => {
  const paidEvents = (t: Awaited<ReturnType<typeof setup>>) =>
    t.delivered.map((d) => JSON.parse(d.body)).filter((e) => e.type === "invoice.paid");

  it("a late payment to a re-issued order's old invoice still reports the order id and closes the new invoice", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "10" });
    const { body: a } = await t.createInvoice({ amount: "15", order_id: "O1", metadata: { keep: true } });
    t.clock.now += 11 * 60_000;
    await t.watcher.tick(); // A expires
    const { body: b } = await t.createInvoice({ amount: "15", order_id: "O1" });
    expect(b.id).not.toBe(a.id);

    // The customer paid A at minute 9; it is only seen now.
    t.chain.send({ value: t.units(a.amount_due), at: Date.parse(a.created_at) + 9 * 60_000 });
    await t.watcher.tick();
    expect(t.invoices.get(a.id)!.status).toBe("paid");
    expect(t.invoices.get(b.id)!.status).toBe("expired");

    await t.webhooks.flush();
    await settle();
    const [paid] = paidEvents(t);
    expect(paid.data.invoice).toMatchObject({ id: a.id, order_id: "O1", metadata: { keep: true } });
  });

  it("lets an expired order be re-issued at a new price", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "10" });
    await t.createInvoice({ amount: "15", order_id: "O2" });
    expect((await t.createInvoice({ amount: "16", order_id: "O2" })).status).toBe(409); // still open
    t.clock.now += 11 * 60_000;
    await t.watcher.tick();
    expect((await t.createInvoice({ amount: "16", order_id: "O2" })).status).toBe(201);
  });

  it("surfaces a duplicate payment as unmatched instead of hiding it under the paid invoice", async () => {
    const t = await setup();
    const { body: inv } = await t.createInvoice({ amount: "9" });
    const first = t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 1000, confirmed: false, txId: "tx_first" });
    const second = t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 2000, confirmed: false, txId: "tx_second" });
    t.clock.now += 5000;
    await t.watcher.tick();
    t.chain.confirm(first.txId);
    t.chain.confirm(second.txId);
    await t.watcher.tick();

    expect(t.invoices.get(inv.id)!.tx_id).toBe("tx_first");
    const { data } = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    expect(data.map((x: { tx_id: string }) => x.tx_id)).toEqual(["tx_second"]);
  });

  it("catches up on a burst larger than one TronGrid fetch without dropping the real payment", async () => {
    const t = await setup();
    t.chain.pageLimit = 3;
    const { body: inv } = await t.createInvoice({ amount: "50" });
    for (let i = 0; i < 10; i++) t.chain.send({ value: "1", at: t.clock.now + 1000 + i * 1000 }); // dust spam
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 20_000 });
    t.clock.now += 30_000;

    for (let i = 0; i < 10 && t.invoices.get(inv.id)!.status !== "paid"; i++) await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
    const count = t.db.prepare("SELECT COUNT(*) AS c FROM transfers").get() as { c: number };
    expect(count.c).toBe(11);
  });

  it("credits an in-time payment after the gateway was down for hours", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "30" });
    await t.watcher.tick(); // establishes the cursor
    const { body: inv } = await t.createInvoice({ amount: "75" });
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 29 * 60_000 });
    t.clock.now += 5 * 60 * 60_000; // gateway offline for 5 hours
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");
  });

  it("requires force to assign an underpaid or out-of-window transfer", async () => {
    const t = await setup({ INVOICE_TTL_MINUTES: "10" });
    const { body: inv } = await t.createInvoice({ amount: "40" });
    t.chain.send({ value: t.units("35"), at: t.clock.now + 1000 });
    t.clock.now += 5000;
    await t.watcher.tick();
    const { data } = (await t.app.inject({ method: "GET", url: "/api/v1/transfers?unmatched=true", headers: t.auth })).json();
    const assign = (force?: boolean) =>
      t.app.inject({ method: "POST", url: `/api/v1/transfers/${encodeURIComponent(data[0].id)}/assign`, headers: t.auth, payload: { invoice_id: inv.id, force } });
    const refused = await assign();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("needs_confirmation");
    expect((await assign(true)).json()).toMatchObject({ status: "paid", amount_paid: "35", settled_manually: true });
  });

  it("counts identical transfer events inside one transaction separately", async () => {
    const t = await setup();
    t.chain.send({ value: "5000000", at: t.clock.now + 1000, txId: "tx_batch" });
    t.chain.send({ value: "5000000", at: t.clock.now + 1000, txId: "tx_batch" });
    t.clock.now += 5000;
    await t.watcher.tick();
    const rows = t.db.prepare("SELECT id FROM transfers WHERE tx_id = 'tx_batch' ORDER BY id").all() as { id: string }[];
    expect(rows).toHaveLength(2);
  });
});

async function twoChains(sharedContract = false) {
  const t = await setup({ NETWORK: "mainnet" });
  const bnb = new FakeChain();
  bnb.now = () => t.clock.now;
  bnb.feePayer = "bnb-payer";
  const tronToken = t.config.networks.mainnet.token.contract;
  const token = sharedContract ? tronToken : "bnb-usdt";
  t.config.invoiceChains = new Map([["bnb", { mainnet: {
    source: bnb,
    token: { contract: token, symbol: "USDT", decimals: 18 },
    ledgerDecimals: 6,
    feePayer: bnb.feePayer,
    explorerTxUrl: "https://bnb.example/tx/",
  } }]]);
  return { ...t, bnb, token, tronToken };
}

describe("invoice chain binding", () => {
  it("rejects unsupported chains and unrepresentable amounts before inserting", async () => {
    const t = await setup();
    for (const chain of ["bnb", "missing", "__proto__", "", null, 1]) {
      expect((await t.createInvoice({ amount: "1.25", chain })).status).toBe(400);
    }
    expect((await t.createInvoice({ amount: "9007199254.740991" })).status).toBe(400);
    expect(t.db.prepare("SELECT count(*) AS n FROM invoices").get()).toEqual({ n: 0 });
  });

  it("uses the selected asset, fee payer and source, and credits a replay once", async () => {
    const t = await twoChains();
    const tron = (await t.createInvoice({ amount: "1.25" })).body;
    const bnb = (await t.createInvoice({ amount: "1.25", chain: "bnb", order_id: "B" })).body;
    expect(tron).toMatchObject({ chain: "tron", token_contract: t.tronToken });
    expect(bnb).toMatchObject({ chain: "bnb", token_contract: t.token });
    expect(parseBaseUnits(tron.amount, 6)).toBe(1250000n);
    expect(parseBaseUnits(bnb.amount, 18)).toBe(1250000000000000000n);
    expect(invoiceChain(t.config, "bnb", "mainnet")?.feePayer).toBe("bnb-payer");
    expect(invoiceChain(t.config, "tron", "mainnet")?.feePayer).toBeUndefined();
    expect((await t.createInvoice({ amount: "1.25", order_id: "B" })).status).toBe(409);
    expect((await t.createInvoice({ amount: "1.250000000000000001", chain: "bnb" })).status).toBe(400);
    expect((await t.createInvoice({ amount: 1.2500000000001, chain: "bnb" })).status).toBe(400);
    t.bnb.send({ token: t.token, value: parseBaseUnits(bnb.amount_due, 18).toString(), at: t.clock.now, txId: "paid" });
    await t.watcher.tick();
    expect(t.invoices.get(bnb.id)?.status).toBe("paid");
    expect(t.invoices.get(tron.id)?.status).toBe("pending");
    await t.createInvoice({ chain: "bnb", amount: "2" });
    await t.watcher.tick();
    expect(t.bnb.queries.filter((q) => q.confirmed)).toHaveLength(2);
    expect(t.chain.queries.every((q) => q.tokenContract === t.tronToken)).toBe(true);
    const list = await t.app.inject({ method: "GET", url: "/api/v1/transfers", headers: t.auth });
    expect(list.json().data).toMatchObject([{ chain: "bnb", tx_url: "https://bnb.example/tx/paid", amount: bnb.amount_due }]);
    await t.webhooks.flush();
    await settle();
    expect(t.delivered.map((d) => JSON.parse(d.body))).toMatchObject([
      { type: "invoice.paid", chain: "bnb", data: { invoice: { id: bnb.id, chain: "bnb" } } },
    ]);
  });

  it("credits nothing on the wrong chain even with the same address, asset and amount", async () => {
    const t = await twoChains(true);
    const { body } = await t.createInvoice({ chain: "bnb", amount: "1.25" });
    const payment = { to: body.pay_address, token: t.token, at: t.clock.now };
    t.chain.send({ ...payment, value: parseBaseUnits(body.amount_due, 6).toString() });
    t.bnb.send({ ...payment, value: (parseBaseUnits(body.amount_due, 18) + 1n).toString() });
    await t.watcher.tick();
    const inv = t.invoices.get(body.id)!;
    expect(inv.status).toBe("pending");
    const transfer = t.db.prepare("SELECT * FROM transfers WHERE chain = 'tron'").get() as { id: string };
    expect(transfer).toMatchObject({ invoice_id: null });
    expect(t.watcher.assignTransfer(inv.project_id, transfer.id, inv.id, true).ok).toBe(false);
    expect(t.db.prepare("SELECT id FROM webhook_events").all()).toEqual([]);
  });

  it("does not confirm a pending transfer with an identical ID on another network", async () => {
    const t = await setup();
    const { body } = await t.createInvoice({ amount: "1.25" });
    const payment = { value: t.units(body.amount_due), at: t.clock.now, txId: "shared" };
    t.chain.send({ ...payment, confirmed: false });
    await t.watcher.tick();
    expect(t.invoices.get(body.id)?.status).toBe("confirming");
    t.db.prepare("UPDATE projects SET network = 'mainnet'").run();
    t.chain.send({ ...payment, token: t.config.networks.mainnet.token.contract });
    await t.watcher.tick();
    expect(t.invoices.get(body.id)?.status).toBe("confirming");
    expect(t.db.prepare("SELECT invoice_id FROM transfers WHERE network = 'mainnet'").get()).toEqual({ invoice_id: null });
  });

  it("includes TRON on retries of pre-upgrade delivered events", async () => {
    const t = await setup();
    const { body } = await t.createInvoice({ amount: "1.25" });
    t.chain.send({ value: t.units(body.amount_due), at: t.clock.now });
    await t.watcher.tick();
    await t.webhooks.flush();
    await settle();
    const event = JSON.parse(t.delivered[0]!.body);
    t.db.prepare("UPDATE webhook_events SET payload = json_remove(payload, '$.chain', '$.data.invoice.chain')").run();
    expect(t.webhooks.retry(t.invoices.get(body.id)!.project_id, event.id)).toBe(true);
    await t.webhooks.flush();
    await settle();
    expect(JSON.parse(t.delivered[1]!.body)).toEqual(event);
    expect(event).toMatchObject({ chain: "tron", data: { invoice: { chain: "tron" } } });
  });
});
