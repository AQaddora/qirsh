#!/usr/bin/env node
/**
 * Builds the docs site and the legal page fragments from Markdown.
 *
 *   docs/*.md, docs/design/forwarders.md  ->  public/docs/<slug>.html   (complete static pages, served at /docs)
 *   legal/<page>.md                        ->  public/legal/<slug>.html  (body fragments, placeholders kept)
 *
 * The output is committed, like contracts/artifacts, so the server needs no Markdown renderer at runtime.
 *   node scripts/build-docs.mjs           write the files
 *   node scripts/build-docs.mjs --check   exit 1 if the committed files differ from a fresh build
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked, Renderer } from "marked";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_URL = "https://github.com/AQaddora/qirsh";
const OUT_DOCS = "public/docs";
const OUT_LEGAL = "public/legal";

/** Sidebar order. `file` is relative to docs/. */
export const NAV = [
  { group: "Start here", pages: [
    { file: "README.md", slug: "index", label: "Overview" },
    { file: "concepts.md", slug: "concepts", label: "Concepts" },
    { file: "quick-start.md", slug: "quick-start", label: "Quick start" },
  ] },
  { group: "Run a gateway", pages: [
    { file: "hosting.md", slug: "hosting", label: "Hosting" },
    { file: "configuration.md", slug: "configuration", label: "Configuration" },
    { file: "operator-guide.md", slug: "operator-guide", label: "Operator guide" },
    { file: "network-fees.md", slug: "network-fees", label: "Network fees" },
    { file: "wallet.md", slug: "wallet", label: "Payer wallet" },
  ] },
  { group: "Integrate a store", pages: [
    { file: "integration.md", slug: "integration", label: "Integration guide" },
    { file: "api.md", slug: "api", label: "API reference" },
    { file: "webhooks.md", slug: "webhooks", label: "Webhooks" },
    { file: "sdk.md", slug: "sdk", label: "Node SDK" },
    { file: "testing.md", slug: "testing", label: "Testing" },
    { file: "app-api.md", slug: "app-api", label: "App API" },
  ] },
  { group: "Help", pages: [
    { file: "faq.md", slug: "faq", label: "FAQ" },
    { file: "troubleshooting.md", slug: "troubleshooting", label: "Troubleshooting" },
  ] },
  { group: "Internals", pages: [{ file: "design/forwarders.md", slug: "design-forwarders", label: "Forwarder design" }] },
];

/** legal/<file> -> /legal/<slug>. */
export const LEGAL = [
  { file: "terms-of-service.md", slug: "terms" },
  { file: "privacy-policy.md", slug: "privacy" },
  { file: "acceptable-use-policy.md", slug: "acceptable-use" },
  { file: "risk-disclaimer.md", slug: "disclaimer" },
  { file: "cookie-notice.md", slug: "cookies" },
  { file: "payer-notice.md", slug: "payer-notice" },
];

const PAGES = NAV.flatMap((g) => g.pages);
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
const stripTags = (html) =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]);

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, duplicates numbered. */
function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}

/**
 * Where a Markdown link points on the site. `from` is the source file relative to the repo root.
 * Docs pages and legal templates map to their routes, screenshots to /docs/screenshots, other repo files to GitHub.
 */
function resolveLink(href, from) {
  if (/^([a-z]+:|#|\/)/i.test(href)) return href;
  const [path, hash = ""] = href.split("#");
  const target = posix.normalize(posix.join(posix.dirname(from), path));
  const anchor = hash ? `#${hash}` : "";
  const page = PAGES.find((p) => `docs/${p.file}` === target);
  if (page) return `${page.slug === "index" ? "/docs" : `/docs/${page.slug}`}${anchor}`;
  const legal = LEGAL.find((l) => `legal/${l.file}` === target);
  if (legal) return `/legal/${legal.slug}${anchor}`;
  if (/^docs\/(screenshots|assets)\/[\w.-]+$/.test(target)) return `/${target}`;
  const isDir = existsSync(join(ROOT, target)) && statSync(join(ROOT, target)).isDirectory();
  return `${REPO_URL}/${isDir ? "tree" : "blob"}/main/${target.replace(/\/$/, "")}${anchor}`;
}

function markdown(from) {
  const slug = slugger();
  const headings = [];
  const renderer = new Renderer();
  renderer.heading = function ({ tokens, depth }) {
    const inner = this.parser.parseInline(tokens);
    const id = slug(stripTags(inner));
    if (depth === 2) headings.push({ id, text: stripTags(inner) });
    if (depth === 1) return `<h1 id="${esc(id)}">${inner}</h1>\n`;
    return `<h${depth} id="${esc(id)}"><a class="anchor" href="#${esc(id)}" aria-hidden="true" tabindex="-1">#</a>${inner}</h${depth}>\n`;
  };
  renderer.link = function ({ href, title, tokens }) {
    const url = resolveLink(href, from);
    const external = /^https?:/i.test(url);
    return `<a href="${esc(url)}"${title ? ` title="${esc(title)}"` : ""}${external ? ' rel="noopener noreferrer"' : ""}>${this.parser.parseInline(tokens)}</a>`;
  };
  renderer.image = function ({ href, title, text }) {
    return `<img src="${esc(resolveLink(href, from))}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ""} loading="lazy">`;
  };
  renderer.code = function ({ text, lang }) {
    const language = (lang ?? "").match(/^[\w+-]*/)[0];
    return `<div class="code"${language ? ` data-lang="${esc(language)}"` : ""}><pre><code${language ? ` class="language-${esc(language)}"` : ""}>${esc(text)}</code></pre></div>\n`;
  };
  renderer.table = function (token) {
    return `<div class="table-wrap">${Renderer.prototype.table.call(this, token)}</div>\n`;
  };
  // Raw HTML in Markdown: comments are dropped, anything else is shown as text. The pages run under a strict CSP.
  renderer.html = function ({ text }) {
    return /^\s*<!--[\s\S]*-->\s*$/.test(text) ? "" : esc(text);
  };
  const marked = new Marked({ gfm: true, renderer });
  return { render: (md) => marked.parse(md), headings };
}

function docPage(page, index) {
  const src = readFileSync(join(ROOT, "docs", page.file), "utf8");
  const md = markdown(`docs/${page.file}`);
  const body = md.render(src);
  const title = stripTags(body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? page.label);
  const firstPara = stripTags(body.match(/<p>([\s\S]*?)<\/p>/)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const description = firstPara.length > 160 ? `${firstPara.slice(0, 157).replace(/\s+\S*$/, "")}…` : firstPara;
  const prev = PAGES[index - 1];
  const next = PAGES[index + 1];
  const href = (p) => (p.slug === "index" ? "/docs" : `/docs/${p.slug}`);
  const nav = NAV.map(
    (g) =>
      `<p class="side-group">${esc(g.group)}</p><ul>${g.pages
        .map((p) => `<li><a href="${href(p)}"${p === page ? ' aria-current="page"' : ""}>${esc(p.label)}</a></li>`)
        .join("")}</ul>`,
  ).join("\n");
  const toc = md.headings.length > 1
    ? `<aside class="toc" aria-label="On this page"><p>On this page</p><ul>${md.headings.map((h) => `<li><a href="#${esc(h.id)}">${esc(h.text)}</a></li>`).join("")}</ul></aside>`
    : "";
  const sourcePath = `docs/${page.file}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Qirsh docs</title>
<meta name="description" content="${esc(description)}">
<meta name="color-scheme" content="dark light">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/site.css">
<script src="/assets/docs.js" defer></script>
</head>
<body class="docs">
<a class="skip" href="#content">Skip to content</a>
<header class="site-top">
  <div class="site-top-in">
    <a class="logo" href="/docs"><img class="logo-mark" src="/assets/favicon.svg" width="34" height="34" alt=""><span>Qirsh</span><span class="logo-ar" lang="ar" dir="rtl">قرش</span><b>docs</b></a>
    <nav class="top-links" aria-label="Site">
      <a href="/docs/integration">Integrate</a>
      <a href="/docs/api">API</a>
      <a href="/docs/hosting">Self-host</a>
      <a href="${REPO_URL}" rel="noopener noreferrer">GitHub</a>
    </nav>
  </div>
</header>
<details class="side-mobile"><summary>Documentation menu</summary><nav aria-label="Documentation">${nav}</nav></details>
<div class="docs-layout">
  <nav class="side" aria-label="Documentation">${nav}</nav>
  <main id="content" class="prose">
${body}
    <nav class="pager" aria-label="Previous and next page">
      ${prev ? `<a class="pager-prev" href="${href(prev)}"><span>Previous</span>${esc(prev.label)}</a>` : "<span></span>"}
      ${next ? `<a class="pager-next" href="${href(next)}"><span>Next</span>${esc(next.label)}</a>` : "<span></span>"}
    </nav>
    <p class="edit"><a href="${REPO_URL}/blob/main/${sourcePath}" rel="noopener noreferrer">Edit this page on GitHub</a></p>
  </main>
  ${toc}
</div>
</body>
</html>
`;
}

/** Strips the template note (it is for the operator, not the reader) and renders the body. */
function legalFragment(entry) {
  const src = readFileSync(join(ROOT, "legal", entry.file), "utf8");
  const stripped = src.replace(/<!-- template-note:start -->[\s\S]*?<!-- template-note:end -->\s*/, "");
  if (stripped === src) throw new Error(`legal/${entry.file}: missing the template-note block`);
  return markdown(`legal/${entry.file}`).render(stripped);
}

export function buildAll() {
  const out = new Map();
  PAGES.forEach((page, i) => out.set(`${OUT_DOCS}/${page.slug}.html`, docPage(page, i)));
  for (const entry of LEGAL) out.set(`${OUT_LEGAL}/${entry.slug}.html`, legalFragment(entry));
  checkLinks(out);
  return out;
}

/** Fails the build on links to docs pages, anchors, screenshots or legal pages that do not exist. */
function checkLinks(out) {
  const ids = new Map();
  for (const page of PAGES) {
    const html = out.get(`${OUT_DOCS}/${page.slug}.html`);
    ids.set(page.slug === "index" ? "/docs" : `/docs/${page.slug}`, new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])));
  }
  const broken = [];
  for (const [file, html] of out) {
    const self = file.startsWith(OUT_DOCS) ? (file.endsWith("/index.html") ? "/docs" : `/docs/${file.slice(OUT_DOCS.length + 1, -5)}`) : undefined;
    for (const [, raw] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const href = raw.replace(/&amp;/g, "&");
      const [path, hash] = href.split("#");
      const page = path === "" ? self : path;
      if (page && ids.has(page)) {
        if (hash && !ids.get(page).has(hash)) broken.push(`${file}: ${href} (no such heading)`);
      } else if (page?.startsWith("/docs/screenshots/") || page?.startsWith("/docs/assets/")) {
        if (!existsSync(join(ROOT, page.slice(1)))) broken.push(`${file}: ${href}`);
      } else if (page?.startsWith("/docs")) {
        broken.push(`${file}: ${href}`);
      } else if (page?.startsWith("/legal/")) {
        if (!LEGAL.some((l) => `/legal/${l.slug}` === page)) broken.push(`${file}: ${href}`);
      }
    }
  }
  if (broken.length) throw new Error(`Broken links:\n  ${broken.join("\n  ")}`);
}

function listHtml(dir) {
  const abs = join(ROOT, dir);
  return existsSync(abs) ? readdirSync(abs).filter((f) => f.endsWith(".html")).map((f) => `${dir}/${f}`) : [];
}

function main() {
  const check = process.argv.includes("--check");
  const out = buildAll();
  const existing = [...listHtml(OUT_DOCS), ...listHtml(OUT_LEGAL)];
  if (check) {
    const problems = [];
    for (const [file, html] of out) {
      const abs = join(ROOT, file);
      if (!existsSync(abs)) problems.push(`missing: ${file}`);
      else if (readFileSync(abs, "utf8") !== html) problems.push(`out of date: ${file}`);
    }
    for (const file of existing) if (!out.has(file)) problems.push(`not produced by the build (delete it): ${file}`);
    if (problems.length) {
      console.error(`Docs are out of date. Run \`npm run docs:build\` and commit the result.\n  ${problems.join("\n  ")}`);
      process.exit(1);
    }
    console.log(`docs: ${out.size} files up to date`);
    return;
  }
  for (const file of existing) if (!out.has(file)) rmSync(join(ROOT, file));
  for (const [file, html] of out) {
    mkdirSync(dirname(join(ROOT, file)), { recursive: true });
    writeFileSync(join(ROOT, file), html);
  }
  console.log(`docs: wrote ${out.size} files`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
