import { createHash, randomBytes } from "node:crypto";
import { sweepFeeDefault, type Config, type Network, type NetworkInfo } from "./config.js";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import { InvoiceError } from "./invoices.js";
import { isValidTronAddress } from "./tron/address.js";

export interface ProjectRow {
  id: string;
  name: string;
  network: Network;
  merchant_address: string;
  webhook_url: string | null;
  webhook_secret: string;
  brand_color: string | null;
  invoice_ttl_minutes: number | null;
  allow_simulation: number;
  status: "active" | "disabled";
  env_managed: number;
  created_at: number;
  updated_at: number;
  /** Mode for new invoices. Each invoice keeps its own copy. */
  deposit_mode: "amount" | "forwarder";
  /** Factory used for new forwarder invoices. Set when the mode is enabled. */
  forwarder_factory: string | null;
  /** Sweep fee per forwarder invoice, base units. NULL follows SWEEP_FEE_DEFAULT. */
  sweep_fee: number | null;
  /** Who pays the sweep fee: deducted from what the wallet receives, or added to what the customer pays. */
  sweep_fee_payer: SweepFeePayer;
  /** 1: in forwarder mode, an invoice created with a customer_ref gets that customer's reusable deposit address. */
  customer_addresses: number;
  /** When paid deposits are swept: right away (default) or at the next payout. */
  sweep_policy: SweepPolicy;
  /** Deferred mode: start a payout when the held total reaches this many base units. NULL = off. */
  auto_payout_amount: number | null;
  /** Deferred mode: start a payout when this many addresses hold funds. NULL = off. */
  auto_payout_addresses: number | null;
}

export type SweepFeePayer = "merchant" | "customer";
export type SweepPolicy = "immediate" | "deferred";

export interface ApiKeyRow {
  id: string;
  project_id: string;
  label: string | null;
  prefix: string;
  key_hash: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface ProjectInput {
  name?: string;
  network?: Network;
  merchantAddress?: string;
  webhookUrl?: string | null;
  brandColor?: string | null;
  invoiceTtlMinutes?: number | null;
  allowSimulation?: boolean;
  status?: "active" | "disabled";
  depositMode?: "amount" | "forwarder";
  forwarderFactory?: string | null;
  /** Base units; null resets to SWEEP_FEE_DEFAULT. */
  sweepFee?: number | null;
  sweepFeePayer?: SweepFeePayer;
  customerAddresses?: boolean;
  sweepPolicy?: SweepPolicy;
  /** Base units; null turns it off. */
  autoPayoutAmount?: number | null;
  autoPayoutAddresses?: number | null;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function randomToken(len: number) {
  let out = "";
  while (out.length < len) {
    for (const b of randomBytes(len)) if (b < 248 && out.length < len) out += BASE62[b % 62];
  }
  return out;
}
export const newWebhookSecret = () => `whsec_${randomToken(40)}`;

/** Projects are the tenants: one store or app, one wallet, its own API keys and webhook endpoint. */
export class ProjectService {
  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {}

  network(project: Pick<ProjectRow, "network">): NetworkInfo {
    return this.config.networks[project.network];
  }

  get(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  }

  /**
   * The fee collector must never be a project wallet: fees and a store's revenue would mix in one address, and a
   * deposit address bound to it could not tell the two apart. Checked for every project at startup (the collector
   * comes from the environment) and whenever a project's wallet or network changes.
   */
  assertCollectorsDistinct(): void {
    for (const p of this.list()) {
      const collector = this.config.networks[p.network]?.feeCollector;
      if (collector && p.merchant_address === collector) {
        throw new Error(
          `Invalid configuration: FEE_COLLECTOR_ADDRESS for ${p.network} is the wallet of project "${p.name}" (${p.id}). ` +
            "The fee collector must be a separate wallet.",
        );
      }
    }
  }

  list(ids?: string[]): ProjectRow[] {
    if (ids && ids.length === 0) return [];
    if (ids) {
      return this.db
        .prepare(`SELECT * FROM projects WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at`)
        .all(...ids) as ProjectRow[];
    }
    return this.db.prepare("SELECT * FROM projects ORDER BY created_at").all() as ProjectRow[];
  }

  create(input: ProjectInput & { name: string; merchantAddress: string }, opts: { envManaged?: boolean } = {}): ProjectRow {
    const now = this.now();
    const row: ProjectRow = {
      id: newId("prj", 16),
      name: input.name.trim(),
      network: input.network ?? this.config.network,
      merchant_address: input.merchantAddress.trim(),
      webhook_url: input.webhookUrl ?? null,
      webhook_secret: newWebhookSecret(),
      brand_color: input.brandColor ?? null,
      invoice_ttl_minutes: input.invoiceTtlMinutes ?? null,
      allow_simulation: input.allowSimulation ? 1 : 0,
      status: input.status ?? "active",
      env_managed: opts.envManaged ? 1 : 0,
      created_at: now,
      updated_at: now,
      deposit_mode: input.depositMode ?? "amount",
      forwarder_factory: input.forwarderFactory ?? null,
      sweep_fee: input.sweepFee ?? null,
      sweep_fee_payer: input.sweepFeePayer ?? "merchant",
      customer_addresses: input.customerAddresses ? 1 : 0,
      sweep_policy: input.sweepPolicy ?? "immediate",
      auto_payout_amount: input.autoPayoutAmount ?? null,
      auto_payout_addresses: input.autoPayoutAddresses ?? null,
    };
    this.validate(row);
    this.guardUnique(() =>
      this.db
        .prepare(
          `INSERT INTO projects (id, name, network, merchant_address, webhook_url, webhook_secret, brand_color, invoice_ttl_minutes,
             allow_simulation, status, env_managed, created_at, updated_at, deposit_mode, forwarder_factory, sweep_fee, sweep_fee_payer,
             customer_addresses, sweep_policy, auto_payout_amount, auto_payout_addresses)
           VALUES (@id, @name, @network, @merchant_address, @webhook_url, @webhook_secret, @brand_color, @invoice_ttl_minutes,
             @allow_simulation, @status, @env_managed, @created_at, @updated_at, @deposit_mode, @forwarder_factory, @sweep_fee, @sweep_fee_payer,
             @customer_addresses, @sweep_policy, @auto_payout_amount, @auto_payout_addresses)`,
        )
        .run(row),
    );
    return row;
  }

  update(id: string, input: ProjectInput): ProjectRow {
    const current = this.get(id);
    if (!current) throw new InvoiceError("Project not found.", 404, "not_found");
    const next: ProjectRow = {
      ...current,
      name: input.name?.trim() ?? current.name,
      network: input.network ?? current.network,
      merchant_address: input.merchantAddress?.trim() ?? current.merchant_address,
      webhook_url: input.webhookUrl === undefined ? current.webhook_url : input.webhookUrl,
      brand_color: input.brandColor === undefined ? current.brand_color : input.brandColor,
      invoice_ttl_minutes: input.invoiceTtlMinutes === undefined ? current.invoice_ttl_minutes : input.invoiceTtlMinutes,
      allow_simulation: input.allowSimulation === undefined ? current.allow_simulation : input.allowSimulation ? 1 : 0,
      status: input.status ?? current.status,
      updated_at: this.now(),
      deposit_mode: input.depositMode ?? current.deposit_mode,
      forwarder_factory: input.forwarderFactory === undefined ? current.forwarder_factory : input.forwarderFactory,
      sweep_fee: input.sweepFee === undefined ? current.sweep_fee : input.sweepFee,
      sweep_fee_payer: input.sweepFeePayer ?? current.sweep_fee_payer,
      customer_addresses: input.customerAddresses === undefined ? current.customer_addresses : input.customerAddresses ? 1 : 0,
      sweep_policy: input.sweepPolicy ?? current.sweep_policy,
      auto_payout_amount: input.autoPayoutAmount === undefined ? current.auto_payout_amount : input.autoPayoutAmount,
      auto_payout_addresses: input.autoPayoutAddresses === undefined ? current.auto_payout_addresses : input.autoPayoutAddresses,
    };
    if (next.deposit_mode === "forwarder" && next.network !== current.network && input.forwarderFactory === undefined) {
      // A factory belongs to one network: moving a forwarder project needs that network's factory.
      const factory = this.config.networks[next.network]?.forwarderFactory;
      if (!factory) {
        throw new InvoiceError(
          `This project uses forwarder mode and ${next.network} has no forwarder factory configured. Switch the project to unique amounts first.`,
          409,
          "forwarder_requirements",
        );
      }
      next.forwarder_factory = factory;
    }
    this.validate(next);
    this.guardUnique(() =>
      this.db
        .prepare(
          `UPDATE projects SET name=@name, network=@network, merchant_address=@merchant_address, webhook_url=@webhook_url,
             brand_color=@brand_color, invoice_ttl_minutes=@invoice_ttl_minutes, allow_simulation=@allow_simulation,
             status=@status, updated_at=@updated_at, deposit_mode=@deposit_mode, forwarder_factory=@forwarder_factory,
             sweep_fee=@sweep_fee, sweep_fee_payer=@sweep_fee_payer, customer_addresses=@customer_addresses, sweep_policy=@sweep_policy,
             auto_payout_amount=@auto_payout_amount, auto_payout_addresses=@auto_payout_addresses WHERE id=@id`,
        )
        .run(next),
    );
    return next;
  }

  rotateWebhookSecret(id: string): string {
    const secret = newWebhookSecret();
    this.db.prepare("UPDATE projects SET webhook_secret=?, updated_at=? WHERE id=?").run(secret, this.now(), id);
    return secret;
  }

  private validate(p: ProjectRow) {
    if (!p.name || p.name.length > 80) throw new InvoiceError("Project name must be 1-80 characters.");
    if (!this.config.networks[p.network]) throw new InvoiceError("Unknown network.");
    if (!isValidTronAddress(p.merchant_address)) throw new InvoiceError("merchant_address must be a valid TRON address (T...).");
    if (p.allow_simulation && p.network === "mainnet") throw new InvoiceError("Simulation cannot be enabled on mainnet.");
    if (p.brand_color && !/^#[0-9a-fA-F]{6}$/.test(p.brand_color)) throw new InvoiceError("brand_color must look like #007a3d.");
    if (p.invoice_ttl_minutes != null && (p.invoice_ttl_minutes < 5 || p.invoice_ttl_minutes > 1440)) {
      throw new InvoiceError("invoice_ttl_minutes must be between 5 and 1440.");
    }
    if (p.webhook_url && !/^https?:\/\//i.test(p.webhook_url)) throw new InvoiceError("webhook_url must be an http(s) URL.");
    if (p.deposit_mode !== "amount" && p.deposit_mode !== "forwarder") throw new InvoiceError("deposit_mode must be amount or forwarder.");
    if (p.sweep_fee != null && !(Number.isSafeInteger(p.sweep_fee) && p.sweep_fee >= 0)) throw new InvoiceError("sweep_fee must be zero or a positive amount.");
    if (p.sweep_fee_payer !== "merchant" && p.sweep_fee_payer !== "customer") throw new InvoiceError("sweep_fee_payer must be merchant or customer.");
    if (p.sweep_policy !== "immediate" && p.sweep_policy !== "deferred") throw new InvoiceError("sweep_policy must be immediate or deferred.");
    if (p.auto_payout_amount != null && !(Number.isSafeInteger(p.auto_payout_amount) && p.auto_payout_amount > 0)) {
      throw new InvoiceError("auto_payout_amount must be a positive amount, or null.");
    }
    if (p.auto_payout_addresses != null && !(Number.isSafeInteger(p.auto_payout_addresses) && p.auto_payout_addresses >= 1 && p.auto_payout_addresses <= 10_000)) {
      throw new InvoiceError("auto_payout_addresses must be between 1 and 10000, or null.");
    }
    if (p.merchant_address === this.config.networks[p.network].feeCollector) {
      throw new InvoiceError("The project wallet must not be the operator's fee collector address.", 409, "wallet_is_fee_collector");
    }
    if (p.deposit_mode === "forwarder" && !(p.forwarder_factory && isValidTronAddress(p.forwarder_factory))) {
      throw new InvoiceError("Forwarder mode needs a forwarder factory for the project's network.", 409, "forwarder_requirements");
    }
  }

  private guardUnique(fn: () => unknown) {
    try {
      fn();
    } catch (err) {
      if (String(err).includes("UNIQUE") && String(err).includes("projects")) {
        throw new InvoiceError("Another active project already uses this wallet on this network.", 409, "wallet_in_use");
      }
      throw err;
    }
  }

  // ---------- API keys ----------

  /** Creates a key and returns the plaintext once. Only its SHA-256 is stored. */
  createApiKey(projectId: string, label?: string): { key: string; row: ApiKeyRow } {
    const project = this.get(projectId);
    if (!project) throw new InvoiceError("Project not found.", 404, "not_found");
    const key = `tg_${project.network === "mainnet" ? "live" : "test"}_${randomToken(40)}`;
    return { key, row: this.insertKey(projectId, key, label ?? null) };
  }

  /** Registers an externally chosen key (the legacy API_SECRET_KEY). Idempotent. */
  importApiKey(projectId: string, key: string, label: string) {
    const existing = this.db.prepare("SELECT * FROM api_keys WHERE key_hash = ?").get(sha256(key)) as ApiKeyRow | undefined;
    if (existing) {
      if (existing.project_id !== projectId || existing.revoked_at) {
        this.db.prepare("UPDATE api_keys SET project_id=?, revoked_at=NULL WHERE id=?").run(projectId, existing.id);
      }
      return;
    }
    this.insertKey(projectId, key, label);
  }

  private insertKey(projectId: string, key: string, label: string | null): ApiKeyRow {
    const row: ApiKeyRow = {
      id: newId("key", 16),
      project_id: projectId,
      label,
      prefix: `${key.slice(0, 11)}…${key.slice(-4)}`,
      key_hash: sha256(key),
      created_at: this.now(),
      last_used_at: null,
      revoked_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO api_keys (id, project_id, label, prefix, key_hash, created_at, last_used_at, revoked_at)
         VALUES (@id, @project_id, @label, @prefix, @key_hash, @created_at, @last_used_at, @revoked_at)`,
      )
      .run(row);
    return row;
  }

  listApiKeys(projectId: string): Omit<ApiKeyRow, "key_hash">[] {
    return this.db
      .prepare(
        `SELECT id, project_id, label, prefix, created_at, last_used_at, revoked_at FROM api_keys
         WHERE project_id = ? ORDER BY revoked_at IS NOT NULL, created_at DESC`,
      )
      .all(projectId) as Omit<ApiKeyRow, "key_hash">[];
  }

  revokeApiKey(projectId: string, keyId: string): boolean {
    return (
      this.db
        .prepare("UPDATE api_keys SET revoked_at=? WHERE id=? AND project_id=? AND revoked_at IS NULL")
        .run(this.now(), keyId, projectId).changes > 0
    );
  }

  /**
   * Resolves a bearer key to its active project. Lookup is by SHA-256 of the key, so the comparison
   * happens on a fixed-length digest inside the index and leaks nothing useful about other keys.
   */
  authenticate(key: string): ProjectRow | undefined {
    if (!key || key.length > 200) return undefined;
    const row = this.db
      .prepare(
        `SELECT p.*, k.id AS key_id, k.last_used_at AS key_last_used FROM api_keys k JOIN projects p ON p.id = k.project_id
         WHERE k.key_hash = ? AND k.revoked_at IS NULL AND p.status = 'active'`,
      )
      .get(sha256(key)) as (ProjectRow & { key_id: string; key_last_used: number | null }) | undefined;
    if (!row) return undefined;
    const now = this.now();
    // Throttle the write: "last used" only needs minute precision.
    if (!row.key_last_used || now - row.key_last_used > 60_000) {
      this.db.prepare("UPDATE api_keys SET last_used_at=? WHERE id=?").run(now, row.key_id);
    }
    const { key_id: _k, key_last_used: _l, ...project } = row;
    return project;
  }

  // ---------- single-project (env) mode ----------

  /**
   * Keeps the env-configured project (MERCHANT_ADDRESS, API_SECRET_KEY, WEBHOOK_*) in sync, and adopts
   * rows created before projects existed. This is what makes an upgrade from a single-store install seamless.
   */
  syncLegacyProject(): ProjectRow | undefined {
    const legacy = this.config.legacy;
    const orphans = this.db.prepare("SELECT 1 FROM invoices WHERE project_id IS NULL LIMIT 1").get();
    if (!legacy) {
      if (orphans) throw new Error("Existing invoices have no project. Set MERCHANT_ADDRESS (and NETWORK) once so they can be adopted.");
      return undefined;
    }
    return this.db.transaction(() => {
      let project = this.db.prepare("SELECT * FROM projects WHERE env_managed = 1 LIMIT 1").get() as ProjectRow | undefined;
      const fields: ProjectInput = {
        network: legacy.network,
        merchantAddress: legacy.merchantAddress,
        webhookUrl: legacy.webhookUrl ?? null,
        allowSimulation: legacy.allowSimulation,
        status: "active",
        depositMode: legacy.depositMode,
        forwarderFactory: legacy.depositMode === "forwarder" ? (this.config.networks[legacy.network].forwarderFactory ?? null) : undefined,
      };
      if (!project) {
        project = this.create({ ...fields, name: this.config.brand.name, merchantAddress: legacy.merchantAddress }, { envManaged: true });
      } else {
        project = this.update(project.id, fields);
      }
      if (legacy.webhookSecret && project.webhook_secret !== legacy.webhookSecret) {
        this.db.prepare("UPDATE projects SET webhook_secret=? WHERE id=?").run(legacy.webhookSecret, project.id);
        project = { ...project, webhook_secret: legacy.webhookSecret };
      }
      if (legacy.apiSecretKey) this.importApiKey(project.id, legacy.apiSecretKey, "API_SECRET_KEY (env)");

      if (orphans) {
        this.db.prepare("UPDATE invoices SET project_id=?, network=? WHERE project_id IS NULL").run(project.id, project.network);
        this.db.prepare("UPDATE webhook_events SET project_id=? WHERE project_id IS NULL").run(project.id);
      }
      this.db.prepare("UPDATE transfers SET network=? WHERE network IS NULL").run(project.network);
      // Carry over the single-wallet watcher cursor.
      const old = this.db.prepare("SELECT value FROM meta WHERE key='watcher.confirmed_cursor'").get() as { value: string } | undefined;
      if (old) {
        this.db
          .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
          .run(`watcher.cursor:${project.network}:${project.merchant_address}`, old.value);
        this.db.prepare("DELETE FROM meta WHERE key='watcher.confirmed_cursor'").run();
      }
      return project;
    })();
  }
}

/** The sweep fee a project is set to pay per forwarder invoice, base units: its own value or SWEEP_FEE_DEFAULT. */
export function projectSweepFee(project: Pick<ProjectRow, "sweep_fee" | "network">, config: Config): number {
  return project.sweep_fee ?? sweepFeeDefault(config, project.network);
}
