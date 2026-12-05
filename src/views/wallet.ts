// Dialogs for the dashboard's dangerous actions: password re-entry, creating a wallet in the browser, and
// changing a project's wallet. Behaviour lives in public/security.js and public/wallet.js.

const BROWSER_ONLY =
  "Created in this browser with <code>crypto.getRandomValues</code>. Only the address is sent to the server: it never sees, stores or logs the phrase or the private key.";

export function securityDialogs() {
  return `
<dialog id="reauth-dlg">
  <form method="dialog" class="dlg" id="reauth-form">
    <h3>Confirm it's you</h3>
    <p class="dim small" data-why>This action needs your password. You won't be asked again for 5 minutes.</p>
    <label>Password<input type="password" name="password" autocomplete="current-password" required maxlength="200"></label>
    <p class="err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button class="btn btn-primary" value="confirm">Confirm</button>
    </div>
  </form>
</dialog>

<dialog id="wallet-gen-dlg" class="wide">
  <form method="dialog" class="dlg" id="wallet-gen-form" autocomplete="off">
    <div data-step="reveal">
      <div class="wg-head"><h3>Your new wallet</h3><span class="pill pill-test" data-net></span></div>
      <p class="browser-only small">Generated in this browser. The server only receives the address, never the phrase or the key.</p>
      <div class="callout danger">
        <b>Write these 12 words down on paper, now.</b>
        <ul>
          <li>Anyone who has them, or the private key, controls every coin sent to this wallet.</li>
          <li>They are shown <b>once</b>. TronGate never receives them and cannot recover them.</li>
          <li>Keep them offline: not in email, chat, cloud notes or screenshots.</li>
          <li>For large amounts, use a hardware wallet (for example Ledger with TronLink) and choose <i>Use an existing address</i> instead.</li>
        </ul>
      </div>
      <p class="label-row"><span>Recovery phrase (BIP39, 12 words)</span>
        <span><button type="button" class="btn btn-xs btn-ghost" data-wg="copy-phrase">Copy</button>
        <button type="button" class="btn btn-xs btn-ghost" data-wg="download">Download as text file</button></span></p>
      <ol class="words" data-words></ol>
      <p class="label-row"><span>Private key (hex)</span>
        <span><button type="button" class="btn btn-xs btn-ghost" data-wg="show-key">Show</button>
        <button type="button" class="btn btn-xs btn-ghost" data-wg="copy-key">Copy</button></span></p>
      <code class="secret-box masked" data-key>Hidden. Click Show to reveal.</code>
      <p class="label-row"><span>Address (public, safe to share)</span><span><button type="button" class="btn btn-xs btn-ghost" data-wg="copy-address">Copy</button></span></p>
      <code class="secret-box" data-address></code>
      <p class="dim small">Import it into TronLink or any TRON wallet with the phrase (path <code>m/44'/195'/0'/0/0</code>) or the private key. ${BROWSER_ONLY} TronGate cannot show them again. If you copy the phrase or key, clear your clipboard afterwards.</p>
      <label class="check"><input type="checkbox" name="saved" required> I wrote down the recovery phrase and stored it offline.</label>
    </div>
    <div data-step="confirm" hidden>
      <h3>Check your backup</h3>
      <p class="dim small">Type the words at these positions from what you wrote down. This proves the backup is readable before any payment goes to this wallet.</p>
      <div class="confirm-words" data-confirm></div>
    </div>
    <p class="err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button type="button" class="btn btn-ghost" data-wg="back" hidden>Back</button>
      <button class="btn btn-primary" value="next" data-next>I've written it down</button>
    </div>
  </form>
</dialog>

<dialog id="wallet-change-dlg" class="wide">
  <form method="dialog" class="dlg" id="wallet-change-form" autocomplete="off">
    <h3 data-title>Change wallet</h3>
    <div data-step="choose">
      <p class="dim small">The wallet that receives this project's payments. Only admins can change it.</p>
      <label class="radio"><input type="radio" name="wallet_mode" value="generate" checked> <span><b>Generate a new wallet</b><br><span class="dim small">Created in this browser. You'll write down a 12-word recovery phrase.</span></span></label>
      <label class="radio"><input type="radio" name="wallet_mode" value="existing"> <span><b>Use an existing address</b><br><span class="dim small">From TronLink, a hardware wallet or another TRON wallet you control. Not an exchange deposit address.</span></span></label>
      <label data-existing hidden>TRON address<input name="address" spellcheck="false" autocomplete="off" placeholder="T…" maxlength="34"></label>
      <p class="small" data-addr-state></p>
    </div>
    <div data-step="review" hidden>
      <div class="swap">
        <div><span>Current wallet</span><code data-old></code></div>
        <div class="swap-arrow" aria-hidden="true">→</div>
        <div><span>New wallet</span><code data-new></code></div>
      </div>
      <p class="callout" data-mode-note></p>
      <label><span>Type the last 4 characters of the <b>new</b> address to confirm</span><input name="suffix" maxlength="4" spellcheck="false" autocomplete="off" placeholder="····"></label>
    </div>
    <p class="err" hidden></p>
    <div class="dlg-actions">
      <button class="btn btn-ghost" value="cancel" formnovalidate>Cancel</button>
      <button type="button" class="btn btn-ghost" data-wc="back" hidden>Back</button>
      <button class="btn btn-primary" value="next" data-next>Continue</button>
    </div>
  </form>
</dialog>`;
}
