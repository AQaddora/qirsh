// Entry for public/vendor/wallet-kit.js. Exposes the kit as window.QirshWalletKit (no import maps under the CSP).
import * as kit from "./wallet-kit.js";

(globalThis as unknown as { QirshWalletKit: typeof kit }).QirshWalletKit = Object.freeze({ ...kit });
