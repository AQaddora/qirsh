// Entry for public/vendor/wallet-kit.js. Exposes the kit as window.TronGateWalletKit (no import maps under the CSP).
import * as kit from "./wallet-kit.js";

(globalThis as unknown as { TronGateWalletKit: typeof kit }).TronGateWalletKit = Object.freeze({ ...kit });
