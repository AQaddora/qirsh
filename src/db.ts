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
  `
  -- v5: forwarder deposit mode (a deposit address per invoice, swept to the project wallet).
  ALTER TABLE projects ADD COLUMN deposit_mode TEXT NOT NULL DEFAULT 'amount' CHECK (deposit_mode IN ('amount','forwarder'));
  ALTER TABLE projects ADD COLUMN forwarder_factory TEXT;

  -- Factories whose on-chain code was verified against the committed artifact. Addresses are only ever derived from these.
  CREATE TABLE forwarder_factories (
    network         TEXT NOT NULL,
    address         TEXT NOT NULL,
    implementation  TEXT NOT NULL,
    clone_code_hash TEXT NOT NULL,
    deploy_tx_id    TEXT,
    verified_at     INTEGER NOT NULL,
    PRIMARY KEY (network, address)
  );

  ALTER TABLE invoices ADD COLUMN deposit_mode TEXT NOT NULL DEFAULT 'amount' CHECK (deposit_mode IN ('amount','forwarder'));
  ALTER TABLE invoices ADD COLUMN forwarder_factory TEXT;
  ALTER TABLE invoices ADD COLUMN forwarder_salt TEXT;
  ALTER TABLE invoices ADD COLUMN forwarder_destination TEXT;
  ALTER TABLE invoices ADD COLUMN amount_received INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN amount_detected INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN deposit_balance INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN deposit_changed_at INTEGER;
  ALTER TABLE invoices ADD COLUMN deposit_scanned_at INTEGER;
  ALTER TABLE invoices ADD COLUMN deposit_cursor INTEGER;
  ALTER TABLE invoices ADD COLUMN sweep_status TEXT CHECK (sweep_status IN ('queued','broadcast','swept','failed','skipped'));
  ALTER TABLE invoices ADD COLUMN sweep_tx_id TEXT;
  ALTER TABLE invoices ADD COLUMN sweep_attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN sweep_next_attempt_at INTEGER;
  ALTER TABLE invoices ADD COLUMN sweep_error TEXT;
  ALTER TABLE invoices ADD COLUMN amount_swept INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN swept_at INTEGER;

  -- A deposit address belongs to exactly one invoice.
  CREATE UNIQUE INDEX idx_invoices_deposit ON invoices(network, pay_address) WHERE deposit_mode = 'forwarder';
  CREATE INDEX idx_invoices_deposit_watch ON invoices(network, expires_at) WHERE deposit_mode = 'forwarder';
  CREATE INDEX idx_invoices_sweep ON invoices(sweep_status, sweep_next_attempt_at) WHERE sweep_status IN ('queued','broadcast');

  -- Every transaction the fee payer signed, for audit, fee accounting and crash recovery.
  CREATE TABLE sweep_txs (
    tx_id           TEXT PRIMARY KEY,
    invoice_id      TEXT NOT NULL REFERENCES invoices(id),
    project_id      TEXT NOT NULL,
    network         TEXT NOT NULL,
    asset           TEXT NOT NULL,                       -- token contract (T...) or 'TRX'
    reason          TEXT NOT NULL CHECK (reason IN ('paid','stray','manual','recover')),
    status          TEXT NOT NULL CHECK (status IN ('signed','broadcast','success','failed','dropped')),
    amount_expected TEXT,                                -- base units as text (other tokens can exceed 2^53)
    amount_moved    TEXT,
    fee_limit_sun   INTEGER NOT NULL,
    expiration      INTEGER NOT NULL,
    energy_used     INTEGER,
    fee_sun         INTEGER,
    error           TEXT,
    created_at      INTEGER NOT NULL,
    resolved_at     INTEGER
  );
  CREATE INDEX idx_sweep_txs_invoice ON sweep_txs(invoice_id, created_at);
  -- At most one open transaction per deposit address and asset.
  CREATE UNIQUE INDEX idx_sweep_txs_inflight ON sweep_txs(invoice_id, asset) WHERE status IN ('signed','broadcast');
  `,
  `
  -- v6: sweep fees (forwarder contracts v2). Each project pays for its own sweeps in the payment token: a fee and
  -- its collector are bound into every new deposit address.
  ALTER TABLE projects ADD COLUMN sweep_fee INTEGER;  -- base units; NULL = SWEEP_FEE_DEFAULT
  ALTER TABLE projects ADD COLUMN sweep_fee_payer TEXT NOT NULL DEFAULT 'merchant' CHECK (sweep_fee_payer IN ('merchant','customer'));

  -- Factories registered before this migration are v1 (no fee terms, another salt scheme). They stay in the table so
  -- old invoices keep their lens, but no address is derived from them and nothing is flushed through them any more.
  ALTER TABLE forwarder_factories ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

  ALTER TABLE invoices ADD COLUMN forwarder_version INTEGER;
  UPDATE invoices SET forwarder_version = 1 WHERE deposit_mode = 'forwarder';
  -- Snapshot of the fee terms bound into the deposit address. fee_amount is the total cap for the address.
  ALTER TABLE invoices ADD COLUMN fee_amount INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN fee_payer TEXT CHECK (fee_payer IN ('merchant','customer'));
  ALTER TABLE invoices ADD COLUMN fee_collector TEXT;
  -- Fee the address has paid to the collector so far (0 or fee_amount).
  ALTER TABLE invoices ADD COLUMN fee_paid INTEGER NOT NULL DEFAULT 0;

  -- Token fee a sweep transaction paid to the collector, base units as text. amount_moved stays the total that left the address.
  ALTER TABLE sweep_txs ADD COLUMN fee_taken TEXT;
  `,
  `
  -- audit-log-and-reauth (v7; every statement is IF NOT EXISTS).
  -- Who changed what on a project or user. Never holds secrets: old/new are addresses, modes, roles or null.
  CREATE TABLE IF NOT EXISTS audit_log (
    id            TEXT PRIMARY KEY,
    created_at    INTEGER NOT NULL,
    actor_id      TEXT,
    actor_email   TEXT,
    project_id    TEXT,
    action        TEXT NOT NULL,
    target        TEXT,
    old_value     TEXT,
    new_value     TEXT,
    ip            TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_project ON audit_log(project_id, created_at);

  -- "Recently re-authenticated" state of a dashboard session, for dangerous actions. Dies with its session.
  CREATE TABLE IF NOT EXISTS session_reauth (
    token_hash   TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
    reauth_until INTEGER NOT NULL
  );
  `,
  `
  -- v8: a deposit address per customer, deferred sweeping and payouts. Every default keeps today's behaviour.
  ALTER TABLE projects ADD COLUMN customer_addresses INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN sweep_policy TEXT NOT NULL DEFAULT 'immediate' CHECK (sweep_policy IN ('immediate','deferred'));
  -- Automatic payout in deferred mode: when the held total reaches this (base units) or this many addresses hold funds.
  ALTER TABLE projects ADD COLUMN auto_payout_amount INTEGER;
  ALTER TABLE projects ADD COLUMN auto_payout_addresses INTEGER;

  -- Payouts: one press of the Payout button (or one automatic payout) sweeps every held address of a project.
  CREATE TABLE payouts (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id),
    network      TEXT NOT NULL,
    trigger      TEXT NOT NULL CHECK (trigger IN ('manual','auto')),
    status       TEXT NOT NULL CHECK (status IN ('running','done')),
    actor_email  TEXT,
    addresses    INTEGER NOT NULL,
    amount_held  INTEGER NOT NULL,                       -- base units held when the payout started
    created_at   INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX idx_payouts_project ON payouts(project_id, created_at);

  -- A deposit address per (project, customer, wallet, factory). The wallet and factory are part of the address, so a
  -- project that changes its wallet gets new addresses; the old ones keep sweeping to the old wallet only.
  CREATE TABLE deposit_addresses (
    id                    TEXT PRIMARY KEY,
    project_id            TEXT NOT NULL REFERENCES projects(id),
    network               TEXT NOT NULL,
    customer_ref          TEXT NOT NULL,
    pay_address           TEXT NOT NULL,
    token_contract        TEXT NOT NULL,
    forwarder_factory     TEXT NOT NULL,
    forwarder_salt        TEXT NOT NULL,
    forwarder_destination TEXT NOT NULL,
    forwarder_version     INTEGER NOT NULL,
    created_at            INTEGER NOT NULL,
    last_invoice_at       INTEGER,
    amount_received       INTEGER NOT NULL DEFAULT 0,
    amount_detected       INTEGER NOT NULL DEFAULT 0,
    amount_swept          INTEGER NOT NULL DEFAULT 0,
    deposit_balance       INTEGER NOT NULL DEFAULT 0,
    deposit_changed_at    INTEGER,
    deposit_scanned_at    INTEGER,
    deposit_cursor        INTEGER,
    deployed              INTEGER NOT NULL DEFAULT 0,
    sweep_status          TEXT CHECK (sweep_status IN ('queued','broadcast','swept','failed','skipped')),
    sweep_tx_id           TEXT,
    sweep_attempts        INTEGER NOT NULL DEFAULT 0,
    sweep_next_attempt_at INTEGER,
    sweep_error           TEXT,
    swept_at              INTEGER,
    payout_id             TEXT
  );
  CREATE UNIQUE INDEX idx_deposit_addresses_address ON deposit_addresses(network, pay_address);
  CREATE UNIQUE INDEX idx_deposit_addresses_terms ON deposit_addresses(project_id, network, customer_ref, forwarder_destination, forwarder_factory);
  CREATE INDEX idx_deposit_addresses_sweep ON deposit_addresses(sweep_status, sweep_next_attempt_at) WHERE sweep_status IN ('queued','broadcast');

  ALTER TABLE invoices ADD COLUMN customer_ref TEXT;
  ALTER TABLE invoices ADD COLUMN deposit_address_id TEXT REFERENCES deposit_addresses(id);
  ALTER TABLE invoices ADD COLUMN payout_id TEXT;
  -- A per-invoice deposit address still belongs to exactly one invoice. A customer address is shared over time,
  -- by at most one open invoice at once.
  DROP INDEX idx_invoices_deposit;
  CREATE UNIQUE INDEX idx_invoices_deposit ON invoices(network, pay_address) WHERE deposit_mode = 'forwarder' AND deposit_address_id IS NULL;
  CREATE UNIQUE INDEX idx_invoices_customer_open ON invoices(deposit_address_id) WHERE deposit_address_id IS NOT NULL AND status IN ('pending','confirming');
  CREATE INDEX idx_invoices_customer ON invoices(deposit_address_id, created_at) WHERE deposit_address_id IS NOT NULL;

  -- Transfers to a customer address. invoice_id is NULL for an unmatched receipt.
  ALTER TABLE transfers ADD COLUMN deposit_address_id TEXT;
  CREATE INDEX idx_transfers_deposit_address ON transfers(deposit_address_id, block_timestamp) WHERE deposit_address_id IS NOT NULL;

  -- sweep_txs: a sweep belongs to an invoice (per-invoice address) or to a customer address, and may be part of a payout.
  CREATE TABLE sweep_txs_v8 (
    tx_id              TEXT PRIMARY KEY,
    invoice_id         TEXT REFERENCES invoices(id),
    deposit_address_id TEXT REFERENCES deposit_addresses(id),
    payout_id          TEXT,
    project_id         TEXT NOT NULL,
    network            TEXT NOT NULL,
    asset              TEXT NOT NULL,
    reason             TEXT NOT NULL CHECK (reason IN ('paid','stray','manual','recover','payout')),
    status             TEXT NOT NULL CHECK (status IN ('signed','broadcast','success','failed','dropped')),
    amount_expected    TEXT,
    amount_moved       TEXT,
    fee_limit_sun      INTEGER NOT NULL,
    expiration         INTEGER NOT NULL,
    energy_used        INTEGER,
    fee_sun            INTEGER,
    error              TEXT,
    created_at         INTEGER NOT NULL,
    resolved_at        INTEGER,
    fee_taken          TEXT,
    deployed           INTEGER,                         -- 1 when the receipt shows the forwarder was deployed in this tx
    CHECK ((invoice_id IS NULL) <> (deposit_address_id IS NULL))
  );
  INSERT INTO sweep_txs_v8 (tx_id, invoice_id, project_id, network, asset, reason, status, amount_expected, amount_moved, fee_limit_sun,
    expiration, energy_used, fee_sun, error, created_at, resolved_at, fee_taken)
  SELECT tx_id, invoice_id, project_id, network, asset, reason, status, amount_expected, amount_moved, fee_limit_sun,
    expiration, energy_used, fee_sun, error, created_at, resolved_at, fee_taken FROM sweep_txs;
  DROP TABLE sweep_txs;
  ALTER TABLE sweep_txs_v8 RENAME TO sweep_txs;
  CREATE INDEX idx_sweep_txs_invoice ON sweep_txs(invoice_id, created_at);
  CREATE INDEX idx_sweep_txs_address ON sweep_txs(deposit_address_id, created_at) WHERE deposit_address_id IS NOT NULL;
  CREATE INDEX idx_sweep_txs_payout ON sweep_txs(payout_id) WHERE payout_id IS NOT NULL;
  -- At most one open transaction per deposit address and asset.
  CREATE UNIQUE INDEX idx_sweep_txs_inflight ON sweep_txs(invoice_id, asset) WHERE status IN ('signed','broadcast') AND invoice_id IS NOT NULL;
  CREATE UNIQUE INDEX idx_sweep_txs_address_inflight ON sweep_txs(deposit_address_id, asset) WHERE status IN ('signed','broadcast') AND deposit_address_id IS NOT NULL;
  `,
];

/** Schema version this build migrates to. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDatabase(path: string, opts: { targetVersion?: number } = {}): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db, opts.targetVersion ?? MIGRATIONS.length);
  return db;
}

/** Applies migrations up to `target` (tests use a lower target to build an old database). */
export function migrate(db: DB, target = MIGRATIONS.length) {
  const current = db.pragma("user_version", { simple: true }) as number;
  if (current >= target) return;
  // Table rebuilds need foreign keys off (the pragma is a no-op inside a transaction).
  db.pragma("foreign_keys = OFF");
  try {
    for (let v = current; v < Math.min(target, MIGRATIONS.length); v++) {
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
