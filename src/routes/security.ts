// Dangerous-action protections for the dashboard: password re-entry (reauth), the audit log, and the
// admin-only wallet change. Registered from dashboard.ts; kept here so the rules live in one place.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { auditToJson, type AuditAction, type AuditLog } from "../audit.js";
import type { Config } from "../config.js";
import { InvoiceError } from "../invoices.js";
import type { ProjectRow, ProjectService } from "../projects.js";
import { REAUTH_WINDOW_MS, type ReauthService } from "../reauth.js";
import { isValidTronAddress } from "../tron/address.js";
import { verifyPassword } from "../users.js";
import { readCookie, SESSION_COOKIE } from "./auth.js";
import { projectToJson } from "./project-api.js";

export interface SecurityDeps {
  config: Config;
  projects: ProjectService;
  audit: AuditLog;
  reauth: ReauthService;
}

const sessionToken = (req: FastifyRequest) => readCookie(req, SESSION_COOKIE);
const actor = (req: FastifyRequest) => (req.user ? { id: req.user.id, email: req.user.email } : null);

/** Throws 403 reauth_required unless this session re-entered its password in the last 5 minutes. */
export function requireReauth(reauth: ReauthService, req: FastifyRequest) {
  if (!reauth.isFresh(sessionToken(req))) {
    throw new InvoiceError("Confirm your password to continue.", 403, "reauth_required");
  }
}

/**
 * Project settings whose change needs a fresh password: moving the money, changing how or when it is collected
 * (deposit mode, addresses per customer, deferred sweeping), or turning the project off.
 */
export function dangerousProjectChanges(
  project: ProjectRow,
  body: { merchant_address?: string; network?: string; deposit_mode?: string; status?: string; customer_addresses?: boolean; sweep_policy?: string },
) {
  const out: string[] = [];
  if (body.merchant_address !== undefined && body.merchant_address.trim() !== project.merchant_address) out.push("merchant_address");
  if (body.network !== undefined && body.network !== project.network) out.push("network");
  if (body.deposit_mode !== undefined && body.deposit_mode !== project.deposit_mode) out.push("deposit_mode");
  if (body.status === "disabled" && project.status !== "disabled") out.push("status");
  if (body.customer_addresses !== undefined && body.customer_addresses !== Boolean(project.customer_addresses)) out.push("customer_addresses");
  if (body.sweep_policy !== undefined && body.sweep_policy !== project.sweep_policy) out.push("sweep_policy");
  return out;
}

const PROJECT_FIELDS: [keyof ProjectRow, AuditAction][] = [
  ["merchant_address", "project.wallet_changed"],
  ["network", "project.network_changed"],
  ["deposit_mode", "project.deposit_mode_changed"],
  ["status", "project.status_changed"],
  ["sweep_fee", "project.sweep_fee_changed"],
  ["sweep_fee_payer", "project.sweep_fee_payer_changed"],
  ["customer_addresses", "project.customer_addresses_changed"],
  ["sweep_policy", "project.sweep_policy_changed"],
  ["auto_payout_amount", "project.auto_payout_changed"],
  ["auto_payout_addresses", "project.auto_payout_changed"],
];

/** Writes one audit row per audited field that changed between `before` and `after`. */
export function auditProjectChanges(audit: AuditLog, req: FastifyRequest, before: ProjectRow, after: ProjectRow | undefined) {
  if (!after) return;
  for (const [field, action] of PROJECT_FIELDS) {
    if (before[field] !== after[field]) {
      audit.record({ actor: actor(req), projectId: before.id, action, old: before[field] == null ? null : String(before[field]), new: after[field] == null ? null : String(after[field]), ip: req.ip });
    }
  }
}

export function recordAudit(audit: AuditLog, req: FastifyRequest, entry: Omit<Parameters<AuditLog["record"]>[0], "actor" | "ip">) {
  audit.record({ ...entry, actor: actor(req), ip: req.ip });
}

/** Routes for any signed-in user: re-authenticate, and read whether the session currently is. */
export async function reauthRoutes(app: FastifyInstance, { audit, reauth }: SecurityDeps) {
  app.post("/me/reauth", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const { password } = z.object({ password: z.string().min(1).max(200) }).strict().parse(req.body);
    const user = req.user!;
    const token = sessionToken(req);
    if (!token || !(await verifyPassword(password, user.password_hash))) {
      recordAudit(audit, req, { action: "auth.reauth_failed", target: user.email });
      throw new InvoiceError("Wrong password.", 401, "invalid_credentials");
    }
    const until = reauth.grant(token);
    return { ok: true, reauth_until: new Date(until).toISOString(), window_seconds: REAUTH_WINDOW_MS / 1000 };
  });

  app.get("/me/reauth", async (req) => {
    const until = reauth.until(sessionToken(req));
    return { fresh: until !== null, reauth_until: until ? new Date(until).toISOString() : null };
  });
}

/** Members of a project (and admins) can read that project's activity. */
export async function projectAuditRoutes(scope: FastifyInstance, { audit }: SecurityDeps) {
  scope.get("/audit", async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query ?? {});
    const isAdmin = req.user!.role === "admin";
    return { object: "list", data: audit.list({ projectId: req.project!.id, limit: limit ?? 50 }).map((r) => auditToJson(r, { withIp: isAdmin })) };
  });
}

type ApplySettings = (project: ProjectRow, body: { merchant_address: string }, reply: FastifyReply) => Promise<unknown>;

/** Admin-only routes: the whole activity log, and changing a project's wallet. */
export async function adminSecurityRoutes(admin: FastifyInstance, deps: SecurityDeps & { applySettings: ApplySettings }) {
  const { audit, reauth, projects, config, applySettings } = deps;

  admin.get("/audit", async (req) => {
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(500).optional(), project_id: z.string().max(64).optional(), before: z.iso.datetime().optional() })
      .parse(req.query ?? {});
    const rows = audit.list({ projectId: q.project_id, limit: q.limit ?? 100, before: q.before ? Date.parse(q.before) : undefined });
    return { object: "list", data: rows.map((r) => auditToJson(r, { withIp: true })) };
  });

  /**
   * Points a project at another wallet. The browser sends only the public address (it may have generated the
   * wallet itself, but the phrase and key never leave it), plus the address's last 4 characters as typed by the
   * admin, so a pasted or swapped address is caught.
   */
  admin.post<{ Params: { pid: string } }>("/projects/:pid/wallet", async (req, reply) => {
    const body = z
      .object({
        merchant_address: z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)"),
        confirm_suffix: z.string().trim().max(8),
      })
      .strict()
      .parse(req.body);
    const project = projects.get(req.params.pid);
    if (!project) throw new InvoiceError("Project not found.", 404, "not_found");
    if (project.env_managed) {
      throw new InvoiceError("This project's wallet comes from MERCHANT_ADDRESS in the server environment. Change it there.", 409, "env_managed");
    }
    if (body.confirm_suffix !== body.merchant_address.slice(-4)) {
      throw new InvoiceError("Type the last 4 characters of the new address to confirm.", 400, "confirmation_mismatch");
    }
    if (body.merchant_address === project.merchant_address) throw new InvoiceError("That is already this project's wallet.", 409, "unchanged");
    requireReauth(reauth, req);

    await applySettings(project, { merchant_address: body.merchant_address }, reply);
    if (reply.sent) return reply;
    auditProjectChanges(audit, req, project, projects.get(project.id));
    const after = projects.get(project.id)!;
    return {
      project: projectToJson(after, config),
      previous_address: project.merchant_address,
      note:
        project.deposit_mode === "forwarder"
          ? "New invoices pay the new wallet. Invoices created before this change keep their deposit addresses, which can only sweep to the old wallet." +
            (project.customer_addresses
              ? " Customer addresses work the same way: returning customers get a new address for the new wallet, and anything sent to an old customer address can only be swept to the old wallet."
              : "")
          : "New invoices pay the new wallet. Invoices created before this change still show the old address.",
    };
  });
}
