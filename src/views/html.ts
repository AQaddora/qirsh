/** Whose name and colour a page shows: the gateway, or the project (store) on its checkout pages. */
export interface Branded {
  brand: { name: string; color: string };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]!);

export function layout(config: Branded, opts: { title: string; body: string; css: string[]; js?: string[]; bodyAttrs?: string; lang?: string; dir?: "ltr" | "rtl" }) {
  const color = /^#[0-9a-fA-F]{6}$/.test(config.brand.color) ? config.brand.color : "#26a17b";
  return `<!doctype html>
<html lang="${esc(opts.lang ?? "en")}" dir="${opts.dir === "rtl" ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(opts.title)}</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
${opts.css.map((c) => `<link rel="stylesheet" href="/assets/${esc(c)}">`).join("\n")}
<style>:root{--brand:${color}}</style>
</head>
<body ${opts.bodyAttrs ?? ""}>
${opts.body}
${(opts.js ?? []).map((j) => `<script src="/assets/${esc(j)}" defer></script>`).join("\n")}
</body>
</html>`;
}

export const brandMark = (config: Branded) =>
  `<div class="brand"><span class="brand-mark">${esc(config.brand.name.slice(0, 1).toUpperCase())}</span><span class="brand-name">${esc(config.brand.name)}</span></div>`;
