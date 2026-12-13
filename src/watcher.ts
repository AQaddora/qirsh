import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { LATE_SETTLEMENT_WINDOW_MS, type InvoiceRow, type InvoiceService } from "./invoices.js";
import { unitsFromChain } from "./money.js";
import type { DepositAddressRow } from "./forwarders.js";
import type { ProjectService } from "./projects.js";
import type { ForwarderChain } from "./tron/forwarder-chain.js";
import type { Trc20Transfer, TransferSource } from "./tron/trongrid.js";

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Re-scan this far behind the cursor each poll; transfers are de-duplicated by id. */
const CURSOR_OVERLAP_MS = 10 * 60_000;
/** Solidification takes ~1 min; never move the cursor closer to "now" than this. */
const CONFIRMATION_LAG_MS = 3 * 60_000;
/** Persisted scan position per wallet: each poll reads confirmed transfers from (cursor - overlap). */
const cursorKey = (w: Wallet) => `watcher.cursor:${w.network}:${w.address}`;

// --- forwarder deposit addresses (design section 6.3)
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Unconfirmed transfers count towards amount_detected for this long after they were first seen. */
const UNCONFIRMED_WINDOW_MS = 30 * MIN;
/** Holders per lens call. */
const LENS_CHUNK = 100;
/** History scans of deposit addresses per tick. */
const MAX_DEPOSIT_SCANS = 40;
/** Lens cadence of the slower tiers (the hot tier is read every tick). */
const TIER_INTERVAL_MS = { warm: 5 * MIN, cold: 6 * HOUR, archive: DAY } as const;
type Tier = "hot" | "warm" | "cold" | "archive";
/** When an invoice became terminal (paid or expired). */
const TERMINAL_AT = "(CASE WHEN status = 'paid' THEN paid_at WHEN status = 'expired' THEN expires_at END)";

export interface Wallet {
  network: Network;
  address: string;
  tokenContract: string;
}

/** Picks the chain data source for a network. */
export type SourceResolver = (network: Network) => TransferSource;

export type AssignResult = { ok: true } | { ok: false; code: "not_found" | "invalid_state" | "needs_confirmation"; message: string };

/**
 * Polls the chain for incoming transfers to every project wallet and settles
 * invoices. Only *confirmed* (solidified) transfers mark an invoice paid;
 * unconfirmed ones just move it to `confirming` so the checkout can react fast.
 *
 * Confirmed transfers are read from a persisted cursor, so every transfer to the
 * address is recorded exactly once even after downtime or during bursts larger
 * than one TronGrid fetch: the watcher simply catches up over several polls.
 */
export class PaymentWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly startedAt: number;
  private lastSuccessAt?: number;
  private lastError?: { message: string; at: number };
  private catchingUp = false;
  private depositListeners: ((invoiceId: string) => void)[] = [];
  private addressListeners: ((depositAddressId: string) => void)[] = [];
  /** Flushes already seen arriving at a wallet (they are re-read for the cursor overlap). */
  private seenFlushArrivals = new Set<string>();

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly invoices: InvoiceService,
    private readonly projects: ProjectService,
    private readonly sourceFor: SourceResolver,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    /** Forwarder lens and receipts. Always set in the running server (it needs no key); optional for amount-only tests. */
    private readonly chain?: ForwarderChain,
  ) {
    this.startedAt = now();
  }

  /** Called whenever a deposit address's books change (new transfer, flush seen at the wallet). The sweeper listens. */
  onDepositChange(listener: (invoiceId: string) => void) {
    this.depositListeners.push(listener);
  }

  /** Same for a customer's reusable deposit address. */
  onAddressChange(listener: (depositAddressId: string) => void) {
    this.addressListeners.push(listener);
  }

  private addressChanged(depositAddressId: string) {
    for (const l of this.addressListeners) {
      try {
        l(depositAddressId);
      } catch (err) {
        this.log.error({ err: String(err), depositAddressId }, "deposit address change listener failed");
      }
    }
  }

  private depositChanged(invoiceId: string) {
    for (const l of this.depositListeners) {
      try {
        l(invoiceId);
      } catch (err) {
        this.log.error({ err: String(err), invoiceId }, "deposit change listener failed");
      }
    }
  }

  start() {
    const loop = async () => {
      await this.tick();
      // Poll again right away while catching up on a backlog.
      this.timer = setTimeout(loop, this.catchingUp ? 250 : this.config.pollIntervalMs);
      this.timer.unref?.();
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * Healthy unless polling has been failing for longer than 5 poll intervals
   * (min. 2 minutes). Used by /health so Docker and uptime monitors notice a
   * dead TronGrid connection instead of silently missing payments.
   */
  health() {
    const reference = this.lastSuccessAt ?? this.startedAt;
    const staleAfter = Math.max(5 * this.config.pollIntervalMs, 120_000);
    const failing = this.lastError !== undefined && this.lastError.at > reference;
    return {
      ok: !(failing && this.now() - reference > staleAfter),
      last_poll_at: this.lastSuccessAt ? new Date(this.lastSuccessAt).toISOString() : null,
      last_error: failing ? this.lastError!.message : null,
      catching_up: this.catchingUp,
      deposits_unreconciled: this.unreconciledDeposits(),
    };
  }

  /** Deposit addresses whose balance the books have not explained for more than 30 minutes (informational). */
  private unreconciledDeposits(): number {
    const unexplained = `deposit_balance <> amount_received - amount_swept AND COALESCE(sweep_status, '') <> 'broadcast'
             AND COALESCE(deposit_changed_at, created_at) < @since`;
    return (
      this.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM invoices WHERE deposit_mode = 'forwarder' AND deposit_address_id IS NULL AND ${unexplained})
                + (SELECT COUNT(*) FROM deposit_addresses WHERE ${unexplained}) AS n`,
        )
        .get({ since: this.now() - 30 * MIN }) as { n: number }
    ).n;
  }

  /** Wallets to poll: every active project's wallet, plus any wallet that still has settleable invoices. */
  wallets(): Wallet[] {
    const all = new Map<string, Wallet>();
    for (const p of this.projects.list()) {
      if (p.status !== "active") continue;
      const w = { network: p.network, address: p.merchant_address, tokenContract: this.config.networks[p.network].token.contract };
      all.set(`${w.network}:${w.address}:${w.tokenContract}`, w);
    }
    for (const w of this.invoices.walletsWithSettleableInvoices()) all.set(`${w.network}:${w.address}:${w.tokenContract}`, w);
    return [...all.values()];
  }

  /** One polling pass over all wallets. Safe to call concurrently; overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let failure: unknown;
    let backlog = false;
    try {
      for (const wallet of this.wallets()) {
        try {
          if (await this.pollWallet(wallet)) backlog = true;
        } catch (err) {
          failure ??= err;
          this.log.error({ err: String(err), network: wallet.network, address: wallet.address }, "polling a wallet failed");
        }
      }
      this.catchingUp = backlog;
      if (this.chain) {
        try {
          await this.pollDeposits();
        } catch (err) {
          failure ??= err;
          this.log.error({ err: String(err) }, "polling deposit addresses failed");
        }
      }
      this.invoices.expireOverdue();
      if (failure) throw failure;
      this.lastSuccessAt = this.now();
    } catch (err) {
      this.lastError = { message: err instanceof Error ? err.message : String(err), at: this.now() };
      this.log.error({ err: String(err) }, "payment watcher tick failed");
    } finally {
      this.running = false;
    }
  }

  /** Polls one wallet. Returns true when a backlog remains (more transfers than one fetch). */
  private async pollWallet(wallet: Wallet): Promise<boolean> {
    const source = this.sourceFor(wallet.network);
    const base = { address: wallet.address, tokenContract: wallet.tokenContract };

    if (this.invoices.hasOpenInvoices(wallet.address, wallet.tokenContract)) {
      const unconfirmed = await source
        .incomingTransfers({ ...base, minTimestamp: this.now() - 30 * 60_000, confirmed: false })
        .catch((err) => {
          this.log.warn({ err: String(err) }, "unconfirmed transfer lookup failed");
          return { transfers: [] as Trc20Transfer[], complete: true };
        });
      for (const t of unconfirmed.transfers) this.process(wallet, t, false);
    }

    const cursor = this.getCursor(wallet) ?? this.now() - LATE_SETTLEMENT_WINDOW_MS;
    const page = await source.incomingTransfers({ ...base, minTimestamp: cursor - CURSOR_OVERLAP_MS, confirmed: true });
    for (const t of page.transfers) this.process(wallet, t, true);

    const newest = page.transfers.reduce((m, t) => Math.max(m, t.blockTimestamp), cursor - CURSOR_OVERLAP_MS);
    if (!page.complete) {
      // Next scan starts just before the newest transfer seen (it is re-read and de-duplicated).
      this.setCursor(wallet, Math.max(cursor, newest - 1 + CURSOR_OVERLAP_MS));
      this.log.warn({ address: wallet.address, scannedUntil: new Date(newest).toISOString() }, "transfer backlog: catching up");
      return true;
    }
    // Everything older than the confirmation lag has been seen; the overlap covers stragglers.
    this.setCursor(wallet, Math.max(cursor, this.now() - CONFIRMATION_LAG_MS));
    return false;
  }

  /**
   * Manual reconciliation: settle an invoice with a confirmed transfer that the
   * automatic matcher could not place (e.g. the customer sent a rounded amount).
   * Underpayments and transfers outside the invoice window need `force`.
   */
  assignTransfer(projectId: string, transferId: string, invoiceId: string, force = false): AssignResult {
    let attachedTo: string | undefined;
    const result = this.db.transaction((): AssignResult => {
      const t = this.db.prepare("SELECT * FROM transfers WHERE id = ?").get(transferId) as
        | {
            tx_id: string;
            from_address: string;
            to_address: string;
            network: string;
            amount: number;
            block_timestamp: number;
            confirmed: number;
            invoice_id: string | null;
            deposit_address_id: string | null;
          }
        | undefined;
      const inv = this.invoices.get(invoiceId);
      if (t?.deposit_address_id) {
        const r = this.attachReceipt(projectId, { ...t, deposit_address_id: t.deposit_address_id }, transferId, inv, force);
        if (r.ok) attachedTo = t.deposit_address_id;
        return r;
      }
      // A transfer can only settle an invoice of the same project, paid to the same wallet.
      if (inv?.deposit_mode === "forwarder") {
        return { ok: false, code: "invalid_state", message: "This invoice has its own deposit address. Use Accept instead." };
      }
      if (!t || !inv || inv.project_id !== projectId || t.to_address !== inv.pay_address || t.network !== inv.network) {
        return { ok: false, code: "not_found", message: "Transfer not found for this invoice's wallet." };
      }
      if (!t) return { ok: false, code: "not_found", message: "Transfer not found." };
      if (!t.confirmed) return { ok: false, code: "invalid_state", message: "Transfer is not confirmed yet." };
      if (t.invoice_id) return { ok: false, code: "invalid_state", message: "Transfer is already assigned." };
      if (inv.status === "paid") return { ok: false, code: "invalid_state", message: "Invoice not found or already paid." };
      if (!force) {
        const warnings: string[] = [];
        if (t.amount < inv.amount_base) warnings.push("the transfer is less than the invoice amount");
        if (t.block_timestamp < inv.created_at - 120_000 || t.block_timestamp > inv.expires_at) {
          warnings.push("the transfer was sent outside the invoice's payment window");
        }
        if (warnings.length) {
          return { ok: false, code: "needs_confirmation", message: `Check before assigning: ${warnings.join(" and ")}. Send force=true to assign anyway.` };
        }
      }
      const paid = this.invoices.markPaid(invoiceId, t.tx_id, t.from_address, { amountPaid: t.amount, manual: true });
      if (!paid) return { ok: false, code: "invalid_state", message: "Invoice not found or already paid." };
      this.db.prepare("UPDATE transfers SET invoice_id = ? WHERE id = ?").run(invoiceId, transferId);
      this.log.info({ invoiceId, txId: t.tx_id }, "transfer manually assigned");
      return { ok: true };
    })();
    if (attachedTo) this.addressChanged(attachedTo);
    return result;
  }

  /**
   * Attaches an unmatched receipt at a customer address to an invoice of the same address (a late or extra payment
   * the automatic rules left alone). An unpaid invoice is marked paid (manually) with everything attributed to it;
   * a paid one only records the extra payment. Anything the rules would not have done needs `force`.
   */
  private attachReceipt(
    projectId: string,
    t: { tx_id: string; from_address: string; amount: number; block_timestamp: number; confirmed: number; invoice_id: string | null; deposit_address_id: string },
    transferId: string,
    inv: InvoiceRow | undefined,
    force: boolean,
  ): AssignResult {
    if (!inv || inv.project_id !== projectId || inv.deposit_address_id !== t.deposit_address_id) {
      return { ok: false, code: "not_found", message: "This receipt can only be attached to an invoice of the same customer deposit address." };
    }
    if (!t.confirmed) return { ok: false, code: "invalid_state", message: "Transfer is not confirmed yet." };
    if (t.invoice_id) return { ok: false, code: "invalid_state", message: "Transfer is already assigned." };
    const received = inv.amount_received + t.amount;
    if (!force) {
      const warnings: string[] = [];
      if (inv.status === "paid") warnings.push("the invoice is already paid, so this is recorded as an extra payment");
      else if (received < inv.amount_due) warnings.push("less than the invoice amount would be received");
      if (t.block_timestamp < inv.created_at - 120_000 || t.block_timestamp > inv.expires_at) warnings.push("the transfer was sent outside the invoice's payment window");
      if (inv.status !== "paid" && this.invoices.hasPaidSibling(inv)) warnings.push("this order was already paid through another invoice");
      if (warnings.length) {
        return { ok: false, code: "needs_confirmation", message: `Check before attaching: ${warnings.join(" and ")}. Send force=true to attach anyway.` };
      }
    }
    this.db.prepare("UPDATE transfers SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL").run(inv.id, transferId);
    if (inv.status !== "paid") {
      const paid = this.invoices.markPaid(inv.id, t.tx_id, t.from_address, { amountPaid: received, manual: true });
      if (!paid) return { ok: false, code: "invalid_state", message: "Invoice could not be settled." };
    }
    this.settleDeposit(inv.id);
    this.log.info({ invoiceId: inv.id, txId: t.tx_id }, "receipt at a customer address attached to an invoice");
    return { ok: true };
  }

  private process(wallet: Wallet, t: Trc20Transfer, confirmed: boolean) {
    let amount: number;
    try {
      amount = unitsFromChain(t.value);
    } catch {
      return;
    }
    // A transfer *from* a deposit address is a flush arriving at the wallet (ours or anyone's). It is never matched
    // or listed as unmatched (that would credit one payment twice); it only forces a history scan of that address.
    const customerAddress = this.db
      .prepare("SELECT id FROM deposit_addresses WHERE network = ? AND pay_address = ?")
      .get(wallet.network, t.from) as { id: string } | undefined;
    const deposit = customerAddress
      ? undefined
      : (this.db
          .prepare("SELECT id FROM invoices WHERE deposit_mode = 'forwarder' AND deposit_address_id IS NULL AND network = ? AND pay_address = ?")
          .get(wallet.network, t.from) as { id: string } | undefined);
    if (deposit || customerAddress) {
      if (!confirmed || this.seenFlushArrivals.has(t.id)) return;
      if (this.seenFlushArrivals.size > 10_000) this.seenFlushArrivals.clear();
      this.seenFlushArrivals.add(t.id);
      if (customerAddress) {
        this.db.prepare("UPDATE deposit_addresses SET deposit_changed_at = ? WHERE id = ?").run(this.now(), customerAddress.id);
        this.addressChanged(customerAddress.id);
      } else {
        this.db.prepare("UPDATE invoices SET deposit_changed_at = ? WHERE id = ?").run(this.now(), deposit!.id);
        this.depositChanged(deposit!.id);
      }
      return;
    }

    const existing = this.db.prepare("SELECT confirmed, invoice_id FROM transfers WHERE id = ?").get(t.id) as
      | { confirmed: number; invoice_id: string | null }
      | undefined;
    if (existing && (existing.confirmed || !confirmed)) return; // nothing new to learn

    this.db.transaction(() => {
      const match = this.invoices.findMatch({ to: t.to, amount, tokenContract: t.tokenContract, blockTimestamp: t.blockTimestamp });
      let invoiceId = existing?.invoice_id ?? match?.id ?? null;

      if (confirmed && invoiceId) {
        const paid = this.invoices.markPaid(invoiceId, t.txId, t.from, { amountPaid: amount });
        if (paid) {
          this.log.info({ invoiceId, txId: t.txId }, "invoice paid");
        } else if (this.invoices.get(invoiceId)?.tx_id !== t.txId) {
          // The invoice was already settled by another transfer: this is a duplicate payment.
          // Leave it unassigned so it shows up as unmatched for the merchant to refund.
          this.log.warn({ invoiceId, txId: t.txId }, "duplicate payment for an already-paid invoice");
          invoiceId = null;
        }
      } else if (!confirmed && invoiceId) {
        this.invoices.markConfirming(invoiceId);
      }

      this.db
        .prepare(
          `INSERT INTO transfers (id, tx_id, from_address, to_address, token_contract, amount, block_timestamp, confirmed, invoice_id, created_at, network)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET confirmed = excluded.confirmed, invoice_id = excluded.invoice_id`,
        )
        .run(t.id, t.txId, t.from, t.to, t.tokenContract, amount, t.blockTimestamp, confirmed ? 1 : 0, invoiceId, this.now(), wallet.network);

      if (confirmed && !invoiceId) this.log.warn({ txId: t.txId, amount: t.value }, "received a transfer that matches no invoice");
    })();
  }

  // ------------------------------------------------------------------ forwarder deposit addresses

  /**
   * One pass over deposit addresses: read balances through the factory lens (100 addresses per request, by tier),
   * then scan the transfer history of addresses that changed or whose books do not explain their balance.
   */
  async pollDeposits(): Promise<void> {
    const chain = this.chain;
    if (!chain) return;
    const now = this.now();
    let failure: unknown;

    // Step 1: the watch list, by tier.
    const due: Tier[] = ["hot"];
    for (const tier of ["warm", "cold", "archive"] as const) {
      const last = Number(this.getMeta(`watcher.deposits.${tier}`) ?? 0);
      if (now - last >= TIER_INTERVAL_MS[tier]) due.push(tier);
    }
    const watch = this.db
      .prepare(
        `SELECT id, network, pay_address, forwarder_factory, token_contract, deposit_balance, tier FROM (
           SELECT *, CASE
             WHEN status IN ('pending','confirming') OR sweep_status IN ('queued','broadcast') OR deposit_changed_at >= @hotChange
               OR ${TERMINAL_AT} >= @hotTerminal THEN 'hot'
             WHEN ${TERMINAL_AT} >= @warm THEN 'warm'
             WHEN created_at >= @cold THEN 'cold'
             ELSE 'archive' END AS tier
           FROM invoices WHERE deposit_mode = 'forwarder' AND forwarder_factory IS NOT NULL AND deposit_address_id IS NULL
         ) WHERE tier IN (${due.map((t) => `'${t}'`).join(",")})`,
      )
      .all({ hotChange: now - 10 * MIN, hotTerminal: now - HOUR, warm: now - 7 * DAY, cold: now - 180 * DAY }) as {
      id: string;
      network: Network;
      pay_address: string;
      forwarder_factory: string;
      token_contract: string;
      deposit_balance: number;
      tier: Tier;
    }[];

    // Step 2: lens, grouped by (network, factory, token), in chunks. Customer addresses are read the same way.
    const customerWatch = this.customerWatchList(due, now);
    const invoiceLens = await this.readBalances(chain, watch, "invoices", now);
    const customerLens = await this.readBalances(chain, customerWatch, "deposit_addresses", now);
    failure ??= invoiceLens ?? customerLens;
    if (!failure) for (const tier of due) if (tier !== "hot") this.setMeta(`watcher.deposits.${tier}`, String(now));

    // Step 3: history scans of the addresses that need one.
    const candidates = this.db
      .prepare(
        `SELECT * FROM invoices WHERE deposit_mode = 'forwarder' AND deposit_address_id IS NULL AND (
           (deposit_balance <> amount_received - amount_swept AND COALESCE(sweep_status, '') <> 'broadcast')
           OR deposit_changed_at >= @recent
           OR status = 'confirming' OR amount_detected <> amount_received
           OR (status IN ('paid','expired') AND (deposit_scanned_at IS NULL OR deposit_scanned_at < ${TERMINAL_AT})))
         ORDER BY COALESCE(deposit_scanned_at, 0) ASC`,
      )
      .all({ recent: now - 5 * MIN }) as InvoiceRow[];
    const scans = candidates.filter((inv) => this.scanIsDue(inv, now)).slice(0, MAX_DEPOSIT_SCANS);
    for (const inv of scans) {
      try {
        await this.scanDeposit(inv);
      } catch (err) {
        failure ??= err;
        this.log.error({ err: String(err), invoiceId: inv.id, address: inv.pay_address }, "scanning a deposit address failed");
      }
    }
    // Step 4: the same for customer addresses, within what is left of the scan budget.
    const addressScans = this.customerScanCandidates(now).slice(0, Math.max(0, MAX_DEPOSIT_SCANS - scans.length));
    for (const addr of addressScans) {
      try {
        await this.scanCustomerAddress(addr);
      } catch (err) {
        failure ??= err;
        this.log.error({ err: String(err), depositAddressId: addr.id, address: addr.pay_address }, "scanning a customer deposit address failed");
      }
    }
    if (failure) throw failure;
  }

  /**
   * One lens pass over `watch` (rows of `table`), grouped by (network, factory, token) and chunked. A balance is
   * stored only from a successful lens call; a failed chunk is retried once at half size. Returns the first failure.
   */
  private async readBalances(
    chain: ForwarderChain,
    watch: { id: string; network: Network; pay_address: string; forwarder_factory: string; token_contract: string; deposit_balance: number }[],
    table: "invoices" | "deposit_addresses",
    now: number,
  ): Promise<unknown> {
    let failure: unknown;
    const groups = new Map<string, typeof watch>();
    for (const w of watch) {
      const key = `${w.network}|${w.forwarder_factory}|${w.token_contract}`;
      groups.set(key, [...(groups.get(key) ?? []), w]);
    }
    const setBalance = this.db.prepare(`UPDATE ${table} SET deposit_balance = ?, deposit_changed_at = ? WHERE id = ?`);
    for (const list of groups.values()) {
      const { network, forwarder_factory: factory, token_contract: token } = list[0]!;
      for (let i = 0; i < list.length; i += LENS_CHUNK) {
        const chunk = list.slice(i, i + LENS_CHUNK);
        const parts = chunk.length > 1 ? [chunk.slice(0, Math.ceil(chunk.length / 2)), chunk.slice(Math.ceil(chunk.length / 2))] : [chunk];
        let results: { rows: typeof chunk; balances: bigint[] }[] | undefined;
        try {
          results = [{ rows: chunk, balances: await chain.balances({ network, factory, token, holders: chunk.map((c) => c.pay_address), solid: false }) }];
        } catch (err) {
          // Retry once at half size. A balance is only ever stored from a successful lens call.
          this.log.warn({ err: String(err), network, factory }, "balance lens failed, retrying at half size");
          results = [];
          for (const part of parts) {
            try {
              results.push({ rows: part, balances: await chain.balances({ network, factory, token, holders: part.map((c) => c.pay_address), solid: false }) });
            } catch (err2) {
              failure ??= err2;
            }
          }
        }
        for (const r of results) {
          r.rows.forEach((row, idx) => {
            const b = r.balances[idx]!;
            const value = b > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(b);
            if (value !== row.deposit_balance) setBalance.run(value, now, row.id);
          });
        }
      }
    }
    return failure;
  }

  // ------------------------------------------------------------------ customer deposit addresses

  /** Customer addresses due for a lens read, by the same tiers as invoices. */
  private customerWatchList(due: Tier[], now: number) {
    return this.db
      .prepare(
        `SELECT id, network, pay_address, forwarder_factory, token_contract, deposit_balance, tier FROM (
           SELECT d.*, CASE
             WHEN EXISTS (SELECT 1 FROM invoices i WHERE i.deposit_address_id = d.id AND i.status IN ('pending','confirming'))
               OR d.sweep_status IN ('queued','broadcast') OR d.deposit_changed_at >= @hotChange
               OR (SELECT MAX(${TERMINAL_AT}) FROM invoices i WHERE i.deposit_address_id = d.id) >= @hotTerminal THEN 'hot'
             WHEN MAX(COALESCE(d.last_invoice_at, d.created_at), COALESCE(d.deposit_changed_at, 0)) >= @warm THEN 'warm'
             WHEN MAX(COALESCE(d.last_invoice_at, d.created_at), COALESCE(d.deposit_changed_at, 0)) >= @cold THEN 'cold'
             ELSE 'archive' END AS tier
           FROM deposit_addresses d
         ) WHERE tier IN (${due.map((t) => `'${t}'`).join(",")})`,
      )
      .all({ hotChange: now - 10 * MIN, hotTerminal: now - HOUR, warm: now - 7 * DAY, cold: now - 180 * DAY }) as {
      id: string;
      network: Network;
      pay_address: string;
      forwarder_factory: string;
      token_contract: string;
      deposit_balance: number;
      tier: Tier;
    }[];
  }

  /** Customer addresses that need a history scan now, oldest scan first. */
  private customerScanCandidates(now: number): DepositAddressRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT d.*,
             (SELECT COUNT(*) FROM invoices i WHERE i.deposit_address_id = d.id AND i.status = 'confirming') AS confirming,
             (SELECT MAX(${TERMINAL_AT}) FROM invoices i WHERE i.deposit_address_id = d.id) AS terminal_at
           FROM deposit_addresses d
         ) WHERE (deposit_balance <> amount_received - amount_swept AND COALESCE(sweep_status, '') <> 'broadcast')
           OR deposit_changed_at >= @recent OR amount_detected <> amount_received OR confirming > 0
           OR (terminal_at IS NOT NULL AND (deposit_scanned_at IS NULL OR deposit_scanned_at < terminal_at))
         ORDER BY COALESCE(deposit_scanned_at, 0) ASC`,
      )
      .all({ recent: now - 5 * MIN }) as (DepositAddressRow & { confirming: number; terminal_at: number | null })[];
    return rows.filter((d) => {
      const changedRecently = d.deposit_changed_at != null && d.deposit_changed_at >= now - 5 * MIN;
      const unconfirmed = d.confirming > 0 || d.amount_detected !== d.amount_received;
      const finalScan = d.terminal_at != null && (d.deposit_scanned_at == null || d.deposit_scanned_at < d.terminal_at);
      if (changedRecently || unconfirmed || finalScan) return true;
      // The books do not explain the balance: scan with a backoff, without a time limit.
      const age = now - (d.deposit_changed_at ?? d.created_at);
      const since = now - (d.deposit_scanned_at ?? 0);
      if (age < 5 * MIN) return true;
      if (age < HOUR) return since >= MIN;
      return since >= 10 * MIN;
    });
  }

  /**
   * Reads the history of one customer address from its cursor. Each transfer is attributed to the invoice whose
   * payment window it falls in (at most one invoice is open at an address at a time), or recorded as an unmatched
   * receipt (invoice_id NULL) for an operator to attach or leave held. Then every touched invoice is settled by the
   * same rules as a per-invoice address.
   */
  private async scanCustomerAddress(addr: DepositAddressRow): Promise<void> {
    const source = this.sourceFor(addr.network);
    const base = { address: addr.pay_address, tokenContract: addr.token_contract };
    const now = this.now();
    const hasOpen = Boolean(this.db.prepare("SELECT 1 FROM invoices WHERE deposit_address_id = ? AND status IN ('pending','confirming') LIMIT 1").get(addr.id));
    let unconfirmed: Trc20Transfer[] = [];
    if (hasOpen || addr.amount_detected !== addr.amount_received) {
      unconfirmed = (
        await source.incomingTransfers({ ...base, minTimestamp: now - UNCONFIRMED_WINDOW_MS, confirmed: false }).catch((err) => {
          this.log.warn({ err: String(err) }, "unconfirmed deposit lookup failed");
          return { transfers: [] as Trc20Transfer[], complete: true };
        })
      ).transfers;
    }
    const from = addr.deposit_cursor != null ? addr.deposit_cursor - CURSOR_OVERLAP_MS : addr.created_at - 120_000;
    const page = await source.incomingTransfers({ ...base, minTimestamp: from, confirmed: true });

    const changed = this.db.transaction(() => {
      let any = false;
      const touched = new Set<string>();
      for (const [list, confirmed] of [
        [unconfirmed, false],
        [page.transfers, true],
      ] as const) {
        for (const t of list) {
          const r = this.recordAddressTransfer(addr, t, confirmed);
          if (!r.recorded) continue;
          any = true;
          if (r.invoiceId) touched.add(r.invoiceId);
        }
      }
      const newest = page.transfers.reduce((m, t) => Math.max(m, t.blockTimestamp), 0);
      if (!page.complete) {
        // More than one fetch: resume just before the newest transfer read on the next tick.
        const cursor = Math.max(addr.deposit_cursor ?? 0, newest - 1 + CURSOR_OVERLAP_MS);
        this.db.prepare("UPDATE deposit_addresses SET deposit_cursor = ? WHERE id = ?").run(cursor, addr.id);
      } else {
        const cursor = newest ? Math.max(addr.deposit_cursor ?? 0, newest) : addr.deposit_cursor;
        this.db.prepare("UPDATE deposit_addresses SET deposit_cursor = ?, deposit_scanned_at = ? WHERE id = ?").run(cursor, now, addr.id);
      }
      any = this.settleAddressBooks(addr.id) || any;
      // Open invoices are settled again too: an unconfirmed transfer may have aged out of the detection window.
      const open = this.db.prepare("SELECT id FROM invoices WHERE deposit_address_id = ? AND status IN ('pending','confirming')").all(addr.id) as { id: string }[];
      for (const { id } of open) touched.add(id);
      for (const id of touched) any = this.settleDeposit(id) || any;
      return any;
    })();
    if (changed) this.addressChanged(addr.id);
  }

  /** Stores one transfer to a customer address and attributes it. `recorded` is false when nothing was new. */
  private recordAddressTransfer(addr: DepositAddressRow, t: Trc20Transfer, confirmed: boolean): { recorded: boolean; invoiceId: string | null } {
    let amount: number;
    try {
      amount = unitsFromChain(t.value);
    } catch {
      return { recorded: false, invoiceId: null };
    }
    if (amount === 0) return { recorded: false, invoiceId: null }; // zero-value transfers (address poisoning) are ignored everywhere
    if (t.to !== addr.pay_address || t.tokenContract !== addr.token_contract) return { recorded: false, invoiceId: null };
    const existing = this.db.prepare("SELECT confirmed, invoice_id FROM transfers WHERE id = ?").get(t.id) as { confirmed: number; invoice_id: string | null } | undefined;
    if (existing && (existing.confirmed || !confirmed)) return { recorded: false, invoiceId: null };
    const invoiceId = existing?.invoice_id ?? this.attributeToInvoice(addr.id, t.blockTimestamp);
    this.db
      .prepare(
        `INSERT INTO transfers (id, tx_id, from_address, to_address, token_contract, amount, block_timestamp, confirmed, invoice_id, created_at, network, deposit_address_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET confirmed = excluded.confirmed, invoice_id = excluded.invoice_id`,
      )
      .run(t.id, t.txId, t.from, t.to, t.tokenContract, amount, t.blockTimestamp, confirmed ? 1 : 0, invoiceId, this.now(), addr.network, addr.id);
    if (confirmed && !invoiceId) this.log.warn({ txId: t.txId, address: addr.pay_address }, "customer address received a payment outside any invoice window (unmatched receipt)");
    return { recorded: true, invoiceId };
  }

  /**
   * The invoice a transfer at a customer address pays: the one whose window [created_at - 2 min, expires_at] holds
   * the block time and that is still open, expired (an in-time payment seen late) or paid no earlier than the block.
   * At most one invoice is open at an address, and a new one starts only after the previous one can no longer be
   * paid, so at most one candidate is plausible. A block inside the window proper wins over the 2-minute grace.
   */
  private attributeToInvoice(depositAddressId: string, blockTimestamp: number): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM invoices WHERE deposit_address_id = @a AND created_at - 120000 <= @t AND expires_at >= @t
           AND (status IN ('pending','confirming','expired') OR (status = 'paid' AND paid_at >= @t))
         ORDER BY (created_at <= @t) DESC, created_at DESC LIMIT 1`,
      )
      .get({ a: depositAddressId, t: blockTimestamp }) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** Recomputes a customer address's received/detected totals from its stored transfers. True when they changed. */
  private settleAddressBooks(depositAddressId: string): boolean {
    const now = this.now();
    const addr = this.db.prepare("SELECT amount_received, amount_detected FROM deposit_addresses WHERE id = ?").get(depositAddressId) as {
      amount_received: number;
      amount_detected: number;
    };
    const sums = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN confirmed = 1 THEN amount END), 0) AS received,
                COALESCE(SUM(CASE WHEN confirmed = 1 OR created_at >= ? THEN amount END), 0) AS detected
         FROM transfers WHERE deposit_address_id = ?`,
      )
      .get(now - UNCONFIRMED_WINDOW_MS, depositAddressId) as { received: number; detected: number };
    if (sums.received === addr.amount_received && sums.detected === addr.amount_detected) return false;
    this.db.prepare("UPDATE deposit_addresses SET amount_received = ?, amount_detected = ? WHERE id = ?").run(sums.received, sums.detected, depositAddressId);
    return true;
  }

  /** Every tick while something is in motion; on a backoff while only the balance is unexplained. */
  private scanIsDue(inv: InvoiceRow, now: number): boolean {
    const changedRecently = inv.deposit_changed_at != null && inv.deposit_changed_at >= now - 5 * MIN;
    const unconfirmed = inv.status === "confirming" || inv.amount_detected !== inv.amount_received;
    const terminalAt = inv.status === "paid" ? inv.paid_at : inv.status === "expired" ? inv.expires_at : null;
    const finalScan = terminalAt != null && (inv.deposit_scanned_at == null || inv.deposit_scanned_at < terminalAt);
    if (changedRecently || unconfirmed || finalScan) return true;
    // The books do not explain the balance: scan with a backoff, without a time limit.
    const age = now - (inv.deposit_changed_at ?? inv.created_at);
    const since = now - (inv.deposit_scanned_at ?? 0);
    if (age < 5 * MIN) return true;
    if (age < HOUR) return since >= MIN;
    return since >= 10 * MIN;
  }

  /** Reads the transfer history of one deposit address from its cursor and settles the invoice. */
  private async scanDeposit(inv: InvoiceRow): Promise<void> {
    const source = this.sourceFor(inv.network);
    const base = { address: inv.pay_address, tokenContract: inv.token_contract };
    const now = this.now();
    let unconfirmed: Trc20Transfer[] = [];
    if (inv.status === "pending" || inv.status === "confirming" || inv.amount_detected !== inv.amount_received) {
      unconfirmed = (
        await source.incomingTransfers({ ...base, minTimestamp: now - UNCONFIRMED_WINDOW_MS, confirmed: false }).catch((err) => {
          this.log.warn({ err: String(err) }, "unconfirmed deposit lookup failed");
          return { transfers: [] as Trc20Transfer[], complete: true };
        })
      ).transfers;
    }
    const from = inv.deposit_cursor != null ? inv.deposit_cursor - CURSOR_OVERLAP_MS : inv.created_at - 120_000;
    const page = await source.incomingTransfers({ ...base, minTimestamp: from, confirmed: true });

    const changed = this.db.transaction(() => {
      let any = false;
      for (const t of unconfirmed) any = this.recordDeposit(inv, t, false) || any;
      for (const t of page.transfers) any = this.recordDeposit(inv, t, true) || any;
      const newest = page.transfers.reduce((m, t) => Math.max(m, t.blockTimestamp), 0);
      if (!page.complete) {
        // More than one fetch: resume just before the newest transfer read on the next tick.
        const cursor = Math.max(inv.deposit_cursor ?? 0, newest - 1 + CURSOR_OVERLAP_MS);
        this.db.prepare("UPDATE invoices SET deposit_cursor = ? WHERE id = ?").run(cursor, inv.id);
      } else {
        const cursor = newest ? Math.max(inv.deposit_cursor ?? 0, newest) : inv.deposit_cursor;
        this.db.prepare("UPDATE invoices SET deposit_cursor = ?, deposit_scanned_at = ? WHERE id = ?").run(cursor, now, inv.id);
      }
      return this.settleDeposit(inv.id) || any;
    })();
    if (changed) this.depositChanged(inv.id);
  }

  /** Stores one transfer to a deposit address. Returns true when it was new (or newly confirmed). */
  private recordDeposit(inv: InvoiceRow, t: Trc20Transfer, confirmed: boolean): boolean {
    let amount: number;
    try {
      amount = unitsFromChain(t.value);
    } catch {
      return false;
    }
    if (amount === 0) return false; // zero-value transfers (address poisoning) are ignored everywhere
    if (t.to !== inv.pay_address || t.tokenContract !== inv.token_contract) return false;
    const existing = this.db.prepare("SELECT confirmed FROM transfers WHERE id = ?").get(t.id) as { confirmed: number } | undefined;
    if (existing && (existing.confirmed || !confirmed)) return false;
    this.db
      .prepare(
        `INSERT INTO transfers (id, tx_id, from_address, to_address, token_contract, amount, block_timestamp, confirmed, invoice_id, created_at, network)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET confirmed = excluded.confirmed, invoice_id = excluded.invoice_id`,
      )
      .run(t.id, t.txId, t.from, t.to, t.tokenContract, amount, t.blockTimestamp, confirmed ? 1 : 0, inv.id, this.now(), inv.network);
    return true;
  }

  /**
   * Recomputes received/detected from the stored transfers and applies the forwarder matching rules (section 6.2).
   * Returns true when the books changed.
   */
  private settleDeposit(invoiceId: string): boolean {
    const inv = this.invoices.get(invoiceId)!;
    const now = this.now();
    const rows = this.db
      .prepare("SELECT tx_id, from_address, amount, block_timestamp, confirmed, created_at FROM transfers WHERE invoice_id = ? ORDER BY block_timestamp, id")
      .all(inv.id) as { tx_id: string; from_address: string; amount: number; block_timestamp: number; confirmed: number; created_at: number }[];
    const confirmedRows = rows.filter((r) => r.confirmed);
    const pendingRows = rows.filter((r) => !r.confirmed && r.created_at >= now - UNCONFIRMED_WINDOW_MS);
    const received = confirmedRows.reduce((s, r) => s + r.amount, 0);
    const detected = received + pendingRows.reduce((s, r) => s + r.amount, 0);
    const changed = received !== inv.amount_received || detected !== inv.amount_detected;
    if (changed) {
      this.db.prepare("UPDATE invoices SET amount_received = ?, amount_detected = ?, updated_at = ? WHERE id = ?").run(received, detected, now, inv.id);
    }

    const open = inv.status === "pending" || inv.status === "confirming" || inv.status === "expired";
    if (open && inv.tx_id == null && received >= inv.amount_due) {
      let total = 0;
      const crossing = confirmedRows.find((r) => (total += r.amount) >= inv.amount_due)!;
      const inTime = crossing.block_timestamp <= inv.expires_at;
      // An expired invoice whose order was re-issued and paid elsewhere is a duplicate payment: attribute, don't settle.
      const duplicate = inv.status === "expired" && this.invoices.hasPaidSibling(inv);
      if (inTime && !duplicate) {
        const paid = this.invoices.markPaid(inv.id, crossing.tx_id, crossing.from_address, { amountPaid: received });
        if (paid) this.log.info({ invoiceId: inv.id, txId: crossing.tx_id }, "invoice paid (deposit address)");
      } else {
        this.log.warn({ invoiceId: inv.id, late: !inTime, duplicate }, "deposit address received the amount, but it is not settled automatically");
      }
    } else if (inv.status === "pending" && detected >= inv.amount_due) {
      const last = [...confirmedRows, ...pendingRows].reduce((m, r) => Math.max(m, r.block_timestamp), 0);
      if (last <= inv.expires_at) this.invoices.markConfirming(inv.id);
    }
    return changed;
  }

  private getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  private setMeta(key: string, value: string) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  private getCursor(w: Wallet): number | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(cursorKey(w)) as { value: string } | undefined;
    return row ? Number(row.value) : undefined;
  }

  private setCursor(w: Wallet, ms: number) {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(cursorKey(w), String(Math.floor(ms)));
  }
}
