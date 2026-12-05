import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { LATE_SETTLEMENT_WINDOW_MS, type InvoiceService } from "./invoices.js";
import { unitsFromChain } from "./money.js";
import type { ProjectService } from "./projects.js";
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

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly invoices: InvoiceService,
    private readonly projects: ProjectService,
    private readonly sourceFor: SourceResolver,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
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
    };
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
    return this.db.transaction((): AssignResult => {
      const t = this.db.prepare("SELECT * FROM transfers WHERE id = ?").get(transferId) as
        | { tx_id: string; from_address: string; to_address: string; network: string; amount: number; block_timestamp: number; confirmed: number; invoice_id: string | null }
        | undefined;
      const inv = this.invoices.get(invoiceId);
      // A transfer can only settle an invoice of the same project, paid to the same wallet.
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
  }

  private process(wallet: Wallet, t: Trc20Transfer, confirmed: boolean) {
    let amount: number;
    try {
      amount = unitsFromChain(t.value);
    } catch {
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
