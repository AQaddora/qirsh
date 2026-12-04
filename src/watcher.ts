import type { Config } from "./config.js";
import type { DB } from "./db.js";
import type { InvoiceService } from "./invoices.js";
import { unitsFromChain } from "./money.js";
import type { Trc20Transfer, TransferSource } from "./tron/trongrid.js";

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * Polls the chain for incoming transfers to the merchant address and settles
 * invoices. Only *confirmed* (solidified) transfers mark an invoice paid;
 * unconfirmed ones just move it to `confirming` so the checkout can react fast.
 */
export class PaymentWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly startedAt: number;
  private lastSuccessAt?: number;
  private lastError?: { message: string; at: number };

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly invoices: InvoiceService,
    private readonly source: TransferSource,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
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
    };
  }

  /**
   * Manual reconciliation: settle an invoice with a confirmed transfer that the
   * automatic matcher could not place (e.g. the customer sent a rounded amount).
   */
  assignTransfer(transferId: string, invoiceId: string): { ok: true } | { ok: false; code: string; message: string } {
    return this.db.transaction(() => {
      const t = this.db.prepare("SELECT * FROM transfers WHERE id = ?").get(transferId) as
        | { tx_id: string; from_address: string; amount: number; confirmed: number; invoice_id: string | null }
        | undefined;
      if (!t) return { ok: false as const, code: "not_found", message: "Transfer not found." };
      if (!t.confirmed) return { ok: false as const, code: "invalid_state", message: "Transfer is not confirmed yet." };
      if (t.invoice_id) return { ok: false as const, code: "invalid_state", message: "Transfer is already assigned." };
      const paid = this.invoices.markPaid(invoiceId, t.tx_id, t.from_address, { amountPaid: t.amount, manual: true });
      if (!paid) return { ok: false as const, code: "invalid_state", message: "Invoice not found or already paid." };
      this.db.prepare("UPDATE transfers SET invoice_id = ? WHERE id = ?").run(invoiceId, transferId);
      this.log.info({ invoiceId, txId: t.tx_id }, "transfer manually assigned");
      return { ok: true as const };
    })();
  }

  start() {
    const loop = async () => {
      await this.tick();
      this.timer = setTimeout(loop, this.config.pollIntervalMs);
      this.timer.unref?.();
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  /** One polling pass. Safe to call concurrently; overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const oldest = this.invoices.oldestOpenCreatedAt();
      if (oldest !== undefined) {
        const minTimestamp = oldest - 5 * 60_000;
        const base = { address: this.config.merchantAddress, tokenContract: this.config.token.contract, minTimestamp };
        const [unconfirmed, confirmed] = await Promise.all([
          this.source.incomingTransfers({ ...base, confirmed: false }).catch((err) => {
            this.log.warn({ err: String(err) }, "unconfirmed transfer lookup failed");
            return [] as Trc20Transfer[];
          }),
          this.source.incomingTransfers({ ...base, confirmed: true }),
        ]);
        for (const t of unconfirmed) this.process(t, false);
        for (const t of confirmed) this.process(t, true);
      }
      this.invoices.expireOverdue();
      this.lastSuccessAt = this.now();
    } catch (err) {
      this.lastError = { message: err instanceof Error ? err.message : String(err), at: this.now() };
      this.log.error({ err: String(err) }, "payment watcher tick failed");
    } finally {
      this.running = false;
    }
  }

  private process(t: Trc20Transfer, confirmed: boolean) {
    let amount: number;
    try {
      amount = unitsFromChain(t.value);
    } catch {
      return;
    }
    const id = `${t.txId}:${t.to}:${t.value}`;
    const existing = this.db.prepare("SELECT confirmed, invoice_id FROM transfers WHERE id = ?").get(id) as
      | { confirmed: number; invoice_id: string | null }
      | undefined;
    if (existing && (existing.confirmed || !confirmed)) return; // nothing new to learn

    this.db.transaction(() => {
      const match = this.invoices.findMatch({ to: t.to, amount, tokenContract: t.tokenContract, blockTimestamp: t.blockTimestamp });
      const invoiceId = existing?.invoice_id ?? match?.id ?? null;

      this.db
        .prepare(
          `INSERT INTO transfers (id, tx_id, from_address, to_address, token_contract, amount, block_timestamp, confirmed, invoice_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET confirmed = excluded.confirmed, invoice_id = COALESCE(transfers.invoice_id, excluded.invoice_id)`,
        )
        .run(id, t.txId, t.from, t.to, t.tokenContract, amount, t.blockTimestamp, confirmed ? 1 : 0, invoiceId, this.now());

      if (!invoiceId) {
        if (confirmed) this.log.warn({ txId: t.txId, amount: t.value }, "received a transfer that matches no invoice");
        return;
      }
      if (confirmed) {
        const paid = this.invoices.markPaid(invoiceId, t.txId, t.from, { amountPaid: amount });
        if (paid) this.log.info({ invoiceId, txId: t.txId }, "invoice paid");
      } else {
        this.invoices.markConfirming(invoiceId);
      }
    })();
  }
}
