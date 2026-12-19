import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ENV_VARIABLES } from "../src/config.js";
import { CONTACT_FALLBACK, LEGAL_PAGES } from "../src/views/site.js";
import { setup } from "./helpers.js";

const ROOT = new URL("../", import.meta.url);
/** A <script> element without a src attribute: the CSP would block it, so none may exist. */
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>/i;

function expectStrictHtml(res: { headers: Record<string, unknown>; body: string }) {
  expect(String(res.headers["content-type"])).toMatch(/^text\/html/);
  const csp = String(res.headers["content-security-policy"]);
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.body).not.toMatch(INLINE_SCRIPT);
}

describe("landing page", () => {
  it("is served at / by default, with Open Graph tags and the strict CSP", async () => {
    const t = await setup();
    const res = await t.app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expectStrictHtml(res);
    expect(res.body).toContain("Accept USDT on TRON.");
    expect(res.body).toContain('<meta property="og:image" content="https://pay.example.com/assets/og.png">');
    expect(res.body).toContain('<meta name="robots" content="index, follow">');
    expect(res.body).toContain('href="/legal/terms"');
    // The OG image and the screenshots it uses are served.
    const og = await t.app.inject({ method: "GET", url: "/assets/og.png" });
    expect(og.statusCode).toBe(200);
    expect(og.headers["content-type"]).toBe("image/png");
    for (const [, src] of res.body.matchAll(/src="(\/docs\/screenshots\/[^"]+)"/g)) {
      expect((await t.app.inject({ method: "GET", url: src! })).statusCode, src).toBe(200);
    }
  });

  it("keeps the old redirect to /admin when LANDING_PAGE=false", async () => {
    const t = await setup({ LANDING_PAGE: "false" });
    const res = await t.app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/admin");
  });

  it("escapes the brand and operator names", async () => {
    const t = await setup({ BRAND_NAME: `<img src=x onerror=alert(1)>`, OPERATOR_NAME: `"Bad" <b>Op</b>` });
    const res = await t.app.inject({ method: "GET", url: "/" });
    expect(res.body).not.toContain("<img src=x");
    expect(res.body).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(res.body).toContain("&quot;Bad&quot; &lt;b&gt;Op&lt;/b&gt;");
  });

  it("rejects a bad LANDING_PAGE value at boot", async () => {
    await expect(setup({ LANDING_PAGE: "maybe" })).rejects.toThrow(/LANDING_PAGE/);
  });
});

describe("legal pages", () => {
  const OPERATOR = {
    OPERATOR_NAME: `A&B <script>alert("x")</script>`,
    OPERATOR_CONTACT: `legal@example.com"><img src=x>`,
    OPERATOR_JURISDICTION: "Palestine",
    LEGAL_EFFECTIVE_DATE: "1 January 2027",
  };

  it("renders every page with the operator's values escaped", async () => {
    const t = await setup(OPERATOR);
    for (const { slug } of LEGAL_PAGES) {
      const res = await t.app.inject({ method: "GET", url: `/legal/${slug}` });
      expect(res.statusCode, slug).toBe(200);
      expectStrictHtml(res);
      expect(res.body, slug).not.toMatch(/\{\{[A-Z_]+\}\}/);
      expect(res.body, slug).not.toContain("template-note");
      expect(res.body, slug).not.toContain("Template, not legal advice");
      expect(res.body, slug).not.toContain(`<script>alert`);
      expect(res.body, slug).not.toContain(`<img src=x>`);
      expect(res.body, slug).not.toContain("has not finished this page");
    }
    const terms = (await t.app.inject({ method: "GET", url: "/legal/terms" })).body;
    expect(terms).toContain("A&amp;B &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(terms).toContain("legal@example.com&quot;&gt;&lt;img src=x&gt;");
    expect(terms).toContain("the laws of Palestine");
    expect(terms).toContain("Effective date: 1 January 2027");
    expect(terms).toContain("https://pay.example.com");
  });

  it("falls back to BRAND_NAME and a contact sentence, and flags unfinished pages", async () => {
    const t = await setup({ BRAND_NAME: "Acme Pay" });
    const res = await t.app.inject({ method: "GET", url: "/legal/privacy" });
    expect(res.body).toContain("Acme Pay");
    expect(res.body).toContain(CONTACT_FALLBACK.replace(/'/g, "&#39;"));
    expect(res.body).toContain("has not finished this page");
    expect(res.body).toContain("(not set by the operator)");
  });

  it("lists the pages at /legal and 404s unknown ones", async () => {
    const t = await setup(OPERATOR);
    const index = await t.app.inject({ method: "GET", url: "/legal" });
    expect(index.statusCode).toBe(200);
    for (const { slug } of LEGAL_PAGES) expect(index.body).toContain(`href="/legal/${slug}"`);
    expect((await t.app.inject({ method: "GET", url: "/legal/README" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/legal/..%2Fpackage" })).statusCode).toBe(404);
  });

  it("links Terms and Privacy from the checkout and the sign-in page", async () => {
    const t = await setup(OPERATOR);
    const inv = await t.createInvoice({ amount: "10" });
    for (const url of [`/pay/${inv.body.id}`, `/pay/${inv.body.id}?lang=ar`, "/admin"]) {
      const body = (await t.app.inject({ method: "GET", url })).body;
      expect(body, url).toContain('href="/legal/terms"');
      expect(body, url).toContain('href="/legal/privacy"');
    }
  });

  it("can be turned off with LEGAL_PAGES=false", async () => {
    const t = await setup({ LEGAL_PAGES: "false" });
    expect((await t.app.inject({ method: "GET", url: "/legal/terms" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/legal" })).statusCode).toBe(404);
    const inv = await t.createInvoice({ amount: "10" });
    for (const url of [`/pay/${inv.body.id}`, "/admin", "/"]) {
      expect((await t.app.inject({ method: "GET", url })).body, url).not.toContain("/legal/");
    }
  });
});

describe("docs site", () => {
  it("serves the built pages, their images and nothing else", async () => {
    const t = await setup();
    const index = await t.app.inject({ method: "GET", url: "/docs" });
    expect(index.statusCode).toBe(200);
    expectStrictHtml(index);
    expect(index.body).toContain('<script src="/assets/docs.js" defer></script>');
    for (const page of ["quick-start", "api", "webhooks", "configuration", "network-fees", "design-forwarders"]) {
      const res = await t.app.inject({ method: "GET", url: `/docs/${page}` });
      expect(res.statusCode, page).toBe(200);
      expectStrictHtml(res);
    }
    const shot = await t.app.inject({ method: "GET", url: "/docs/screenshots/checkout.png" });
    expect(shot.statusCode).toBe(200);
    expect(shot.headers["content-type"]).toBe("image/png");
    expect((await t.app.inject({ method: "GET", url: "/docs/nope" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/docs/index" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/docs/screenshots/..%2F..%2Fpackage.json" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/docs/other/checkout.png" })).statusCode).toBe(404);
  });

  it("keeps the committed HTML in sync with docs/*.md and legal/*.md", () => {
    const out = execFileSync(process.execPath, ["scripts/build-docs.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
    expect(out).toContain("up to date");
  });

  it("documents every environment variable", () => {
    const doc = readFileSync(new URL("docs/configuration.md", ROOT), "utf8");
    const missing = ENV_VARIABLES.filter((name) => !doc.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  it("serves llms.txt with absolute docs links, and only with the landing page", async () => {
    const t = await setup();
    const res = await t.app.inject({ method: "GET", url: "/llms.txt" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body.startsWith("# Qirsh\n")).toBe(true);
    expect(res.body).toContain("https://pay.example.com/docs/quick-start");
    for (const [, path] of res.body.matchAll(/\(https:\/\/pay\.example\.com(\/docs\/[a-z-]+)\)/g)) {
      expect((await t.app.inject({ method: "GET", url: path! })).statusCode, path).toBe(200);
    }
    const off = await setup({ LANDING_PAGE: "false" });
    expect((await off.app.inject({ method: "GET", url: "/llms.txt" })).statusCode).toBe(404);
  });

  it("serves robots.txt that keeps checkouts and the dashboard out of search engines", async () => {
    const t = await setup();
    const res = await t.app.inject({ method: "GET", url: "/robots.txt" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Disallow: /pay/");
    expect(res.body).toContain("Disallow: /admin");
  });
});
