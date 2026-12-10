/**
 * `/app/v1`: the API of the Qirsh iOS apps. Bearer access tokens from a device sign-in, no cookies, no CSRF.
 * Merchant reads and the point-of-sale invoice reuse the same services as the dashboard and `/api/v1`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { APP_REAUTH_WINDOW_MS, parseDeviceKey, type AppAuthService, type DeviceRow } from "../app-auth.js";
import { DISPLAY_STATUSES, isTimeZone, type AppReads } from "../app-reads.js";
import type { AuditEntry, AuditLog } from "../audit.js";
import type { Config } from "../config.js";
import { InvoiceError, type InvoiceService } from "../invoices.js";
import type { ProjectRow, ProjectService } from "../projects.js";
import { PUSH_EVENTS, type PushService } from "../push.js";
import { verifyPassword, type UserRow, type UserService } from "../users.js";
import { installErrorHandler } from "./project-api.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The app device behind the access token (`/app/v1`). */
    device?: DeviceRow;
  }
}

export interface AppApiDeps {
  config: Config;
  invoices: InvoiceService;
  projects: ProjectService;
  users: UserService;
  audit: AuditLog;
  appAuth: AppAuthService;
  appReads: AppReads;
  push: PushService;
}

const AUTH_LIMIT = { rateLimit: { max: 10, timeWindow: "1 minute" } };
const unauthorized = (reply: FastifyReply, message = "Sign in again.") => reply.code(401).send({ error: { code: "unauthorized", message } });

const LoginBody = z
  .object({
    email: z.string().trim().max(254),
    password: z.string().max(200),
    device: z
      .object({
        name: z.string().trim().min(1).max(80),
        platform: z.enum(["ios"]),
        app: z.enum(["business", "wallet"]),
        public_key: z.string().trim().max(400).refine((k) => Boolean(parseDeviceKey(k)), "must be a P-256 public key, base64 DER (SPKI)"),
      })
      .strict(),
  })
  .strict();

const TokenBody = z
  .object({
    device_id: z.string().max(64),
    refresh_token: z.string().max(100),
    nonce: z.string().max(64),
    signature: z.string().max(200),
  })
  .strict();

const PosInvoiceBody = z
  .object({
    amount: z.union([z.string().max(40), z.number().positive()]),
    order_id: z.string().trim().min(1).max(128).optional(),
    description: z.string().max(500).optional(),
  })
  .strict();

/** "business: iPhone 15", cut short: device names are typed by users, and the audit log refuses secret-shaped values. */
const deviceLabel = (d: Pick<DeviceRow, "app" | "name">) => `${d.app}: ${d.name.slice(0, 40)}`;

const userJson = (u: UserRow) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

/** Throws 403 reauth_required unless this device re-entered the password in the last 5 minutes. For later dangerous actions. */
export function requireAppReauth(appAuth: AppAuthService, req: FastifyRequest) {
  if (!req.device || !appAuth.isReauthFresh(req.device.id)) {
    throw new InvoiceError("Confirm your password to continue.", 403, "reauth_required");
  }
}

export async function appApiRoutes(app: FastifyInstance, deps: AppApiDeps) {
  const { config, invoices, projects, users, audit, appAuth, appReads, push } = deps;
  installErrorHandler(app);
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });

  const record = (req: FastifyRequest, user: UserRow | undefined, entry: Omit<AuditEntry, "actor" | "ip">) =>
    audit.record({ ...entry, actor: user ? { id: user.id, email: user.email } : null, ip: req.ip });

  app.post("/login", { config: AUTH_LIMIT }, async (req, reply) => {
    const body = LoginBody.parse(req.body);
    const user = await users.verifyCredentials(body.email, body.password);
    if (!user) return reply.code(401).send({ error: { code: "invalid_credentials", message: "Wrong email or password." } });
    const { device, tokens, unlinked } = appAuth.link(user, {
      name: body.device.name,
      platform: body.device.platform,
      app: body.device.app,
      publicKey: body.device.public_key,
    });
    users.touchLogin(user.id);
    record(req, user, { action: "app.login", target: user.id, new: device.app });
    record(req, user, { action: "app.device_linked", target: device.id, new: deviceLabel(device) });
    for (const id of unlinked) record(req, user, { action: "app.device_unlinked", target: id, old: "oldest device over the limit" });
    return { ...tokens, user: userJson(user) };
  });

  app.get("/token/nonce", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { device_id } = z.object({ device_id: z.string().max(64) }).parse(req.query ?? {});
    const nonce = appAuth.nonce(device_id);
    if (!nonce) return unauthorized(reply);
    return nonce;
  });

  app.post("/token", { config: AUTH_LIMIT }, async (req, reply) => {
    const body = TokenBody.parse(req.body);
    const active = (userId: string) => {
      const u = users.get(userId);
      return Boolean(u && !u.disabled);
    };
    const tokens = appAuth.refresh(
      { deviceId: body.device_id, refreshToken: body.refresh_token, nonce: body.nonce, signature: body.signature },
      active,
    );
    if (!tokens) return unauthorized(reply);
    const user = users.get(appAuth.device(body.device_id)!.user_id)!;
    return { ...tokens, user: userJson(user) };
  });

  // Everything below needs an access token.
  await app.register(async (authed) => {
    authed.addHook("onRequest", async (req, reply) => {
      const header = req.headers.authorization ?? "";
      const resolved = appAuth.resolve(header.startsWith("Bearer ") ? header.slice(7).trim() : undefined);
      if (!resolved) return unauthorized(reply);
      req.device = resolved.device;
      req.user = resolved.user;
    });

    authed.delete("/devices/me", async (req, reply) => {
      appAuth.revoke(req.device!.id);
      record(req, req.user, { action: "app.device_unlinked", target: req.device!.id, old: deviceLabel(req.device!) });
      return reply.code(204).send();
    });

    authed.get("/me", async (req) => {
      const user = req.user!;
      const list = user.role === "admin" ? projects.list() : projects.list(users.projectIds(user.id));
      return {
        user: userJson(user),
        projects: list.map((p) => ({ id: p.id, name: p.name, role: user.role === "admin" ? "admin" : "member", network: p.network, status: p.status })),
      };
    });

    authed.post("/me/reauth", { config: AUTH_LIMIT }, async (req) => {
      const { password } = z.object({ password: z.string().min(1).max(200) }).strict().parse(req.body);
      const user = req.user!;
      if (!(await verifyPassword(password, user.password_hash))) {
        record(req, user, { action: "app.reauth_failed", target: req.device!.id });
        throw new InvoiceError("Wrong password.", 401, "invalid_credentials");
      }
      const until = appAuth.grantReauth(req.device!.id);
      return { ok: true, until: new Date(until).toISOString(), window_seconds: APP_REAUTH_WINDOW_MS / 1000 };
    });

    authed.put("/devices/me/push", async (req) => {
      const body = z
        .object({
          apns_token: z.string().regex(/^[0-9a-fA-F]{32,200}$/, "must be the hex APNs device token"),
          environment: z.enum(["sandbox", "production"]),
          topics: z.array(z.enum(PUSH_EVENTS)).max(PUSH_EVENTS.length).default([...PUSH_EVENTS]),
        })
        .strict()
        .parse(req.body);
      push.setToken(req.device!.id, { apnsToken: body.apns_token.toLowerCase(), environment: body.environment, topics: body.topics });
      return { ok: true, push_enabled: push.enabled, topics: [...new Set(body.topics)] };
    });

    // ---------- one project: members of it, or any admin. Anything else is 404, as in the dashboard.
    await authed.register(
      async (scope) => {
        scope.addHook("onRequest", async (req, reply) => {
          const pid = (req.params as { pid?: string }).pid ?? "";
          const project = projects.get(pid);
          if (!project || !users.canAccess(req.user!, pid)) {
            return reply.code(404).send({ error: { code: "not_found", message: "Project not found." } });
          }
          req.project = project;
        });
        const projectOf = (req: FastifyRequest): ProjectRow => req.project!;

        scope.get("/summary", async (req) => {
          const { tz } = z.object({ tz: z.string().max(64).optional() }).parse(req.query ?? {});
          const zone = tz || "UTC";
          if (!isTimeZone(zone)) throw new InvoiceError("tz must be an IANA time zone such as Asia/Amman.", 400, "invalid_request");
          return appReads.summary(projectOf(req), zone);
        });

        scope.get("/invoices", async (req) => {
          const q = z
            .object({
              status: z.enum(DISPLAY_STATUSES).optional(),
              q: z.string().trim().max(100).optional(),
              cursor: z.string().max(400).optional(),
              limit: z.coerce.number().int().min(1).max(100).optional(),
            })
            .parse(req.query ?? {});
          return appReads.listInvoices(projectOf(req).id, { status: q.status, q: q.q || undefined, cursor: q.cursor || undefined, limit: q.limit });
        });

        scope.get<{ Params: { id: string } }>("/invoices/:id", async (req, reply) => {
          const inv = invoices.find(projectOf(req).id, req.params.id);
          if (!inv) return reply.code(404).send({ error: { code: "not_found", message: "Invoice not found." } });
          return { ...appReads.appInvoice(inv), events: appReads.events(inv) };
        });

        /** Point of sale: the same InvoiceService.create as the API, with only what a shop counter needs. */
        scope.post("/invoices", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
          const body = PosInvoiceBody.parse(req.body);
          const { invoice, created } = invoices.create(projectOf(req), { amount: body.amount, orderId: body.order_id, description: body.description });
          return reply.code(created ? 201 : 200).send(appReads.appInvoice(invoice));
        });

        /** Customers' withdrawal requests from store credit. Read-only. */
        scope.get("/refunds", async (req) => {
          const q = z
            .object({
              status: z.enum(["requested", "broadcast", "sent", "failed", "rejected", "cancelled"]).optional(),
              cursor: z.string().max(400).optional(),
              limit: z.coerce.number().int().min(1).max(100).optional(),
            })
            .parse(req.query ?? {});
          return appReads.refunds(projectOf(req), { status: q.status, cursor: q.cursor || undefined, limit: q.limit });
        });

        scope.get("/transactions", async (req) => {
          const q = z
            .object({ cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(100).optional() })
            .parse(req.query ?? {});
          return appReads.transactions(projectOf(req), { cursor: q.cursor || undefined, limit: q.limit });
        });
      },
      { prefix: "/projects/:pid" },
    );
  });
}
