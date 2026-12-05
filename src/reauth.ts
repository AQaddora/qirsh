import { createHash } from "node:crypto";
import type { DB } from "./db.js";

/** How long a password re-entry unlocks dangerous actions for the session that made it. */
export const REAUTH_WINDOW_MS = 5 * 60_000;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * "Recently re-authenticated" state, per dashboard session (not per user: a stolen cookie for another session
 * gets nothing). Stored next to the session and deleted with it, so signing out or a password change ends it.
 */
export class ReauthService {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  /** Marks the session as re-authenticated until now + 5 minutes. Returns that time. */
  grant(sessionToken: string): number {
    const until = this.now() + REAUTH_WINDOW_MS;
    this.db
      .prepare("INSERT INTO session_reauth (token_hash, reauth_until) VALUES (?, ?) ON CONFLICT(token_hash) DO UPDATE SET reauth_until = excluded.reauth_until")
      .run(sha256(sessionToken), until);
    return until;
  }

  /** The reauth expiry of a session, or null when it never re-authenticated or the window has passed. */
  until(sessionToken: string | undefined): number | null {
    if (!sessionToken || sessionToken.length > 100) return null;
    const row = this.db.prepare("SELECT reauth_until FROM session_reauth WHERE token_hash = ?").get(sha256(sessionToken)) as { reauth_until: number } | undefined;
    return row && row.reauth_until > this.now() ? row.reauth_until : null;
  }

  isFresh(sessionToken: string | undefined): boolean {
    return this.until(sessionToken) !== null;
  }
}
