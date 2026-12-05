import { describe, expect, it } from "vitest";
import { verifySignature } from "../src/webhooks.js";
import { MERCHANT, setup } from "./helpers.js";

const settle = () => new Promise((r) => setTimeout(r, 20));
const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const csrf = { "x-trongate-csrf": "1" };

async function withAdmin(env: Record<string, string> = {}) {
  const t = await setup({ ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env });
  async function login(email: string, password: string) {
    const res = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: { email, password } });
    const cookie = String(res.headers["set-cookie"] ?? "").split(";")[0];
    return { status: res.statusCode, headers: { cookie, ...csrf } };
  }
  const admin = (await login(ADMIN.email, ADMIN.password)).headers;
  /** Re-enters the password for a session: dangerous actions need it within the last 5 minutes. */
  const reauth = (headers: Record<string, string>, password = ADMIN.password) =>
    t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers, payload: { password } });
  const dash = (headers: Record<string, string>) => ({
    get: (url: string) => t.app.inject({ method: "GET", url: `/dashboard/api${url}`, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/dashboard/api${url}`, headers, payload }),
    patch: (url: string, payload: object) => t.app.inject({ method: "PATCH", url: `/dashboard/api${url}`, headers, payload }),
  });
  /** Creates a second project (on its own wallet) with a project user, through the admin API. */
  async function createProject(extra: Record<string, unknown> = {}) {
    const res = await dash(admin).post("/admin/projects", {
      name: "Shop B",
      network: "nile",
      merchant_address: OTHER_WALLET,
      webhook_url: "https://shop-b.example/hooks",
      owner_email: "owner@shop-b.example",
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { project: { id: string }; api_key: string; webhook_secret: string; owner: { user: { email: string }; password: string } };
  }
  return { ...t, login, admin, dash, createProject, reauth };
}

describe("projects", () => {
  it("keeps each project's invoices, order ids and keys separate", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const bAuth = { authorization: `Bearer ${b.api_key}` };

    const a1 = await t.createInvoice({ amount: "10", order_id: "SAME-1" });
    const b1 = await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: bAuth, payload: { amount: "10", order_id: "SAME-1" } });
    expect(b1.statusCode).toBe(201);
    expect(b1.json().id).not.toBe(a1.body.id);
    expect(b1.json().pay_address).toBe(OTHER_WALLET);

    // Project B can't read A's invoice by id or order id, and its list only holds its own.
    expect((await t.app.inject({ method: "GET", url: `/api/v1/invoices/${a1.body.id}`, headers: bAuth })).statusCode).toBe(404);
    const list = (await t.app.inject({ method: "GET", url: "/api/v1/invoices", headers: bAuth })).json();
    expect(list.data.map((i: { id: string }) => i.id)).toEqual([b1.json().id]);
    const viaOrder = (await t.app.inject({ method: "GET", url: "/api/v1/invoices/SAME-1", headers: bAuth })).json();
    expect(viaOrder.id).toBe(b1.json().id);
  });

  it("watches every project wallet and sends each project's webhook to its own endpoint, signed with its own secret", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/invoices",
      headers: { authorization: `Bearer ${b.api_key}` },
      payload: { amount: "7", order_id: "B-7" },
    });
    const inv = created.json();
    t.chain.send({ value: t.units(inv.amount_due), at: t.clock.now + 10_000, to: OTHER_WALLET });
    t.clock.now += 120_000;
    await t.watcher.tick();
    expect(t.invoices.get(inv.id)!.status).toBe("paid");

    await t.webhooks.flush();
    await settle();
    const paid = t.delivered.find((d) => JSON.parse(d.body).type === "invoice.paid")!;
    expect(paid.url).toBe("https://shop-b.example/hooks");
    expect(verifySignature(paid.body, paid.headers["TronGate-Signature"], b.webhook_secret, 300, Math.floor(Date.now() / 1000))).toBe(true);
    expect(JSON.parse(paid.body).data.invoice.project_id).toBe(b.project.id);
  });

  it("refuses a second active project on the same wallet and network", async () => {
    const t = await withAdmin();
    const res = await t.dash(t.admin).post("/admin/projects", { name: "Dup", network: "nile", merchant_address: MERCHANT });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("wallet_in_use");
  });

  it("revoked keys and disabled projects lose API access", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const bAuth = { authorization: `Bearer ${b.api_key}` };
    expect((await t.app.inject({ method: "GET", url: "/api/v1/account", headers: bAuth })).statusCode).toBe(200);

    expect((await t.reauth(t.admin)).statusCode).toBe(200);
    expect((await t.dash(t.admin).patch(`/admin/projects/${b.project.id}`, { status: "disabled" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/v1/account", headers: bAuth })).statusCode).toBe(401);
    await t.dash(t.admin).patch(`/admin/projects/${b.project.id}`, { status: "active" });

    const keys = (await t.dash(t.admin).get(`/projects/${b.project.id}/keys`)).json().data;
    await t.app.inject({ method: "DELETE", url: `/dashboard/api/projects/${b.project.id}/keys/${keys[0].id}`, headers: t.admin });
    expect((await t.app.inject({ method: "GET", url: "/api/v1/account", headers: bAuth })).statusCode).toBe(401);
  });
});

describe("dashboard auth", () => {
  it("signs in with email and password, and rejects wrong passwords", async () => {
    const t = await withAdmin();
    expect((await t.login(ADMIN.email, "wrong-password-123")).status).toBe(401);
    expect((await t.login("nobody@example.com", ADMIN.password)).status).toBe(401);
    const me = await t.dash(t.admin).get("/me");
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ email: ADMIN.email, role: "admin" });
    expect(JSON.stringify(me.json())).not.toContain("password_hash");
    expect((await t.app.inject({ method: "GET", url: "/dashboard/api/me" })).statusCode).toBe(401);
  });

  it("sets a hardened session cookie and requires the CSRF header on writes", async () => {
    const t = await withAdmin();
    const res = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: ADMIN });
    expect(String(res.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict/);
    const noCsrf = await t.app.inject({ method: "POST", url: "/dashboard/api/admin/projects", headers: { cookie: t.admin.cookie }, payload: {} });
    expect(noCsrf.statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/dashboard/api/login", payload: ADMIN })).statusCode).toBe(403);
  });

  it("signing out ends the session", async () => {
    const t = await withAdmin();
    await t.dash(t.admin).post("/logout");
    expect((await t.dash(t.admin).get("/me")).statusCode).toBe(401);
  });
});

describe("project users", () => {
  it("a project user sees only their project and can manage its payments", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const owner = await t.login(b.owner.user.email, b.owner.password);
    expect(owner.status).toBe(200);
    const d = t.dash(owner.headers);

    const me = (await d.get("/me")).json();
    expect(me.user.role).toBe("member");
    expect(me.projects.map((p: { id: string }) => p.id)).toEqual([b.project.id]);

    const defaultProject = t.projects.list().find((p) => p.env_managed)!;
    expect((await d.get(`/projects/${defaultProject.id}/invoices`)).statusCode).toBe(404);
    expect((await d.get("/admin/users")).statusCode).toBe(403);

    const inv = await d.post(`/projects/${b.project.id}/invoices`, { amount: "3" });
    expect(inv.statusCode).toBe(201);
    expect((await d.get(`/projects/${b.project.id}/stats`)).json().open_count).toBe(1);

    const key = await d.post(`/projects/${b.project.id}/keys`, { label: "server" });
    expect(key.json().key).toMatch(/^tg_test_/);

    // Webhook settings are theirs to change; the wallet is not.
    expect((await d.patch(`/projects/${b.project.id}/settings`, { webhook_url: "https://shop-b.example/v2" })).statusCode).toBe(200);
    expect((await d.patch(`/projects/${b.project.id}/settings`, { merchant_address: MERCHANT })).statusCode).toBe(400);
    expect(t.projects.get(b.project.id)!.merchant_address).toBe(OTHER_WALLET);
  });

  it("an existing user is added to a new project instead of duplicated, and disabling a user signs them out", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const owner = await t.login(b.owner.user.email, b.owner.password);
    const c = await t.dash(t.admin).post("/admin/projects", {
      name: "Shop C",
      network: "shasta",
      merchant_address: OTHER_WALLET,
      owner_email: b.owner.user.email,
    });
    expect(c.statusCode).toBe(201);
    expect(c.json().owner.password).toBeUndefined();
    const me = (await t.dash(owner.headers).get("/me")).json();
    expect(me.projects).toHaveLength(2);

    const uid = me.user.id;
    await t.reauth(t.admin);
    expect((await t.dash(t.admin).patch(`/admin/users/${uid}`, { disabled: true })).statusCode).toBe(200);
    expect((await t.dash(owner.headers).get("/me")).statusCode).toBe(401);
  });

  it("keeps at least one admin", async () => {
    const t = await withAdmin();
    const me = (await t.dash(t.admin).get("/me")).json();
    await t.reauth(t.admin);
    const res = await t.dash(t.admin).patch(`/admin/users/${me.user.id}`, { role: "member" });
    expect(res.statusCode).toBe(409);
  });
});

describe("webhook URL guard", () => {
  it("refuses to call private addresses unless explicitly allowed", async () => {
    const t = await withAdmin({ ALLOW_PRIVATE_WEBHOOKS: "false" });
    const b = await t.createProject({ webhook_url: "http://127.0.0.1:9999/hook" });
    const res = await t.dash(t.admin).post(`/projects/${b.project.id}/webhooks/test`);
    expect(res.json()).toMatchObject({ ok: false });
    expect(res.json().error).toMatch(/private/);
    expect(t.delivered).toHaveLength(0);
  });
});

describe("checkout branding", () => {
  it("shows the project's name on its checkout", async () => {
    const t = await withAdmin();
    const b = await t.createProject({ name: "Hoodie <Shop>" });
    const inv = (
      await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: { authorization: `Bearer ${b.api_key}` }, payload: { amount: "1" } })
    ).json();
    const page = await t.app.inject({ method: "GET", url: `/pay/${inv.id}` });
    expect(page.body).toContain("Hoodie &lt;Shop&gt;");
  });
});
