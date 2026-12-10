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
 * One SQL expression, used both to show and to filter, so the two can never disagree. "refunded" needs the payer
 * ledger (store credit) and is never produced until that lands.
 */
export const DISPLAY_STATUS_SQL = `(CASE
  WHEN status = 'expired' THEN 'expired'
  WHEN status = 'paid' THEN (CASE WHEN COALESCE(amount_paid, amount_due) > amount_due THEN 'overpaid' ELSE 'paid' END)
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

export class AppReads {
  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {}

  private decimals(network: Network) {
    return this.config.networks[network].token.decimals;
  }

  appInvoice(inv: InvoiceRow & { display_status?: DisplayStatus }) {
    const { display_status, ...row } = inv;
    return { ...invoiceToJson(row, this.config), display_status: display_status ?? this.displayStatus(inv.id) };
  }

  displayStatus(invoiceId: string): DisplayStatus {
    return (this.db.prepare(`SELECT ${DISPLAY_STATUS_SQL} AS s FROM invoices WHERE id = ?`).get(invoiceId) as { s: DisplayStatus }).s;
  }

  listInvoices(projectId: string, q: { status?: DisplayStatus; q?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), PAGE_MAX);
    const where = ["project_id = ?"];
    const args: unknown[] = [projectId];
    if (q.status) {
      where.push(`${DISPLAY_STATUS_SQL} = ?`);
      args.push(q.status);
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
    return { data: page.map((r) => this.appInvoice(r)), next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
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

  /** Today's sales in the merchant's time zone, and what is still open. */
  summary(project: ProjectRow, tz: string) {
    const now = this.now();
    const start = startOfLocalDay(now, tz);
    const paid = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(amount_paid, amount_due)), 0) AS total FROM invoices WHERE project_id = ? AND status = 'paid' AND paid_at >= ?")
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
