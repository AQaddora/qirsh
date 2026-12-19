import type { FastifyInstance, FastifyReply } from "fastify";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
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
import { landingPage } from "../views/landing.js";
import {
  LEGAL_PAGES,
  fileDate,
  legalIndexPage,
  legalPage,
  llmsTxt,
  loadLegalDocs,
  robotsTxt,
  sitemapXml,
  type LegalSlug,
  type SitemapEntry,
} from "../views/site.js";

const PUBLIC_DIR = new URL("../../public/", import.meta.url);
/** Built docs pages (scripts/build-docs.mjs) and the images they use. */
const DOCS_HTML_DIR = new URL("../../public/docs/", import.meta.url);
const LEGAL_HTML_DIR = new URL("../../public/legal/", import.meta.url);
const DOCS_MEDIA_DIRS = { screenshots: new URL("../../docs/screenshots/", import.meta.url), assets: new URL("../../docs/assets/", import.meta.url) };
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".html": "text/html; charset=utf-8",
};

/** Reads every file with a known type from a fixed directory into memory (no path traversal possible). */
function loadDir(dir: URL, only?: string[]): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) {
    const ext = name.slice(name.lastIndexOf("."));
    if (!MIME[ext] || (only && !only.includes(ext))) continue;
    if (!statSync(new URL(name, dir)).isFile()) continue;
    files.set(name, { body: readFileSync(new URL(name, dir)), type: MIME[ext] });
  }
  return files;
}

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
      legal: config.site.legalPages,
    };
  };

  // Static files are loaded once into memory from fixed directories: no path traversal possible.
  const assets = loadDir(PUBLIC_DIR, [".css", ".js", ".svg", ".png", ".ico"]);
  const docsPages = loadDir(DOCS_HTML_DIR, [".html"]);
  const docsMedia = { screenshots: loadDir(DOCS_MEDIA_DIRS.screenshots), assets: loadDir(DOCS_MEDIA_DIRS.assets) };
  const legalDocs = config.site.legalPages ? loadLegalDocs(LEGAL_HTML_DIR) : new Map();
  // Committed third-party bundles (public/vendor/wallet-kit.js), served as /assets/vendor/<file>.
  for (const [name, file] of loadDir(new URL("vendor/", PUBLIC_DIR), [".js"])) assets.set(`vendor/${name}`, file);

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

  app.get("/", async (_req, reply) =>
    config.site.landingPage ? reply.type("text/html; charset=utf-8").send(landingPage(config)) : reply.redirect("/admin"),
  );
  app.get("/robots.txt", async (_req, reply) =>
    reply.type("text/plain; charset=utf-8").send(robotsTxt(config)),
  );

  // Every public page with the date its built file last changed. Checkouts and the dashboard are never listed.
  const sitemapEntries = (): SitemapEntry[] => {
    const docs = [...docsPages.keys()].sort().map((f) => ({
      path: f === "index.html" ? "/docs" : `/docs/${f.slice(0, -5)}`,
      lastmod: fileDate(new URL(f, DOCS_HTML_DIR)),
    }));
    const legal = config.site.legalPages
      ? [{ path: "/legal", lastmod: fileDate(LEGAL_HTML_DIR) }, ...[...legalDocs.keys()].map((slug) => ({ path: `/legal/${slug}`, lastmod: fileDate(new URL(`${slug}.html`, LEGAL_HTML_DIR)) }))]
      : [];
    const newest = new Date(Math.max(...docs.map((d) => d.lastmod.getTime()), 0));
    const home = config.site.landingPage ? [{ path: "/", lastmod: newest }] : [];
    return [...home, ...docs, ...legal];
  };
  app.get("/sitemap.xml", async (_req, reply) =>
    reply.type("application/xml; charset=utf-8").header("cache-control", "public, max-age=3600").send(sitemapXml(config, sitemapEntries())),
  );

  // llms.txt (llmstxt.org) goes with the landing page: an operator who turns the landing off gets a 404 here too.
  app.get("/llms.txt", async (_req, reply) =>
    config.site.landingPage
      ? reply.type("text/plain; charset=utf-8").header("cache-control", "public, max-age=3600").send(llmsTxt(config))
      : reply.code(404).type("text/plain; charset=utf-8").send("Not found"),
  );

  // Documentation, built from docs/*.md into public/docs/ by `npm run docs:build`.
  const sendDoc = (reply: FastifyReply, slug: string) => {
    const page = docsPages.get(`${slug}.html`);
    if (!page) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    return reply.type(page.type).send(page.body);
  };
  app.get("/docs", async (_req, reply) => sendDoc(reply, "index"));
  app.get<{ Params: { page: string } }>("/docs/:page", async (req, reply) => sendDoc(reply, req.params.page === "index" ? "" : req.params.page));
  app.get<{ Params: { dir: "screenshots" | "assets"; file: string } }>("/docs/:dir/:file", async (req, reply) => {
    const file = docsMedia[req.params.dir]?.get(req.params.file);
    if (!file) return reply.code(404).send("Not found");
    return reply.type(file.type).header("cache-control", "public, max-age=86400").send(file.body);
  });

  // Legal pages, built from legal/*.md and filled from OPERATOR_* settings. LEGAL_PAGES=false turns them off.
  if (config.site.legalPages) {
    app.get("/legal", async (_req, reply) => reply.type("text/html; charset=utf-8").send(legalIndexPage(config, legalDocs)));
    app.get<{ Params: { slug: string } }>("/legal/:slug", async (req, reply) => {
      const slug = req.params.slug as LegalSlug;
      const doc = LEGAL_PAGES.some((p) => p.slug === slug) ? legalDocs.get(slug) : undefined;
      if (!doc) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
      return reply.type("text/html; charset=utf-8").send(legalPage(config, slug, doc));
    });
  }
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
    if (!inv) return reply.code(404).send(notFoundPage({ ...config, legal: config.site.legalPages }, i18n));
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
