/** Whose name and colour a page shows: the gateway, or the project (store) on its checkout pages. */
export interface Branded {
  brand: { name: string; color: string };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]!);

export interface LayoutOptions {
  title: string;
  body: string;
  css: string[];
  js?: string[];
  bodyAttrs?: string;
  lang?: string;
  dir?: "ltr" | "rtl";
  /** Defaults to "noindex": only the public site pages ask to be indexed. */
  robots?: "index" | "noindex";
  /** Extra <head> markup. The caller escapes every value in it. */
  head?: string;
}

/** Palestinian green: the default brand colour (BRAND_COLOR) and the fallback for a malformed one. */
export const DEFAULT_BRAND_COLOR = "#007a3d";

export function layout(config: Branded, opts: LayoutOptions) {
  const color = /^#[0-9a-fA-F]{6}$/.test(config.brand.color) ? config.brand.color : DEFAULT_BRAND_COLOR;
  return `<!doctype html>
<html lang="${esc(opts.lang ?? "en")}" dir="${opts.dir === "rtl" ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${opts.robots === "index" ? "index, follow" : "noindex"}">
<title>${esc(opts.title)}</title>${opts.head ? `\n${opts.head}` : ""}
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

/** The Qirsh coin: an eight-pointed tatreez star on a green coin. Same file as the favicon. */
export const qirshCoin = (size: number, cls = "coin") =>
  `<img class="${esc(cls)}" src="/assets/favicon.svg" width="${size}" height="${size}" alt="">`;

/** "قرش" next to the wordmark, only while the gateway keeps the default name. */
export const arabicName = (name: string, cls = "name-ar") =>
  name === "Qirsh" ? `<span class="${esc(cls)}" lang="ar" dir="rtl">قرش</span>` : "";

/** The gateway's own mark (dashboard): the coin, the name and, for the default name, the Arabic one. */
export const gatewayMark = (config: Branded) =>
  `<div class="brand">${qirshCoin(32, "brand-coin")}<span class="brand-name">${esc(config.brand.name)}</span>${arabicName(config.brand.name, "brand-ar")}</div>`;

/** A store's mark on its checkout: its initial on its own colour. */
export const brandMark = (config: Branded) =>
  `<div class="brand"><span class="brand-mark">${esc(config.brand.name.slice(0, 1).toUpperCase())}</span><span class="brand-name">${esc(config.brand.name)}</span></div>`;
