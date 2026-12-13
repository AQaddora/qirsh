/**
 * Sweeper: moves confirmed funds from forwarder deposit addresses to the project wallet bound into each address.
 *
 * The fee payer only pays energy. Every flush can only pay `forwarder_destination`, plus at most the invoice's
 * `fee_amount` in total to its `fee_collector` (destination, collector and fee are hashed into the deposit address
 * and the address itself remembers what it has paid), so the worst a bug here can do is waste TRX: the daily
 * budget, the per-transaction fee cap and the sweep minimums bound that. Nothing in this file changes an invoice's
 * payment status.
 *
 * A sweep belongs to a **unit**: the deposit address of one invoice (table `invoices`) or the reusable address of one
 * customer (table `deposit_addresses`, never with a fee). Both tables carry the same sweep columns, so one state
 * machine serves both; only the table, the transfer column and the bookkeeping after a success differ.
 *
 * Books: `amount_swept` is everything that left the address, `fee_paid` the part of it that went to the collector.
 */
import { sweepMinimums, type Config, type Network } from "./config.js";
import type { DB } from "./db.js";
import type { ForwarderService } from "./forwarders.js";
import { newId } from "./ids.js";
import { InvoiceError, type InvoiceRow, type InvoiceService, type InvoiceStatus, type SweepStatus } from "./invoices.js";
import { formatAmount } from "./money.js";
import { FORWARDER_VERSION } from "./tron/create2.js";
import type { Asset, FeeWalletStatus, FlushRequest, ForwarderChain, TxStatus } from "./tron/forwarder-chain.js";
import { TronRpcError } from "./tron/rpc.js";
import { TxVerificationError } from "./tron/tx.js";

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface SweepTxRow {
  tx_id: string;
  /** Set for a per-invoice address. */
  invoice_id: string | null;
  /** Set for a customer address. */
  deposit_address_id: string | null;
  payout_id: string | null;
  project_id: string;
  network: Network;
  asset: string;
  reason: "paid" | "stray" | "manual" | "recover" | "payout";
  status: "signed" | "broadcast" | "success" | "failed" | "dropped";
  amount_expected: string | null;
  /** Everything that left the address in this transaction (to the wallet and to the fee collector). */
  amount_moved: string | null;
  /** The part of amount_moved that went to the fee collector. */
  fee_taken: string | null;
  fee_limit_sun: number;
  expiration: number;
  energy_used: number | null;
  fee_sun: number | null;
  /** 1 when the receipt shows the forwarder was deployed in this transaction, 0 when it was flush-only. */
  deployed: number | null;
  error: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface PayoutRow {
  id: string;
  project_id: string;
  network: Network;
  trigger: "manual" | "auto";
  status: "running" | "done";
  actor_email: string | null;
  addresses: number;
  amount_held: number;
  created_at: number;
  completed_at: number | null;
}

/** One deposit address that holds funds, as the Payouts card shows it. */
export interface HeldAddress {
  kind: UnitKind;
  /** Invoice id (kind "invoice") or deposit address id (kind "address"). */
  id: string;
  address: string;
  destination: string;
  customer_ref: string | null;
  invoice_id: string | null;
  /** Base units still at the address by the books (or the lens, whichever is larger). */
  held: number;
  sweep_status: SweepStatus | null;
  sweep_error: string | null;
  /** 1 when the forwarder contract is already deployed (its next sweep is flush-only). null when unknown. */
  deployed: number | null;
  /** A payout sweeps it (it is above the minimum and not owed a fee it cannot pay). */
  eligible: boolean;
}

export interface SweeperHealth {
  /** A fee payer key is configured. */
  enabled: boolean;
  /** No failed sweeps, nothing overdue for more than 30 min, no fee wallet 'empty'. */
  ok: boolean;
  queued: number;
  in_flight: number;
  failed: number;
  /** Skipped: balances waiting below the automatic minimum. */
  held: number;
  budget_exhausted: string[];
  oldest_queued_at: string | null;
  last_error: string | null;
  fee_wallet: {
    address: string;
    networks: Partial<Record<Network, { balance_trx: string; energy_available: number; level: "ok" | "low" | "empty" }>>;
  } | null;
}

export type UnitKind = "invoice" | "address";

/** What the state machine needs of an invoice or a customer address. */
interface SweepUnit {
  kind: UnitKind;
  id: string;
  project_id: string;
  network: Network;
  token_contract: string;
  pay_address: string;
  forwarder_factory: string | null;
  forwarder_salt: string | null;
  forwarder_destination: string | null;
  forwarder_version: number | null;
  fee_amount: number;
  fee_paid: number;
  fee_collector: string | null;
  amount_received: number;
  amount_swept: number;
  deposit_balance: number;
  deposit_scanned_at: number | null;
  deposit_changed_at: number | null;
  sweep_status: SweepStatus | null;
  sweep_tx_id: string | null;
  sweep_attempts: number;
  sweep_next_attempt_at: number | null;
  sweep_error: string | null;
  swept_at: number | null;
  payout_id: string | null;
  /** The invoice's status; null for a customer address. */
  status: InvoiceStatus | null;
}

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** Delay after the n-th counted failure; after the 10th the sweep is `failed` and waits for a human. */
export const SWEEP_BACKOFF_MS = [30 * SEC, 2 * MIN, 10 * MIN, 30 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR];
export const MAX_SWEEP_ATTEMPTS = 10;
const SWEEPS_PER_TICK = 5;
const MIN_FEE_LIMIT_SUN = 1_000_000;
const BANDWIDTH_RESERVE_SUN = 1_000_000;
/** How long after its block a confirmed transfer may still be missing at the solidity node the lens asks. */
const SOLIDIFY_GRACE_MS = 10 * MIN;
/** A balance that outlives a "flushed by someone else" by this long reopens the books. */
const HEAL_AFTER_MS = 15 * MIN;
const HELD_MESSAGE = "held at the deposit address (below the automatic sweep minimum)";
/** The dust rule: a balance that does not exceed the unpaid network fee is never swept automatically. */
const HELD_FEE_MESSAGE = "held at the deposit address (the balance does not exceed the network fee)";
/** sweep_policy "deferred": paid funds wait at their address for the next payout. */
export const HELD_DEFERRED_MESSAGE = "held at the deposit address until the next payout (deferred sweeping)";
/** A customer address whose funds paid no invoice (late, extra or unmatched receipts). */
const HELD_UNMATCHED_MESSAGE = "held at the customer address: these funds paid no invoice (attach the receipt, sweep it now or wait for a payout)";
const LEGACY_MESSAGE =
  "this deposit address belongs to the previous contract version; flush it by hand through its factory (see contracts/README.md)";

const assetKey = (a: Asset) => (a.kind === "trx" ? "TRX" : a.contract);
const assetOf = (key: string): Asset => (key === "TRX" ? { kind: "trx" } : { kind: "token", contract: key });
const safeNumber = (v: bigint) => (v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v));
const trx = (sun: number) => formatAmount(sun, 6);
const tableOf = (kind: UnitKind) => (kind === "invoice" ? "invoices" : "deposit_addresses");
const txColumn = (kind: UnitKind) => (kind === "invoice" ? "invoice_id" : "deposit_address_id");
const ADDRESS_UNIT_SQL = `SELECT 'address' AS kind, id, project_id, network, token_contract, pay_address, forwarder_factory, forwarder_salt,
  forwarder_destination, forwarder_version, 0 AS fee_amount, 0 AS fee_paid, NULL AS fee_collector, amount_received, amount_swept,
  deposit_balance, deposit_scanned_at, deposit_changed_at, sweep_status, sweep_tx_id, sweep_attempts, sweep_next_attempt_at, sweep_error,
  swept_at, payout_id, NULL AS status FROM deposit_addresses`;

export class Sweeper {
  private timer?: NodeJS.Timeout;
  private running = false;
  /** "Sweep now" decisions, consulted by the next attempt (in memory on purpose: press again after a restart). */
  private readonly overrides = new Map<string, "manual" | "forced">();
  /** When a solidified balance of 0 was first read for a unit that still expects funds. */
  private readonly zeroSeenAt = new Map<string, number>();
  private readonly feeWallets = new Map<Network, FeeWalletStatus>();
  private readonly budgetHits = new Map<string, number>();
  private payoutListeners: ((payout: PayoutRow) => void)[] = [];
  private lastError: string | null = null;
  private lastFactoryRefresh = 0;

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly invoices: InvoiceService,
    private readonly forwarders: ForwarderService,
    private readonly chain: ForwarderChain | undefined,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return Boolean(this.chain?.feePayer);
  }

  /** Called when an automatic payout starts (the server writes the audit row). */
  onAutoPayout(listener: (payout: PayoutRow) => void) {
    this.payoutListeners.push(listener);
  }

  start() {
    const loop = async () => {
      await this.tick();
      this.timer = setTimeout(loop, Math.max(this.config.pollIntervalMs, 10_000));
      this.timer.unref?.();
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  // ------------------------------------------------------------------ units

  private unit(kind: UnitKind, id: string): SweepUnit | undefined {
    if (kind === "invoice") {
      const inv = this.invoices.get(id);
      return inv ? { ...inv, kind: "invoice" } : undefined;
    }
    return this.db.prepare(`${ADDRESS_UNIT_SQL} WHERE id = ?`).get(id) as SweepUnit | undefined;
  }

  /** The unit that sweeps an invoice's funds: its own address, or its customer's address. */
  private unitOfInvoice(inv: InvoiceRow): SweepUnit | undefined {
    return inv.deposit_address_id ? this.unit("address", inv.deposit_address_id) : { ...inv, kind: "invoice" };
  }

  private unitOfTx(tx: SweepTxRow): SweepUnit {
    return (tx.invoice_id ? this.unit("invoice", tx.invoice_id) : this.unit("address", tx.deposit_address_id!))!;
  }

  private update(u: Pick<SweepUnit, "kind" | "id">, set: string, ...params: unknown[]) {
    this.db.prepare(`UPDATE ${tableOf(u.kind)} SET ${set} WHERE id = ?`).run(...params, u.id);
  }

  private deferred(projectId: string): boolean {
    const row = this.db.prepare("SELECT sweep_policy FROM projects WHERE id = ?").get(projectId) as { sweep_policy: string } | undefined;
    return row?.sweep_policy === "deferred";
  }

  /** Customer address only: an invoice is still waiting for (more of) its payment there. */
  private hasOpenInvoice(depositAddressId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM invoices WHERE deposit_address_id = ? AND status IN ('pending','confirming') LIMIT 1").get(depositAddressId));
  }

  /** Customer address only: part of what it holds paid an invoice that is not swept yet. */
  private holdsSettlement(depositAddressId: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM invoices WHERE deposit_address_id = ? AND status = 'paid' AND amount_received > amount_swept LIMIT 1").get(depositAddressId),
    );
  }

  /** Shows a customer address's sweep state on its invoices that still have funds there (the invoice JSON's `sweep`). */
  private mirror(u: SweepUnit, status: SweepStatus, error: string | null) {
    if (u.kind !== "address") return;
    this.db
      .prepare(
        `UPDATE invoices SET sweep_status = ?, sweep_error = ? WHERE deposit_address_id = ? AND status IN ('paid','expired')
           AND amount_received > amount_swept`,
      )
      .run(status, error, u.id);
  }

  private hold(u: SweepUnit, message: string) {
    if (u.sweep_status !== "skipped" || u.sweep_error !== message) {
      this.update(u, "sweep_status = 'skipped', sweep_error = ?, sweep_next_attempt_at = NULL, payout_id = NULL", message);
    }
    this.mirror(u, "skipped", message);
  }

  private queue(u: SweepUnit) {
    this.update(u, "sweep_status = 'queued', sweep_attempts = 0, sweep_next_attempt_at = ?, sweep_error = NULL", this.now());
    this.mirror(u, "queued", null);
  }

  // ------------------------------------------------------------------ when to sweep (7.1)

  /** Synchronous and DB-only. Runs after every deposit change and on invoice.paid / invoice.expired. */
  reconcile(invoiceId: string): void {
    const inv = this.invoices.get(invoiceId);
    if (!inv || inv.deposit_mode !== "forwarder") return;
    if (inv.deposit_address_id) return this.reconcileAddress(inv.deposit_address_id);
    if (inv.status !== "paid" && inv.status !== "expired") return; // an open invoice waits for its top-up
    if (inv.sweep_status === "queued" || inv.sweep_status === "broadcast" || inv.sweep_status === "failed") return;
    const u: SweepUnit = { ...inv, kind: "invoice" };
    const outstanding = inv.amount_received - inv.amount_swept;
    if (outstanding <= 0) return;
    const hold = isLegacy(inv)
      ? LEGACY_MESSAGE
      : outstanding < this.automaticMinimum(u)
        ? HELD_MESSAGE
        : outstanding <= feeDue(inv)
          ? HELD_FEE_MESSAGE
          : !inv.payout_id && this.deferred(inv.project_id)
            ? HELD_DEFERRED_MESSAGE
            : undefined;
    if (hold) return this.hold(u, hold);
    this.queue(u);
  }

  /**
   * The same for a customer address. It is swept once no invoice there is waiting for its payment and part of its
   * balance paid an invoice. Funds that paid no invoice (unmatched receipts) are held until an operator attaches
   * them, presses Sweep now, or a payout or the next paid invoice at the address takes them along.
   */
  reconcileAddress(depositAddressId: string): void {
    const u = this.unit("address", depositAddressId);
    if (!u) return;
    if (u.sweep_status === "queued" || u.sweep_status === "broadcast" || u.sweep_status === "failed") return;
    const outstanding = u.amount_received - u.amount_swept;
    if (outstanding <= 0) return;
    if (this.hasOpenInvoice(u.id)) return; // a payment is in progress: one sweep for all of it
    const { min } = sweepMinimums(this.config, u.network);
    const hold = isLegacy(u)
      ? LEGACY_MESSAGE
      : !this.holdsSettlement(u.id)
        ? HELD_UNMATCHED_MESSAGE
        : outstanding < min
          ? HELD_MESSAGE
          : !u.payout_id && this.deferred(u.project_id)
            ? HELD_DEFERRED_MESSAGE
            : undefined;
    if (hold) return this.hold(u, hold);
    this.queue(u);
  }

  /** After a project leaves deferred sweeping: everything held only for the next payout is reconsidered now. */
  releaseDeferred(projectId: string): void {
    for (const kind of ["invoice", "address"] as const) {
      const rows = this.db
        .prepare(`SELECT id FROM ${tableOf(kind)} WHERE project_id = ? AND sweep_status = 'skipped' AND sweep_error = ?`)
        .all(projectId, HELD_DEFERRED_MESSAGE) as { id: string }[];
      for (const { id } of rows) {
        this.update({ kind, id }, "sweep_status = NULL, sweep_error = NULL");
        if (kind === "invoice") this.reconcile(id);
        else this.reconcileAddress(id);
      }
    }
  }

  /** The funds that paid an invoice are swept from SWEEP_MIN_AMOUNT; anything else from SWEEP_STRAY_MIN_AMOUNT. */
  private automaticMinimum(u: SweepUnit): number {
    const { min, stray } = sweepMinimums(this.config, u.network);
    const settlement = u.kind === "address" ? this.holdsSettlement(u.id) : u.status === "paid" && u.amount_swept === 0;
    return settlement ? min : Math.max(min, stray);
  }

  // ------------------------------------------------------------------ manual actions (7.5)

  /** "Sweep now": re-queue the invoice token. `force` ignores the minimum (admins and the CLI only). */
  sweepNow(projectId: string, invoiceId: string, opts: { force?: boolean } = {}): InvoiceRow {
    const inv = this.invoices.get(invoiceId);
    if (!inv || inv.project_id !== projectId) throw new InvoiceError("Invoice not found.", 404, "not_found");
    if (inv.deposit_mode !== "forwarder") throw new InvoiceError("This invoice has no deposit address to sweep.", 409, "invalid_state");
    this.sweepUnitNow(this.unitOfInvoice(inv)!, opts);
    return this.invoices.get(inv.id)!;
  }

  /** "Sweep now" for a customer address (its unmatched receipts, or ahead of the next payout). */
  sweepAddressNow(projectId: string, depositAddressId: string, opts: { force?: boolean } = {}): void {
    const u = this.unit("address", depositAddressId);
    if (!u || u.project_id !== projectId) throw new InvoiceError("Deposit address not found.", 404, "not_found");
    this.sweepUnitNow(u, opts);
  }

  private sweepUnitNow(u: SweepUnit, opts: { force?: boolean }): void {
    if (isLegacy(u)) throw new InvoiceError(`This invoice cannot be swept here: ${LEGACY_MESSAGE}.`, 409, "legacy_forwarder");
    if (u.sweep_status === "queued" || u.sweep_status === "broadcast") return;
    const pending = Math.max(u.amount_received - u.amount_swept, u.deposit_balance);
    if (pending <= 0) throw new InvoiceError("Nothing is waiting at this deposit address.", 409, "nothing_to_sweep");
    const { min } = sweepMinimums(this.config, u.network);
    if (!opts.force && pending < min) {
      throw new InvoiceError(
        `The balance is below SWEEP_MIN_AMOUNT; a sweep would cost more than it moves. An admin can force it.`,
        409,
        "below_minimum",
      );
    }
    if (!opts.force && pending <= feeDue(u)) {
      // The contract takes no fee from a balance this small, so the operator would pay for the sweep alone.
      throw new InvoiceError("The balance does not exceed the network fee, so no fee would be collected for this sweep. An admin can force it.", 409, "below_minimum");
    }
    this.overrides.set(u.id, opts.force ? "forced" : "manual");
    this.queue(u);
  }

  /** Recover TRX or another token from a deposit address. Sends one transaction and returns its id. Admin only. */
  async recover(invoiceId: string, asset: Asset): Promise<{ txId: string; amount: string }> {
    const inv = this.invoices.get(invoiceId);
    if (!inv || inv.deposit_mode !== "forwarder" || !inv.forwarder_factory) throw new InvoiceError("Invoice with a deposit address not found.", 404, "not_found");
    const u = this.unitOfInvoice(inv)!;
    if (isLegacy(u)) throw new InvoiceError(`This invoice cannot be recovered here: ${LEGACY_MESSAGE}.`, 409, "legacy_forwarder");
    if (asset.kind === "token" && asset.contract === u.token_contract) {
      throw new InvoiceError("Use Sweep now for the invoice's own token.", 409, "invalid_state");
    }
    const chain = this.requireChain(u.network);
    const req = this.request(u, asset);
    const est = await chain.estimateFlush(req);
    if (!est.ok) throw new InvoiceError(`The flush would fail: ${est.reason}`, 409, "flush_reverts");
    if (est.amount === 0n) throw new InvoiceError("Nothing of that asset is at this address.", 409, "nothing_to_sweep");
    const feeLimitSun = this.feeLimit(est.energy, est.energyPriceSun);
    if (feeLimitSun === undefined) throw new InvoiceError(`Estimated fee exceeds SWEEP_FEE_LIMIT_TRX.`, 409, "fee_too_high");
    const prepared = await chain.prepareFlush(req, feeLimitSun);
    try {
      this.insertTx(u, prepared, asset, "recover", est.amount);
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw new InvoiceError("A transaction for this asset is already in flight.", 409, "in_flight");
      throw err;
    }
    await this.send(u, prepared.txId, () => chain.broadcast(u.network, prepared), false);
    return { txId: prepared.txId, amount: est.amount.toString() };
  }

  /** CLI: run one sweep (exempt from the daily budget) and wait for its result. */
  async sweepAndWait(
    invoiceId: string,
    opts: { force?: boolean; asset?: Asset; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<TxStatus & { txId?: string; message?: string }> {
    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new InvoiceError("Invoice not found.", 404, "not_found");
    let txId: string | undefined;
    if (opts.asset && !(opts.asset.kind === "token" && opts.asset.contract === inv.token_contract)) {
      txId = (await this.recover(inv.id, opts.asset)).txId;
    } else {
      this.sweepNow(inv.project_id, inv.id, { force: opts.force });
      const fresh = this.unitOfInvoice(this.invoices.get(inv.id)!)!;
      if (fresh.sweep_status === "broadcast" && fresh.sweep_tx_id) txId = fresh.sweep_tx_id;
      else txId = await this.attempt(fresh, { exempt: true });
      if (!txId) {
        const after = this.unitOfInvoice(this.invoices.get(inv.id)!)!;
        return { state: "unknown", message: after.sweep_status === "swept" ? "already swept" : (after.sweep_error ?? "not sent") };
      }
    }
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = this.now() + (opts.timeoutMs ?? 180_000);
    for (;;) {
      await this.resolveOpen();
      const row = this.db.prepare("SELECT * FROM sweep_txs WHERE tx_id = ?").get(txId) as SweepTxRow;
      if (row.status === "success") {
        const fee = BigInt(row.fee_taken ?? "0");
        return { state: "success", txId, moved: BigInt(row.amount_moved ?? "0") - fee, fee, feeSun: row.fee_sun ?? 0, energyUsed: row.energy_used ?? 0, blockTimestamp: row.resolved_at ?? 0 };
      }
      if (row.status === "failed" || row.status === "dropped") {
        return { state: "failed", txId, reason: row.error ?? row.status, feeSun: row.fee_sun ?? 0, energyUsed: row.energy_used ?? 0 };
      }
      if (this.now() > deadline) return { state: "pending", txId };
      await sleep(3000);
    }
  }

  // ------------------------------------------------------------------ payouts (deferred sweeping)

  /**
   * Every address of a project that holds funds, with what a payout would do with it. Per-invoice addresses of paid
   * or expired invoices and customer addresses; addresses with nothing left are left out.
   */
  held(projectId: string): HeldAddress[] {
    const { min } = sweepMinimums(this.config, this.projectNetwork(projectId));
    const invoices = this.db
      .prepare(
        `SELECT * FROM invoices WHERE project_id = ? AND deposit_mode = 'forwarder' AND deposit_address_id IS NULL
           AND status IN ('paid','expired') AND (amount_received > amount_swept OR deposit_balance > 0)
           AND COALESCE(sweep_status, '') <> 'swept' ORDER BY created_at`,
      )
      .all(projectId) as InvoiceRow[];
    const addresses = this.db
      .prepare(
        `SELECT d.*, (SELECT COUNT(*) FROM sweep_txs s WHERE s.deposit_address_id = d.id AND s.status = 'success') AS sweeps FROM deposit_addresses d
         WHERE d.project_id = ? AND (d.amount_received > d.amount_swept OR d.deposit_balance > 0) ORDER BY d.created_at`,
      )
      .all(projectId) as (SweepUnit & { customer_ref: string; deployed: number; sweeps: number })[];
    const out: HeldAddress[] = [];
    for (const inv of invoices) {
      const held = Math.max(inv.amount_received - inv.amount_swept, inv.deposit_balance);
      if (held <= 0) continue;
      out.push({
        kind: "invoice",
        id: inv.id,
        address: inv.pay_address,
        destination: inv.forwarder_destination ?? "",
        customer_ref: inv.customer_ref,
        invoice_id: inv.id,
        held,
        sweep_status: inv.sweep_status,
        sweep_error: inv.sweep_error,
        deployed: (this.db.prepare("SELECT 1 FROM sweep_txs WHERE invoice_id = ? AND status = 'success' AND asset = ? LIMIT 1").get(inv.id, inv.token_contract) ? 1 : 0),
        eligible: !isLegacy(inv) && held >= min && held > feeDue(inv),
      });
    }
    for (const d of addresses) {
      const held = Math.max(d.amount_received - d.amount_swept, d.deposit_balance);
      if (held <= 0) continue;
      out.push({
        kind: "address",
        id: d.id,
        address: d.pay_address,
        destination: d.forwarder_destination ?? "",
        customer_ref: d.customer_ref,
        invoice_id: null,
        held,
        sweep_status: d.sweep_status,
        sweep_error: d.sweep_error,
        deployed: d.deployed || d.sweeps > 0 ? 1 : 0,
        eligible: !isLegacy(d) && held >= min && !this.hasOpenInvoice(d.id),
      });
    }
    return out;
  }

  private projectNetwork(projectId: string): Network {
    return ((this.db.prepare("SELECT network FROM projects WHERE id = ?").get(projectId) as { network: Network } | undefined)?.network ?? this.config.network) as Network;
  }

  runningPayout(projectId: string): PayoutRow | undefined {
    return this.db.prepare("SELECT * FROM payouts WHERE project_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1").get(projectId) as PayoutRow | undefined;
  }

  payouts(projectId: string, limit = 20): PayoutRow[] {
    return this.db.prepare("SELECT * FROM payouts WHERE project_id = ? ORDER BY created_at DESC LIMIT ?").all(projectId, limit) as PayoutRow[];
  }

  payout(projectId: string, payoutId: string): PayoutRow | undefined {
    const row = this.db.prepare("SELECT * FROM payouts WHERE id = ?").get(payoutId) as PayoutRow | undefined;
    return row && row.project_id === projectId ? row : undefined;
  }

  /**
   * Payout: queues a sweep of every eligible held address of the project, one transaction per address. The sweeps
   * run through the normal state machine (snapshot terms, dry run, verification, budget, fee wallet checks); nothing
   * else is signed. The payout id is written on each sweep transaction, so its real cost can be read back.
   */
  startPayout(projectId: string, opts: { trigger: "manual" | "auto"; actorEmail?: string | null }): PayoutRow {
    return this.db.transaction(() => {
      const running = this.runningPayout(projectId);
      if (running) throw new InvoiceError("A payout is already running for this project.", 409, "payout_running");
      const candidates = this.held(projectId).filter((h) => h.eligible && h.sweep_status !== "queued" && h.sweep_status !== "broadcast");
      if (!candidates.length) throw new InvoiceError("Nothing is held that a payout can sweep.", 409, "nothing_held");
      const row: PayoutRow = {
        id: newId("pay", 16),
        project_id: projectId,
        network: this.projectNetwork(projectId),
        trigger: opts.trigger,
        status: "running",
        actor_email: opts.actorEmail ?? null,
        addresses: candidates.length,
        amount_held: candidates.reduce((s, c) => s + c.held, 0),
        created_at: this.now(),
        completed_at: null,
      };
      this.db
        .prepare(
          `INSERT INTO payouts (id, project_id, network, trigger, status, actor_email, addresses, amount_held, created_at, completed_at)
           VALUES (@id, @project_id, @network, @trigger, @status, @actor_email, @addresses, @amount_held, @created_at, @completed_at)`,
        )
        .run(row);
      for (const c of candidates) {
        this.update(c, "payout_id = ?", row.id);
        const u = this.unit(c.kind, c.id)!;
        this.queue(u);
      }
      return row;
    })();
  }

  /** What a payout cost: TRX actually burned per transaction (from receipts), per address and in total. */
  payoutReport(payout: PayoutRow) {
    const txs = this.db
      .prepare(
        `SELECT s.*, COALESCE(i.pay_address, d.pay_address) AS address, d.customer_ref AS customer_ref FROM sweep_txs s
         LEFT JOIN invoices i ON i.id = s.invoice_id LEFT JOIN deposit_addresses d ON d.id = s.deposit_address_id
         WHERE s.payout_id = ? ORDER BY s.created_at`,
      )
      .all(payout.id) as (SweepTxRow & { address: string; customer_ref: string | null })[];
    const perAddress = new Map<string, { address: string; customer_ref: string | null; fee_sun: number; energy_used: number; moved: bigint; txs: number; status: string; deployed: number | null; tx_ids: string[] }>();
    for (const t of txs) {
      const e = perAddress.get(t.address) ?? { address: t.address, customer_ref: t.customer_ref, fee_sun: 0, energy_used: 0, moved: 0n, txs: 0, status: t.status, deployed: null, tx_ids: [] };
      e.fee_sun += t.fee_sun ?? 0;
      e.energy_used += t.energy_used ?? 0;
      e.moved += BigInt(t.status === "success" ? (t.amount_moved ?? "0") : "0");
      e.txs++;
      e.status = t.status;
      e.deployed = t.deployed ?? e.deployed;
      e.tx_ids.push(t.tx_id);
      perAddress.set(t.address, e);
    }
    const rows = [...perAddress.values()];
    const totalSun = rows.reduce((s, r) => s + r.fee_sun, 0);
    const swept = rows.filter((r) => r.status === "success").length;
    return {
      payout,
      addresses: rows,
      total_fee_sun: totalSun,
      total_energy: rows.reduce((s, r) => s + r.energy_used, 0),
      total_moved: rows.reduce((s, r) => s + r.moved, 0n),
      swept,
      /** Rounded up, integer sun. */
      fee_per_address_sun: swept > 0 ? Math.ceil(totalSun / swept) : null,
      open: txs.filter((t) => t.status === "signed" || t.status === "broadcast").length,
    };
  }

  /** Marks payouts done once none of their addresses is still queued or in flight. */
  private finishPayouts() {
    const running = this.db.prepare("SELECT id FROM payouts WHERE status = 'running'").all() as { id: string }[];
    for (const { id } of running) {
      const busy =
        this.db.prepare("SELECT 1 FROM invoices WHERE payout_id = ? LIMIT 1").get(id) ??
        this.db.prepare("SELECT 1 FROM deposit_addresses WHERE payout_id = ? LIMIT 1").get(id) ??
        this.db.prepare("SELECT 1 FROM sweep_txs WHERE payout_id = ? AND status IN ('signed','broadcast') LIMIT 1").get(id);
      if (!busy) this.db.prepare("UPDATE payouts SET status = 'done', completed_at = ? WHERE id = ? AND status = 'running'").run(this.now(), id);
    }
  }

  /** Deferred projects with an automatic threshold: start a payout when the held total or address count reaches it. */
  private autoPayouts() {
    const projects = this.db
      .prepare(
        `SELECT id, auto_payout_amount, auto_payout_addresses FROM projects WHERE status = 'active' AND sweep_policy = 'deferred'
           AND (auto_payout_amount IS NOT NULL OR auto_payout_addresses IS NOT NULL)`,
      )
      .all() as { id: string; auto_payout_amount: number | null; auto_payout_addresses: number | null }[];
    for (const p of projects) {
      if (this.runningPayout(p.id)) continue;
      const eligible = this.held(p.id).filter((h) => h.eligible && h.sweep_status !== "queued" && h.sweep_status !== "broadcast");
      if (!eligible.length) continue;
      const total = eligible.reduce((s, h) => s + h.held, 0);
      const reached = (p.auto_payout_amount != null && total >= p.auto_payout_amount) || (p.auto_payout_addresses != null && eligible.length >= p.auto_payout_addresses);
      if (!reached) continue;
      try {
        const payout = this.startPayout(p.id, { trigger: "auto" });
        this.log.info({ projectId: p.id, payoutId: payout.id, addresses: payout.addresses, held: payout.amount_held }, "automatic payout started");
        for (const l of this.payoutListeners) l(payout);
      } catch (err) {
        this.log.warn({ err: String(err), projectId: p.id }, "automatic payout could not start");
      }
    }
  }

  // ------------------------------------------------------------------ one tick (7.3)

  async tick(): Promise<void> {
    if (this.running || !this.chain) return;
    this.running = true;
    try {
      if (this.forwarders.missing().length && this.now() - this.lastFactoryRefresh >= 5 * MIN) {
        this.lastFactoryRefresh = this.now();
        await this.forwarders.refresh();
      }
      await this.resolveOpen();
      await this.recheckDropped();
      this.healFalseSweeps();
      this.autoPayouts();
      if (this.enabled) await this.refreshFeeWallets();
      await this.sendQueued();
      this.finishPayouts();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.error({ err: String(err) }, "sweeper tick failed");
    } finally {
      this.running = false;
    }
  }

  /** Step 1: resolve open transactions from chain receipts. */
  async resolveOpen(): Promise<void> {
    const chain = this.chain;
    if (!chain) return;
    const open = this.db
      .prepare("SELECT * FROM sweep_txs WHERE status IN ('signed','broadcast') ORDER BY created_at")
      .all() as SweepTxRow[];
    const solidTimes = new Map<Network, number>();
    for (const tx of open) {
      const u = this.unitOfTx(tx);
      let st: TxStatus;
      try {
        st = await chain.txStatus(tx.network, tx.tx_id, { factory: u.forwarder_factory!, forwarder: u.pay_address, asset: assetOf(tx.asset) });
      } catch (err) {
        this.log.warn({ err: String(err), txId: tx.tx_id }, "sweep status lookup failed");
        continue;
      }
      if (st.state === "success") this.onSuccess(tx, st);
      else if (st.state === "failed") this.onFailed(tx, st);
      else if (st.state === "unknown") {
        let solid = solidTimes.get(tx.network);
        if (solid === undefined) {
          try {
            solid = await chain.solidTime(tx.network);
          } catch (err) {
            this.log.warn({ err: String(err) }, "could not read the solidified chain time");
            continue;
          }
          solidTimes.set(tx.network, solid);
        }
        // Chain time, not the server clock: a transaction cannot be included after its expiration.
        if (solid > tx.expiration + MIN) this.onDropped(tx);
      }
    }
  }

  /** `dropped` rows are looked up once more an hour later, for the fee accounting (and the books, if one landed). */
  private async recheckDropped(): Promise<void> {
    const chain = this.chain!;
    const rows = this.db
      .prepare("SELECT * FROM sweep_txs WHERE status = 'dropped' AND resolved_at <= ? AND COALESCE(error, '') NOT LIKE '%[rechecked]%' LIMIT 20")
      .all(this.now() - HOUR) as SweepTxRow[];
    for (const tx of rows) {
      const u = this.unitOfTx(tx);
      try {
        const st = await chain.txStatus(tx.network, tx.tx_id, { factory: u.forwarder_factory!, forwarder: u.pay_address, asset: assetOf(tx.asset) });
        if (st.state === "success") this.onSuccess(tx, st);
        else if (st.state === "failed") {
          this.db
            .prepare("UPDATE sweep_txs SET status = 'failed', fee_sun = ?, energy_used = ?, error = ? WHERE tx_id = ? AND status = 'dropped'")
            .run(st.feeSun, st.energyUsed, `${st.reason} [rechecked]`, tx.tx_id);
        } else {
          this.db.prepare("UPDATE sweep_txs SET error = ? WHERE tx_id = ? AND status = 'dropped'").run(`${tx.error ?? "dropped"} [rechecked]`, tx.tx_id);
        }
      } catch (err) {
        this.log.warn({ err: String(err), txId: tx.tx_id }, "re-checking a dropped sweep failed");
      }
    }
  }

  /**
   * Applies a receipt once. Several callers can hold the same stale row (the server tick, the CLI's sweepAndWait,
   * recheckDropped), so the row update is guarded by its status and the unit is re-read inside the transaction.
   */
  private onSuccess(tx: SweepTxRow, st: Extract<TxStatus, { state: "success" }>) {
    const now = this.now();
    // Everything that left the address: what reached the wallet plus the fee that reached the collector.
    const total = st.moved + st.fee;
    const moved = safeNumber(total);
    const fee = safeNumber(st.fee);
    const credited: string[] = [];
    this.db.transaction(() => {
      const prev = (this.db.prepare("SELECT status FROM sweep_txs WHERE tx_id = ?").get(tx.tx_id) as { status: SweepTxRow["status"] } | undefined)?.status;
      const claimed = this.db
        .prepare(
          `UPDATE sweep_txs SET status = 'success', amount_moved = ?, fee_taken = ?, fee_sun = ?, energy_used = ?, resolved_at = ?, error = NULL,
             deployed = ? WHERE tx_id = ? AND status IN ('signed','broadcast','dropped')`,
        )
        .run(total.toString(), st.fee.toString(), st.feeSun, st.energyUsed, now, st.deployed === undefined ? null : st.deployed ? 1 : 0, tx.tx_id);
      if (claimed.changes === 0) return; // already applied by another caller
      const u = this.unitOfTx(tx);
      if (u.kind === "address" && st.deployed !== undefined) this.update(u, "deployed = 1");
      if (tx.reason === "recover" || tx.asset !== u.token_contract) return;
      const ours = u.sweep_tx_id === tx.tx_id && u.sweep_status === "broadcast";
      // A transaction that was written off as dropped and landed after all: the attempts after it read the
      // emptied address and already booked these funds (handleEmpty or the partial-balance correction), so it
      // can only add what the books do not explain yet.
      const credit = prev === "dropped" ? Math.max(0, Math.min(moved, u.amount_received - u.amount_swept)) : moved;
      const feeSql = u.kind === "invoice" ? "fee_paid = MIN(fee_amount, fee_paid + ?)," : "";
      this.db
        .prepare(
          `UPDATE ${tableOf(u.kind)} SET amount_swept = amount_swept + ?, ${feeSql}
             swept_at = CASE WHEN ? > 0 THEN ? ELSE swept_at END, deposit_changed_at = ?,
             sweep_status = CASE WHEN ? THEN 'swept' ELSE sweep_status END,
             sweep_error = CASE WHEN ? THEN NULL ELSE sweep_error END,
             sweep_attempts = CASE WHEN ? THEN 0 ELSE sweep_attempts END,
             sweep_next_attempt_at = CASE WHEN ? THEN NULL ELSE sweep_next_attempt_at END,
             payout_id = CASE WHEN ? THEN NULL ELSE payout_id END,
             sweep_tx_id = CASE WHEN ? > 0 THEN ? ELSE sweep_tx_id END
           WHERE id = ?`,
        )
        .run(credit, ...(u.kind === "invoice" ? [fee] : []), credit, now, now, ours ? 1 : 0, ours ? 1 : 0, ours ? 1 : 0, ours ? 1 : 0, ours ? 1 : 0, credit, tx.tx_id, u.id);
      this.log.info(
        { unit: u.kind, id: u.id, txId: tx.tx_id, moved: st.moved.toString(), fee: st.fee.toString(), credited: credit, feeSun: st.feeSun, deployed: st.deployed },
        "sweep confirmed",
      );
      if (u.kind === "invoice") {
        // Re-queues when more arrived meanwhile (or when a stranger flushed first and this moved nothing).
        this.reconcile(u.id);
        if (credit > 0) credited.push(u.id);
      } else {
        credited.push(...this.creditCustomerInvoices(u.id, credit, tx.tx_id));
        this.reconcileAddress(u.id);
      }
    })();
    for (const id of credited) this.invoices.notify(id, "invoice.swept");
  }

  /**
   * Spreads what a customer-address sweep moved over the invoices whose funds were there, oldest first, and marks
   * each one swept when it is covered. What is left over was unmatched money. Returns the invoices that got credit.
   */
  private creditCustomerInvoices(depositAddressId: string, credit: number, txId: string | null): string[] {
    if (credit <= 0) return [];
    const now = this.now();
    let left = credit;
    const out: string[] = [];
    const rows = this.db
      .prepare("SELECT id, amount_received, amount_swept FROM invoices WHERE deposit_address_id = ? AND amount_received > amount_swept ORDER BY created_at")
      .all(depositAddressId) as { id: string; amount_received: number; amount_swept: number }[];
    for (const r of rows) {
      if (left <= 0) break;
      const part = Math.min(left, r.amount_received - r.amount_swept);
      left -= part;
      const full = r.amount_swept + part >= r.amount_received;
      this.db
        .prepare(
          `UPDATE invoices SET amount_swept = amount_swept + ?, swept_at = ?, sweep_tx_id = ?, sweep_status = CASE WHEN ? THEN 'swept' ELSE sweep_status END,
             sweep_error = CASE WHEN ? THEN NULL ELSE sweep_error END WHERE id = ?`,
        )
        .run(part, now, txId, full ? 1 : 0, full ? 1 : 0, r.id);
      out.push(r.id);
    }
    return out;
  }

  private onFailed(tx: SweepTxRow, st: Extract<TxStatus, { state: "failed" }>) {
    this.db.transaction(() => {
      const claimed = this.db
        .prepare("UPDATE sweep_txs SET status = 'failed', fee_sun = ?, energy_used = ?, error = ?, resolved_at = ? WHERE tx_id = ? AND status IN ('signed','broadcast')")
        .run(st.feeSun, st.energyUsed, st.reason, this.now(), tx.tx_id);
      if (claimed.changes === 0) return;
      const u = this.unitOfTx(tx);
      if (tx.reason !== "recover" && u.sweep_tx_id === tx.tx_id && u.sweep_status === "broadcast") {
        this.countedFailure(u, `sweep transaction failed: ${st.reason}`);
      }
    })();
  }

  private onDropped(tx: SweepTxRow) {
    let dropped = false;
    this.db.transaction(() => {
      const claimed = this.db
        .prepare("UPDATE sweep_txs SET status = 'dropped', error = 'expired without being included', resolved_at = ? WHERE tx_id = ? AND status IN ('signed','broadcast')")
        .run(this.now(), tx.tx_id);
      if (claimed.changes === 0) return;
      dropped = true;
      const u = this.unitOfTx(tx);
      if (tx.reason !== "recover" && u.sweep_tx_id === tx.tx_id && u.sweep_status === "broadcast") {
        this.countedFailure(u, "sweep transaction expired without being included", 0);
      }
    })();
    if (dropped) this.log.warn({ invoiceId: tx.invoice_id, depositAddressId: tx.deposit_address_id, txId: tx.tx_id }, "sweep transaction dropped; it will be rebuilt");
  }

  /** attempts + 1, then the backoff schedule, then `failed` (waits for a human). */
  private countedFailure(stale: Pick<SweepUnit, "kind" | "id">, error: string, delayOverrideMs?: number) {
    const u = this.unit(stale.kind, stale.id)!;
    const attempts = u.sweep_attempts + 1;
    const failed = attempts >= MAX_SWEEP_ATTEMPTS;
    const next = failed ? null : this.now() + (delayOverrideMs ?? SWEEP_BACKOFF_MS[attempts - 1]!);
    this.update(u, `sweep_status = ?, sweep_attempts = ?, sweep_next_attempt_at = ?, sweep_error = ?${failed ? ", payout_id = NULL" : ""}`, failed ? "failed" : "queued", attempts, next, error);
    if (failed) this.mirror(u, "failed", error);
    this.lastError = error;
    this.log[failed ? "error" : "warn"]({ unit: u.kind, id: u.id, attempts, error }, failed ? "sweep failed; needs a human" : "sweep attempt failed");
  }

  /** Not a failure (waiting for a top-up, the budget, solidification): attempts unchanged. */
  private wait(u: Pick<SweepUnit, "kind" | "id">, error: string, delayMs: number) {
    this.update(u, "sweep_next_attempt_at = ?, sweep_error = ?", this.now() + delayMs, error);
  }

  /** Step 2: send queued sweeps. */
  private async sendQueued(): Promise<void> {
    const now = this.now();
    const due = [
      ...(this.db
        .prepare("SELECT 'invoice' AS kind, * FROM invoices WHERE sweep_status = 'queued' AND sweep_next_attempt_at <= ? AND deposit_address_id IS NULL ORDER BY sweep_next_attempt_at LIMIT ?")
        .all(now, SWEEPS_PER_TICK) as SweepUnit[]),
      ...(this.db
        .prepare(`${ADDRESS_UNIT_SQL} WHERE sweep_status = 'queued' AND sweep_next_attempt_at <= ? ORDER BY sweep_next_attempt_at LIMIT ?`)
        .all(now, SWEEPS_PER_TICK) as SweepUnit[]),
    ]
      .sort((a, b) => (a.sweep_next_attempt_at ?? 0) - (b.sweep_next_attempt_at ?? 0))
      .slice(0, SWEEPS_PER_TICK);
    for (const u of due) {
      try {
        await this.attempt(u, {});
      } catch (err) {
        this.log.error({ err: String(err), unit: u.kind, id: u.id }, "sweep attempt crashed");
        this.countedFailure(u, err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** One sweep attempt for the unit's token. Returns the transaction id when one was signed and sent. */
  private async attempt(inv: SweepUnit, opts: { exempt?: boolean }): Promise<string | undefined> {
    const chain = this.chain;
    if (isLegacy(inv)) {
      this.update(inv, "sweep_status = 'skipped', sweep_error = ?, sweep_next_attempt_at = NULL, payout_id = NULL", LEGACY_MESSAGE);
      this.overrides.delete(inv.id);
      return undefined;
    }
    if (!chain?.feePayerFor(inv.network)) {
      this.wait(inv, "FEE_PAYER_PRIVATE_KEY is not set", 5 * MIN);
      return undefined;
    }
    const asset: Asset = { kind: "token", contract: inv.token_contract };
    const req = this.request(inv, asset);

    // Solidified balance: nothing is sent before the money is final at the node we ask.
    let balance: bigint;
    try {
      [balance] = (await chain.balances({ network: inv.network, factory: inv.forwarder_factory!, token: inv.token_contract, holders: [inv.pay_address], solid: true })) as [bigint];
    } catch (err) {
      this.wait(inv, `could not read the deposit balance: ${(err as Error).message}`, MIN);
      return undefined;
    }
    if (balance === 0n) return this.handleEmpty(inv, chain);
    this.zeroSeenAt.delete(inv.id);

    let current = inv;
    const outstanding = inv.amount_received - inv.amount_swept;
    const B = safeNumber(balance);
    if (B < outstanding) {
      if (this.mayBeUnsolidified(inv)) {
        this.wait(inv, "waiting for the latest transfer to solidify", 15 * SEC);
        return undefined;
      }
      // The chain is right: someone else flushed part of it. Correct the books and sweep what is there.
      this.update(inv, "amount_swept = amount_received - ?", B);
      // Whoever flushed may have paid the fee already: ask the address itself.
      await this.syncFeePaid(inv, chain);
      current = this.unit(inv.kind, inv.id)!;
      this.log.warn({ unit: inv.kind, id: inv.id, balance: B, outstanding }, "deposit balance below the books; corrected");
    }

    const override = this.overrides.get(inv.id) ?? (current.payout_id ? "manual" : undefined);
    const { min } = sweepMinimums(this.config, inv.network);
    const minimum = override === "forced" ? 1 : override === "manual" ? min : this.automaticMinimum(current);
    // Dust rule: the contract takes the fee only from a balance larger than it. Sweeping less would cost the fee
    // wallet TRX and collect nothing, so such a balance stays where it is until more arrives or an admin forces it.
    const dust = override !== "forced" && B <= feeDue(current);
    if (B < minimum || dust) {
      this.update(inv, "sweep_status = 'skipped', sweep_error = ?, sweep_next_attempt_at = NULL, payout_id = NULL", B < minimum ? HELD_MESSAGE : HELD_FEE_MESSAGE);
      this.mirror(inv, "skipped", B < minimum ? HELD_MESSAGE : HELD_FEE_MESSAGE);
      this.overrides.delete(inv.id);
      return undefined;
    }

    const est = await chain.estimateFlush(req);
    if (!est.ok) {
      this.countedFailure(inv, `dry run reverted: ${est.reason}`);
      return undefined;
    }
    // Never send a flush that moves nothing: on an undeployed address it would pay for a deployment.
    if (est.amount + est.fee === 0n) return this.handleEmpty(inv, chain);
    // The contract cannot take more than the fee bound into the address; a dry run that says otherwise is a lie.
    if (est.fee > BigInt(current.fee_amount)) {
      this.countedFailure(inv, `dry run reports a fee of ${est.fee} base units, more than the ${current.fee_amount} bound into this address`);
      return undefined;
    }
    if (est.fee === 0n && feeDue(current) > 0 && B > feeDue(current)) {
      // The books expect a fee and the chain takes none: someone flushed (and paid it) before, or the collector
      // cannot receive. Either way the wallet's funds are not held back for it.
      await this.syncFeePaid(current, chain);
      current = this.unit(inv.kind, inv.id)!;
      if (feeDue(current) > 0) this.log.warn({ invoiceId: inv.id, collector: current.fee_collector }, "the sweep would collect no fee although one is owed (the collector cannot receive?)");
    }

    const feeLimitSun = this.feeLimit(est.energy, est.energyPriceSun);
    if (feeLimitSun === undefined) {
      this.countedFailure(inv, `estimated fee ${trx(est.energy * est.energyPriceSun)} TRX exceeds the cap of ${trx(this.config.forwarder.sweepFeeLimitSun)} TRX`);
      return undefined;
    }

    if (!opts.exempt) {
      const budget = this.config.forwarder.projectDailyBudgetSun;
      if (budget > 0) {
        const spent = this.spentToday(inv.project_id, est.energyPriceSun);
        if (spent + feeLimitSun > budget) {
          this.budgetHits.set(inv.project_id, this.now());
          this.wait(inv, `daily sweep budget reached (${trx(spent)} of ${trx(budget)} TRX)`, 15 * MIN);
          return undefined;
        }
      }
    }

    let fw: FeeWalletStatus;
    try {
      fw = await chain.feeWallet(inv.network);
    } catch (err) {
      this.wait(inv, `could not read the fee wallet: ${(err as Error).message}`, MIN);
      return undefined;
    }
    this.feeWallets.set(inv.network, fw);
    const needed = feeLimitSun + BANDWIDTH_RESERVE_SUN;
    if (fw.balanceSun + fw.energyAvailable * est.energyPriceSun < needed) {
      this.wait(inv, `fee wallet ${fw.address} has ${trx(fw.balanceSun)} TRX, needs about ${trx(needed)}`, 5 * MIN);
      return undefined;
    }

    let prepared;
    try {
      prepared = await chain.prepareFlush(req, feeLimitSun);
    } catch (err) {
      if (err instanceof TxVerificationError) {
        this.log.error({ err: err.message, unit: inv.kind, id: inv.id }, "the node returned a transaction we did not ask for; nothing was signed");
        this.countedFailure(inv, `transaction verification failed: ${err.message}`);
      } else if (err instanceof TronRpcError && err.retryable) {
        this.wait(inv, `building the transaction failed: ${err.message}`, MIN);
      } else {
        this.countedFailure(inv, `building the transaction failed: ${(err as Error).message}`);
      }
      return undefined;
    }

    const reason: SweepTxRow["reason"] = current.payout_id
      ? "payout"
      : override
        ? "manual"
        : current.kind === "address"
          ? "paid"
          : current.status === "paid" && current.amount_swept === 0
            ? "paid"
            : "stray";
    this.db.transaction(() => {
      this.insertTx(current, prepared, asset, reason, est.amount + est.fee);
      this.update(inv, "sweep_status = 'broadcast', sweep_tx_id = ?, sweep_error = NULL", prepared.txId);
      this.mirror(inv, "broadcast", null);
    })();
    this.overrides.delete(inv.id);
    await this.send(current, prepared.txId, () => chain.broadcast(inv.network, prepared), true);
    return prepared.txId;
  }

  /** The newest confirmed transfer of the unit may not be solidified at the node the lens asks yet. */
  private mayBeUnsolidified(u: Pick<SweepUnit, "kind" | "id">): boolean {
    const newest = (
      this.db.prepare(`SELECT MAX(block_timestamp) AS t FROM transfers WHERE ${txColumn(u.kind)} = ? AND confirmed = 1`).get(u.id) as { t: number | null }
    ).t;
    return newest != null && this.now() < newest + SOLIDIFY_GRACE_MS;
  }

  /**
   * The address reads 0 although the books expect funds. Writing down "someone else flushed it" needs a history
   * scan after the first zero reading, and, while the newest confirmed transfer may still be unsolidified at the
   * node we ask, a head-state reading of 0 as well: a lagging solidity node reads exactly 0 for a fresh payment.
   */
  private async handleEmpty(inv: SweepUnit, chain: ForwarderChain): Promise<undefined> {
    const seen = this.zeroSeenAt.get(inv.id);
    if (seen !== undefined && inv.deposit_scanned_at != null && inv.deposit_scanned_at >= seen) {
      if (this.mayBeUnsolidified(inv)) {
        let head: bigint | undefined;
        try {
          [head] = (await chain.balances({ network: inv.network, factory: inv.forwarder_factory!, token: inv.token_contract, holders: [inv.pay_address], solid: false })) as [bigint];
        } catch (err) {
          this.log.warn({ err: String(err), unit: inv.kind, id: inv.id }, "could not read the head-state deposit balance");
        }
        if (head !== 0n) {
          this.wait(inv, "waiting for the latest transfer to solidify", 15 * SEC);
          return undefined;
        }
      }
      // Flush is permissionless and pays only the destination (and the bound fee): someone else swept it.
      await this.syncFeePaid(inv, chain);
      this.zeroSeenAt.delete(inv.id);
      this.overrides.delete(inv.id);
      const fresh = this.unit(inv.kind, inv.id)!;
      const credit = Math.max(0, fresh.amount_received - fresh.amount_swept);
      this.update(
        inv,
        `amount_swept = MAX(amount_swept, amount_received), sweep_status = 'swept', swept_at = ?, sweep_error = NULL,
           sweep_tx_id = NULL, sweep_attempts = 0, sweep_next_attempt_at = NULL, payout_id = NULL`,
        this.now(),
      );
      this.log.info({ unit: inv.kind, id: inv.id }, "deposit address was flushed by someone else");
      if (inv.kind === "invoice") this.invoices.notify(inv.id, "invoice.swept");
      else for (const id of this.creditCustomerInvoices(inv.id, credit, null)) this.invoices.notify(id, "invoice.swept");
      return undefined;
    }
    if (seen === undefined) this.zeroSeenAt.set(inv.id, this.now());
    this.update(inv, "deposit_changed_at = ?", this.now());
    this.wait(inv, "the address reads empty; checking its history", 15 * SEC);
    return undefined;
  }

  /**
   * Self-healing for "flushed by someone else" (sweep_tx_id NULL) that the chain contradicts: the watcher's lens
   * still sees more at the address than the books leave there, long after it was marked swept. The books are
   * reopened for what is there and the sweep runs again. Funds can only ever reach the destination, so at worst
   * this costs one more sweep.
   */
  private healFalseSweeps(): void {
    const now = this.now();
    for (const kind of ["invoice", "address"] as const) {
      const rows = this.db
        .prepare(
          `SELECT id, amount_received, amount_swept, deposit_balance FROM ${tableOf(kind)}
           WHERE ${kind === "invoice" ? "deposit_mode = 'forwarder' AND deposit_address_id IS NULL AND" : ""} sweep_status = 'swept' AND sweep_tx_id IS NULL
             AND deposit_balance > amount_received - amount_swept AND amount_swept > 0
             AND COALESCE(swept_at, 0) < ? AND COALESCE(deposit_changed_at, 0) < ?`,
        )
        .all(now - HEAL_AFTER_MS, now - 5 * MIN) as { id: string; amount_received: number; amount_swept: number; deposit_balance: number }[];
      for (const r of rows) {
        const swept = Math.max(0, r.amount_received - r.deposit_balance);
        if (swept >= r.amount_swept) continue;
        this.update({ kind, id: r.id }, "amount_swept = ?, sweep_status = NULL, sweep_error = NULL", swept);
        this.log.warn({ unit: kind, id: r.id, balance: r.deposit_balance, amountSwept: r.amount_swept, corrected: swept }, "deposit address still holds funds after it was marked swept; sweeping again");
        if (kind === "invoice") this.reconcile(r.id);
        else this.reconcileAddress(r.id);
      }
    }
  }

  /** clamp(ceil(energy × 1.3) × price, 1 TRX, cap), integers only. Undefined when the estimate alone exceeds the cap. */
  private feeLimit(energy: number, price: number): number | undefined {
    const cap = this.config.forwarder.sweepFeeLimitSun;
    if (energy * price > cap) return undefined;
    const padded = Math.floor((energy * 13 + 9) / 10) * price;
    return Math.min(cap, Math.max(MIN_FEE_LIMIT_SUN, padded));
  }

  private spentToday(projectId: string, energyPriceSun: number): number {
    return (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(CASE
             WHEN status IN ('signed','broadcast') THEN fee_limit_sun
             WHEN status IN ('success','failed') THEN MAX(COALESCE(fee_sun, 0), COALESCE(energy_used, 0) * ?)
             ELSE 0 END), 0) AS spent
           FROM sweep_txs WHERE project_id = ? AND created_at >= ?`,
        )
        .get(energyPriceSun, projectId, this.now() - 24 * HOUR) as { spent: number }
    ).spent;
  }

  /** The flush for a unit, built only from its snapshot: these terms are what its address was derived from. */
  private request(inv: SweepUnit, asset: Asset): FlushRequest {
    if (!inv.forwarder_factory || !inv.forwarder_destination || !inv.forwarder_salt) throw new Error(`${inv.kind} ${inv.id} has no forwarder snapshot`);
    if (isLegacy(inv)) throw new Error(`${inv.kind} ${inv.id}: ${LEGACY_MESSAGE}`);
    const hasFee = inv.fee_amount > 0;
    if (hasFee && !inv.fee_collector) throw new Error(`invoice ${inv.id} has a fee but no fee collector`);
    return {
      network: inv.network,
      factory: inv.forwarder_factory,
      destination: inv.forwarder_destination,
      collector: hasFee ? inv.fee_collector : null,
      feeToken: hasFee ? inv.token_contract : null,
      fee: BigInt(inv.fee_amount),
      salt: inv.forwarder_salt,
      asset,
    };
  }

  /**
   * Reads what the deposit address has paid its collector (the factory's fee lens, solidified) and raises the books
   * to it. Used when someone else flushed the address. Never lowers fee_paid and never throws.
   */
  private async syncFeePaid(inv: SweepUnit, chain: ForwarderChain): Promise<void> {
    if (inv.kind !== "invoice" || inv.fee_amount <= 0 || inv.fee_paid >= inv.fee_amount || !inv.forwarder_factory) return;
    try {
      const [paid = 0n] = await chain.feesPaid({ network: inv.network, factory: inv.forwarder_factory, forwarders: [inv.pay_address], solid: true });
      const value = Math.min(inv.fee_amount, safeNumber(paid));
      if (value > 0) this.db.prepare("UPDATE invoices SET fee_paid = MAX(fee_paid, ?) WHERE id = ?").run(value, inv.id);
    } catch (err) {
      this.log.warn({ err: String(err), invoiceId: inv.id }, "could not read the fee paid by a deposit address");
    }
  }

  private insertTx(u: SweepUnit, prepared: { txId: string; expiration: number; feeLimitSun: number }, asset: Asset, reason: SweepTxRow["reason"], expected: bigint) {
    this.db
      .prepare(
        `INSERT INTO sweep_txs (tx_id, invoice_id, deposit_address_id, payout_id, project_id, network, asset, reason, status, amount_expected,
           fee_limit_sun, expiration, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?, ?, ?, ?)`,
      )
      .run(
        prepared.txId,
        u.kind === "invoice" ? u.id : null,
        u.kind === "address" ? u.id : null,
        reason === "recover" ? null : u.payout_id,
        u.project_id,
        u.network,
        assetKey(asset),
        reason,
        expected.toString(),
        prepared.feeLimitSun,
        prepared.expiration,
        this.now(),
      );
  }

  /** Step 9: broadcast. Accepted → broadcast; fate unknown → stays signed (step 1 decides); rejected → failed. */
  private async send(u: SweepUnit, txId: string, broadcast: () => Promise<void>, counted: boolean) {
    try {
      await broadcast();
      this.db.prepare("UPDATE sweep_txs SET status = 'broadcast' WHERE tx_id = ? AND status = 'signed'").run(txId);
      this.log.info({ unit: u.kind, id: u.id, txId }, "sweep broadcast");
    } catch (err) {
      if (err instanceof TronRpcError && err.retryable) {
        this.log.warn({ unit: u.kind, id: u.id, txId, err: err.message }, "sweep broadcast outcome unknown; waiting for its expiration");
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.db.transaction(() => {
        this.db.prepare("UPDATE sweep_txs SET status = 'failed', error = ?, resolved_at = ? WHERE tx_id = ?").run(message, this.now(), txId);
        if (counted) this.countedFailure(u, `broadcast rejected: ${message}`);
      })();
      if (!counted) throw new InvoiceError(`Broadcast rejected: ${message}`, 502, "broadcast_rejected");
    }
  }

  private requireChain(network: Network): ForwarderChain {
    if (!this.chain?.feePayerFor(network)) throw new InvoiceError("FEE_PAYER_PRIVATE_KEY is not set on the server.", 409, "no_fee_payer");
    return this.chain;
  }

  // ------------------------------------------------------------------ monitoring (7.6)

  private async refreshFeeWallets() {
    const networks = this.db.prepare("SELECT DISTINCT network FROM invoices WHERE deposit_mode = 'forwarder'").all() as { network: Network }[];
    for (const { network } of networks) {
      if (!this.chain!.feePayerFor(network)) continue;
      try {
        const fw = await this.chain!.feeWallet(network);
        const before = this.feeWallets.get(network)?.level;
        this.feeWallets.set(network, fw);
        if (before !== fw.level && fw.level !== "ok") {
          this.log[fw.level === "empty" ? "error" : "warn"]({ network, address: fw.address, balanceTrx: trx(fw.balanceSun) }, `fee wallet is ${fw.level}`);
        }
      } catch (err) {
        this.log.warn({ err: String(err), network }, "could not read the fee wallet");
      }
    }
  }

  /** Fee wallet status per network from the last tick (no network call). */
  feeWalletStatus(network: Network): FeeWalletStatus | undefined {
    return this.feeWallets.get(network);
  }

  budgetExhausted(projectId: string): boolean {
    const at = this.budgetHits.get(projectId);
    return at !== undefined && this.now() - at < 20 * MIN;
  }

  /** The sweep transactions behind an invoice: its own address's, or its customer address's. */
  sweepTxs(invoiceId: string): SweepTxRow[] {
    const inv = this.invoices.get(invoiceId);
    if (inv?.deposit_address_id) {
      return this.db.prepare("SELECT * FROM sweep_txs WHERE deposit_address_id = ? ORDER BY created_at").all(inv.deposit_address_id) as SweepTxRow[];
    }
    return this.db.prepare("SELECT * FROM sweep_txs WHERE invoice_id = ? ORDER BY created_at").all(invoiceId) as SweepTxRow[];
  }

  counts(filter?: { network?: Network; projectId?: string }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.network) {
      where.push("network = ?");
      params.push(filter.network);
    }
    if (filter?.projectId) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    const extra = where.length ? ` AND ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT s, COUNT(*) AS n, MIN(next) AS oldest FROM (
           SELECT sweep_status AS s, sweep_next_attempt_at AS next FROM invoices WHERE deposit_mode = 'forwarder' AND deposit_address_id IS NULL${extra}
           UNION ALL
           SELECT sweep_status AS s, sweep_next_attempt_at AS next FROM deposit_addresses WHERE 1 = 1${extra}
         ) GROUP BY s`,
      )
      .all(...params, ...params) as { s: string | null; n: number; oldest: number | null }[];
    const by = Object.fromEntries(rows.map((r) => [r.s ?? "none", r]));
    return {
      queued: by.queued?.n ?? 0,
      in_flight: by.broadcast?.n ?? 0,
      failed: by.failed?.n ?? 0,
      held: by.skipped?.n ?? 0,
      oldestQueued: by.queued?.oldest ?? null,
    };
  }

  /**
   * What a project member may see: counts and budget state of their own projects only. No last error, no other
   * tenants' project ids, no fee wallet balances (those stay in the admin-only health()).
   */
  summaryFor(projectIds: string[]) {
    const total = { queued: 0, in_flight: 0, failed: 0, held: 0 };
    let oldest: number | null = null;
    for (const projectId of projectIds) {
      const c = this.counts({ projectId });
      total.queued += c.queued;
      total.in_flight += c.in_flight;
      total.failed += c.failed;
      total.held += c.held;
      if (c.oldestQueued != null && (oldest == null || c.oldestQueued < oldest)) oldest = c.oldestQueued;
    }
    const overdue = oldest != null && oldest < this.now() - 30 * MIN;
    return {
      enabled: this.enabled,
      ok: total.failed === 0 && !overdue,
      ...total,
      budget_exhausted: projectIds.filter((p) => this.budgetExhausted(p)),
    };
  }

  health(): SweeperHealth {
    const c = this.counts();
    const now = this.now();
    const budget = [...this.budgetHits.keys()].filter((p) => this.budgetExhausted(p));
    const wallets = [...this.feeWallets.entries()];
    const overdue = c.oldestQueued != null && c.oldestQueued < now - 30 * MIN;
    const feePayer = this.chain?.feePayer;
    return {
      enabled: this.enabled,
      ok: c.failed === 0 && !overdue && !wallets.some(([, w]) => w.level === "empty"),
      queued: c.queued,
      in_flight: c.in_flight,
      failed: c.failed,
      held: c.held,
      budget_exhausted: budget,
      oldest_queued_at: c.oldestQueued != null ? new Date(c.oldestQueued).toISOString() : null,
      last_error: this.lastError,
      fee_wallet: feePayer
        ? {
            address: feePayer,
            networks: Object.fromEntries(
              wallets.map(([n, w]) => [n, { balance_trx: trx(w.balanceSun), energy_available: w.energyAvailable, level: w.level }]),
            ),
          }
        : null,
    };
  }
}

/** Deposit addresses of an older contract generation: this build cannot flush them. */
function isLegacy(inv: Pick<SweepUnit, "forwarder_version">): boolean {
  return inv.forwarder_version !== FORWARDER_VERSION;
}

/** What the deposit address still owes its fee collector (base units). Customer addresses never owe one. */
function feeDue(inv: Pick<SweepUnit, "fee_amount" | "fee_paid">): number {
  return Math.max(0, inv.fee_amount - inv.fee_paid);
}
