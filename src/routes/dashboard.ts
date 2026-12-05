import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { InvoiceError } from "../invoices.js";
import type { ProjectInput, ProjectRow, ProjectService } from "../projects.js";
import { isValidTronAddress } from "../tron/address.js";
import { generatePassword, type UserService } from "../users.js";
import { CSRF_HEADER, readCookie, requireAdmin, requireSession, SESSION_COOKIE, sessionCookie } from "./auth.js";
import { httpUrlSchema, installErrorHandler, projectRoutes, projectToJson, type ProjectApiDeps } from "./project-api.js";

interface Deps extends ProjectApiDeps {
  projects: ProjectService;
  users: UserService;
}

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must look like #26a17b");
const network = z.enum(["mainnet", "nile", "shasta"]);

/** Fields a project's own users may change. */
const MemberSettings = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  webhook_url: httpUrlSchema.nullable().optional(),
  brand_color: color.nullable().optional(),
  invoice_ttl_minutes: z.number().int().min(5).max(1440).nullable().optional(),
});
/** Admins can also move the wallet, switch networks, and enable or disable the project. */
const AdminSettings = MemberSettings.extend({
  merchant_address: tronAddress.optional(),
  network: network.optional(),
  allow_simulation: z.boolean().optional(),
  status: z.enum(["active", "disabled"]).optional(),
});
const ADMIN_ONLY = ["merchant_address", "network", "allow_simulation", "status"] as const;
const ENV_MANAGED = ["merchant_address", "network", "allow_simulation", "webhook_url"] as const;

const toInput = (b: z.infer<typeof AdminSettings>): ProjectInput => ({
  name: b.name,
  webhookUrl: b.webhook_url,
  brandColor: b.brand_color,
  invoiceTtlMinutes: b.invoice_ttl_minutes,
  merchantAddress: b.merchant_address,
  network: b.network,
  allowSimulation: b.allow_simulation,
  status: b.status,
});

const Password = z.string().min(12, "must be at least 12 characters").max(200);

export async function dashboardRoutes(app: FastifyInstance, deps: Deps) {
  const { config, projects, users, invoices, watcher } = deps;
  const secureCookie = config.publicUrl.startsWith("https://");
  installErrorHandler(app);

  app.post("/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (req.headers[CSRF_HEADER] !== "1") return reply.code(403).send({ error: { code: "csrf", message: "Missing CSRF header." } });
    const body = z.object({ email: z.string().trim().max(254), password: z.string().max(200) }).parse(req.body);
    const session = await users.login(body.email, body.password);
    if (!session) return reply.code(401).send({ error: { code: "invalid_credentials", message: "Wrong email or password." } });
    reply.header("set-cookie", sessionCookie(session.token, config.sessionTtlMs / 1000, secureCookie));
    return { user: users.toPublic(session.user) };
  });

  await app.register(async (authed) => {
    authed.addHook("onRequest", requireSession(users));

    authed.post("/logout", async (req, reply) => {
      users.logout(readCookie(req, SESSION_COOKIE));
      reply.header("set-cookie", sessionCookie("", 0, secureCookie));
      return { ok: true };
    });

    authed.get("/me", async (req) => {
      const user = req.user!;
      const list = user.role === "admin" ? projects.list() : projects.list(users.projectIds(user.id));
      return {
        user: users.toPublic(user),
        projects: list.map((p) => projectToJson(p, config)),
        networks: Object.fromEntries(Object.entries(config.networks).map(([k, n]) => [k, { token: n.token }])),
        watcher: watcher.health(),
      };
    });

    authed.post("/me/password", async (req) => {
      const body = z.object({ current_password: z.string().max(200), new_password: Password }).parse(req.body);
      const fresh = users.get(req.user!.id)!;
      const ok = await users.login(fresh.email, body.current_password);
      if (!ok) throw new InvoiceError("Current password is wrong.", 400, "invalid_credentials");
      users.logout(ok.token);
      await users.setPassword(fresh.id, body.new_password); // also signs out other sessions
      return { ok: true };
    });

    // ---------- one project (members of it, or any admin) ----------
    await authed.register(
      async (scope) => {
        scope.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
          const pid = (req.params as { pid?: string }).pid ?? "";
          const project = projects.get(pid);
          if (!project || !users.canAccess(req.user!, pid)) {
            return reply.code(404).send({ error: { code: "not_found", message: "Project not found." } });
          }
          req.project = project;
        });

        // Pass only the services: the options object Fastify gave us also carries this plugin's own `prefix`.
        await scope.register(projectRoutes, { config: deps.config, db: deps.db, invoices, webhooks: deps.webhooks, watcher });

        scope.get("/settings", async (req) => {
          const p = req.project!;
          return {
            project: projectToJson(p, config),
            webhook_secret: p.webhook_secret,
            api_keys: projects.listApiKeys(p.id).map(keyToJson),
            members: users.listForProject(p.id).map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role })),
          };
        });

        scope.patch("/settings", async (req) => {
          const isAdmin = req.user!.role === "admin";
          const body = (isAdmin ? AdminSettings : MemberSettings).strict().parse(req.body) as z.infer<typeof AdminSettings>;
          if (!isAdmin && ADMIN_ONLY.some((k) => k in body)) throw new InvoiceError("Only admins can change this.", 403, "forbidden");
          guardEnvManaged(req.project!, body);
          return projectToJson(projects.update(req.project!.id, toInput(body)), config);
        });

        scope.post("/webhook-secret/rotate", async (req) => {
          if (req.project!.env_managed && config.legacy?.webhookSecret) {
            throw new InvoiceError("This project's webhook secret comes from WEBHOOK_SECRET in the server environment.", 409, "env_managed");
          }
          return { webhook_secret: projects.rotateWebhookSecret(req.project!.id) };
        });

        scope.get("/keys", async (req) => ({ object: "list", data: projects.listApiKeys(req.project!.id).map(keyToJson) }));

        scope.post("/keys", async (req, reply) => {
          const { label } = z.object({ label: z.string().trim().max(60).optional() }).parse(req.body ?? {});
          const { key, row } = projects.createApiKey(req.project!.id, label);
          return reply.code(201).send({ ...keyToJson(row), key });
        });

        scope.delete<{ Params: { kid: string } }>("/keys/:kid", async (req, reply) => {
          if (!projects.revokeApiKey(req.project!.id, req.params.kid)) {
            return reply.code(404).send({ error: { code: "not_found", message: "Key not found or already revoked." } });
          }
          return { ok: true };
        });
      },
      { prefix: "/projects/:pid" },
    );

    // ---------- admin ----------
    await authed.register(
      async (admin) => {
        admin.addHook("onRequest", requireAdmin());

        admin.get("/projects", async () => ({
          object: "list",
          data: projects.list().map((p) => ({
            ...projectToJson(p, config),
            stats: invoices.stats(p),
            members: users.listForProject(p.id).map((u) => ({ id: u.id, email: u.email, name: u.name })),
          })),
        }));

        admin.post("/projects", async (req, reply) => {
          const body = z
            .object({
              name: z.string().trim().min(1).max(80),
              network,
              merchant_address: tronAddress,
              webhook_url: httpUrlSchema.optional(),
              brand_color: color.optional(),
              invoice_ttl_minutes: z.number().int().min(5).max(1440).optional(),
              allow_simulation: z.boolean().optional(),
              owner_email: z.email().optional(),
              owner_name: z.string().trim().max(80).optional(),
            })
            .parse(req.body);

          const project = projects.create({
            name: body.name,
            network: body.network,
            merchantAddress: body.merchant_address,
            webhookUrl: body.webhook_url ?? null,
            brandColor: body.brand_color ?? null,
            invoiceTtlMinutes: body.invoice_ttl_minutes ?? null,
            allowSimulation: body.allow_simulation,
          });
          const { key } = projects.createApiKey(project.id, "Initial key");

          // Every project gets a user who runs its payments: reuse an existing account or create one.
          let owner: { user: ReturnType<UserService["toPublic"]>; password?: string } | undefined;
          if (body.owner_email) {
            const existing = users.getByEmail(body.owner_email);
            if (existing) {
              owner = { user: users.update(existing.id, { projectIds: [...users.projectIds(existing.id), project.id] }) };
            } else {
              const created = await users.create({ email: body.owner_email, name: body.owner_name, role: "member", projectIds: [project.id] });
              owner = { user: created.user, password: created.password };
            }
          }
          return reply.code(201).send({ project: projectToJson(project, config), api_key: key, webhook_secret: project.webhook_secret, owner });
        });

        admin.patch<{ Params: { pid: string } }>("/projects/:pid", async (req) => {
          const project = projects.get(req.params.pid);
          if (!project) throw new InvoiceError("Project not found.", 404, "not_found");
          const body = AdminSettings.strict().parse(req.body);
          guardEnvManaged(project, body);
          return projectToJson(projects.update(project.id, toInput(body)), config);
        });

        admin.get("/users", async () => ({ object: "list", data: users.list().map(userToJson) }));

        admin.post("/users", async (req, reply) => {
          const body = z
            .object({
              email: z.email(),
              name: z.string().trim().max(80).optional(),
              role: z.enum(["admin", "member"]).default("member"),
              project_ids: z.array(z.string().max(64)).max(200).default([]),
              password: Password.optional(),
            })
            .parse(req.body);
          const { user, password } = await users.create({
            email: body.email,
            name: body.name,
            role: body.role,
            projectIds: body.project_ids,
            password: body.password,
          });
          return reply.code(201).send({ user: userToJson(user), password: body.password ? undefined : password });
        });

        admin.patch<{ Params: { uid: string } }>("/users/:uid", async (req) => {
          const body = z
            .object({
              name: z.string().trim().max(80).nullable().optional(),
              role: z.enum(["admin", "member"]).optional(),
              disabled: z.boolean().optional(),
              project_ids: z.array(z.string().max(64)).max(200).optional(),
            })
            .strict()
            .parse(req.body);
          if (req.params.uid === req.user!.id && (body.disabled || body.role === "member")) {
            throw new InvoiceError("You can't demote or disable yourself.", 409, "self_lockout");
          }
          return userToJson(users.update(req.params.uid, { name: body.name, role: body.role, disabled: body.disabled, projectIds: body.project_ids }));
        });

        admin.post<{ Params: { uid: string } }>("/users/:uid/reset-password", async (req) => {
          const user = users.get(req.params.uid);
          if (!user) throw new InvoiceError("User not found.", 404, "not_found");
          const password = generatePassword();
          await users.setPassword(user.id, password);
          return { password };
        });
      },
      { prefix: "/admin" },
    );
  });

  function guardEnvManaged(project: ProjectRow, body: Record<string, unknown>) {
    if (project.env_managed && ENV_MANAGED.some((k) => k in body)) {
      throw new InvoiceError(
        "This project is configured by environment variables (MERCHANT_ADDRESS, NETWORK, WEBHOOK_URL, ALLOW_SIMULATION). Change them there.",
        409,
        "env_managed",
      );
    }
  }
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

function keyToJson(k: { id: string; label: string | null; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null }) {
  return { id: k.id, label: k.label, prefix: k.prefix, created_at: iso(k.created_at), last_used_at: iso(k.last_used_at), revoked_at: iso(k.revoked_at) };
}

function userToJson(u: ReturnType<UserService["toPublic"]>) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    disabled: Boolean(u.disabled),
    project_ids: u.project_ids,
    created_at: iso(u.created_at),
    last_login_at: iso(u.last_login_at),
  };
}
