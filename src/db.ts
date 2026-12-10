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
  -- v8: the payer wallet. What a customer overpaid stays in the store's wallet and becomes a balance in the
  -- customer's name (their sending address) at that store: spendable at the next checkout, withdrawable later.
  -- The ledger is the truth; balance is the running total.
  CREATE TABLE wallet_accounts (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES projects(id),
    network        TEXT NOT NULL,
    token_contract TEXT NOT NULL,
    address        TEXT NOT NULL,
    balance        INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    -- A balance is in one token on one network: a project that moves networks starts from zero there.
    UNIQUE (project_id, network, token_contract, address)
  );
  CREATE INDEX idx_wallet_accounts_address ON wallet_accounts(address);

  CREATE TABLE wallet_entries (
    id            TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES wallet_accounts(id),
    kind          TEXT NOT NULL CHECK (kind IN ('overpayment','payment','withdrawal','withdrawal_fee','reversal')),
    amount        INTEGER NOT NULL,            -- signed, base units
    balance_after INTEGER NOT NULL,
    invoice_id    TEXT REFERENCES invoices(id),
    withdrawal_id TEXT,
    note          TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX idx_wallet_entries_account ON wallet_entries(account_id, created_at);
  -- An invoice is credited once and spent from once.
  CREATE UNIQUE INDEX idx_wallet_entries_invoice ON wallet_entries(invoice_id, kind) WHERE invoice_id IS NOT NULL;

  CREATE TABLE wallet_withdrawals (
    id           TEXT PRIMARY KEY,
    account_id   TEXT NOT NULL REFERENCES wallet_accounts(id),
    project_id   TEXT NOT NULL,
    network      TEXT NOT NULL,
    address      TEXT NOT NULL,               -- the payer
    to_address   TEXT NOT NULL,
    amount       INTEGER NOT NULL,            -- taken from the balance
    fee          INTEGER NOT NULL,            -- kept by the store for the TRX it burns
    net          INTEGER NOT NULL,            -- sent on-chain
    status       TEXT NOT NULL CHECK (status IN ('requested','broadcast','sent','failed','rejected','cancelled')),
    tx_id        TEXT,
    error        TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    broadcast_at INTEGER,
    sent_at      INTEGER
  );
  CREATE INDEX idx_wallet_withdrawals_project ON wallet_withdrawals(project_id, created_at);
  CREATE INDEX idx_wallet_withdrawals_account ON wallet_withdrawals(account_id, created_at);
  CREATE INDEX idx_wallet_withdrawals_open ON wallet_withdrawals(status) WHERE status IN ('requested','broadcast');

  -- Credit taken from the payer's wallet for this invoice. amount_due is what is still expected on-chain.
  ALTER TABLE invoices ADD COLUMN wallet_applied INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- app-devices (v9 after the payer wallet; every statement is IF NOT EXISTS, so a renumbering at a merge can replay it).
  -- A phone signed in to the Qirsh apps. The device holds a P-256 key in its Secure Enclave; only the public key is
  -- here. Refreshing needs a signature with that key, so a copied refresh token is useless without the phone.
  CREATE TABLE IF NOT EXISTS app_devices (
    id                 TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name               TEXT NOT NULL,
    platform           TEXT NOT NULL,
    app                TEXT NOT NULL CHECK (app IN ('business','wallet')),
    public_key         TEXT NOT NULL,           -- base64 DER (SPKI), public
    refresh_hash       TEXT,                    -- sha256 of the current refresh token
    refresh_expires_at INTEGER,
    reauth_until       INTEGER,
    created_at         INTEGER NOT NULL,
    last_used_at       INTEGER,
    revoked_at         INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_app_devices_user ON app_devices(user_id, revoked_at);

  CREATE TABLE IF NOT EXISTS app_access_tokens (
    token_hash TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES app_devices(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_app_access_device ON app_access_tokens(device_id);

  -- Single-use refresh nonces, valid 2 minutes.
  CREATE TABLE IF NOT EXISTS app_nonces (
    nonce      TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES app_devices(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_app_nonces_device ON app_nonces(device_id);

  -- APNs device tokens. Removed with the device.
  CREATE TABLE IF NOT EXISTS app_push_tokens (
    device_id   TEXT PRIMARY KEY REFERENCES app_devices(id) ON DELETE CASCADE,
    apns_token  TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
    topics      TEXT NOT NULL,                  -- JSON array of event types
    updated_at  INTEGER NOT NULL
  );

  -- One notification per invoice, event and amount seen, so a restart or a repeated event never pushes twice.
  CREATE TABLE IF NOT EXISTS app_push_sent (
    invoice_id TEXT NOT NULL,
    event      TEXT NOT NULL,
    ref        TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (invoice_id, event, ref)
  );
  `,
  `
  -- wallet-push (v10; IF NOT EXISTS). APNs tokens of Qirsh Wallet installs, per payer address proved with a
  -- TIP-191 session. No device sign-in, so the address is the only owner.
  CREATE TABLE IF NOT EXISTS app_wallet_push_tokens (
    apns_token  TEXT PRIMARY KEY,
    address     TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_app_wallet_push_address ON app_wallet_push_tokens(address);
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
