/**
 * Tells IndexNow search engines (Bing, Yandex, Seznam, Naver and others) that the site's pages changed.
 * It reads the URLs from an exported sitemap and sends them in one request. The key is public by design: the
 * engines check it by fetching https://<host>/<key>.txt, which `npm run site:export` writes.
 *
 *   npm run site:indexnow -- [sitemap file] (default: dist-site/sitemap.xml)
 *
 * Env: SITE_URL (default https://qirsh.online), INDEXNOW_KEY (default: qirsh.online's key below).
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** qirsh.online's IndexNow key. Public: it is served at https://qirsh.online/<key>.txt. */
export const QIRSH_ONLINE_INDEXNOW_KEY = "985559eb7f4665e20c7b4f9ad0dcd0f6";
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

/** The <loc> values of a sitemap, in order. */
export function sitemapUrls(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
}

/** The IndexNow request body. Only URLs on the site's own host are sent; the protocol rejects the batch otherwise. */
export function indexNowBody(siteUrl: string, key: string, urls: string[]) {
  const site = new URL(siteUrl);
  return {
    host: site.host,
    key,
    keyLocation: `${site.origin}/${key}.txt`,
    urlList: urls.filter((u) => new URL(u).host === site.host),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const siteUrl = (process.env.SITE_URL ?? "https://qirsh.online").replace(/\/$/, "");
  const key = process.env.INDEXNOW_KEY ?? QIRSH_ONLINE_INDEXNOW_KEY;
  const body = indexNowBody(siteUrl, key, sitemapUrls(readFileSync(process.argv[2] ?? "dist-site/sitemap.xml", "utf8")));
  if (!body.urlList.length) throw new Error("no URLs for this host in the sitemap");
  const res = await fetch(INDEXNOW_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  // 200 and 202 both mean accepted (202: the key is still being checked).
  console.log(`indexnow: ${res.status} for ${body.urlList.length} URLs on ${body.host}`);
  if (res.status !== 200 && res.status !== 202) process.exit(1);
}
