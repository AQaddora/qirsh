import type { DB } from "./db.js";
import { newId } from "./ids.js";

/** What the audit log records. Values are public facts (addresses, modes, roles), never secrets. */
export type AuditAction =
  | "project.created"
  | "project.wallet_changed"
  | "project.network_changed"
  | "project.deposit_mode_changed"
  | "project.status_changed"
  | "project.sweep_fee_changed"
  | "project.sweep_fee_payer_changed"
  | "project.webhook_secret_rotated"
  | "project.api_key_revoked"
  | "user.role_changed"
  | "user.disabled"
  | "user.enabled"
  | "user.password_reset"
  | "wallet.withdrawal_sent"
  | "wallet.withdrawal_rejected"
  | "app.login"
  | "app.device_linked"
  | "app.device_unlinked"
  | "app.reauth_failed"
  | "auth.reauth_failed";

export interface AuditRow {
  id: string;
  created_at: number;
  actor_id: string | null;
  actor_email: string | null;
  project_id: string | null;
  action: AuditAction;
  target: string | null;
  old_value: string | null;
  new_value: string | null;
  ip: string | null;
}

export interface AuditEntry {
  actor?: { id: string; email: string } | null;
  projectId?: string | null;
  action: AuditAction;
  /** What was acted on when it is not the project itself: a user id, an API key id. */
  target?: string | null;
  old?: string | number | null;
  new?: string | number | null;
  ip?: string | null;
}

/** Values longer than this are cut: the log is for addresses and labels, and a long value would be a bug. */
const MAX_VALUE = 200;
/** Anything that looks like a raw private key or a webhook secret is refused rather than stored. */
const SECRET_SHAPES = [/(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/, /whsec_/, /tg_(live|test)_[A-Za-z0-9]{20,}/];

const clean = (v: string | number | null | undefined) => {
  if (v === undefined || v === null) return null;
  const s = String(v);
  if (SECRET_SHAPES.some((re) => re.test(s))) throw new Error("audit: refusing to record a secret-shaped value");
  return s.slice(0, MAX_VALUE);
};

export class AuditLog {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  record(e: AuditEntry): AuditRow {
    const row: AuditRow = {
      id: newId("aud", 16),
      created_at: this.now(),
      actor_id: e.actor?.id ?? null,
      actor_email: e.actor?.email ?? null,
      project_id: e.projectId ?? null,
      action: e.action,
      target: clean(e.target),
      old_value: clean(e.old),
      new_value: clean(e.new),
      ip: e.ip ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO audit_log (id, created_at, actor_id, actor_email, project_id, action, target, old_value, new_value, ip)
         VALUES (@id, @created_at, @actor_id, @actor_email, @project_id, @action, @target, @old_value, @new_value, @ip)`,
      )
      .run(row);
    return row;
  }

  /** Newest first. With `projectId`, only that project's entries (what its members may see). */
  list(opts: { projectId?: string; limit?: number; before?: number } = {}): AuditRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.projectId) {
      where.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts.before) {
      where.push("created_at < ?");
      args.push(opts.before);
    }
    return this.db
      .prepare(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args, limit) as AuditRow[];
  }
}

export function auditToJson(r: AuditRow, opts: { withIp: boolean }) {
  return {
    id: r.id,
    created_at: new Date(r.created_at).toISOString(),
    actor: r.actor_id ? { id: r.actor_id, email: r.actor_email } : null,
    project_id: r.project_id,
    action: r.action,
    target: r.target,
    old: r.old_value,
    new: r.new_value,
    ...(opts.withIp ? { ip: r.ip } : {}),
  };
}
