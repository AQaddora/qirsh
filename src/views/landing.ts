import type { Config } from "../config.js";
import { esc, layout } from "./html.js";
import { OLIVE_SPRIG, REPO_URL, landingJsonLd, siteFooter, siteHeader } from "./site.js";

const tick = `<svg class="check-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7"/></svg>`;
const minus = `<svg class="check-ico minus" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg>`;
const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
const ICONS = {
  key: icon(`<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M15 8l2 2"/>`),
  shield: icon(`<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>`),
  layers: icon(`<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>`),
  check: icon(`<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.5"/>`),
  sign: icon(`<path d="M4 20h16"/><path d="M6 16l9.5-9.5a2.1 2.1 0 0 1 3 3L9 19H6z"/>`),
  lock: icon(`<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>`),
  users: icon(`<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>`),
  eye: icon(`<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`),
  globe: icon(`<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>`),
  github: icon(`<path d="M9 19c-4 1.3-4-2-6-2.5M15 21v-3.5a3 3 0 0 0-.9-2.4c3-.3 6.1-1.5 6.1-6.6a5.2 5.2 0 0 0-1.4-3.6 4.8 4.8 0 0 0-.1-3.6s-1.1-.3-3.7 1.4a12.6 12.6 0 0 0-6.6 0C5.8 1 4.7 1.3 4.7 1.3a4.8 4.8 0 0 0-.1 3.6A5.2 5.2 0 0 0 3.2 8.5c0 5.1 3.1 6.3 6.1 6.6a3 3 0 0 0-.9 2.4V21"/>`),
  book: icon(`<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20"/>`),
  arrow: icon(`<path d="M5 12h14M13 6l6 6-6 6"/>`),
};

/** An olive branch for the hero, drawn once and kept faint. */
const OLIVE_BRANCH = `<svg class="olive" viewBox="0 0 240 110" aria-hidden="true"><path d="M6 96Q110 70 232 18" fill="none" stroke="#7a6544" stroke-width="2" stroke-linecap="round"/><path fill="#6f8a4a" transform="translate(31.22 89.39) rotate(-55.34)" d="M0 0C10.2 -5.2 23.8 -5.2 34 0C23.8 5.2 10.2 5.2 0 0z"/><path fill="#94a86d" transform="translate(48.32 84.56) rotate(23.83)" d="M0 0C9.78 -5.2 22.82 -5.2 32.6 0C22.82 5.2 9.78 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(70.02 78.06) rotate(-57.17)" d="M0 0C9.36 -5.2 21.84 -5.2 31.2 0C21.84 5.2 9.36 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(87.64 72.49) rotate(22.06)" d="M0 0C8.94 -5.2 20.86 -5.2 29.8 0C20.86 5.2 8.94 5.2 0 0z"/><path fill="#94a86d" transform="translate(109.99 65.05) rotate(-58.86)" d="M0 0C8.52 -5.2 19.88 -5.2 28.4 0C19.88 5.2 8.52 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(128.12 58.73) rotate(20.43)" d="M0 0C8.1 -5.2 18.9 -5.2 27 0C18.9 5.2 8.1 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(151.12 50.35) rotate(-60.43)" d="M0 0C7.68 -5.2 17.92 -5.2 25.6 0C17.92 5.2 7.68 5.2 0 0z"/><path fill="#94a86d" transform="translate(169.78 43.28) rotate(18.91)" d="M0 0C7.26 -5.2 16.94 -5.2 24.20 0C16.94 5.2 7.26 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(191.04 34.93) rotate(-61.8)" d="M0 0C6.84 -5.2 15.96 -5.2 22.8 0C15.96 5.2 6.84 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(207.78 28.14) rotate(17.66)" d="M0 0C6.42 -5.2 14.98 -5.2 21.4 0C14.98 5.2 6.42 5.2 0 0z"/><path fill="#6f8a4a" transform="translate(232 18) rotate(-23.09)" d="M-3 0C5 -5 15 -5 22 0C15 5 5 5 -3 0z"/><path d="M98.77 68.83L101.61 77.37" stroke="#7a6544" stroke-width="1.2"/><ellipse fill="#3d4a22" cx="102.87" cy="81.17" rx="4.6" ry="6" transform="rotate(1.6 102.87 81.17)"/><path d="M139.58 54.61L136.5 46.15" stroke="#7a6544" stroke-width="1.2"/><ellipse fill="#3d4a22" cx="135.13" cy="42.39" rx="4.6" ry="6" transform="rotate(-40 135.13 42.39)"/></svg>`;

const FAQ: Array<[string, string]> = [
  [
    "Does Qirsh ever hold my money?",
    "No. In unique-amount mode customers pay your wallet directly and the server holds no keys at all. In forwarder mode customers pay a deposit address that can only send funds to your wallet; the server holds one fee-payer key that pays TRX for sweeps and cannot redirect anything.",
  ],
  [
    "Why does the checkout ask for 49.907423 instead of 49.90?",
    "In the default mode every open invoice gets a slightly different amount, so an anonymous transfer can be matched to its order without a new address. The extra is at most 0.009999 USDT. If your customers pay from exchanges that cannot send exact amounts, use forwarder mode and they pay a round 49.90.",
  ],
  [
    "What does it cost?",
    "The software is free and MIT-licensed. Unique-amount mode costs nothing per payment. In forwarder mode each sweep costs about 11 to 13 TRX of network fees (an estimate), paid by the fee wallet.",
  ],
  [
    "When is an order marked paid?",
    "Only after the transfer is solidified on TRON, about a minute after it is sent. Your store gets a signed invoice.paid webhook and should fulfil the order then, and only then.",
  ],
  [
    "Can I try it without real money?",
    "Yes. Create a project on the Nile testnet, enable simulated payments, and every invoice can be marked paid with one API call. It sends the same signed webhook a real payment would.",
  ],
  [
    "What if a customer sends the wrong amount or the wrong token?",
    "A wrong amount shows up as an unmatched transfer that you can assign to its invoice or refund. USDT on another chain never reaches TRON and cannot be seen or recovered by the gateway. Blockchain transfers are final, so refunds are up to the merchant.",
  ],
  [
    "Can one server run several stores?",
    "Yes. Each project has its own wallet, network, API keys, webhook, branding and users. Project users only see their own project.",
  ],
];

/** The public home page. Every config value is escaped; the rest is static markup. */
export function landingPage(config: Config) {
  const name = config.brand.name;
  const url = config.publicUrl;
  const title = `${name}: accept USDT on TRON, self-hosted and non-custodial`;
  const description =
    "Open-source USDT (TRC-20) payment gateway. Create invoices from your backend, send customers to a hosted checkout, get signed webhooks. Funds go to your own wallet.";
  const head = [
    `<meta name="description" content="${esc(description)}">`,
    `<meta name="color-scheme" content="dark light">`,
    `<link rel="canonical" href="${esc(url)}/">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${esc(name)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(url)}/">`,
    `<meta property="og:image" content="${esc(url)}/assets/og.png">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta property="og:image:alt" content="${esc(name)}: accept USDT on TRON. Self-hosted, non-custodial, open source.">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
    `<meta name="twitter:image" content="${esc(url)}/assets/og.png">`,
    landingJsonLd(config, description),
  ].join("\n");

  const curl = `<span class="c"># 1. Your backend creates the invoice (price from your database)</span>
curl ${esc(url)}/api/v1/invoices \\
  -H <span class="s">"Authorization: Bearer $QIRSH_API_KEY"</span> \\
  -H <span class="s">"Content-Type: application/json"</span> \\
  -d <span class="s">'{"amount":"49.90","order_id":"ORDER-1001",
       "success_url":"https://shop.example/orders/1001"}'</span>

<span class="c"># 2. Redirect the customer to checkout_url from the response</span>
{ <span class="s">"id"</span>: <span class="s">"inv_Luonp2fQ0b8rR1cS9yZ5w08"</span>, <span class="s">"status"</span>: <span class="s">"pending"</span>,
  <span class="s">"amount_due"</span>: <span class="s">"49.907423"</span>,
  <span class="s">"checkout_url"</span>: <span class="s">"${esc(url)}/pay/inv_Luonp2fQ0b8rR1cS9yZ5w08"</span> }`;

  const node = `<span class="k">import</span> { constructWebhookEvent, coversOrderTotal } <span class="k">from</span> <span class="s">"qirsh-sdk"</span>;

app.<span class="f">post</span>(<span class="s">"/webhooks/qirsh"</span>, express.<span class="f">raw</span>({ type: <span class="s">"application/json"</span> }), <span class="k">async</span> (req, res) =&gt; {
  <span class="c">// Verify the signature on the raw body. Throws if it is forged or older than 5 minutes.</span>
  <span class="k">const</span> event = <span class="f">constructWebhookEvent</span>(req.body, req.headers[<span class="s">"qirsh-signature"</span>], process.env.QIRSH_WEBHOOK_SECRET);
  <span class="k">const</span> inv = event.data.invoice;
  <span class="k">const</span> order = <span class="k">await</span> db.orders.<span class="f">find</span>(inv.order_id);
  <span class="k">if</span> (event.type === <span class="s">"invoice.paid"</span> &amp;&amp; <span class="f">coversOrderTotal</span>(inv, order.total)) {
    <span class="k">await</span> db.orders.<span class="f">markPaidOnce</span>(order.id, inv.tx_id); <span class="c">// idempotent: webhooks can repeat</span>
  }
  res.<span class="f">sendStatus</span>(200);
});`;

  const php = `<span class="c">// webhook.php: verify on the raw body, then fulfil once</span>
$raw = <span class="f">file_get_contents</span>(<span class="s">'php://input'</span>);
<span class="f">parse_str</span>(<span class="f">str_replace</span>(<span class="s">','</span>, <span class="s">'&amp;'</span>, $_SERVER[<span class="s">'HTTP_QIRSH_SIGNATURE'</span>] ?? <span class="s">''</span>), $sig);
$expected = <span class="f">hash_hmac</span>(<span class="s">'sha256'</span>, ($sig[<span class="s">'t'</span>] ?? <span class="s">''</span>) . <span class="s">'.'</span> . $raw, <span class="f">getenv</span>(<span class="s">'QIRSH_WEBHOOK_SECRET'</span>));
<span class="k">if</span> (!<span class="f">hash_equals</span>($expected, $sig[<span class="s">'v1'</span>] ?? <span class="s">''</span>) || <span class="f">abs</span>(<span class="f">time</span>() - (<span class="k">int</span>)($sig[<span class="s">'t'</span>] ?? 0)) &gt; 300) {
  <span class="f">http_response_code</span>(400); <span class="k">exit</span>;
}
$event = <span class="f">json_decode</span>($raw, <span class="k">true</span>);
<span class="k">if</span> ($event[<span class="s">'type'</span>] === <span class="s">'invoice.paid'</span>) {
  <span class="f">mark_order_paid_once</span>($event[<span class="s">'data'</span>][<span class="s">'invoice'</span>]);  <span class="c">// check the amount, update WHERE status &lt;&gt; 'paid'</span>
}`;

  const py = `<span class="k">import</span> hmac, hashlib, json, time

<span class="k">def</span> <span class="f">verify</span>(raw: bytes, header: str, secret: str) -&gt; dict:
    parts = <span class="f">dict</span>(p.<span class="f">split</span>(<span class="s">"="</span>, 1) <span class="k">for</span> p <span class="k">in</span> header.<span class="f">split</span>(<span class="s">","</span>))
    expected = hmac.<span class="f">new</span>(secret.<span class="f">encode</span>(), parts[<span class="s">"t"</span>].<span class="f">encode</span>() + <span class="s">b"."</span> + raw, hashlib.sha256).<span class="f">hexdigest</span>()
    <span class="k">if</span> <span class="k">not</span> hmac.<span class="f">compare_digest</span>(expected, parts[<span class="s">"v1"</span>]) <span class="k">or</span> <span class="f">abs</span>(time.<span class="f">time</span>() - <span class="f">int</span>(parts[<span class="s">"t"</span>])) &gt; 300:
        <span class="k">raise</span> ValueError(<span class="s">"bad signature"</span>)
    <span class="k">return</span> json.<span class="f">loads</span>(raw)

event = <span class="f">verify</span>(<span class="k">await</span> request.<span class="f">body</span>(), request.headers[<span class="s">"Qirsh-Signature"</span>], SECRET)
<span class="k">if</span> event[<span class="s">"type"</span>] == <span class="s">"invoice.paid"</span>:
    <span class="f">mark_order_paid_once</span>(event[<span class="s">"data"</span>][<span class="s">"invoice"</span>])  <span class="c"># Decimal amounts, idempotent</span>`;

  const body = `<a class="skip" href="#content">Skip to content</a>
<div class="bg" aria-hidden="true"><div class="orb orb-a"></div><div class="orb orb-b"></div><div class="tatreez"></div></div>
${siteHeader(
  config,
  `<a href="#how">How it works</a><a href="#modes">Modes</a><a href="#security">Security</a><a class="hide-sm" href="/docs">Docs</a><a class="hide-sm" href="${REPO_URL}" rel="noopener noreferrer">GitHub</a><a class="btn btn-sm btn-ghost keep" href="/admin">Sign in</a>`,
)}
<main id="content">
  <section class="hero">
    <div class="wrap hero-grid">
      <div>
        <div class="pill-row">
          <span class="pill"><i class="dot"></i>TRON · TRC-20</span>
          <span class="pill"><i class="dot ok"></i>Self-hosted · MIT</span>
          <span class="pill pill-origin">${OLIVE_SPRIG}Open source from Palestine</span>
        </div>
        <h1><span class="line">Accept USDT on TRON.</span> <span class="line accent">Keep your keys.</span></h1>
        <p class="lead">${name === "Qirsh" ? "Qirsh is a self-hosted" : `${esc(name)} runs <a href="${REPO_URL}" rel="noopener noreferrer">Qirsh</a>, an open-source`} payment gateway for USDT. Your backend creates an invoice, the customer pays on a hosted checkout, and a signed webhook tells your store the order is paid. The money lands in your own wallet. The server never holds that wallet's keys.</p>
        <div class="cta-row">
          <a class="btn btn-primary" href="/docs/quick-start">Start in five minutes ${ICONS.arrow}</a>
          <a class="btn btn-ghost" href="/docs/integration">${ICONS.book}Integration guide</a>
        </div>
        <ul class="facts">
          <li>${tick}No keys in the default mode</li>
          <li>${tick}Paid only when final on-chain</li>
          <li>${tick}One container, one SQLite file</li>
        </ul>
      </div>
      <div class="stage" aria-label="The hosted checkout">
        ${OLIVE_BRANCH}
        <div class="phone">
          <picture>
            <source srcset="/docs/screenshots/checkout-light.png" media="(prefers-color-scheme: light)">
            <img src="/docs/screenshots/checkout.png" width="1040" height="1800" alt="Hosted checkout: the exact amount with highlighted digits, a QR code, the TRON address and live payment status" fetchpriority="high">
          </picture>
        </div>
        <div class="float float-api" aria-hidden="true">
          <code><span class="method">POST</span>/api/v1/invoices</code>
          <span class="st">201 Created · checkout_url</span>
        </div>
        <div class="float float-hook" aria-hidden="true">
          <div class="row"><code>invoice.paid</code><span class="badge">200 OK</span></div>
          <dl><dt>order</dt><dd>ORDER-1001</dd><dt>amount</dt><dd>49.907423</dd><dt>signed</dt><dd>t=…,v1=…</dd></dl>
        </div>
      </div>
    </div>
  </section>

  <div class="strip">
    <ul>
      <li>${ICONS.key}Non-custodial by design</li>
      <li>${ICONS.check}Settles on solidified blocks</li>
      <li>${ICONS.sign}HMAC-signed webhooks</li>
      <li>${ICONS.eye}No trackers, strict CSP</li>
    </ul>
  </div>

  <section class="section" id="how">
    <div class="wrap">
      <p class="eyebrow">How it works</p>
      <h2>Three steps between a cart and a paid order</h2>
      <p class="lead">Your store never talks to the blockchain. It calls one endpoint and handles one webhook. ${esc(name)} watches TRON and does the rest.</p>
      <ol class="steps">
        <li class="step">
          <span class="step-n">1</span>
          <h3>Create an invoice</h3>
          <p>Your backend posts the order total and your order id. Retries with the same order id return the same invoice.</p>
          <div class="mini"><pre><span class="k">POST</span> /api/v1/invoices
{ <span class="s">"amount"</span>: <span class="s">"49.90"</span>,
  <span class="s">"order_id"</span>: <span class="s">"ORDER-1001"</span> }</pre></div>
        </li>
        <li class="step">
          <span class="step-n">2</span>
          <h3>The customer pays</h3>
          <p>Redirect to the hosted checkout. It shows a QR code, the exact amount, a countdown, live status and a Pay with TronLink button, in English or Arabic.</p>
          <div class="mini"><pre><span class="c">303 See Other</span>
Location: /pay/inv_Luonp2…</pre></div>
        </li>
        <li class="step">
          <span class="step-n">3</span>
          <h3>Fulfil on the webhook</h3>
          <p>When the transfer is final, your store gets a signed <code>invoice.paid</code> event. Failed deliveries are retried for about two days.</p>
          <div class="mini"><pre>Qirsh-Signature: t=…,v1=…
{ <span class="s">"type"</span>: <span class="s">"invoice.paid"</span>, … }</pre></div>
        </li>
      </ol>
    </div>
  </section>

  <section class="section section-alt" id="modes">
    <div class="wrap">
      <p class="eyebrow">Two deposit modes</p>
      <h2>Pick how payments are matched, per store</h2>
      <p class="lead">Both modes use the same API and the same webhooks. Your store code does not change when an admin switches a project from one to the other.</p>
      <div class="modes">
        <article class="mode">
          <div class="mode-head"><h3>Unique amount</h3><span class="tag">No keys</span></div>
          <div class="amount-demo" aria-label="Customer sends 49.907423 USDT to your wallet"><span class="num">49.90<mark>7423</mark></span><span class="ccy">USDT</span><span class="to">to your wallet</span></div>
          <p>Each open invoice asks for a slightly different amount, so a transfer to your one address can be matched to its order.</p>
          <ul class="ticks">
            <li>${tick}No keys on the server at all</li>
            <li>${tick}No fees beyond the customer's own transfer</li>
            <li>${tick}Set up with just a wallet address</li>
            <li>${minus}The customer must send the exact amount</li>
          </ul>
        </article>
        <article class="mode">
          <div class="mode-head"><h3>Address per invoice</h3><span class="tag tag-brand">Default when set up</span></div>
          <div class="amount-demo" aria-label="Customer sends 49.90 USDT to a deposit address"><span class="num">49.90</span><span class="ccy">USDT</span><span class="to">to a one-time address</span></div>
          <p>Each invoice gets its own deposit address. After payment, a small contract sweeps the funds to your wallet, the only place they can go.</p>
          <ul class="ticks">
            <li>${tick}Round amounts, friendly to exchange withdrawals</li>
            <li>${tick}Partial payments can be topped up</li>
            <li>${tick}Funds stay recoverable even without the gateway</li>
            <li>${minus}About 11 to 13 TRX per sweep, paid by a fee wallet</li>
          </ul>
        </article>
      </div>
      <p class="note">New projects use an address per invoice when the server has a fee wallet and a factory for their network, and unique amounts otherwise. <a href="/docs/concepts#deposit-modes">Compare the modes in detail</a>.</p>
    </div>
  </section>

  <section class="section" id="security">
    <div class="wrap">
      <p class="eyebrow">Security model</p>
      <h2>Built so a compromised server cannot take the money</h2>
      <p class="lead">The worst case in the default mode is a server that reports wrong statuses. Your store still fulfils only on signed webhooks and can check every transaction on Tronscan. <a href="/docs/concepts">Read the concepts</a> or the <a href="${REPO_URL}/blob/main/SECURITY.md" rel="noopener noreferrer">threat model</a>.</p>
      <div class="sec-grid">
        <div class="sec"><div class="sec-ico">${ICONS.key}</div><h3>Your keys stay with you</h3><p>The server never holds a merchant wallet's keys. In unique-amount mode it holds no keys at all and only watches your address.</p></div>
        <div class="sec"><div class="sec-ico">${ICONS.shield}</div><h3>Destination in the address</h3><p>In forwarder mode your wallet is hashed into each deposit address. The fee key can pay for sweeps but cannot send funds anywhere else.</p></div>
        <div class="sec"><div class="sec-ico">${ICONS.check}</div><h3>Final before paid</h3><p>Only transfers of the right token, to the right address, inside the invoice window and solidified on-chain settle an invoice.</p></div>
        <div class="sec"><div class="sec-ico">${ICONS.sign}</div><h3>Checked before signing</h3><p>Every sweep transaction is rebuilt locally and compared byte for byte with what the node returned. Nothing else is ever signed.</p></div>
        <div class="sec"><div class="sec-ico">${ICONS.layers}</div><h3>Isolated projects</h3><p>API keys belong to one project and are stored hashed. Every query is filtered by project, and only admins can change a wallet.</p></div>
        <div class="sec"><div class="sec-ico">${ICONS.lock}</div><h3>Locked-down web layer</h3><p>Strict CSP with no inline scripts, HttpOnly SameSite cookies, CSRF headers, rate limits and an SSRF guard on webhook URLs.</p></div>
      </div>
    </div>
  </section>

  <section class="section section-alt" id="projects">
    <div class="wrap split">
      <div>
        <p class="eyebrow">Multi-project hosting</p>
        <h2>One gateway, many stores</h2>
        <p class="lead">Run a single instance for all your shops, or host one for clients. Each project is a store with its own settings and its own people.</p>
        <ul class="ticks">
          <li>${tick}A wallet and network (mainnet or testnet) per project</li>
          <li>${tick}API keys, webhook endpoint and signing secret per project</li>
          <li>${tick}The store's own name and colour on its checkout</li>
          <li>${tick}Project users who see only their own payments</li>
          <li>${tick}Revenue stats, CSV export and manual reconciliation</li>
        </ul>
      </div>
      <figure class="shot">
        <img src="/docs/screenshots/dashboard.png" width="2560" height="1640" loading="lazy" alt="Project dashboard with revenue stats and a list of invoices">
        <figcaption>The project dashboard: stats, invoices, transfers, webhooks and settings.</figcaption>
      </figure>
    </div>
  </section>

  <section class="section" id="developers">
    <div class="wrap split split-rev">
      <div class="tabs">
        <input type="radio" name="code-tab" id="tab-curl" checked>
        <input type="radio" name="code-tab" id="tab-node">
        <input type="radio" name="code-tab" id="tab-php">
        <input type="radio" name="code-tab" id="tab-py">
        <div class="tab-labels"><label for="tab-curl">Create invoice</label><label for="tab-node">Node webhook</label><label for="tab-php">PHP</label><label for="tab-py">Python</label></div>
        <div class="panel p-curl"><pre><code>${curl}</code></pre></div>
        <div class="panel p-node"><pre><code>${node}</code></pre></div>
        <div class="panel p-php"><pre><code>${php}</code></pre></div>
        <div class="panel p-py"><pre><code>${py}</code></pre></div>
      </div>
      <div>
        <p class="eyebrow">For developers</p>
        <h2>One endpoint, one webhook</h2>
        <p class="lead">A small REST API, a zero-dependency Node SDK, and examples for Express, Next.js, Laravel, WooCommerce, Django, Flask and FastAPI. Coding agents can use the bundled skills to wire it in.</p>
        <div class="cta-row">
          <a class="btn btn-ghost" href="/docs/api">API reference</a>
          <a class="btn btn-ghost" href="/docs/webhooks">Webhooks</a>
        </div>
      </div>
    </div>
  </section>

  <section class="section section-alt" id="screens">
    <div class="wrap">
      <p class="eyebrow">Screens</p>
      <h2>What your customers and your team see</h2>
      <div class="gallery">
        <figure><img src="/docs/screenshots/checkout-ar.png" width="1040" height="1800" loading="lazy" alt="Arabic right-to-left checkout"><figcaption>Arabic, right to left</figcaption></figure>
        <figure><img src="/docs/screenshots/forwarder-checkout.png" width="840" height="1818" loading="lazy" alt="Forwarder checkout with a round amount and a one-time address"><figcaption>Round amount, one-time address</figcaption></figure>
        <figure><img src="/docs/screenshots/paid.png" width="1040" height="1800" loading="lazy" alt="Payment received confirmation"><figcaption>Payment received</figcaption></figure>
      </div>
      <div class="gallery-wide">
        <figure class="shot"><img src="/docs/screenshots/admin-projects.png" width="2560" height="1640" loading="lazy" alt="Admin console listing projects"><figcaption>Admin console: every store is a project</figcaption></figure>
        <figure class="shot"><img src="/docs/screenshots/forwarder-invoices.png" width="2560" height="1640" loading="lazy" alt="Invoices with sweep status"><figcaption>Invoices with sweep status in forwarder mode</figcaption></figure>
      </div>
    </div>
  </section>

  <section class="section" id="self-host">
    <div class="wrap split">
      <div>
        <p class="eyebrow">Open source</p>
        <h2>Run it yourself</h2>
        <p class="lead">A few thousand lines of TypeScript, seven runtime dependencies and a SQLite database. Read it, fork it, run it on a small VPS. Start on the Nile testnet, move to mainnet when your checklist passes.</p>
        <div class="cards-2">
          <a class="card-link" href="/docs/hosting"><b>Hosting guide</b><span>Docker or Node with systemd, nginx and certbot, backups and upgrades.</span></a>
          <a class="card-link" href="${REPO_URL}" rel="noopener noreferrer"><b>Source on GitHub</b><span>MIT license. Issues and pull requests welcome.</span></a>
        </div>
      </div>
      <div class="terminal">
        <div class="terminal-bar" aria-hidden="true"><i></i><i></i><i></i></div>
<pre><code><span class="p">$ </span>git clone ${esc(REPO_URL)} qirsh
<span class="p">$ </span>cd qirsh &amp;&amp; cp .env.example .env
<span class="c"># set ADMIN_EMAIL and ADMIN_PASSWORD in .env</span>
<span class="p">$ </span>docker compose up -d --build
<span class="p">$ </span>curl -s localhost:8080/health
<span class="c">{"ok":true, ...}</span></code></pre>
      </div>
    </div>
  </section>

  <section class="section section-alt" id="faq">
    <div class="wrap">
      <p class="eyebrow">FAQ</p>
      <h2>Questions people ask first</h2>
      <div class="faq">
        ${FAQ.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n        ")}
      </div>
      <p class="note">More in the <a href="/docs/faq">full FAQ</a>.</p>
    </div>
  </section>

  <section class="cta">
    <div class="wrap cta-panel">
      <i class="corner" aria-hidden="true"></i><i class="corner" aria-hidden="true"></i><i class="corner" aria-hidden="true"></i><i class="corner" aria-hidden="true"></i>
      <h2>Take USDT payments without giving up your keys</h2>
      <p class="lead">Set up a test store on Nile in a few minutes. No real funds needed.</p>
      <div class="cta-row">
        <a class="btn btn-primary" href="/docs/quick-start">Read the quick start ${ICONS.arrow}</a>
        <a class="btn btn-ghost" href="${REPO_URL}" rel="noopener noreferrer">${ICONS.github}View the source</a>
      </div>
    </div>
  </section>
</main>
${siteFooter(config)}`;

  return layout(config, {
    title,
    css: ["site.css"],
    js: ["docs.js"],
    body,
    bodyAttrs: `class="landing"`,
    robots: "index",
    head,
  });
}
