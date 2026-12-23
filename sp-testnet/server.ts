import Fastify from "fastify";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { validAmount } from "./amount.js";
import { checkout } from "./engine.js";
import { SpSource } from "./source.js";

const port = Number(process.env.SP_CHECKOUT_PORT ?? 4178);
const app = Fastify({ bodyLimit: 1024 });
const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const bundle = await build({
  entryPoints: [local("app.js")],
  bundle: true,
  write: false,
  format: "esm",
  minify: true,
  target: "es2022",
});
app.addHook("onRequest", async (req, reply) => {
  reply
    .header(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self' https://rpc-test.stapleport.com https://faucet.stapleport.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer");
  if (
    !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? "") ||
    (req.method === "POST" && req.headers["x-qirsh"] !== "sp-testnet")
  )
    return reply.code(403).send();
});
app.get("/", async (_, r) => r.type("text/html; charset=utf-8").send(await readFile(local("index.html"))));
app.get("/style.css", async (_, r) => r.type("text/css").send(await readFile(local("style.css"))));
app.get("/app.js", async (_, r) => r.type("text/javascript").send(bundle.outputFiles[0]!.contents));
const service = await checkout(
  new SpSource(async (method, params) => {
    const res = await fetch("https://rpc-test.stapleport.com", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const data = (await res.json()) as { result?: unknown; error?: unknown };
    if (!res.ok || data.error || !("result" in data)) throw new Error("RPC failed");
    return data.result;
  }),
);
app.post("/invoices", async (req, r) => {
  const input = z
    .object({
      address: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .refine((a) => BigInt(a) > 0n),
      amount: z.string().refine(validAmount),
    })
    .strict()
    .safeParse(req.body);
  if (!input.success) return r.code(400).send();
  return service.create(input.data.address, input.data.amount);
});
app.post("/check", async (req, r) => {
  const input = z
    .object({
      id: z.string().regex(/^inv_[a-zA-Z0-9]+$/),
      hash: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .optional(),
    })
    .strict()
    .safeParse(req.body);
  if (!input.success) return r.code(400).send();
  return (await service.check(input.data.id, input.data.hash)) ?? r.code(404).send();
});
app.addHook("onClose", () => service.close());
console.log(await app.listen({ host: "127.0.0.1", port }));
