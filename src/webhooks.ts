import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import { assertPublicUrl } from "./net-guard.js";
import type { InvoiceEventType, InvoiceRow } from "./invoices.js";
import type { ProjectService } from "./projects.js";
import { invoiceToJson } from "./serialize.js";

export const SIGNATURE_HEADER = "Qirsh-Signature";
const BACKOFF_SECONDS = [10, 30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];
const DELIVERED_EVENTS: InvoiceEventType[] = ["invoice.confirming", "invoice.paid", "invoice.expired", "invoice.swept"];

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
  project_id: string | null;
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
    private readonly projects: ProjectService,
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records an event in the outbox. Delivery happens asynchronously with retries. */
  enqueue(invoice: InvoiceRow, type: InvoiceEventType) {
    if (!DELIVERED_EVENTS.includes(type)) return;
    const project = this.projects.get(invoice.project_id);
    if (!project?.webhook_url) return;
    const now = this.now();
    const id = newId("evt");
    const payload = JSON.stringify({
      id,
      type,
      chain: invoice.chain,
      created_at: new Date(now).toISOString(),
      data: { invoice: invoiceToJson(invoice, this.config) },
    });
    this.db
      .prepare(
        `INSERT INTO webhook_events (id, invoice_id, project_id, type, payload, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(id, invoice.id, project.id, type, payload, now, now);
    setImmediate(() => void this.flush());
  }

  start(intervalMs = 5000) {
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  list(projectId?: string, limit = 50): WebhookEventRow[] {
    if (!projectId) return this.db.prepare("SELECT * FROM webhook_events ORDER BY created_at DESC LIMIT ?").all(limit) as WebhookEventRow[];
    return this.db
      .prepare("SELECT * FROM webhook_events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(projectId, limit) as WebhookEventRow[];
  }

  /** Re-queues an event (e.g. after fixing the merchant endpoint). */
  retry(projectId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE webhook_events SET status='pending', next_attempt_at=?,
           payload = CASE
             WHEN status='delivered' AND type GLOB 'invoice.*' AND json_valid(payload)
               AND json_type(payload, '$.data.invoice') = 'object'
               AND (json_type(payload, '$.chain') IS NULL OR json_type(payload, '$.data.invoice.chain') IS NULL)
             THEN json_insert(payload, '$.chain', 'tron', '$.data.invoice.chain', 'tron')
             ELSE payload
           END
         WHERE id=? AND project_id=?`,
      )
      .run(this.now(), id, projectId);
    if (res.changes) setImmediate(() => void this.flush());
    return res.changes > 0;
  }

  async flush(): Promise<void> {
    if (this.running) return;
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

  /** Sends a signed `ping` event right away so a merchant can check their endpoint and signature code. */
  async ping(projectId: string): Promise<{ ok: boolean; status: number | null; error: string | null }> {
    const project = this.projects.get(projectId);
    if (!project?.webhook_url) return { ok: false, status: null, error: "No webhook URL configured." };
    const id = newId("evt");
    const payload = JSON.stringify({ id, type: "ping", chain: "tron", created_at: new Date(this.now()).toISOString(), data: { project_id: project.id } });
    try {
      if (!this.config.allowPrivateWebhooks && !project.env_managed) await assertPublicUrl(project.webhook_url);
      const res = await this.fetchImpl(project.webhook_url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Qirsh-Webhooks/1.0",
          [SIGNATURE_HEADER]: signPayload(payload, project.webhook_secret),
          "Qirsh-Event-Id": id,
        },
        body: payload,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      return { ok: res.ok, status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async deliver(evt: WebhookEventRow) {
    // URL and secret are read at delivery time, so fixing a project's endpoint applies to queued retries.
    const project = evt.project_id ? this.projects.get(evt.project_id) : undefined;
    if (!project?.webhook_url) {
      this.db
        .prepare("UPDATE webhook_events SET status='failed', last_error=? WHERE id=?")
        .run("No webhook URL configured for this project", evt.id);
      return;
    }
    const url = project.webhook_url;
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      if (!this.config.allowPrivateWebhooks && !project.env_managed) await assertPublicUrl(url);
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Qirsh-Webhooks/1.0",
          [SIGNATURE_HEADER]: signPayload(evt.payload, project.webhook_secret),
          "Qirsh-Event-Id": evt.id,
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
