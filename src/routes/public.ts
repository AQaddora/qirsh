import type { FastifyInstance } from "fastify";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import QRCode from "qrcode";
import type { Config } from "../config.js";
import type { InvoiceRow, InvoiceService } from "../invoices.js";
import type { ProjectService } from "../projects.js";
import type { Sweeper } from "../sweeper.js";
import type { PaymentWatcher } from "../watcher.js";
import { invoiceToPublicJson } from "../serialize.js";
import { adminPage } from "../views/admin.js";
import { checkoutPage, notFoundPage, type CheckoutContext } from "../views/checkout.js";
import { resolveLocale, translator } from "../views/i18n.js";

const PUBLIC_DIR = new URL("../../public/", import.meta.url);
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** Strict CSP: no inline scripts, no third-party origins. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

interface Deps {
  config: Config;
  invoices: InvoiceService;
  projects: ProjectService;
  watcher: PaymentWatcher;
  sweeper: Sweeper;
}

export async function publicRoutes(app: FastifyInstance, { config, invoices, projects, watcher, sweeper }: Deps) {
  /** The checkout shows the project's (store's) name and colour, not the gateway's. */
  const checkoutContext = (inv: InvoiceRow): CheckoutContext => {
    const project = projects.get(inv.project_id);
    return {
      brand: { name: project?.name ?? config.brand.name, color: project?.brand_color ?? config.brand.color },
      network: inv.network,
      token: config.networks[inv.network].token,
    };
  };

  // Static assets are loaded once into memory from a fixed directory: no path traversal possible.
  const assets = new Map<string, { body: Buffer; type: string }>();
  for (const name of readdirSync(PUBLIC_DIR)) {
    const ext = name.slice(name.lastIndexOf("."));
    if (MIME[ext]) assets.set(name, { body: readFileSync(new URL(name, PUBLIC_DIR)), type: MIME[ext] });
  }
  // Committed third-party bundles (public/vendor/wallet-kit.js), served as /assets/vendor/<file>.
  for (const name of existsSync(new URL("vendor/", PUBLIC_DIR)) ? readdirSync(new URL("vendor/", PUBLIC_DIR)) : []) {
    const ext = name.slice(name.lastIndexOf("."));
    if (MIME[ext]) assets.set(`vendor/${name}`, { body: readFileSync(new URL(`vendor/${name}`, PUBLIC_DIR)), type: MIME[ext] });
  }

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header("content-security-policy", CSP);
      reply.header("cache-control", "no-store");
    }
    return payload;
  });

  app.get<{ Params: { file: string } }>("/assets/:file", async (req, reply) => {
    const asset = assets.get(req.params.file);
    if (!asset) return reply.code(404).send("Not found");
    return reply.type(asset.type).header("cache-control", "public, max-age=300").send(asset.body);
  });
  app.get<{ Params: { file: string } }>("/assets/vendor/:file", async (req, reply) => {
    const asset = assets.get(`vendor/${req.params.file}`);
    if (!asset) return reply.code(404).send("Not found");
    return reply.type(asset.type).header("cache-control", "public, max-age=300").send(asset.body);
  });

  app.get("/", async (_req, reply) => reply.redirect("/admin"));
  app.get("/health", async (_req, reply) => {
    const w = watcher.health();
    // The HTTP status depends on the watcher only: a stuck sweeper loses no payments, and a restart would not fix it.
    const s = sweeper.health();
    return reply.code(w.ok ? 200 : 503).send({
      ok: w.ok,
      watcher: w,
      sweeper: { enabled: s.enabled, ok: s.ok, queued: s.queued, in_flight: s.in_flight, failed: s.failed, held: s.held },
    });
  });
  app.get("/admin", async (_req, reply) => reply.type("text/html; charset=utf-8").send(adminPage(config)));

  app.get<{ Params: { id: string }; Querystring: { lang?: string } }>("/pay/:id", async (req, reply) => {
    const inv = invoices.get(req.params.id);
    const i18n = translator(resolveLocale(req.query.lang, inv?.locale, req.headers["accept-language"]));
    reply.type("text/html; charset=utf-8").header("vary", "accept-language");
    if (!inv) return reply.code(404).send(notFoundPage(config, i18n));
    return reply.send(checkoutPage(checkoutContext(inv), invoiceToPublicJson(inv, config), i18n));
  });

  app.get<{ Params: { id: string } }>(
    "/pay/:id/status",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const inv = invoices.get(req.params.id);
      if (!inv) return reply.code(404).send({ error: { code: "not_found", message: "Invoice not found." } });
      reply.header("cache-control", "no-store");
      return invoiceToPublicJson(inv, config);
    },
  );

  app.get<{ Params: { id: string } }>("/pay/:id/qr.svg", async (req, reply) => {
    const inv = invoices.get(req.params.id);
    if (!inv) return reply.code(404).send("Not found");
    const svg = await QRCode.toString(inv.pay_address, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#0b1220", light: "#ffffff" } });
    return reply.type("image/svg+xml").header("cache-control", "public, max-age=3600").send(svg);
  });
}
