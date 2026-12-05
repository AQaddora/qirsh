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
  `
  -- v4: multiple projects (each with its own wallet, network, API keys and webhook) and dashboard users.
  CREATE TABLE projects (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    network             TEXT NOT NULL,
    merchant_address    TEXT NOT NULL,
    webhook_url         TEXT,
    webhook_secret      TEXT NOT NULL,
    brand_color         TEXT,
    invoice_ttl_minutes INTEGER,
    allow_simulation    INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'active',  -- active | disabled
    env_managed         INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
  );
  -- One active project per wallet and network, so payments (and their visibility) never cross projects.
  CREATE UNIQUE INDEX idx_projects_wallet ON projects(network, merchant_address) WHERE status = 'active';

  CREATE TABLE api_keys (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    label        TEXT,
    prefix       TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at   INTEGER
  );
  CREATE INDEX idx_api_keys_project ON api_keys(project_id);

  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL,              -- admin | member
    disabled      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER
  );

  CREATE TABLE project_members (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, project_id)
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  -- Rebuild invoices: order ids become unique per project instead of globally.
  CREATE TABLE invoices_v4 (
    id               TEXT PRIMARY KEY,
    project_id       TEXT REFERENCES projects(id),
    network          TEXT,
    order_id         TEXT,
    order_ref        TEXT,
    status           TEXT NOT NULL,
    amount_base      INTEGER NOT NULL,
    amount_due       INTEGER NOT NULL,
    amount_paid      INTEGER,
    token_contract   TEXT NOT NULL,
    pay_address      TEXT NOT NULL,
    description      TEXT,
    metadata         TEXT,
    success_url      TEXT,
    cancel_url       TEXT,
    locale           TEXT,
    tx_id            TEXT,
    from_address     TEXT,
    settled_manually INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL,
    confirming_at    INTEGER,
    paid_at          INTEGER,
    updated_at       INTEGER NOT NULL,
    UNIQUE (project_id, order_id)
  );
  INSERT INTO invoices_v4 (id, order_id, order_ref, status, amount_base, amount_due, amount_paid, token_contract, pay_address,
    description, metadata, success_url, cancel_url, locale, tx_id, from_address, settled_manually, created_at, expires_at,
    confirming_at, paid_at, updated_at)
  SELECT id, order_id, order_ref, status, amount_base, amount_due, amount_paid, token_contract, pay_address,
    description, metadata, success_url, cancel_url, locale, tx_id, from_address, settled_manually, created_at, expires_at,
    confirming_at, paid_at, updated_at FROM invoices;
  DROP TABLE invoices;
  ALTER TABLE invoices_v4 RENAME TO invoices;
  CREATE INDEX idx_invoices_project ON invoices(project_id, created_at);
  CREATE INDEX idx_invoices_status ON invoices(status);
  CREATE INDEX idx_invoices_match ON invoices(pay_address, amount_due);
  CREATE INDEX idx_invoices_order_ref ON invoices(project_id, order_ref);

  ALTER TABLE transfers ADD COLUMN network TEXT;
  CREATE INDEX idx_transfers_wallet ON transfers(network, to_address, block_timestamp);
  ALTER TABLE webhook_events ADD COLUMN project_id TEXT;
  CREATE INDEX idx_webhooks_project ON webhook_events(project_id, created_at);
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
  if (current >= MIGRATIONS.length) return;
  // Table rebuilds need foreign keys off (the pragma is a no-op inside a transaction).
  db.pragma("foreign_keys = OFF");
  try {
    for (let v = current; v < MIGRATIONS.length; v++) {
      db.transaction(() => {
        db.exec(MIGRATIONS[v]!);
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length) throw new Error(`Migration ${v + 1} left ${broken.length} broken foreign keys`);
        db.pragma(`user_version = ${v + 1}`);
      })();
    }
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
