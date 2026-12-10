import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import http2 from "node:http2";
import type { AppKind } from "./app-auth.js";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import type { InvoiceRow } from "./invoices.js";

/**
 * Push notifications for the Qirsh iOS apps over APNs. Off unless APNS_KEY_ID, APNS_TEAM_ID and APNS_KEY_PATH are
 * set: without them nothing is sent and nothing is logged. Payloads carry no amount and no address. The app's
 * Notification Service extension fetches the invoice with its own token and writes the visible text on the phone.
 */

export const PUSH_EVENTS = ["invoice.paid", "invoice.partial", "invoice.overpaid"] as const;
export type PushEvent = (typeof PUSH_EVENTS)[number];
/** Sent to a payer's Qirsh Wallet when an overpayment became store credit. */
export type PayerPushEvent = "wallet.credit";
type PayloadType = PushEvent | PayerPushEvent;
export type ApnsEnvironment = "sandbox" | "production";

export interface PushPayload {
  aps: { alert: { "title-loc-key": string; "loc-key": string }; "mutable-content": 1 };
  q: { type: PayloadType; project_id: string; invoice_id: string };
}

/** Localisation keys the apps ship in Localizable.strings. */
const LOC_KEYS: Record<PayloadType, { title: string; body: string }> = {
  "wallet.credit": { title: "PUSH_WALLET_CREDIT_TITLE", body: "PUSH_WALLET_CREDIT_BODY" },
  "invoice.paid": { title: "PUSH_INVOICE_PAID_TITLE", body: "PUSH_INVOICE_PAID_BODY" },
  "invoice.partial": { title: "PUSH_INVOICE_PARTIAL_TITLE", body: "PUSH_INVOICE_PARTIAL_BODY" },
  "invoice.overpaid": { title: "PUSH_INVOICE_OVERPAID_TITLE", body: "PUSH_INVOICE_OVERPAID_BODY" },
};

export function pushPayload(type: PayloadType, inv: Pick<InvoiceRow, "id" | "project_id">): PushPayload {
  return {
    aps: { alert: { "title-loc-key": LOC_KEYS[type].title, "loc-key": LOC_KEYS[type].body }, "mutable-content": 1 },
    q: { type, project_id: inv.project_id, invoice_id: inv.id },
  };
}

export interface PushMessage {
  token: string;
  environment: ApnsEnvironment;
  topic: string;
  payload: PushPayload;
  /** Collapses repeats of the same notification on the phone. At most 64 bytes. */
  collapseId: string;
}

export type PushResult = { ok: true } | { ok: false; status: number; reason: string };

/** The transport. Tests replace it; the server uses ApnsSender. */
export interface PushSender {
  send(msg: PushMessage): Promise<PushResult>;
  close?(): void;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The ES256 provider token APNs wants: header {alg, kid}, claims {iss, iat}, signed with the team's .p8 key. */
export function apnsJwt(key: KeyObject, keyId: string, teamId: string, nowMs: number): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(signature)}`;
}

const ORIGINS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/** APNs over HTTP/2 with node's built-in client. One connection per environment, reopened when it closes. */
export class ApnsSender implements PushSender {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();
  private jwt?: { token: string; at: number };

  constructor(
    private readonly key: KeyObject,
    private readonly keyId: string,
    private readonly teamId: string,
    private readonly opts: { now?: () => number; origins?: Partial<Record<ApnsEnvironment, string>>; timeoutMs?: number } = {},
  ) {}

  static fromConfig(config: Config): ApnsSender | undefined {
    const apns = config.apps.apns;
    if (!apns) return undefined;
    const key = createPrivateKey({ key: readFileSync(apns.keyPath, "utf8"), format: "pem" });
    return new ApnsSender(key, apns.keyId, apns.teamId);
  }

  /** APNs refuses tokens older than an hour and throttles new ones made more often than every 20 minutes. */
  private bearer(): string {
    const now = (this.opts.now ?? Date.now)();
    if (!this.jwt || now - this.jwt.at > 40 * 60_000) this.jwt = { token: apnsJwt(this.key, this.keyId, this.teamId, now), at: now };
    return this.jwt.token;
  }

  private session(environment: ApnsEnvironment): http2.ClientHttp2Session {
    const origin = this.opts.origins?.[environment] ?? ORIGINS[environment];
    const open = this.sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const s = http2.connect(origin);
    s.on("error", () => this.sessions.delete(origin));
    s.on("close", () => this.sessions.delete(origin));
    s.unref();
    this.sessions.set(origin, s);
    return s;
  }

  send(msg: PushMessage): Promise<PushResult> {
    if (!/^[0-9a-fA-F]{32,200}$/.test(msg.token)) return Promise.resolve({ ok: false, status: 400, reason: "BadDeviceToken" });
    return new Promise((resolve) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = this.session(msg.environment).request({
          ":method": "POST",
          ":path": `/3/device/${msg.token}`,
          authorization: `bearer ${this.bearer()}`,
          "apns-topic": msg.topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-collapse-id": msg.collapseId.slice(0, 64),
          "content-type": "application/json",
        });
      } catch (err) {
        return resolve({ ok: false, status: 0, reason: (err as Error).message });
      }
      let status = 0;
      let body = "";
      req.setTimeout(this.opts.timeoutMs ?? 10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on("response", (headers) => (status = Number(headers[":status"] ?? 0)));
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (body += chunk.slice(0, 1000)));
      req.on("error", (err) => resolve({ ok: false, status, reason: err.message }));
      req.on("close", () => {
        if (status === 200) return resolve({ ok: true });
        let reason = "unknown";
        try {
          reason = String((JSON.parse(body) as { reason?: string }).reason ?? reason);
        } catch {
          // not JSON
        }
        resolve({ ok: false, status, reason });
      });
      req.end(JSON.stringify(msg.payload));
    });
  }

  close() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

interface Logger {
  warn(obj: object, msg?: string): void;
}

interface Recipient {
  device_id: string;
  app: AppKind;
  apns_token: string;
  environment: ApnsEnvironment;
  topics: string;
}

/** Decides who gets which notification, and sends it once. */
export class PushService {
  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly sender: PushSender | undefined,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return Boolean(this.sender);
  }

  setToken(deviceId: string, input: { apnsToken: string; environment: ApnsEnvironment; topics: PushEvent[] }) {
    this.db
      .prepare(
        `INSERT INTO app_push_tokens (device_id, apns_token, environment, topics, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET apns_token = excluded.apns_token, environment = excluded.environment,
           topics = excluded.topics, updated_at = excluded.updated_at`,
      )
      .run(deviceId, input.apnsToken, input.environment, JSON.stringify([...new Set(input.topics)]), this.now());
  }

  /** Invoice status changed: paid (or overpaid). */
  onInvoiceEvent(inv: InvoiceRow, event: string) {
    if (event !== "invoice.paid") return;
    // amount_paid includes credit applied from the payer wallet; amount_due is what was left to pay on-chain.
    const overpaid = (inv.amount_paid ?? inv.amount_due) - inv.wallet_applied > inv.amount_due;
    void this.notify(inv, overpaid ? "invoice.overpaid" : "invoice.paid", "1");
    // The wallet's listener runs first and credits the surplus: tell the payer, if their app asked.
    const credit = this.db
      .prepare("SELECT a.address FROM wallet_entries e JOIN wallet_accounts a ON a.id = e.account_id WHERE e.invoice_id = ? AND e.kind = 'overpayment'")
      .get(inv.id) as { address: string } | undefined;
    if (credit) void this.notifyPayer(inv, credit.address);
  }

  setWalletToken(address: string, input: { apnsToken: string; environment: ApnsEnvironment }) {
    this.db
      .prepare(
        `INSERT INTO app_wallet_push_tokens (apns_token, address, environment, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(apns_token) DO UPDATE SET address = excluded.address, environment = excluded.environment, updated_at = excluded.updated_at`,
      )
      .run(input.apnsToken, address, input.environment, this.now());
  }

  /** Store credit for a payer: once per invoice, to the Qirsh Wallet installs registered for that address. */
  async notifyPayer(inv: InvoiceRow, address: string): Promise<number> {
    const sender = this.sender;
    if (!sender) return 0;
    const fresh = this.db
      .prepare("INSERT OR IGNORE INTO app_push_sent (invoice_id, event, ref, created_at) VALUES (?, 'wallet.credit', ?, ?)")
      .run(inv.id, address, this.now());
    if (fresh.changes === 0) return 0;
    const tokens = this.db.prepare("SELECT apns_token, environment FROM app_wallet_push_tokens WHERE address = ? ORDER BY updated_at").all(address) as {
      apns_token: string;
      environment: ApnsEnvironment;
    }[];
    let sent = 0;
    for (const t of tokens) {
      try {
        const res = await sender.send({
          token: t.apns_token,
          environment: t.environment,
          topic: this.config.apps.apnsTopics.wallet,
          payload: pushPayload("wallet.credit", inv),
          collapseId: `${inv.id}:wallet.credit`,
        });
        if (res.ok) sent++;
        else if (res.status === 410 || res.reason === "BadDeviceToken" || res.reason === "Unregistered") {
          this.db.prepare("DELETE FROM app_wallet_push_tokens WHERE apns_token = ?").run(t.apns_token);
        } else this.log.warn({ status: res.status, reason: res.reason }, "push not delivered");
      } catch (err) {
        this.log.warn({ err: String(err) }, "push failed");
      }
    }
    return sent;
  }

  /** A deposit address's books changed: a partial payment, once per amount seen. */
  onDepositChange(inv: InvoiceRow) {
    if (inv.status !== "pending" && inv.status !== "confirming") return;
    if (inv.amount_detected <= 0 || inv.amount_detected >= inv.amount_due) return;
    void this.notify(inv, "invoice.partial", String(inv.amount_detected));
  }

  /** Members of the project (and admins) with a push token that asked for this event. */
  recipients(projectId: string, event: PushEvent): Recipient[] {
    const rows = this.db
      .prepare(
        `SELECT d.id AS device_id, d.app, p.apns_token, p.environment, p.topics
         FROM app_push_tokens p JOIN app_devices d ON d.id = p.device_id JOIN users u ON u.id = d.user_id
         WHERE d.revoked_at IS NULL AND u.disabled = 0
           AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM project_members m WHERE m.user_id = u.id AND m.project_id = ?))
         ORDER BY d.created_at, d.id`,
      )
      .all(projectId) as Recipient[];
    return rows.filter((r) => {
      try {
        return (JSON.parse(r.topics) as string[]).includes(event);
      } catch {
        return false;
      }
    });
  }

  /** Sends one event to every recipient, at most once per (invoice, event, ref). Returns how many were sent. */
  async notify(inv: InvoiceRow, event: PushEvent, ref: string): Promise<number> {
    const sender = this.sender;
    if (!sender) return 0;
    const fresh = this.db
      .prepare("INSERT OR IGNORE INTO app_push_sent (invoice_id, event, ref, created_at) VALUES (?, ?, ?, ?)")
      .run(inv.id, event, ref, this.now());
    if (fresh.changes === 0) return 0;
    const payload = pushPayload(event, inv);
    let sent = 0;
    for (const r of this.recipients(inv.project_id, event)) {
      const topic = this.config.apps.apnsTopics[r.app];
      try {
        const res = await sender.send({ token: r.apns_token, environment: r.environment, topic, payload, collapseId: `${inv.id}:${event}` });
        if (res.ok) {
          sent++;
        } else if (res.status === 410 || res.reason === "BadDeviceToken" || res.reason === "Unregistered") {
          // The app was removed or the token belongs to the other environment: stop sending to it.
          this.db.prepare("DELETE FROM app_push_tokens WHERE device_id = ? AND apns_token = ?").run(r.device_id, r.apns_token);
        } else {
          this.log.warn({ status: res.status, reason: res.reason, deviceId: r.device_id }, "push not delivered");
        }
      } catch (err) {
        this.log.warn({ err: String(err), deviceId: r.device_id }, "push failed");
      }
    }
    return sent;
  }
}
