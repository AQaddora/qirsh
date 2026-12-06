/**
 * Exports the project website (landing page, docs and their assets) as static files, for a static host such as
 * Cloudflare Pages or GitHub Pages. It renders through the real app with an in-memory database, so the output is
 * exactly what an instance serves at `/` and `/docs`. No chain is queried: the watcher is never started.
 *
 *   npm run site:export -- [outDir] (default: dist-site)
 *
 * Env: SITE_URL (default https://qirsh.online), SIGN_IN_URL (where "Sign in" links point; default
 * https://pay.aqaddoura.com/admin, the hosted instance), LEGAL_PAGES (default false: legal pages belong to an operator).
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/server.js";
import { REPO_URL } from "../src/views/site.js";

const out = process.argv[2] ?? "dist-site";
const siteUrl = (process.env.SITE_URL ?? "https://qirsh.online").replace(/\/$/, "");
const signInUrl = process.env.SIGN_IN_URL ?? "https://pay.aqaddoura.com/admin";

const config = loadConfig({
  NETWORK: "nile",
  DATABASE_PATH: ":memory:",
  PUBLIC_URL: siteUrl,
  BRAND_NAME: "Qirsh",
  LEGAL_PAGES: process.env.LEGAL_PAGES ?? "false",
  LOG_LEVEL: "error",
});
const { app } = await buildApp({ config, db: openDatabase(":memory:"), logger: false });

const docPages = readdirSync(new URL("../public/docs/", import.meta.url))
  .filter((f) => f.endsWith(".html"))
  .map((f) => (f === "index.html" ? "/docs" : `/docs/${f.slice(0, -5)}`));
const queue = ["/", "/robots.txt", ...docPages];
const seen = new Set<string>();
const skip = /^\/(admin|pay|dashboard|api|health)(\/|$)/;
const legalOn = config.site.legalPages;
/** Without legal pages, links to them point at the templates in the repository instead. */
const LEGAL_SOURCE: Record<string, string> = {
  terms: "terms-of-service", privacy: "privacy-policy", "acceptable-use": "acceptable-use-policy",
  disclaimer: "risk-disclaimer", cookies: "cookie-notice", "payer-notice": "payer-notice",
};
let htmlHeaders: Record<string, string> = {};

/** "/" -> index.html, "/docs" -> docs/index.html, "/docs/api" -> docs/api.html; files keep their path. */
function fileFor(path: string, html: boolean): string {
  if (!html) return path.slice(1);
  if (path === "/") return "index.html";
  if (path === "/docs") return "docs/index.html";
  return `${path.slice(1)}.html`;
}

while (queue.length) {
  const path = queue.shift()!;
  if (seen.has(path)) continue;
  seen.add(path);
  const res = await app.inject({ method: "GET", url: path });
  if (res.statusCode !== 200) throw new Error(`GET ${path} answered ${res.statusCode}`);
  const type = String(res.headers["content-type"] ?? "");
  const html = type.startsWith("text/html");
  let body: string | Buffer = res.rawPayload;
  if (html || type.startsWith("text/css")) {
    let text = res.payload;
    if (html) {
      text = text.replaceAll('href="/admin"', `href="${signInUrl}"`);
      if (!legalOn) {
        text = text.replace(/href="\/legal(?:\/([a-z-]+))?"/g, (_m, slug?: string) =>
          `href="${REPO_URL}/blob/main/legal/${slug && LEGAL_SOURCE[slug] ? `${LEGAL_SOURCE[slug]}.md` : ""}"`);
      }
      if (path === "/") {
        htmlHeaders = Object.fromEntries(
          Object.entries(res.headers)
            .filter(([k]) => /^(content-security-policy|x-content-type-options|referrer-policy|x-frame-options|permissions-policy|cross-origin-opener-policy)$/.test(k))
            .map(([k, v]) => [k, String(v)]),
        );
      }
    }
    const site = siteUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const links = new RegExp(`(?:href|src|content)="(?:${site})?(\\/[^"#?]*)|url\\((?:'|")?(\\/[^'")#?]+)`, "g");
    for (const m of text.matchAll(links)) {
      const link = (m[1] ?? m[2])!;
      if (link !== "/" && !skip.test(link) && !seen.has(link)) queue.push(link);
    }
    body = text;
  }
  const file = join(out, fileFor(path, html));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

// Cloudflare Pages / Netlify style headers: the same security headers the app sends with its HTML.
writeFileSync(join(out, "_headers"), `/*\n${Object.entries(htmlHeaders).map(([k, v]) => `  ${k}: ${v}`).join("\n")}\n`);
await app.close();
console.log(`site: wrote ${seen.size} files to ${out}/ for ${siteUrl}`);
