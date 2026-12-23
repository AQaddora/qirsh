import { expect, it } from "vitest";
import { migrate, openDatabase } from "../src/db.js";

it("assigns TRON to v7 invoices and transfers and updates retryable invoice events", () => {
  const db = openDatabase(":memory:", { targetVersion: 7 });
  try {
    db.exec(`
      INSERT INTO invoices (id, network, status, amount_base, amount_due, token_contract, pay_address, created_at, expires_at, updated_at)
      VALUES ('inv', 'nile', 'paid', 1234567, 1234570, 'token', 'wallet', 1, 100, 2);
      INSERT INTO transfers (id, tx_id, from_address, to_address, token_contract, amount, block_timestamp, invoice_id, created_at, network)
      VALUES ('transfer', 'tx', 'sender', 'wallet', 'token', 1234570, 2, 'inv', 2, 'nile'),
             ('other', 'tx2', 'sender', 'other', 'token', 5, 3, NULL, 3, NULL);
    `);
    const enqueue = db.prepare(`
      INSERT INTO webhook_events (id, invoice_id, type, payload, status, attempts, next_attempt_at, created_at)
      VALUES (?, 'inv', ?, ?, ?, 2, 42, 2)
    `);
    const invoice = { id: "inv", network: "nile", amount_due: "1.234570" };
    const event = { type: "invoice.paid", data: { invoice } };
    for (const status of ["pending", "failed", "delivered"]) {
      enqueue.run(status, event.type, JSON.stringify({ id: status, ...event }), status);
    }
    enqueue.run("invalid", event.type, "{", "pending");

    migrate(db);
    migrate(db);

    expect(db.prepare("SELECT chain, network, amount_base, amount_due FROM invoices").get()).toEqual({
      chain: "tron", network: "nile", amount_base: 1234567, amount_due: 1234570,
    });
    expect(db.prepare("SELECT chain, network, amount, invoice_id FROM transfers ORDER BY created_at").all()).toEqual([
      { chain: "tron", network: "nile", amount: 1234570, invoice_id: "inv" },
      { chain: "tron", network: null, amount: 5, invoice_id: null },
    ]);
    const read = db.prepare("SELECT payload, status, attempts, next_attempt_at FROM webhook_events WHERE id = ?");
    for (const status of ["pending", "failed"]) {
      const row = read.get(status) as { payload: string };
      expect(row).toMatchObject({ status, attempts: 2, next_attempt_at: 42 });
      expect(JSON.parse(row.payload)).toEqual({
        id: status, type: event.type, chain: "tron", data: { invoice: { ...invoice, chain: "tron" } },
      });
    }
    expect(read.get("delivered")).toMatchObject({ payload: JSON.stringify({ id: "delivered", ...event }) });
    expect(read.get("invalid")).toMatchObject({ payload: "{" });
  } finally {
    db.close();
  }
});
