import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import { InvoiceError } from "./invoices.js";

export type Role = "admin" | "member";

export interface UserRow {
  id: string;
  email: string;
  name: string | null;
  password_hash: string;
  role: Role;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
}

export type PublicUser = Omit<UserRow, "password_hash"> & { project_ids: string[] };

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** `scrypt$N$r$p$salt$hash`, all base64url. No dependency, memory-hard, upgradeable parameters. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const key = await scrypt(password, Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return timingSafeEqual(key, expected);
}

export const generatePassword = () => randomBytes(15).toString("base64url");

// A real hash to compare against when the email doesn't exist, so login timing doesn't reveal accounts.
let dummyHash: Promise<string> | undefined;

export class UserService {
  constructor(
    private readonly db: DB,
    private readonly sessionTtlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(id: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  }

  getByEmail(email: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim()) as UserRow | undefined;
  }

  projectIds(userId: string): string[] {
    return (this.db.prepare("SELECT project_id FROM project_members WHERE user_id = ?").all(userId) as { project_id: string }[]).map(
      (r) => r.project_id,
    );
  }

  toPublic(u: UserRow): PublicUser {
    const { password_hash: _h, ...rest } = u;
    return { ...rest, project_ids: this.projectIds(u.id) };
  }

  list(): PublicUser[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY created_at").all() as UserRow[]).map((u) => this.toPublic(u));
  }

  /** Members of one project (for the project's own Team view). */
  listForProject(projectId: string): PublicUser[] {
    return (
      this.db
        .prepare("SELECT u.* FROM users u JOIN project_members m ON m.user_id = u.id WHERE m.project_id = ? ORDER BY u.created_at")
        .all(projectId) as UserRow[]
    ).map((u) => this.toPublic(u));
  }

  hasAdmin(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND disabled = 0 LIMIT 1").get());
  }

  async create(input: { email: string; name?: string; role: Role; password?: string; projectIds?: string[] }) {
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new InvoiceError("A valid email is required.");
    if (this.getByEmail(email)) throw new InvoiceError("A user with this email already exists.", 409, "email_taken");
    const password = input.password ?? generatePassword();
    if (password.length < 12) throw new InvoiceError("Password must be at least 12 characters.");
    const row: UserRow = {
      id: newId("usr", 16),
      email,
      name: input.name?.trim() || null,
      password_hash: await hashPassword(password),
      role: input.role,
      disabled: 0,
      created_at: this.now(),
      last_login_at: null,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, last_login_at)
           VALUES (@id, @email, @name, @password_hash, @role, @disabled, @created_at, @last_login_at)`,
        )
        .run(row);
      this.setProjects(row.id, input.projectIds ?? []);
    })();
    return { user: this.toPublic(row), password };
  }

  update(id: string, input: { name?: string | null; role?: Role; disabled?: boolean; projectIds?: string[] }): PublicUser {
    const u = this.get(id);
    if (!u) throw new InvoiceError("User not found.", 404, "not_found");
    const role = input.role ?? u.role;
    const disabled = input.disabled === undefined ? u.disabled : input.disabled ? 1 : 0;
    if (u.role === "admin" && (role !== "admin" || disabled) && this.activeAdminCount() <= 1 && !u.disabled) {
      throw new InvoiceError("Keep at least one active admin.", 409, "last_admin");
    }
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE users SET name=?, role=?, disabled=? WHERE id=?")
        .run(input.name === undefined ? u.name : input.name?.trim() || null, role, disabled, id);
      if (input.projectIds) this.setProjects(id, input.projectIds);
      if (disabled) this.revokeSessions(id);
    })();
    return this.toPublic(this.get(id)!);
  }

  private activeAdminCount() {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND disabled=0").get() as { c: number }).c;
  }

  private setProjects(userId: string, projectIds: string[]) {
    this.db.prepare("DELETE FROM project_members WHERE user_id = ?").run(userId);
    const insert = this.db.prepare("INSERT INTO project_members (user_id, project_id) VALUES (?, ?)");
    for (const pid of new Set(projectIds)) {
      if (!this.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(pid)) throw new InvoiceError(`Unknown project ${pid}.`, 404, "not_found");
      insert.run(userId, pid);
    }
  }

  async setPassword(id: string, password: string) {
    if (password.length < 12) throw new InvoiceError("Password must be at least 12 characters.");
    this.db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(await hashPassword(password), id);
    this.revokeSessions(id);
  }

  canAccess(user: UserRow, projectId: string): boolean {
    if (user.role === "admin") return true;
    return Boolean(this.db.prepare("SELECT 1 FROM project_members WHERE user_id=? AND project_id=?").get(user.id, projectId));
  }

  // ---------- sessions ----------

  /** Checks an email and password without opening a session. Same timing whether or not the account exists. */
  async verifyCredentials(email: string, password: string): Promise<UserRow | undefined> {
    const user = this.getByEmail(email);
    if (!user || user.disabled) {
      dummyHash ??= hashPassword("not-a-real-password");
      await verifyPassword(password, await dummyHash);
      return undefined;
    }
    return (await verifyPassword(password, user.password_hash)) ? user : undefined;
  }

  touchLogin(userId: string) {
    this.db.prepare("UPDATE users SET last_login_at=? WHERE id=?").run(this.now(), userId);
  }

  async login(email: string, password: string): Promise<{ token: string; user: UserRow } | undefined> {
    const user = await this.verifyCredentials(email, password);
    if (!user) return undefined;
    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
    this.db
      .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(sha256(token), user.id, now, now + this.sessionTtlMs);
    this.db.prepare("UPDATE users SET last_login_at=? WHERE id=?").run(now, user.id);
    return { token, user };
  }

  resolveSession(token: string | undefined): UserRow | undefined {
    if (!token || token.length > 100) return undefined;
    const row = this.db
      .prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
      )
      .get(sha256(token), this.now()) as UserRow | undefined;
    return row;
  }

  logout(token: string | undefined) {
    if (token) this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
  }

  /** Ends every dashboard session and every app device of a user (disable, password change or reset). */
  revokeSessions(userId: string) {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    const now = this.now();
    this.db.prepare("DELETE FROM app_access_tokens WHERE device_id IN (SELECT id FROM app_devices WHERE user_id = ?)").run(userId);
    this.db.prepare("DELETE FROM app_push_tokens WHERE device_id IN (SELECT id FROM app_devices WHERE user_id = ?)").run(userId);
    this.db
      .prepare("UPDATE app_devices SET revoked_at = ?, refresh_hash = NULL, reauth_until = NULL WHERE user_id = ? AND revoked_at IS NULL")
      .run(now, userId);
  }
}
