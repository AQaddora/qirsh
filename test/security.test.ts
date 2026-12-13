// Dangerous-action protections: password re-entry (reauth), the admin wallet change, and the audit log.
import { describe, expect, it } from "vitest";
import { migrate, openDatabase, SCHEMA_VERSION } from "../src/db.js";
import { generateWallet } from "../scripts/wallet-kit.js";
import { FEE_PAYER, MERCHANT, setup } from "./helpers.js";

const OTHER_WALLET = "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs";
const NEW_WALLET = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const ADMIN = { email: "admin@example.com", password: "correct-horse-battery" };
const csrf = { "x-qirsh-csrf": "1" };
const MIN = 60_000;

async function withAdmin(opts: { forwarder?: boolean } = {}) {
  const t = await setup({ ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password }, opts);
  async function login(email: string, password: string) {
    const res = await t.app.inject({ method: "POST", url: "/dashboard/api/login", headers: csrf, payload: { email, password } });
    expect(res.statusCode).toBe(200);
    return { cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, ...csrf };
  }
  const admin = await login(ADMIN.email, ADMIN.password);
  const dash = (headers: Record<string, string>) => ({
    get: (url: string) => t.app.inject({ method: "GET", url: `/dashboard/api${url}`, headers }),
    post: (url: string, payload?: object) => t.app.inject({ method: "POST", url: `/dashboard/api${url}`, headers, payload }),
    patch: (url: string, payload: object) => t.app.inject({ method: "PATCH", url: `/dashboard/api${url}`, headers, payload }),
    del: (url: string) => t.app.inject({ method: "DELETE", url: `/dashboard/api${url}`, headers }),
  });
  const reauth = (headers: Record<string, string>, password = ADMIN.password) => dash(headers).post("/me/reauth", { password });
  async function createProject(extra: Record<string, unknown> = {}) {
    const res = await dash(admin).post("/admin/projects", { name: "Shop B", network: "nile", merchant_address: OTHER_WALLET, owner_email: "owner@shop-b.example", ...extra });
    expect(res.statusCode).toBe(201);
    return res.json() as { project: { id: string }; api_key: string; webhook_secret: string; owner: { user: { id: string; email: string }; password: string } };
  }
  const auditRows = () => t.db.prepare("SELECT * FROM audit_log ORDER BY created_at, rowid").all() as Record<string, unknown>[];
  return { ...t, login, admin, dash, reauth, createProject, auditRows };
}

const expectReauth = (res: { statusCode: number; json: () => { error: { code: string } } }) => {
  expect(res.statusCode).toBe(403);
  expect(res.json().error.code).toBe("reauth_required");
};

describe("reauth", () => {
  it("is required, succeeds with the right password, and expires after 5 minutes", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    expectReauth(await t.dash(t.admin).post(`/projects/${b.project.id}/webhook-secret/rotate`));
    expect((await t.dash(t.admin).get("/me/reauth")).json()).toEqual({ fresh: false, reauth_until: null });

    const wrong = await t.reauth(t.admin, "not-my-password-1");
    expect(wrong.statusCode).toBe(401);
    expectReauth(await t.dash(t.admin).post(`/projects/${b.project.id}/webhook-secret/rotate`));

    const ok = await t.reauth(t.admin);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().reauth_until).toBe(new Date(t.clock.now + 5 * MIN).toISOString());
    expect((await t.dash(t.admin).get("/me/reauth")).json().fresh).toBe(true);
    const rotated = await t.dash(t.admin).post(`/projects/${b.project.id}/webhook-secret/rotate`);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().webhook_secret).toMatch(/^whsec_/);

    t.clock.now += 5 * MIN - 1000;
    expect((await t.dash(t.admin).post(`/projects/${b.project.id}/webhook-secret/rotate`)).statusCode).toBe(200);
    t.clock.now += 2000;
    expectReauth(await t.dash(t.admin).post(`/projects/${b.project.id}/webhook-secret/rotate`));
  });

  it("belongs to one session, ends with it, and keeps the CSRF check", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const other = await t.login(ADMIN.email, ADMIN.password);
    await t.reauth(t.admin);
    expectReauth(await t.dash(other).post(`/projects/${b.project.id}/webhook-secret/rotate`));

    const noCsrf = await t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers: { cookie: t.admin.cookie }, payload: { password: ADMIN.password } });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe("csrf");
    expect((await t.app.inject({ method: "POST", url: "/dashboard/api/me/reauth", headers: csrf, payload: { password: ADMIN.password } })).statusCode).toBe(401);

    await t.dash(t.admin).post("/logout");
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM session_reauth").get()).toEqual({ n: 0 });
  });

  it("is rate-limited", async () => {
    const t = await withAdmin();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await t.reauth(t.admin, `wrong-password-${i}`)).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
    // Failed attempts are in the activity log.
    expect(t.auditRows().filter((r) => r.action === "auth.reauth_failed")).toHaveLength(10);
  });

  it("guards each dangerous action, and only when it actually changes something", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const pid = b.project.id;
    const d = t.dash(t.admin);
    const uid = b.owner.user.id;

    // Harmless edits, and resending the current values, need no password.
    expect((await d.patch(`/admin/projects/${pid}`, { name: "Shop B2", network: "nile", status: "active", merchant_address: OTHER_WALLET })).statusCode).toBe(200);
    expect((await d.patch(`/projects/${pid}/settings`, { webhook_url: "https://shop-b.example/v2" })).statusCode).toBe(200);
    expect((await d.patch(`/admin/users/${uid}`, { name: "Owner" })).statusCode).toBe(200);
    const extra = await d.post(`/projects/${pid}/keys`, { label: "second" });
    expect((await d.del(`/projects/${pid}/keys/${extra.json().id}`)).statusCode).toBe(200); // not the last key

    expectReauth(await d.patch(`/admin/projects/${pid}`, { merchant_address: NEW_WALLET }));
    expectReauth(await d.patch(`/projects/${pid}/settings`, { merchant_address: NEW_WALLET }));
    expectReauth(await d.patch(`/admin/projects/${pid}`, { network: "shasta" }));
    expectReauth(await d.patch(`/projects/${pid}/settings`, { deposit_mode: "forwarder" }));
    expectReauth(await d.patch(`/admin/projects/${pid}`, { status: "disabled" }));
    expectReauth(await d.post(`/projects/${pid}/webhook-secret/rotate`));
    const lastKey = (await d.get(`/projects/${pid}/keys`)).json().data.find((k: { revoked_at: string | null }) => !k.revoked_at);
    expectReauth(await d.del(`/projects/${pid}/keys/${lastKey.id}`));
    expectReauth(await d.patch(`/admin/users/${uid}`, { role: "admin" }));
    expectReauth(await d.patch(`/admin/users/${uid}`, { disabled: true }));
    expectReauth(await d.post(`/admin/users/${uid}/reset-password`));
    expectReauth(await d.post(`/admin/projects/${pid}/wallet`, { merchant_address: NEW_WALLET, confirm_suffix: NEW_WALLET.slice(-4) }));
    // Nothing changed.
    expect(t.projects.get(pid)).toMatchObject({ merchant_address: OTHER_WALLET, network: "nile", status: "active" });
    expect(t.projects.listApiKeys(pid).filter((k) => !k.revoked_at)).toHaveLength(1);

    await t.reauth(t.admin);
    expect((await d.patch(`/admin/projects/${pid}`, { network: "shasta" })).statusCode).toBe(200);
    expect((await d.patch(`/admin/users/${uid}`, { role: "admin" })).statusCode).toBe(200);
    expect((await d.post(`/admin/users/${uid}/reset-password`)).statusCode).toBe(200);
    expect((await d.del(`/projects/${pid}/keys/${lastKey.id}`)).statusCode).toBe(200);
    expect((await d.patch(`/admin/projects/${pid}`, { status: "disabled" })).statusCode).toBe(200);
  });

  it("applies to members too (rotating their project's webhook secret)", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const member = await t.login(b.owner.user.email, b.owner.password);
    expectReauth(await t.dash(member).post(`/projects/${b.project.id}/webhook-secret/rotate`));
    expect((await t.reauth(member, ADMIN.password)).statusCode).toBe(401);
    expect((await t.reauth(member, b.owner.password)).statusCode).toBe(200);
    expect((await t.dash(member).post(`/projects/${b.project.id}/webhook-secret/rotate`)).statusCode).toBe(200);
  });
});

describe("changing a project's wallet", () => {
  it("validates the address, the typed confirmation and the role, then records old → new", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const pid = b.project.id;
    const d = t.dash(t.admin);
    const url = `/admin/projects/${pid}/wallet`;
    await t.reauth(t.admin);

    const badChecksum = NEW_WALLET.slice(0, -1) + (NEW_WALLET.endsWith("H") ? "J" : "H");
    expect((await d.post(url, { merchant_address: badChecksum, confirm_suffix: badChecksum.slice(-4) })).statusCode).toBe(400);
    expect((await d.post(url, { merchant_address: "0x" + "ab".repeat(20), confirm_suffix: "abab" })).statusCode).toBe(400);
    const mismatch = await d.post(url, { merchant_address: NEW_WALLET, confirm_suffix: "ABCD" });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.code).toBe("confirmation_mismatch");
    expect((await d.post(url, { merchant_address: OTHER_WALLET, confirm_suffix: OTHER_WALLET.slice(-4) })).json().error.code).toBe("unchanged");
    // Another active project already uses MERCHANT on nile.
    expect((await d.post(url, { merchant_address: MERCHANT, confirm_suffix: MERCHANT.slice(-4) })).json().error.code).toBe("wallet_in_use");
    // Extra fields (a phrase, a key) are rejected, not ignored.
    const w = generateWallet();
    expect((await d.post(url, { merchant_address: w.address, confirm_suffix: w.address.slice(-4), mnemonic: w.mnemonic })).statusCode).toBe(400);

    const ok = await d.post(url, { merchant_address: NEW_WALLET, confirm_suffix: NEW_WALLET.slice(-4) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ project: { pay_address: NEW_WALLET }, previous_address: OTHER_WALLET });
    expect(ok.json().note).toMatch(/old address/);
    expect(t.projects.get(pid)!.merchant_address).toBe(NEW_WALLET);
    expect(t.auditRows().filter((r) => r.action === "project.wallet_changed")).toMatchObject([
      { project_id: pid, old_value: OTHER_WALLET, new_value: NEW_WALLET, actor_email: ADMIN.email },
    ]);

    // Members cannot change it, even after re-entering their password.
    const member = await t.login(b.owner.user.email, b.owner.password);
    await t.reauth(member, b.owner.password);
    expect((await t.dash(member).post(url, { merchant_address: OTHER_WALLET, confirm_suffix: OTHER_WALLET.slice(-4) })).statusCode).toBe(403);
    // The env-managed default project's wallet comes from MERCHANT_ADDRESS.
    const env = t.projects.list().find((p) => p.env_managed)!;
    expect((await d.post(`/admin/projects/${env.id}/wallet`, { merchant_address: w.address, confirm_suffix: w.address.slice(-4) })).json().error.code).toBe("env_managed");
  });

  it("in forwarder mode, checks the requirements again and says that existing invoices keep the old wallet", async () => {
    const t = await withAdmin({ forwarder: true });
    // Forwarder mode is available on this server, so the new project starts in it.
    const b = await t.createProject();
    expect(t.projects.get(b.project.id)!.deposit_mode).toBe("forwarder");
    await t.reauth(t.admin);
    const auth = { authorization: `Bearer ${b.api_key}` };
    const before = (await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: auth, payload: { amount: "10" } })).json();
    expect(before.forwarder.destination).toBe(OTHER_WALLET);

    // The fee payer can never be a project wallet.
    const refused = await t.dash(t.admin).post(`/admin/projects/${b.project.id}/wallet`, { merchant_address: FEE_PAYER, confirm_suffix: FEE_PAYER.slice(-4) });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("forwarder_requirements");

    const res = await t.dash(t.admin).post(`/admin/projects/${b.project.id}/wallet`, { merchant_address: NEW_WALLET, confirm_suffix: NEW_WALLET.slice(-4) });
    expect(res.statusCode).toBe(200);
    expect(res.json().note).toMatch(/keep their deposit addresses, which can only sweep to the old wallet/);
    const after = (await t.app.inject({ method: "POST", url: "/api/v1/invoices", headers: auth, payload: { amount: "10" } })).json();
    expect(after.forwarder.destination).toBe(NEW_WALLET);
    expect(t.invoices.get(before.id)!.forwarder_destination).toBe(OTHER_WALLET);
    expect(t.auditRows().map((r) => r.action)).toEqual(["project.created", "project.wallet_changed"]);
  });
});

describe("audit log", () => {
  it("a new project falls back to unique amounts when its network has no forwarder setup", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    expect(t.projects.get(b.project.id)!.deposit_mode).toBe("amount");
  });

  it("records project creation and every dangerous action, with no secrets in it", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const pid = b.project.id;
    const d = t.dash(t.admin);
    await t.reauth(t.admin);
    const rotated = (await d.post(`/projects/${pid}/webhook-secret/rotate`)).json().webhook_secret as string;
    const key = (await d.post(`/projects/${pid}/keys`, { label: "x" })).json() as { id: string; key: string };
    await d.del(`/projects/${pid}/keys/${key.id}`);
    const reset = (await d.post(`/admin/users/${b.owner.user.id}/reset-password`)).json().password as string;
    await d.patch(`/admin/users/${b.owner.user.id}`, { role: "admin" });
    await d.patch(`/admin/users/${b.owner.user.id}`, { disabled: true });
    await d.patch(`/admin/projects/${pid}`, { network: "shasta", status: "disabled" });
    await d.post(`/admin/projects/${pid}/wallet`, { merchant_address: NEW_WALLET, confirm_suffix: NEW_WALLET.slice(-4) });

    const rows = t.auditRows();
    expect(rows.map((r) => r.action)).toEqual([
      "project.created",
      "project.webhook_secret_rotated",
      "project.api_key_revoked",
      "user.password_reset",
      "user.role_changed",
      "user.disabled",
      "project.network_changed",
      "project.status_changed",
      "project.wallet_changed",
    ]);
    expect(rows[0]).toMatchObject({ project_id: pid, actor_email: ADMIN.email, new_value: `nile ${OTHER_WALLET} amount` });
    expect(rows.find((r) => r.action === "project.webhook_secret_rotated")).toMatchObject({ old_value: null, new_value: null });
    expect(rows.find((r) => r.action === "user.role_changed")).toMatchObject({ target: b.owner.user.email, old_value: "member", new_value: "admin" });

    const dump = JSON.stringify(rows);
    for (const secret of [b.api_key, b.webhook_secret, rotated, key.key, reset, b.owner.password, ADMIN.password]) expect(dump).not.toContain(secret);
    expect(dump).not.toMatch(/whsec_|tg_(test|live)_[A-Za-z0-9]{10}|scrypt\$/);
  });

  it("refuses to store a secret-shaped value", async () => {
    const t = await withAdmin();
    expect(() => t.audit.record({ action: "project.wallet_changed", new: "a".repeat(64) })).toThrow(/secret/);
    expect(() => t.audit.record({ action: "project.webhook_secret_rotated", new: "whsec_abc" })).toThrow(/secret/);
  });

  it("admins read everything; members read only their own project's entries", async () => {
    const t = await withAdmin();
    const b = await t.createProject();
    const c = await t.createProject({ name: "Shop C", network: "shasta", owner_email: "owner@shop-c.example" });
    await t.reauth(t.admin);
    await t.dash(t.admin).post(`/projects/${c.project.id}/webhook-secret/rotate`);

    const all = (await t.dash(t.admin).get("/admin/audit")).json().data;
    expect(all.map((r: { action: string }) => r.action)).toEqual(["project.webhook_secret_rotated", "project.created", "project.created"]);
    expect(all[0]).toHaveProperty("ip");
    expect((await t.dash(t.admin).get(`/admin/audit?project_id=${b.project.id}`)).json().data).toHaveLength(1);

    const member = await t.login(b.owner.user.email, b.owner.password);
    expect((await t.dash(member).get("/admin/audit")).statusCode).toBe(403);
    const own = (await t.dash(member).get(`/projects/${b.project.id}/audit`)).json().data;
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ action: "project.created", project_id: b.project.id });
    expect(own[0]).not.toHaveProperty("ip");
    expect((await t.dash(member).get(`/projects/${c.project.id}/audit`)).statusCode).toBe(404);
  });
});

describe("project creation body", () => {
  it("rejects unknown fields, so a phrase or key can never be stored by mistake", async () => {
    const t = await withAdmin();
    const w = generateWallet();
    const base = { name: "Gen", network: "nile", merchant_address: w.address };
    expect((await t.dash(t.admin).post("/admin/projects", { ...base, mnemonic: w.mnemonic })).statusCode).toBe(400);
    expect((await t.dash(t.admin).post("/admin/projects", { ...base, private_key: w.privateKeyHex })).statusCode).toBe(400);
    const ok = await t.dash(t.admin).post("/admin/projects", base);
    expect(ok.statusCode).toBe(201);
    expect(JSON.stringify(t.db.prepare("SELECT * FROM projects").all())).not.toContain(w.privateKeyHex);
  });
});

describe("migration", () => {
  it("adds audit_log and session_reauth to an existing database, and is safe to run again", () => {
    // Migration 7 (pinned: later migrations are tested on their own).
    const db = openDatabase(":memory:", { targetVersion: 6 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_log'").get()).toBeUndefined();
    migrate(db, 7);
    expect(db.pragma("user_version", { simple: true })).toBe(7);
    // Renumbering at a merge could replay it: every statement is IF NOT EXISTS.
    db.pragma("user_version = 6");
    expect(() => migrate(db, 7)).not.toThrow();
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('audit_log','session_reauth') ORDER BY name").all()).toEqual([
      { name: "audit_log" },
      { name: "session_reauth" },
    ]);
  });
});
