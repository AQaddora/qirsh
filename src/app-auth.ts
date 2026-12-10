import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import type { UserRow } from "./users.js";

/**
 * Sign-in for the Qirsh iOS apps (`/app/v1`). A device signs in with email and password once and registers a
 * P-256 public key from its Secure Enclave. It then gets a short access token and a long refresh token. Refreshing
 * needs a fresh server nonce signed with the device key, so a copied refresh token is useless without the phone.
 * Tokens are random and stored only as SHA-256 hashes.
 */

export const ACCESS_TTL_MS = 15 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
export const NONCE_TTL_MS = 2 * 60_000;
export const APP_REAUTH_WINDOW_MS = 5 * 60_000;
/** A user's devices beyond this are unlinked, least recently used first. */
export const MAX_DEVICES_PER_USER = 20;
/** Open nonces per device; older ones are dropped. */
const MAX_OPEN_NONCES = 5;

export type AppKind = "business" | "wallet";

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  app: AppKind;
  public_key: string;
  refresh_hash: string | null;
  refresh_expires_at: number | null;
  reauth_until: number | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface TokenPair {
  access_token: string;
  access_expires_at: string;
  refresh_token: string;
  device_id: string;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

/** The exact bytes a device signs to refresh. */
export const refreshMessage = (deviceId: string, nonce: string) => `qirsh-refresh:${deviceId}:${nonce}`;

/** Parses a base64 DER SPKI P-256 public key. Returns undefined for anything else. */
export function parseDeviceKey(base64: string): KeyObject | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length > 400) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return undefined;
    return key;
  } catch {
    return undefined;
  }
}

/** ECDSA P-256 SHA-256 over `message`, signature in base64 DER (what Security.framework produces). */
export function verifyDeviceSignature(publicKeyBase64: string, message: string, signatureBase64: string): boolean {
  const key = parseDeviceKey(publicKeyBase64);
  if (!key || !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64) || signatureBase64.length > 200) return false;
  try {
    return verify("sha256", Buffer.from(message, "utf8"), { key, dsaEncoding: "der" }, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

export class AppAuthService {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  device(id: string): DeviceRow | undefined {
    return this.db.prepare("SELECT * FROM app_devices WHERE id = ?").get(id) as DeviceRow | undefined;
  }

  /** Registers a new device for a user who just proved their password, and issues its first tokens. */
  link(user: UserRow, input: { name: string; platform: string; app: AppKind; publicKey: string }): { device: DeviceRow; tokens: TokenPair; unlinked: string[] } {
    const now = this.now();
    const id = newId("dev", 20);
    return this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO app_devices (id, user_id, name, platform, app, public_key, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, user.id, input.name, input.platform, input.app, input.publicKey, now, now);
      // Keep the newest devices; a phone that was reinstalled many times must not grow the table forever.
      const extra = this.db
        .prepare("SELECT id FROM app_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC LIMIT -1 OFFSET ?")
        .all(user.id, MAX_DEVICES_PER_USER) as { id: string }[];
      for (const d of extra) this.revoke(d.id);
      const tokens = this.issue(id);
      return { device: this.device(id)!, tokens, unlinked: extra.map((d) => d.id) };
    })();
  }

  /** A fresh single-use nonce for an active device, or undefined. */
  nonce(deviceId: string): { nonce: string; expires_at: string } | undefined {
    const device = this.device(deviceId);
    if (!device || device.revoked_at) return undefined;
    const now = this.now();
    const nonce = randomBytes(24).toString("base64url");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM app_nonces WHERE expires_at <= ?").run(now);
      this.db
        .prepare("DELETE FROM app_nonces WHERE device_id = ? AND nonce NOT IN (SELECT nonce FROM app_nonces WHERE device_id = ? ORDER BY expires_at DESC LIMIT ?)")
        .run(deviceId, deviceId, MAX_OPEN_NONCES - 1);
      this.db.prepare("INSERT INTO app_nonces (nonce, device_id, expires_at) VALUES (?, ?, ?)").run(nonce, deviceId, now + NONCE_TTL_MS);
    })();
    return { nonce, expires_at: new Date(now + NONCE_TTL_MS).toISOString() };
  }

  /**
   * Rotates a device's tokens. The nonce is spent first, whatever happens next, so a captured request cannot be
   * replayed. Returns undefined when anything is wrong (no detail, so a caller learns nothing).
   */
  refresh(input: { deviceId: string; refreshToken: string; nonce: string; signature: string }, userActive: (userId: string) => boolean): TokenPair | undefined {
    const now = this.now();
    return this.db.transaction(() => {
      const spent = this.db.prepare("DELETE FROM app_nonces WHERE nonce = ? AND device_id = ? AND expires_at > ?").run(input.nonce, input.deviceId, now);
      if (spent.changes !== 1) return undefined;
      const device = this.device(input.deviceId);
      if (!device || device.revoked_at || !device.refresh_hash || !userActive(device.user_id)) return undefined;
      if (device.refresh_hash !== sha256(input.refreshToken) || (device.refresh_expires_at ?? 0) <= now) return undefined;
      if (!verifyDeviceSignature(device.public_key, refreshMessage(device.id, input.nonce), input.signature)) return undefined;
      return this.issue(device.id);
    })();
  }

  /** New access and refresh tokens. The previous refresh token stops working; earlier access tokens run out. */
  private issue(deviceId: string): TokenPair {
    const now = this.now();
    const access = token("qa");
    const refresh = token("qr");
    this.db.prepare("DELETE FROM app_access_tokens WHERE expires_at <= ?").run(now);
    this.db.prepare("INSERT INTO app_access_tokens (token_hash, device_id, expires_at) VALUES (?, ?, ?)").run(sha256(access), deviceId, now + ACCESS_TTL_MS);
    this.db
      .prepare("UPDATE app_devices SET refresh_hash = ?, refresh_expires_at = ?, last_used_at = ? WHERE id = ?")
      .run(sha256(refresh), now + REFRESH_TTL_MS, now, deviceId);
    return { access_token: access, access_expires_at: new Date(now + ACCESS_TTL_MS).toISOString(), refresh_token: refresh, device_id: deviceId };
  }

  /** Access token to device and user. Revoked devices, disabled users and expired tokens resolve to nothing. */
  resolve(accessToken: string | undefined): { device: DeviceRow; user: UserRow } | undefined {
    if (!accessToken || accessToken.length > 100) return undefined;
    const row = this.db
      .prepare(
        `SELECT d.id AS device_id, u.id AS user_id FROM app_access_tokens t
         JOIN app_devices d ON d.id = t.device_id JOIN users u ON u.id = d.user_id
         WHERE t.token_hash = ? AND t.expires_at > ? AND d.revoked_at IS NULL AND u.disabled = 0`,
      )
      .get(sha256(accessToken), this.now()) as { device_id: string; user_id: string } | undefined;
    if (!row) return undefined;
    const user = this.db.prepare("SELECT * FROM users WHERE id = ?").get(row.user_id) as UserRow;
    return { device: this.device(row.device_id)!, user };
  }

  /** Unlinks a device: its tokens, nonces, push token and reauth state end now. */
  revoke(deviceId: string) {
    this.db.prepare("DELETE FROM app_access_tokens WHERE device_id = ?").run(deviceId);
    this.db.prepare("DELETE FROM app_nonces WHERE device_id = ?").run(deviceId);
    this.db.prepare("DELETE FROM app_push_tokens WHERE device_id = ?").run(deviceId);
    this.db
      .prepare("UPDATE app_devices SET revoked_at = ?, refresh_hash = NULL, reauth_until = NULL WHERE id = ? AND revoked_at IS NULL")
      .run(this.now(), deviceId);
  }

  grantReauth(deviceId: string): number {
    const until = this.now() + APP_REAUTH_WINDOW_MS;
    this.db.prepare("UPDATE app_devices SET reauth_until = ? WHERE id = ?").run(until, deviceId);
    return until;
  }

  isReauthFresh(deviceId: string): boolean {
    const d = this.device(deviceId);
    return Boolean(d && !d.revoked_at && d.reauth_until && d.reauth_until > this.now());
  }
}
