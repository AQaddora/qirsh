import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE invoices (
    id              TEXT PRIMARY KEY,
    order_id        TEXT UNIQUE,
    status          TEXT NOT NULL,
    amount_base     INTEGER NOT NULL,
    amount_due      INTEGER NOT NULL,
    token_contract  TEXT NOT NULL,
    pay_address     TEXT NOT NULL,
    description     TEXT,
    metadata        TEXT,
    success_url     TEXT,
    cancel_url      TEXT,
    tx_id           TEXT,
    from_address    TEXT,
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL,
    confirming_at   INTEGER,
    paid_at         INTEGER,
    updated_at      INTEGER NOT NULL
  );
  CREATE INDEX idx_invoices_status ON invoices(status);
  CREATE INDEX idx_invoices_match ON invoices(pay_address, amount_due);
  CREATE INDEX idx_invoices_created ON invoices(created_at);

  CREATE TABLE transfers (
    id              TEXT PRIMARY KEY,      -- "<tx_id>:<to>:<amount>"
    tx_id           TEXT NOT NULL,
    from_address    TEXT NOT NULL,
    to_address      TEXT NOT NULL,
    token_contract  TEXT NOT NULL,
    amount          INTEGER NOT NULL,
    block_timestamp INTEGER NOT NULL,
    confirmed       INTEGER NOT NULL DEFAULT 0,
    invoice_id      TEXT REFERENCES invoices(id),
    created_at      INTEGER NOT NULL
  );
  CREATE INDEX idx_transfers_invoice ON transfers(invoice_id);

  CREATE TABLE webhook_events (
    id               TEXT PRIMARY KEY,
    invoice_id       TEXT NOT NULL REFERENCES invoices(id),
    type             TEXT NOT NULL,
    payload          TEXT NOT NULL,
    status           TEXT NOT NULL,       -- pending | delivered | failed
    attempts         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at  INTEGER NOT NULL,
    last_status_code INTEGER,
    last_error       TEXT,
    created_at       INTEGER NOT NULL,
    delivered_at     INTEGER
  );
  CREATE INDEX idx_webhooks_due ON webhook_events(status, next_attempt_at);
  `,
  `
  ALTER TABLE invoices ADD COLUMN amount_paid INTEGER;
  ALTER TABLE invoices ADD COLUMN locale TEXT;
  ALTER TABLE invoices ADD COLUMN settled_manually INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- order_ref keeps the merchant's order id even after order_id (unique) is freed for a re-issued invoice.
  ALTER TABLE invoices ADD COLUMN order_ref TEXT;
  UPDATE invoices SET order_ref = COALESCE(order_id, json_extract(metadata, '$._order_id'));
  CREATE INDEX idx_invoices_order_ref ON invoices(order_ref);
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
];

export function openDatabase(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
