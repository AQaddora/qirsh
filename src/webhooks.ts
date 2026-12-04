import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import type { InvoiceEventType, InvoiceRow } from "./invoices.js";
import { invoiceToJson } from "./serialize.js";

export const SIGNATURE_HEADER = "TronGate-Signature";
const BACKOFF_SECONDS = [10, 30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];
const DELIVERED_EVENTS: InvoiceEventType[] = ["invoice.confirming", "invoice.paid", "invoice.expired"];

/** Signature format: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` (Stripe-style). */
export function signPayload(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

export function verifySignature(
  body: string,
  header: string | undefined | null,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1 || Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface WebhookEventRow {
  id: string;
  invoice_id: string;
  type: string;
  payload: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  next_attempt_at: number;
  last_status_code: number | null;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export class WebhookDispatcher {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records an event in the outbox. Delivery happens asynchronously with retries. */
  enqueue(invoice: InvoiceRow, type: InvoiceEventType) {
    if (!this.config.webhookUrl || !DELIVERED_EVENTS.includes(type)) return;
    const now = this.now();
    const id = newId("evt");
    const payload = JSON.stringify({
      id,
      type,
      created_at: new Date(now).toISOString(),
      data: { invoice: invoiceToJson(invoice, this.config) },
    });
    this.db
      .prepare(
        `INSERT INTO webhook_events (id, invoice_id, type, payload, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(id, invoice.id, type, payload, now, now);
    setImmediate(() => void this.flush());
  }

  start(intervalMs = 5000) {
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  list(limit = 50): WebhookEventRow[] {
    return this.db.prepare("SELECT * FROM webhook_events ORDER BY created_at DESC LIMIT ?").all(limit) as WebhookEventRow[];
  }

  /** Re-queues an event (e.g. after fixing the merchant endpoint). */
  retry(id: string): boolean {
    const res = this.db
      .prepare("UPDATE webhook_events SET status='pending', next_attempt_at=? WHERE id=?")
      .run(this.now(), id);
    if (res.changes) setImmediate(() => void this.flush());
    return res.changes > 0;
  }

  async flush(): Promise<void> {
    if (this.running || !this.config.webhookUrl || !this.config.webhookSecret) return;
    this.running = true;
    try {
      const due = this.db
        .prepare("SELECT * FROM webhook_events WHERE status='pending' AND next_attempt_at <= ? ORDER BY created_at LIMIT 20")
        .all(this.now()) as WebhookEventRow[];
      for (const evt of due) await this.deliver(evt);
    } finally {
      this.running = false;
    }
  }

  private async deliver(evt: WebhookEventRow) {
    const url = this.config.webhookUrl!;
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "TronGate-Webhooks/1.0",
          [SIGNATURE_HEADER]: signPayload(evt.payload, this.config.webhookSecret!),
          "TronGate-Event-Id": evt.id,
        },
        body: evt.payload,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      statusCode = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const now = this.now();
    const attempts = evt.attempts + 1;
    if (!error) {
      this.db
        .prepare("UPDATE webhook_events SET status='delivered', attempts=?, last_status_code=?, last_error=NULL, delivered_at=? WHERE id=?")
        .run(attempts, statusCode, now, evt.id);
      this.log.info({ eventId: evt.id, type: evt.type }, "webhook delivered");
      return;
    }
    const delay = BACKOFF_SECONDS[attempts - 1];
    const status = delay === undefined ? "failed" : "pending";
    this.db
      .prepare("UPDATE webhook_events SET status=?, attempts=?, last_status_code=?, last_error=?, next_attempt_at=? WHERE id=?")
      .run(status, attempts, statusCode, error, now + (delay ?? 0) * 1000, evt.id);
    this.log.warn({ eventId: evt.id, attempts, error }, status === "failed" ? "webhook permanently failed" : "webhook delivery failed, will retry");
  }
}
