import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Bearer-token auth with a constant-time comparison. */
export function requireApiKey(secret: string) {
  const expected = digest(secret);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token || !timingSafeEqual(digest(token), expected)) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "Missing or invalid API key." } });
    }
  };
}
