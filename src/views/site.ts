import { readFileSync, readdirSync } from "node:fs";
import type { Config } from "../config.js";
import { esc, layout } from "./html.js";

export const REPO_URL = "https://github.com/AQaddora/usdt-payment-gateway";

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
  `<a class="logo" href="${config.site.landingPage ? "/" : "/docs"}"><span class="logo-mark" aria-hidden="true">₮</span><span>${esc(config.brand.name)}</span></a>`;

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
    <div class="foot-brand">${logo(config)}<p>Self-hosted, non-custodial USDT (TRC-20) payments. Open source under the MIT license.</p></div>
    <nav aria-label="Footer">
      <div><b>Product</b><a href="/docs/concepts">How it works</a><a href="/docs/integration">Integrate</a><a href="/docs/api">API reference</a><a href="/admin">Sign in</a></div>
      <div><b>Self-host</b><a href="/docs/quick-start">Quick start</a><a href="/docs/hosting">Hosting</a><a href="/docs/configuration">Configuration</a><a href="${REPO_URL}" rel="noopener noreferrer">Source code</a></div>
      ${legal ? `<div><b>Legal</b>${legal}</div>` : ""}
    </nav>
  </div>
  <p class="foot-small">This instance is run by ${esc(operator)}, who is responsible for it. The TronGate software is open source and provided as is under the MIT license, with no warranty. Tether, USDT, TRON, TronLink and TronGrid are trademarks of their owners. TronGate is not affiliated with or endorsed by them.</p>
</div></footer>`;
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
