import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { InvoiceError, type InvoiceRow } from "./invoices.js";
import { formatAmount } from "./money.js";
import type { ProjectRow } from "./projects.js";
import { invoiceToJson } from "./serialize.js";

/**
 * Read models for the Qirsh Business app: invoices with a status a person understands at a glance, the story of one
 * invoice, a merged list of money movements, and today's sales.
 */

export const DISPLAY_STATUSES = ["pending", "partial", "confirming", "paid", "overpaid", "expired", "refunded"] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

/**
 * What a customer has sent so far. Forwarder mode counts everything seen at the deposit address (confirmed or not).
 * Unique-amount mode only ever matches the exact amount, so it is all (confirming, paid) or nothing.
 */
const RECEIVED_SQL = `(CASE WHEN deposit_mode = 'forwarder' THEN amount_detected WHEN status = 'confirming' THEN amount_due ELSE 0 END)`;

/**
 * One SQL expression, used both to show and to filter, so the two can never disagree. With the payer wallet,
 * amount_paid includes credit applied from the wallet and amount_due is what was left to pay on-chain, so the
 * surplus is amount_paid - wallet_applied - amount_due (as WalletService.creditOverpayment computes it).
 * "refunded" comes on top, from the ledger (refundedInvoices below).
 */
export const DISPLAY_STATUS_SQL = `(CASE
  WHEN status = 'expired' THEN 'expired'
  WHEN status = 'paid' THEN (CASE WHEN COALESCE(amount_paid, amount_due) - wallet_applied > amount_due THEN 'overpaid' ELSE 'paid' END)
  WHEN ${RECEIVED_SQL} <= 0 THEN 'pending'
  WHEN ${RECEIVED_SQL} < amount_due THEN 'partial'
  ELSE 'confirming'
END)`;

type Row = InvoiceRow & { display_status: DisplayStatus };

const PAGE_MAX = 100;

/** Opaque cursor: the sort key of the last row returned. */
function encodeCursor(at: number, id: string): string {
  return Buffer.from(JSON.stringify([at, id])).toString("base64url");
}

function decodeCursor(cursor: string | undefined): { at: number; id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && typeof v[1] === "string" && v[1].length <= 200) {
      return { at: v[0] as number, id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new InvoiceError("Invalid cursor.", 400, "invalid_cursor");
}

/** Milliseconds to add to UTC to get wall-clock time in `tz` at `ms`. */
function tzOffset(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(ms);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - (ms - (((ms % 1000) + 1000) % 1000));
}

export function isTimeZone(tz: string): boolean {
  if (tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** UTC time of the most recent local midnight in `tz`. */
export function startOfLocalDay(ms: number, tz: string): number {
  const DAY = 86_400_000;
  const local = ms + tzOffset(ms, tz);
  const midnightWall = local - (((local % DAY) + DAY) % DAY);
  const guess = midnightWall - tzOffset(ms, tz);
  return midnightWall - tzOffset(guess, tz);
}

/**
 * Invoices of a project whose overpayment credit went back to the customer in full: withdrawals that were sent
 * used it up, and none of it paid another invoice. Credits are used oldest first. Reads the ledger only.
 */
export function refundedInvoices(db: DB, projectId: string): Set<string> {
  const entries = db
    .prepare(
      `SELECT e.account_id, e.kind, e.amount, e.invoice_id, w.status AS withdrawal_status
       FROM wallet_entries e JOIN wallet_accounts a ON a.id = e.account_id
       LEFT JOIN wallet_withdrawals w ON w.id = e.withdrawal_id
       WHERE a.project_id = ? AND a.id IN (SELECT account_id FROM wallet_entries WHERE kind = 'overpayment')
       ORDER BY e.account_id, e.created_at, e.rowid`,
    )
    .all(projectId) as { account_id: string; kind: string; amount: number; invoice_id: string | null; withdrawal_status: string | null }[];
  const out = new Set<string>();
  const queues = new Map<string, { invoiceId: string; left: number; spent: boolean }[]>();
  for (const e of entries) {
    const queue = queues.get(e.account_id) ?? [];
    queues.set(e.account_id, queue);
    if (e.kind === "overpayment" && e.invoice_id) {
      queue.push({ invoiceId: e.invoice_id, left: e.amount, spent: false });
      continue;
    }
    const payment = e.kind === "payment";
    // Only withdrawals that reached the customer count. Others were reversed, or may still be.
    const sent = (e.kind === "withdrawal" || e.kind === "withdrawal_fee") && e.withdrawal_status === "sent";
    if (!payment && !sent) continue;
    let debit = -e.amount;
    for (const credit of queue) {
      if (debit <= 0) break;
      if (credit.left === 0) continue;
      const take = Math.min(credit.left, debit);
      credit.left -= take;
      debit -= take;
      if (payment) credit.spent = true;
    }
  }
  for (const queue of queues.values()) for (const c of queue) if (c.left === 0 && !c.spent) out.add(c.invoiceId);
  return out;
}

export class AppReads {
  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {}

  private decimals(network: Network) {
    return this.config.networks[network].token.decimals;
  }

  appInvoice(inv: InvoiceRow & { display_status?: DisplayStatus }, refunded?: Set<string>) {
    const { display_status, ...row } = inv;
    const status = display_status ?? this.displayStatus(inv.id);
    const refundedNow = status === "overpaid" && (refunded ?? refundedInvoices(this.db, inv.project_id)).has(inv.id);
    return { ...invoiceToJson(row, this.config), display_status: refundedNow ? ("refunded" as const) : status };
  }

  displayStatus(invoiceId: string): DisplayStatus {
    return (this.db.prepare(`SELECT ${DISPLAY_STATUS_SQL} AS s FROM invoices WHERE id = ?`).get(invoiceId) as { s: DisplayStatus }).s;
  }

  listInvoices(projectId: string, q: { status?: DisplayStatus; q?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), PAGE_MAX);
    const where = ["project_id = ?"];
    const args: unknown[] = [projectId];
    const refunded = refundedInvoices(this.db, projectId);
    const ids = JSON.stringify([...refunded]);
    if (q.status === "refunded") {
      where.push("id IN (SELECT value FROM json_each(?))");
      args.push(ids);
    } else if (q.status) {
      where.push(`${DISPLAY_STATUS_SQL} = ?`);
      args.push(q.status);
      if (q.status === "overpaid") {
        where.push("id NOT IN (SELECT value FROM json_each(?))");
        args.push(ids);
      }
    }
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(`(COALESCE(order_id, '') LIKE ? ESCAPE '\\' OR COALESCE(order_ref, '') LIKE ? ESCAPE '\\' OR COALESCE(description, '') LIKE ? ESCAPE '\\')`);
      args.push(like, like, like);
    }
    const after = decodeCursor(q.cursor);
    if (after) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      args.push(after.at, after.at, after.id);
    }
    const rows = this.db
      .prepare(`SELECT *, ${DISPLAY_STATUS_SQL} AS display_status FROM invoices WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args, limit + 1) as Row[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { data: page.map((r) => this.appInvoice(r, refunded)), next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  /** What happened to one invoice, oldest first. */
  events(inv: InvoiceRow) {
    const net = this.config.networks[inv.network];
    const d = net.token.decimals;
    const at = (ms: number) => new Date(ms).toISOString();
    const out: { type: string; at: string; tx_id?: string; amount?: string; confirmed?: boolean; ms: number }[] = [];
    out.push({ type: "created", at: at(inv.created_at), ms: inv.created_at });
    const transfers = this.db
      .prepare("SELECT tx_id, amount, block_timestamp, confirmed FROM transfers WHERE invoice_id = ? ORDER BY block_timestamp, id")
      .all(inv.id) as { tx_id: string; amount: number; block_timestamp: number; confirmed: number }[];
    for (const t of transfers) {
      out.push({ type: "payment", at: at(t.block_timestamp), tx_id: t.tx_id, amount: formatAmount(t.amount, d), confirmed: Boolean(t.confirmed), ms: t.block_timestamp });
    }
    if (inv.confirming_at != null) out.push({ type: "confirming", at: at(inv.confirming_at), ms: inv.confirming_at });
    if (inv.status === "paid" && inv.paid_at != null) {
      out.push({
        type: "paid",
        at: at(inv.paid_at),
        ...(inv.tx_id ? { tx_id: inv.tx_id } : {}),
        amount: formatAmount(inv.amount_paid ?? inv.amount_due, d),
        ms: inv.paid_at,
      });
    }
    if (inv.status === "expired") out.push({ type: "expired", at: at(inv.expires_at), ms: inv.expires_at });
    const sweeps = this.db
      .prepare("SELECT tx_id, amount_moved, fee_taken, resolved_at, created_at FROM sweep_txs WHERE invoice_id = ? AND status = 'success' AND asset = ? ORDER BY created_at")
      .all(inv.id, inv.token_contract) as { tx_id: string; amount_moved: string | null; fee_taken: string | null; resolved_at: number | null; created_at: number }[];
    for (const s of sweeps) {
      const ms = s.resolved_at ?? s.created_at;
      out.push({ type: "swept", at: at(ms), tx_id: s.tx_id, amount: formatAmount(BigInt(s.amount_moved ?? "0") - BigInt(s.fee_taken ?? "0"), d), ms });
    }
    return out.sort((a, b) => a.ms - b.ms).map(({ ms: _ms, ...e }) => e);
  }

  /** Payments into the project (matched or not) and sweeps of its deposit addresses, newest first. */
  transactions(project: ProjectRow, q: { cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), PAGE_MAX);
    const after = decodeCursor(q.cursor);
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT 'payment' AS kind, t.id AS id, t.invoice_id AS invoice_id, CAST(t.amount AS TEXT) AS amount, NULL AS fee, t.tx_id AS tx_id,
             t.block_timestamp AS at, CASE WHEN t.confirmed = 1 THEN 'confirmed' ELSE 'pending' END AS status, t.network AS network
           FROM transfers t
           WHERE t.invoice_id IN (SELECT id FROM invoices WHERE project_id = @pid)
              OR (t.invoice_id IS NULL AND t.network = @net AND t.to_address = @wallet)
           UNION ALL
           SELECT 'sweep', s.tx_id, s.invoice_id, COALESCE(s.amount_moved, s.amount_expected, '0'), s.fee_taken, s.tx_id,
             COALESCE(s.resolved_at, s.created_at), s.status, s.network
           FROM sweep_txs s WHERE s.project_id = @pid AND s.asset <> 'TRX'
         )
         WHERE (@cat IS NULL OR at < @cat OR (at = @cat AND id < @cid))
         ORDER BY at DESC, id DESC LIMIT @limit`,
      )
      .all({ pid: project.id, net: project.network, wallet: project.merchant_address, cat: after?.at ?? null, cid: after?.id ?? "", limit: limit + 1 }) as {
      kind: "payment" | "sweep";
      id: string;
      invoice_id: string | null;
      amount: string;
      fee: string | null;
      tx_id: string;
      at: number;
      status: string;
      network: Network | null;
    }[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      data: page.map((r) => {
        const net = this.config.networks[r.network ?? project.network];
        // A sweep's amount is what reached the wallet: the fee taken by the collector is not the merchant's.
        const units = BigInt(r.amount) - BigInt(r.fee ?? "0");
        return {
          kind: r.kind,
          invoice_id: r.invoice_id,
          amount: formatAmount(units, net.token.decimals),
          tx_id: r.tx_id,
          tx_url: `${net.explorerTxUrl}${r.tx_id}`,
          at: new Date(r.at).toISOString(),
          status: r.status,
        };
      }),
      next_cursor: rows.length > limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  /**
   * Customers' withdrawal requests from their store credit (the payer wallet's `wallet_withdrawals`), newest first.
   * Read-only: sending one stays with the dashboard's Refunds tab (and later Qirsh Wallet approvals).
   */
  refunds(project: ProjectRow, q: { status?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), PAGE_MAX);
    const after = decodeCursor(q.cursor);
    const where = ["project_id = ?"];
    const args: unknown[] = [project.id];
    if (q.status) {
      where.push("status = ?");
      args.push(q.status);
    }
    if (after) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      args.push(after.at, after.at, after.id);
    }
    const rows = this.db
      .prepare(`SELECT * FROM wallet_withdrawals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...args, limit + 1) as {
      id: string;
      network: Network;
      address: string;
      to_address: string;
      amount: number;
      fee: number;
      net: number;
      status: string;
      tx_id: string | null;
      created_at: number;
      updated_at: number;
    }[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      data: page.map((w) => {
        const net = this.config.networks[w.network];
        const d = net.token.decimals;
        return {
          id: w.id,
          /** A withdrawal is paid from the balance, not from one invoice. */
          invoice_id: null,
          amount: formatAmount(w.amount, d),
          fee: formatAmount(w.fee, d),
          net: formatAmount(w.net, d),
          currency: net.token.symbol,
          payer_address: w.address,
          to_address: w.to_address,
          status: w.status,
          tx_id: w.tx_id,
          tx_url: w.tx_id ? `${net.explorerTxUrl}${w.tx_id}` : null,
          created_at: new Date(w.created_at).toISOString(),
          updated_at: new Date(w.updated_at).toISOString(),
        };
      }),
      next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }

  /** Today's sales in the merchant's time zone, and what is still open. */
  summary(project: ProjectRow, tz: string) {
    const now = this.now();
    const start = startOfLocalDay(now, tz);
    // Credit applied from the payer wallet was counted when it was overpaid; it is not new money (as in stats()).
    const paid = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(amount_paid - wallet_applied, amount_due)), 0) AS total FROM invoices WHERE project_id = ? AND status = 'paid' AND paid_at >= ?")
      .get(project.id, start) as { n: number; total: number };
    const open = this.db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE project_id = ? AND status IN ('pending','confirming')").get(project.id) as { n: number };
    return {
      today: { paid_count: paid.n, paid_total: formatAmount(paid.total, this.decimals(project.network)), pending_count: open.n },
      currency: this.config.networks[project.network].token.symbol,
      network: project.network,
      day_start: new Date(start).toISOString(),
      time_zone: tz,
    };
  }
}
