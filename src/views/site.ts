import { readFileSync, readdirSync, statSync } from "node:fs";
import type { Config } from "../config.js";
import { arabicName, esc, layout, qirshCoin } from "./html.js";

export const REPO_URL = "https://github.com/AQaddora/qirsh";
/** The project's own site and the person who started it (the same @id aqaddoura.com uses for him). */
export const PROJECT_SITE = "https://qirsh.online";
const PACKAGE_VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export const FOUNDER = { id: "https://aqaddoura.com/#person", name: "Ahmed Qaddoura", url: "https://aqaddoura.com/" };

/** Docs pages listed in /llms.txt, in the order of docs/README.md. */
const LLMS_DOCS: [slug: string, title: string, what: string][] = [
  ["concepts", "Concepts", "projects, users, invoices, statuses, the two deposit modes, sweeps and webhooks"],
  ["quick-start", "Quick start", "a working gateway on the Nile testnet in about five minutes"],
  ["integration", "Integration guide", "the shortest path from creating an invoice to a fulfilled order"],
  ["api", "API reference", "every endpoint, with request and response examples"],
  ["webhooks", "Webhooks", "events, the signature header, and verification code in Node, PHP and Python"],
  ["sdk", "Node SDK", "the zero-dependency client"],
  ["hosting", "Hosting guide", "Docker, Node with systemd, nginx or Caddy with HTTPS, backups and upgrades"],
  ["configuration", "Configuration", "every environment variable, its default and its limits"],
  ["operator-guide", "Operator guide", "the admin console, project wallets, users, API keys and forwarder setup"],
  ["network-fees", "Network fees", "the per-project USDT fee that covers forwarder sweeps"],
  ["testing", "Testing", "simulated payments, real Nile transfers and edge cases"],
  ["faq", "FAQ", "custody, operator trust, costs and fees"],
  ["troubleshooting", "Troubleshooting", "common problems and fixes"],
];

/** /llms.txt (llmstxt.org): a plain-text map of the gateway for language models and AI search. Served with the landing page. */
export function llmsTxt(config: Config): string {
  const base = config.publicUrl;
  return [
    `# Qirsh`,
    ``,
    `> Qirsh is an open-source, self-hosted payment gateway for USDT on TRON (TRC-20). A store's backend creates an invoice, the customer pays on a hosted checkout page, and the store gets a signed webhook when the payment is final. The money goes to the store's own wallet; in the default mode the server holds no keys at all.`,
    ``,
    `- License: MIT. Source: ${REPO_URL}`,
    `- One container with a SQLite file; Node 22 or newer.`,
    `- Two ways to match payments, chosen per project: a unique amount on one wallet, or a deposit address per invoice that a contract sweeps to the wallet.`,
    `- Invoices settle only when the transfer is solidified. Webhooks are HMAC-signed and retried.`,
    `- Hosted checkout in English and Arabic, an admin console, a REST API and a Node SDK.`,
    `- Named after the qirsh, the old coin of Palestine and the region. Started by Ahmed Qaddoura: https://aqaddoura.com/blog/qirsh-why-and-how`,
    ``,
    `## Docs`,
    ``,
    ...LLMS_DOCS.map(([slug, title, what]) => `- [${title}](${base}/docs/${slug}): ${what}`),
    ``,
    `## Optional`,
    ``,
    `- [Source code and README](${REPO_URL})`,
    `- [Security policy](${REPO_URL}/blob/main/SECURITY.md)`,
    ``,
  ].join("\n");
}

/**
 * Robots rules. Search engines and AI crawlers may read the site; checkouts, the dashboard and the API stay out.
 * One "*" group covers every crawler (a named group would replace these rules for that bot, not add to them).
 */
export function robotsTxt(config: Config): string {
  return [
    "# Search engines and AI crawlers are welcome on the site and the docs.",
    "User-agent: *",
    "Disallow: /pay/",
    "Disallow: /admin",
    "Disallow: /api/",
    "Disallow: /dashboard/",
    "Allow: /",
    "",
    `Sitemap: ${config.publicUrl}/sitemap.xml`,
    "",
  ].join("\n");
}

/** A page in the sitemap: its path and the file whose modification time is its lastmod. */
export interface SitemapEntry {
  path: string;
  lastmod: Date;
}

/** YYYY-MM-DD in UTC. */
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Modification time of a file, or now if it cannot be read. */
export function fileDate(file: URL): Date {
  try {
    return statSync(file).mtime;
  } catch {
    return new Date();
  }
}

/** /sitemap.xml: every public page with its last change date. Paths are fixed strings from the server, URLs absolute. */
export function sitemapXml(config: Config, entries: SitemapEntry[]): string {
  const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const urls = entries.map(
    (e) => `  <url><loc>${xmlEsc(config.publicUrl + e.path)}</loc><lastmod>${day(e.lastmod)}</lastmod></url>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

/**
 * Structured data for the landing page (schema.org JSON-LD): the software, the project behind it and its founder.
 * It is a data block, not a script, so the CSP does not apply. "<" is escaped so no value can close the element.
 */
export function landingJsonLd(config: Config, description: string): string {
  const url = `${config.publicUrl}/`;
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "SoftwareApplication",
        "@id": `${url}#software`,
        name: "Qirsh",
        alternateName: "قرش",
        url,
        description,
        applicationCategory: "FinanceApplication",
        applicationSubCategory: "DeveloperApplication",
        operatingSystem: "Linux, macOS, Windows (Node.js 22 or Docker)",
        softwareVersion: PACKAGE_VERSION,
        license: "https://opensource.org/licenses/MIT",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        image: `${config.publicUrl}/assets/og.png`,
        screenshot: `${config.publicUrl}/docs/screenshots/checkout.png`,
        sameAs: [REPO_URL],
        author: { "@id": FOUNDER.id },
        publisher: { "@id": `${PROJECT_SITE}/#organization` },
      },
      {
        "@type": "Organization",
        "@id": `${PROJECT_SITE}/#organization`,
        name: "Qirsh",
        url: `${PROJECT_SITE}/`,
        logo: `${PROJECT_SITE}/assets/favicon.svg`,
        sameAs: [REPO_URL],
        founder: { "@id": FOUNDER.id },
      },
      { "@type": "Person", "@id": FOUNDER.id, name: FOUNDER.name, url: FOUNDER.url },
    ],
  };
  return `<script type="application/ld+json">${JSON.stringify(graph).replace(/</g, "\\u003c")}</script>`;
}

/** A small olive sprig, drawn in currentColor. */
export const OLIVE_SPRIG = `<svg class="sprig" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21C9 16 14 10 21 3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><g fill="currentColor"><path transform="translate(7 17.6) rotate(-95)" d="M0 0C2.4-2.6 5.6-2.6 8 0 5.6 2.6 2.4 2.6 0 0z"/><path transform="translate(8.4 16.2) rotate(-5)" d="M0 0C2.4-2.6 5.6-2.6 8 0 5.6 2.6 2.4 2.6 0 0z"/><path transform="translate(12.6 11.6) rotate(-100)" d="M0 0C2.25-2.6 5.25-2.6 7.5 0 5.25 2.6 2.25 2.6 0 0z"/><path transform="translate(14 10.2) rotate(-10)" d="M0 0C2.25-2.6 5.25-2.6 7.5 0 5.25 2.6 2.25 2.6 0 0z"/><path transform="translate(18.6 5.4) rotate(-60)" d="M0 0C1.5-2.6 3.5-2.6 5 0 3.5 2.6 1.5 2.6 0 0z"/><circle cx="9.8" cy="19.6" r="1.9"/></g></svg>`;

/** Served legal pages, in footer order. The HTML fragments are built from legal/*.md by scripts/build-docs.mjs. */
export const LEGAL_PAGES = [
  { slug: "terms", label: "Terms" },
  { slug: "privacy", label: "Privacy" },
  { slug: "acceptable-use", label: "Acceptable use" },
  { slug: "disclaimer", label: "Risk disclaimer" },
  { slug: "cookies", label: "Cookies" },
  { slug: "payer-notice", label: "Notice for payers" },
] as const;
export type LegalSlug = (typeof LEGAL_PAGES)[number]["slug"];

/** Shown in place of OPERATOR_CONTACT when it is not set. */
export const CONTACT_FALLBACK = "the operator through the dashboard or the project's GitHub repository";
const NOT_SET = "(not set by the operator)";

export interface LegalDoc {
  title: string;
  /** Rendered Markdown with {{PLACEHOLDERS}} still in it. */
  html: string;
}

export function loadLegalDocs(dir: URL): Map<LegalSlug, LegalDoc> {
  const docs = new Map<LegalSlug, LegalDoc>();
  const files = new Set(readdirSync(dir));
  for (const { slug } of LEGAL_PAGES) {
    if (!files.has(`${slug}.html`)) continue;
    const html = readFileSync(new URL(`${slug}.html`, dir), "utf8");
    const title = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? slug).replace(/<[^>]*>/g, "");
    docs.set(slug, { title, html });
  }
  return docs;
}

/**
 * Fills the template placeholders. The fragment itself is trusted build output; every value put into it is escaped.
 * Unknown placeholders are removed so a typo never shows raw braces.
 */
export function fillLegal(html: string, config: Config): string {
  const op = config.site.operator;
  const values: Record<string, string> = {
    OPERATOR_NAME: op.name,
    OPERATOR_CONTACT: op.contact ?? CONTACT_FALLBACK,
    OPERATOR_JURISDICTION: op.jurisdiction ?? NOT_SET,
    EFFECTIVE_DATE: op.effectiveDate ?? NOT_SET,
    SERVICE_URL: config.publicUrl,
  };
  return html.replace(/\{\{([A-Z_]+)\}\}/g, (_, key: string) => esc(values[key] ?? ""));
}

const logo = (config: Config) =>
  `<a class="logo" href="${config.site.landingPage ? "/" : "/docs"}">${qirshCoin(34, "logo-mark")}<span>${esc(config.brand.name)}</span>${arabicName(config.brand.name, "logo-ar")}</a>`;

export function siteHeader(config: Config, links: string) {
  return `<header class="site-top"><div class="site-top-in">${logo(config)}<nav class="top-links" aria-label="Site">${links}</nav></div></header>`;
}

export function legalLinks(config: Config, only?: LegalSlug[]): string {
  if (!config.site.legalPages) return "";
  return LEGAL_PAGES.filter((p) => !only || only.includes(p.slug))
    .map((p) => `<a href="/legal/${p.slug}">${esc(p.label)}</a>`)
    .join("");
}

export function siteFooter(config: Config) {
  const legal = legalLinks(config);
  const operator = config.site.operator.name;
  return `<footer class="site-foot"><div class="wrap">
  <div class="foot-grid">
    <div class="foot-brand">${logo(config)}<p>Self-hosted, non-custodial USDT (TRC-20) payments. Open source under the MIT license.</p><p class="foot-origin">${OLIVE_SPRIG}Open source from Palestine. Qirsh (قرش) is named after the old coin of the region. Started by <a href="${FOUNDER.url}">${FOUNDER.name}</a>.</p></div>
    <nav aria-label="Footer">
      <div><b>Product</b><a href="/docs/concepts">How it works</a><a href="/docs/integration">Integrate</a><a href="/docs/api">API reference</a><a href="/admin">Sign in</a></div>
      <div><b>Self-host</b><a href="/docs/quick-start">Quick start</a><a href="/docs/hosting">Hosting</a><a href="/docs/configuration">Configuration</a><a href="${REPO_URL}" rel="noopener noreferrer">Source code</a></div>
      ${legal ? `<div><b>Legal</b>${legal}</div>` : ""}
    </nav>
  </div>
  <p class="foot-small">This instance is run by ${esc(operator)}, who is responsible for it. The Qirsh software is open source and provided as is under the MIT license, with no warranty. Tether, USDT, TRON, TronLink and TronGrid are trademarks of their owners. Qirsh is not affiliated with or endorsed by them.</p>
</div></footer>`;
}

/** The site's 404 page (static export: 404.html). */
export function siteNotFoundPage(config: Config) {
  const body = `<a class="skip" href="#content">Skip to content</a>
${siteHeader(config, `<a href="/docs">Docs</a><a class="keep" href="/admin">Sign in</a>`)}
<main id="content" class="legal-main prose">
  <h1>Page not found</h1>
  <p>There is nothing at this address. It may have moved, or the link has a typo.</p>
  <ul class="legal-list"><li><a href="/">Home</a></li><li><a href="/docs">Documentation</a></li><li><a href="/docs/quick-start">Quick start</a></li></ul>
</main>
${siteFooter(config)}`;
  return layout(config, { title: `Page not found · ${config.brand.name}`, css: ["site.css"], body });
}

export function legalPage(config: Config, slug: LegalSlug, doc: LegalDoc) {
  const op = config.site.operator;
  const incomplete = !op.jurisdiction || !op.effectiveDate;
  const nav = LEGAL_PAGES.map(
    (p) => `<li><a href="/legal/${p.slug}"${p.slug === slug ? ' aria-current="page"' : ""}>${esc(p.label)}</a></li>`,
  ).join("");
  const body = `<a class="skip" href="#content">Skip to content</a>
${siteHeader(config, `<a href="/docs">Docs</a><a class="keep" href="/admin">Sign in</a>`)}
<main id="content" class="legal-main">
  <ul class="legal-nav">${nav}</ul>
  ${incomplete ? `<p class="legal-warn" role="note">The operator of this instance has not finished this page yet (jurisdiction or effective date missing).</p>` : ""}
  <article class="prose">${fillLegal(doc.html, config)}</article>
</main>
${siteFooter(config)}`;
  return layout(config, {
    title: `${doc.title} · ${config.brand.name}`,
    css: ["site.css"],
    body,
    robots: "index",
    head: `<meta name="color-scheme" content="dark light">`,
  });
}

export function legalIndexPage(config: Config, docs: Map<LegalSlug, LegalDoc>) {
  const items = LEGAL_PAGES.filter((p) => docs.has(p.slug))
    .map((p) => `<li><a href="/legal/${p.slug}">${esc(docs.get(p.slug)!.title)}</a></li>`)
    .join("");
  const body = `${siteHeader(config, `<a href="/docs">Docs</a><a class="keep" href="/admin">Sign in</a>`)}
<main id="content" class="legal-main prose">
  <h1>Legal</h1>
  <p>The terms and policies for the gateway that ${esc(config.site.operator.name)} runs at ${esc(config.publicUrl)}.</p>
  <ul class="legal-list">${items}</ul>
</main>
${siteFooter(config)}`;
  return layout(config, { title: `Legal · ${config.brand.name}`, css: ["site.css"], body, robots: "index" });
}
