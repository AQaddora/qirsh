import { invoiceChain } from "./chains.js";
import { randomInt } from "node:crypto";
import { sweepMinimums, type Config, type Network } from "./config.js";
import type { DB } from "./db.js";
import type { ForwarderService } from "./forwarders.js";
import { newId } from "./ids.js";
import { formatAmount, ledgerUnits, parseBaseUnits } from "./money.js";
import type { ProjectRow } from "./projects.js";

export type InvoiceStatus = "pending" | "confirming" | "paid" | "expired";
export type InvoiceEventType = "invoice.created" | "invoice.confirming" | "invoice.paid" | "invoice.expired" | "invoice.swept";
export type DepositMode = "amount" | "forwarder";
export type SweepStatus = "queued" | "broadcast" | "swept" | "failed" | "skipped";

export interface InvoiceRow {
  chain: string;
  id: string;
  project_id: string;
  network: Network;
  order_id: string | null;
  status: InvoiceStatus;
  amount_base: number;
  amount_due: number;
  token_contract: string;
  pay_address: string;
  description: string | null;
  metadata: string | null;
  success_url: string | null;
  cancel_url: string | null;
  tx_id: string | null;
  from_address: string | null;
  created_at: number;
  expires_at: number;
  confirming_at: number | null;
  paid_at: number | null;
  updated_at: number;
  amount_paid: number | null;
  locale: string | null;
  settled_manually: number;
  order_ref: string | null;
  // --- forwarder mode (v5). Amount-mode invoices keep the defaults.
  deposit_mode: DepositMode;
  /** Snapshot taken at creation. Sweeps use only these, never the project's current wallet or factory. */
  forwarder_factory: string | null;
  forwarder_salt: string | null;
  forwarder_destination: string | null;
  /** Confirmed total sent to the deposit address (base units). */
  amount_received: number;
  /** Same, including recent unconfirmed transfers. */
  amount_detected: number;
  /** Last head-state balance the lens reported (change detection only). */
  deposit_balance: number;
  deposit_changed_at: number | null;
  deposit_scanned_at: number | null;
  deposit_cursor: number | null;
  sweep_status: SweepStatus | null;
  sweep_tx_id: string | null;
  sweep_attempts: number;
  sweep_next_attempt_at: number | null;
  sweep_error: string | null;
  /** Confirmed total that left the deposit address (to the wallet, plus fee_paid to the collector). */
  amount_swept: number;
  swept_at: number | null;
  // --- sweep fees (v6)
  /** Contract generation of the deposit address. 1 = legacy (never swept by this build), 2 = current. */
  forwarder_version: number | null;
  /** Snapshot of the fee bound into the deposit address: the total it may ever pay, base units. 0 = no fee. */
  fee_amount: number;
  fee_payer: "merchant" | "customer" | null;
  fee_collector: string | null;
  /** Fee the address has paid to the collector so far. */
  fee_paid: number;
}

export interface CreateInvoiceInput {
  chain?: string;
  amount: string | number;
  orderId?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  successUrl?: string;
  cancelUrl?: string;
  ttlMinutes?: number;
  locale?: string;
}

/** How long after expiry a late (but in-time on-chain) payment can still settle an invoice. */
export const LATE_SETTLEMENT_WINDOW_MS = 60 * 60_000;

export class InvoiceError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly code = "invalid_request",
  ) {
    super(message);
  }
}

export type StatusListener = (invoice: InvoiceRow, event: InvoiceEventType) => void;

export class InvoiceService {
  private listeners: StatusListener[] = [];

  private forwarders?: ForwarderService;

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {}

  /** Enables forwarder-mode invoice creation (deposit addresses come from this service). */
  useForwarders(forwarders: ForwarderService) {
    this.forwarders = forwarders;
  }

  onEvent(listener: StatusListener) {
    this.listeners.push(listener);
  }

  private emit(invoice: InvoiceRow, event: InvoiceEventType) {
    for (const l of this.listeners) l(invoice, event);
  }

  /**
   * Creates an invoice with a *unique* amount: the requested amount plus a tiny
   * random offset (< 0.01 USDT by default). That offset is how an incoming
   * transfer to the single merchant address is matched to exactly one invoice,
   * without the server ever holding private keys.
   *
   * In forwarder mode the invoice instead gets its own deposit address and the
   * round amount; anything sent to that address belongs to the invoice. When the
   * project pays a sweep fee, the fee and its collector are bound into that
   * address: deducted from what the wallet receives (payer "merchant") or added
   * to the amount due (payer "customer").
   *
   * Idempotent on `orderId`: creating the same order twice returns the existing
   * invoice while it is still payable.
   */
  create(project: ProjectRow, input: CreateInvoiceInput): { invoice: InvoiceRow; created: boolean } {
    if (project.status !== "active") throw new InvoiceError("This project is disabled.", 403, "project_disabled");
    const chain = input.chain === undefined ? "tron" : input.chain;
    const port = invoiceChain(this.config, chain, project.network);
    if (!port || (chain !== "tron" && project.deposit_mode === "forwarder")) {
      throw new InvoiceError("Unsupported chain for this project.", 400, "unsupported_chain");
    }
    const { token, ledgerDecimals } = port;
    const amountBase = ledgerUnits(parseBaseUnits(input.amount, token.decimals), token.decimals, ledgerDecimals);
    if (amountBase <= 0) throw new InvoiceError("Amount must be greater than zero.");

    const ttlMs = input.ttlMinutes
      ? clamp(input.ttlMinutes, 5, 24 * 60) * 60_000
      : project.invoice_ttl_minutes
        ? project.invoice_ttl_minutes * 60_000
        : this.config.invoiceTtlMs;

    return this.db.transaction(() => {
      if (input.orderId) {
        const existing = this.getByOrderId(project.id, input.orderId);
        if (existing) {
          if (existing.status !== "expired") {
            if (existing.chain !== chain) {
              throw new InvoiceError("Order already has an invoice on another chain.", 409, "chain_conflict");
            }
            if (existing.amount_base !== amountBase) {
              throw new InvoiceError(
                `Order "${input.orderId}" already has an open invoice for a different amount.`,
                409,
                "order_conflict",
              );
            }
            return { invoice: existing, created: false };
          }
          // Expired order: free the unique order_id so a fresh invoice can be issued. The old invoice keeps
          // order_ref, so a late (but in-time) payment to it still reports the order id in its webhook.
          this.db.prepare("UPDATE invoices SET order_id = NULL WHERE id = ?").run(existing.id);
        }
      }

      const now = this.now();
      const id = newId("inv");
      const forwarderMode = project.deposit_mode === "forwarder";
      if (forwarderMode) {
        const { min } = sweepMinimums(this.config, project.network);
        if (amountBase < min) {
          throw new InvoiceError(`Amount must be at least ${formatAmount(min, token.decimals)} ${token.symbol} for this project.`, 400, "amount_too_small");
        }
        if (this.openForwarderInvoices(project.id) >= this.config.forwarder.maxOpenInvoices) {
          throw new InvoiceError("Too many open invoices for this project. Try again shortly.", 503, "too_many_open_invoices");
        }
        if (!this.forwarders) throw new InvoiceError("Deposit addresses are unavailable right now.", 503, "forwarder_unavailable");
      }
      const forwarder = forwarderMode ? this.forwarders!.allocate(project, id) : undefined;
      const fee = forwarder?.fee ?? 0;
      if (forwarder && fee > 0 && forwarder.payer === "merchant") {
        // The fee comes out of what the wallet receives, so the invoice must be worth sweeping after it.
        const { min } = sweepMinimums(this.config, project.network);
        if (amountBase - fee < Math.max(min, 1)) {
          throw new InvoiceError(
            `Amount must be at least ${formatAmount(Math.max(min, 1) + fee, token.decimals)} ${token.symbol} for this project (it includes a ${formatAmount(fee, token.decimals)} ${token.symbol} network fee).`,
            400,
            "amount_too_small",
          );
        }
      }
      // Customer pays: the fee is added on top. Merchant pays: the customer pays the round amount.
      const forwarderDue = fee > 0 && forwarder?.payer === "customer" ? amountBase + fee : amountBase;
      if (!Number.isSafeInteger(forwarderDue)) throw new InvoiceError("Amount is too large.");
      const amountDue = forwarder ? forwarderDue : this.allocateUniqueAmount(chain, project.network, project.merchant_address, token.contract, amountBase, now);
      const row = {
        id,
        project_id: project.id,
        chain,
        network: project.network,
        order_id: input.orderId ?? null,
        status: "pending",
        amount_base: amountBase,
        amount_due: amountDue,
        token_contract: token.contract,
        pay_address: forwarder?.payAddress ?? project.merchant_address,
        description: input.description ?? null,
        metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        success_url: input.successUrl ?? null,
        cancel_url: input.cancelUrl ?? null,
        tx_id: null,
        from_address: null,
        created_at: now,
        expires_at: now + ttlMs,
        confirming_at: null,
        paid_at: null,
        updated_at: now,
        amount_paid: null,
        locale: input.locale ?? null,
        settled_manually: 0,
        order_ref: input.orderId ?? null,
        deposit_mode: forwarder ? "forwarder" : "amount",
        forwarder_factory: forwarder?.factory ?? null,
        forwarder_salt: forwarder?.salt ?? null,
        forwarder_destination: forwarder?.destination ?? null,
        forwarder_version: forwarder?.version ?? null,
        fee_amount: fee,
        fee_payer: fee > 0 ? forwarder!.payer : null,
        fee_collector: fee > 0 ? forwarder!.collector : null,
      };
      this.db
        .prepare(
          `INSERT INTO invoices (id, project_id, chain, network, order_id, status, amount_base, amount_due, token_contract, pay_address, description,
             metadata, success_url, cancel_url, tx_id, from_address, created_at, expires_at, confirming_at, paid_at, updated_at,
             amount_paid, locale, settled_manually, order_ref, deposit_mode, forwarder_factory, forwarder_salt, forwarder_destination,
             forwarder_version, fee_amount, fee_payer, fee_collector)
           VALUES (@id, @project_id, @chain, @network, @order_id, @status, @amount_base, @amount_due, @token_contract, @pay_address, @description,
             @metadata, @success_url, @cancel_url, @tx_id, @from_address, @created_at, @expires_at, @confirming_at, @paid_at, @updated_at,
             @amount_paid, @locale, @settled_manually, @order_ref, @deposit_mode, @forwarder_factory, @forwarder_salt, @forwarder_destination,
             @forwarder_version, @fee_amount, @fee_payer, @fee_collector)`,
        )
        .run(row);
      const invoice = this.get(id)!;
      this.emit(invoice, "invoice.created");
      return { invoice, created: true };
    })();
  }

  /** Picks a random free amount in (base, base + slots]. Must run inside a transaction. */
  private allocateUniqueAmount(chain: string, network: Network, payAddress: string, tokenContract: string, amountBase: number, now: number): number {
    const slots = Math.min(this.config.uniqueAmountSlots, Number.MAX_SAFE_INTEGER - amountBase);
    if (slots < 1) throw new InvoiceError("Amount is too large for a unique payment amount.");
    const taken = new Set(
      (
        this.db
          .prepare(
            `SELECT amount_due FROM invoices
             WHERE chain = ? AND network = ? AND pay_address = ? AND token_contract = ? AND amount_due > ? AND amount_due <= ? AND deposit_mode = 'amount'
               AND (status IN ('pending','confirming') OR (status = 'expired' AND expires_at > ?))`,
          )
          .all(chain, network, payAddress, tokenContract, amountBase, amountBase + slots, now - LATE_SETTLEMENT_WINDOW_MS) as {
          amount_due: number;
        }[]
      ).map((r) => r.amount_due),
    );
    if (taken.size >= slots) {
      throw new InvoiceError("Too many open invoices for this amount. Try again shortly.", 503, "amount_slots_exhausted");
    }
    // Random probing is fast while the table is sparse; fall back to a linear scan otherwise.
    for (let i = 0; i < 32; i++) {
      const candidate = amountBase + randomInt(1, slots + 1);
      if (!taken.has(candidate)) return candidate;
    }
    for (let offset = 1; offset <= slots; offset++) {
      if (!taken.has(amountBase + offset)) return amountBase + offset;
    }
    throw new InvoiceError("Could not allocate a unique amount.", 503, "amount_slots_exhausted");
  }

  get(id: string): InvoiceRow | undefined {
    return this.db.prepare("SELECT * FROM invoices WHERE id = ?").get(id) as InvoiceRow | undefined;
  }

  getByOrderId(projectId: string, orderId: string): InvoiceRow | undefined {
    return this.db.prepare("SELECT * FROM invoices WHERE project_id = ? AND order_id = ?").get(projectId, orderId) as
      | InvoiceRow
      | undefined;
  }

  /** Looks up by invoice id or order id, only inside one project. */
  find(projectId: string, idOrOrderId: string): InvoiceRow | undefined {
    const byId = this.get(idOrOrderId);
    if (byId) return byId.project_id === projectId ? byId : undefined;
    return this.getByOrderId(projectId, idOrOrderId);
  }

  /** Open (pending or confirming) forwarder invoices of a project: what the deposit watcher polls. */
  openForwarderInvoices(projectId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM invoices WHERE project_id = ? AND deposit_mode = 'forwarder' AND status IN ('pending','confirming')")
        .get(projectId) as { n: number }
    ).n;
  }

  list(
    projectId: string,
    opts: { status?: InvoiceStatus; sweepStatus?: SweepStatus; limit?: number; before?: number; maxLimit?: number } = {},
  ): InvoiceRow[] {
    const limit = clamp(opts.limit ?? 50, 1, opts.maxLimit ?? 200);
    const where: string[] = ["project_id = ?"];
    const params: unknown[] = [projectId];
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.sweepStatus) {
      where.push("sweep_status = ?");
      params.push(opts.sweepStatus);
    }
    if (opts.before) {
      where.push("created_at < ?");
      params.push(opts.before);
    }
    const sql = `SELECT * FROM invoices WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params, limit) as InvoiceRow[];
  }

  stats(project: Pick<ProjectRow, "id" | "network">) {
    const rows = this.db
      .prepare(
        "SELECT status, COUNT(*) AS count, COALESCE(SUM(COALESCE(amount_paid, amount_due)),0) AS volume FROM invoices WHERE project_id = ? GROUP BY status",
      )
      .all(project.id) as { status: InvoiceStatus; count: number; volume: number }[];
    const by = Object.fromEntries(rows.map((r) => [r.status, r]));
    const paid = by.paid ?? { count: 0, volume: 0 };
    const total = rows.reduce((s, r) => s + r.count, 0);
    const since = this.now() - 24 * 60 * 60_000;
    const last24h = this.db
      .prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(COALESCE(amount_paid, amount_due)),0) AS volume FROM invoices WHERE project_id = ? AND status='paid' AND paid_at >= ?",
      )
      .get(project.id, since) as { count: number; volume: number };
    const d = this.config.networks[project.network].token.decimals;
    return {
      total_invoices: total,
      paid_count: paid.count,
      paid_volume: formatAmount(paid.volume, d),
      paid_last_24h: { count: last24h.count, volume: formatAmount(last24h.volume, d) },
      open_count: (by.pending?.count ?? 0) + (by.confirming?.count ?? 0),
      expired_count: by.expired?.count ?? 0,
      conversion_rate: total ? paid.count / total : 0,
    };
  }

  /** Finds the invoice a transfer pays for. Exact amount + address + token, sent within the payment window. */
  findMatch(t: { chain: string; network: Network; to: string; amount: number; tokenContract: string; blockTimestamp: number }): InvoiceRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE chain = ? AND network = ? AND pay_address = ? AND token_contract = ? AND amount_due = ? AND deposit_mode = 'amount'
           AND status IN ('pending','confirming','expired') AND tx_id IS NULL
           AND created_at - 120000 <= ? AND expires_at >= ?
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(t.chain, t.network, t.to, t.tokenContract, t.amount, t.blockTimestamp, t.blockTimestamp) as InvoiceRow | undefined;
  }

  markConfirming(id: string): InvoiceRow | undefined {
    const now = this.now();
    const res = this.db
      .prepare("UPDATE invoices SET status='confirming', confirming_at=?, updated_at=? WHERE id=? AND status='pending'")
      .run(now, now, id);
    return this.afterTransition(res.changes, id, "invoice.confirming");
  }

  markPaid(
    id: string,
    txId: string,
    fromAddress: string,
    opts: { amountPaid?: number; manual?: boolean } = {},
  ): InvoiceRow | undefined {
    const now = this.now();
    const res = this.db
      .prepare(
        `UPDATE invoices SET status='paid', tx_id=?, from_address=?, paid_at=?, updated_at=?,
           amount_paid=COALESCE(?, amount_due), settled_manually=?
         WHERE id=? AND status IN ('pending','confirming','expired') AND tx_id IS NULL`,
      )
      .run(txId, fromAddress, now, now, opts.amountPaid ?? null, opts.manual ? 1 : 0, id);
    const paid = this.afterTransition(res.changes, id, "invoice.paid");
    if (paid) this.supersedeSiblings(paid);
    return paid;
  }

  /**
   * Expires overdue invoices. A `confirming` invoice gets extra time because its
   * transaction is already on-chain and only waiting for solidification.
   */
  expireOverdue(): InvoiceRow[] {
    const now = this.now();
    const due = this.db
      .prepare(
        `SELECT id FROM invoices
         WHERE (status='pending' AND expires_at < ?) OR (status='confirming' AND expires_at < ?)`,
      )
      .all(now, now - 15 * 60_000) as { id: string }[];
    const expired: InvoiceRow[] = [];
    for (const { id } of due) {
      const res = this.db
        .prepare("UPDATE invoices SET status='expired', updated_at=? WHERE id=? AND status IN ('pending','confirming')")
        .run(now, id);
      const row = this.afterTransition(res.changes, id, "invoice.expired");
      if (row) expired.push(row);
    }
    return expired;
  }

  /** True while an invoice on this wallet is waiting for a payment (drives the unconfirmed-transfer lookup). */
  hasOpenInvoices(chain: string, network: Network, payAddress: string, tokenContract: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM invoices WHERE chain = ? AND network = ? AND pay_address = ? AND token_contract = ? AND deposit_mode = 'amount' AND status IN ('pending','confirming') LIMIT 1",
        )
        .get(chain, network, payAddress, tokenContract),
    );
  }

  /**
   * Wallets that still have invoices able to settle (open, or expired within the late-settlement window).
   * The watcher keeps polling these even after a project changes its wallet or is disabled.
   */
  walletsWithSettleableInvoices(): { chain: string; network: Network; address: string; tokenContract: string }[] {
    const now = this.now();
    return this.db
      .prepare(
        `SELECT DISTINCT chain, network, pay_address AS address, token_contract AS tokenContract FROM invoices
         WHERE deposit_mode = 'amount' AND (status IN ('pending','confirming') OR (status = 'expired' AND expires_at > ?))
         UNION
         SELECT DISTINCT chain, network, forwarder_destination AS address, token_contract AS tokenContract FROM invoices
         WHERE deposit_mode = 'forwarder' AND forwarder_destination IS NOT NULL AND (
           status IN ('pending','confirming') OR amount_received > amount_swept OR sweep_status IN ('queued','broadcast')
           OR COALESCE(paid_at, expires_at) > ?)`,
      )
      .all(now - LATE_SETTLEMENT_WINDOW_MS, now - 7 * 24 * 60 * 60_000) as { chain: string; network: Network; address: string; tokenContract: string }[];
  }

  /**
   * "Accept": settle a forwarder invoice manually with what its deposit address received. Underpaid, late and
   * duplicate payments need `force`: settling something the rules did not settle is always a human decision.
   */
  acceptDeposit(
    projectId: string,
    id: string,
    force = false,
  ): { ok: true; invoice: InvoiceRow } | { ok: false; code: "not_found" | "invalid_state" | "needs_confirmation"; message: string } {
    return this.db.transaction(() => {
      const inv = this.get(id);
      if (!inv || inv.project_id !== projectId) return { ok: false as const, code: "not_found" as const, message: "Invoice not found." };
      if (inv.deposit_mode !== "forwarder") {
        return { ok: false as const, code: "invalid_state" as const, message: "Only invoices with a deposit address can be accepted. Use transfer assignment." };
      }
      if (!["pending", "confirming", "expired"].includes(inv.status)) {
        return { ok: false as const, code: "invalid_state" as const, message: `Invoice is ${inv.status}.` };
      }
      if (inv.amount_received <= 0) return { ok: false as const, code: "invalid_state" as const, message: "Nothing was received at this address." };
      const last = this.db
        .prepare("SELECT tx_id, from_address, block_timestamp FROM transfers WHERE invoice_id = ? AND confirmed = 1 ORDER BY block_timestamp DESC LIMIT 1")
        .get(inv.id) as { tx_id: string; from_address: string; block_timestamp: number } | undefined;
      if (!last) return { ok: false as const, code: "invalid_state" as const, message: "No confirmed transfer to this address yet." };
      if (!force) {
        const warnings: string[] = [];
        if (inv.amount_received < inv.amount_due) warnings.push("less than the invoice amount was received");
        if (last.block_timestamp > inv.expires_at) warnings.push("the payment was completed after the invoice expired");
        if (this.hasPaidSibling(inv)) warnings.push("this order was already paid through another invoice");
        if (warnings.length) {
          return {
            ok: false as const,
            code: "needs_confirmation" as const,
            message: `Check before accepting: ${warnings.join(" and ")}. Send force=true to accept anyway.`,
          };
        }
      }
      const paid = this.markPaid(inv.id, last.tx_id, last.from_address, { amountPaid: inv.amount_received, manual: true });
      if (!paid) return { ok: false as const, code: "invalid_state" as const, message: "Invoice could not be settled." };
      return { ok: true as const, invoice: paid };
    })();
  }

  /** True when another invoice of the same project and order is already paid (the order was re-issued and paid). */
  hasPaidSibling(inv: Pick<InvoiceRow, "id" | "project_id" | "order_ref">): boolean {
    if (!inv.order_ref) return false;
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM invoices WHERE project_id = ? AND order_ref = ? AND id <> ? AND status = 'paid' LIMIT 1")
        .get(inv.project_id, inv.order_ref, inv.id),
    );
  }

  /** Emits an event for an invoice without a status change (the sweeper's `invoice.swept`). */
  notify(id: string, event: InvoiceEventType) {
    const row = this.get(id);
    if (row) this.emit(row, event);
  }

  /**
   * After an order is paid through one invoice, close its other still-pending invoices so the
   * customer can't pay twice. Their deadline moves to now, so a later transfer shows up as
   * unmatched (refundable) instead of silently paying a superseded invoice.
   */
  private supersedeSiblings(paid: InvoiceRow) {
    if (!paid.order_ref) return;
    const now = this.now();
    const siblings = this.db
      .prepare("SELECT id FROM invoices WHERE project_id = ? AND order_ref = ? AND id <> ? AND status = 'pending'")
      .all(paid.project_id, paid.order_ref, paid.id) as { id: string }[];
    for (const { id } of siblings) {
      const res = this.db
        .prepare("UPDATE invoices SET status='expired', expires_at=?, updated_at=? WHERE id=? AND status='pending'")
        .run(now, now, id);
      this.afterTransition(res.changes, id, "invoice.expired");
    }
  }

  private afterTransition(changes: number, id: string, event: InvoiceEventType) {
    if (changes === 0) return undefined;
    const row = this.get(id)!;
    this.emit(row, event);
    return row;
  }
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}
