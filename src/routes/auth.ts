import type { FastifyReply, FastifyRequest } from "fastify";
import type { ProjectRow, ProjectService } from "../projects.js";
import type { UserRow, UserService } from "../users.js";

declare module "fastify" {
  interface FastifyRequest {
    project?: ProjectRow;
    user?: UserRow;
  }
}

export const SESSION_COOKIE = "tg_session";
/** Custom header every state-changing dashboard request must carry. Browsers can't add it cross-site without CORS. */
export const CSRF_HEADER = "x-trongate-csrf";

const unauthorized = (reply: FastifyReply, message: string) =>
  reply.code(401).send({ error: { code: "unauthorized", message } });

/** Bearer API key → project. */
export function requireApiKey(projects: ProjectService) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const project = token ? projects.authenticate(token) : undefined;
    if (!project) return unauthorized(reply, "Missing or invalid API key.");
    req.project = project;
  };
}

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean) {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** Session cookie → user. Mutating requests must also carry the CSRF header. */
export function requireSession(users: UserService) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers[CSRF_HEADER] !== "1") {
      return reply.code(403).send({ error: { code: "csrf", message: "Missing CSRF header." } });
    }
    const user = users.resolveSession(readCookie(req, SESSION_COOKIE));
    if (!user) return unauthorized(reply, "Please sign in.");
    req.user = user;
  };
}

export function requireAdmin() {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.user?.role !== "admin") return reply.code(403).send({ error: { code: "forbidden", message: "Admins only." } });
  };
}
