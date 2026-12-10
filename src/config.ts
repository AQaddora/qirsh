import { z } from "zod";
import { parseAmount, parseRate } from "./money.js";
import { addressFromPrivateKey, isValidTronAddress } from "./tron/address.js";
import { loadPrivateKey } from "./tron/signer.js";

export const NETWORKS = {
  mainnet: {
    apiUrl: "https://api.trongrid.io",
    explorerTx: "https://tronscan.org/#/transaction/",
    usdtContract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    /** Canonical forwarder factory, once one is published (after the contract review). */
    forwarderFactory: undefined as string | undefined,
  },
  nile: {
    apiUrl: "https://nile.trongrid.io",
    explorerTx: "https://nile.tronscan.org/#/transaction/",
    usdtContract: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
    forwarderFactory: undefined as string | undefined,
  },
  shasta: {
    apiUrl: "https://api.shasta.trongrid.io",
    explorerTx: "https://shasta.tronscan.org/#/transaction/",
    usdtContract: "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs",
    forwarderFactory: undefined as string | undefined,
  },
} as const;

export type Network = keyof typeof NETWORKS;

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

/** Like `bool`, but on unless set to "false" or "0". */
const boolOn = z
  .enum(["true", "false", "1", "0", ""])
  .default("true")
  .transform((v) => v !== "false" && v !== "0");
const shortText = z
  .string()
  .trim()
  .max(200, "must be 200 characters or fewer")
  .optional()
  .transform((v) => (v ? v : undefined));

const optionalUrl = z.url().optional().or(z.literal("").transform(() => undefined));
const optionalStr = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));
const optionalAddress = tronAddress.optional().or(z.literal("").transform(() => undefined));
const decimal = (name: string) => z.string().trim().regex(/^(0|[1-9]\d*)(\.\d+)?$/, `${name} must be a decimal like "10" or "0.5"`);

const EnvShape = z.object({
    /** Default network for new projects (and for the env-configured legacy project). */
    NETWORK: z.enum(["mainnet", "nile", "shasta"]).default("nile"),
    // --- Single-project mode (optional). When set, a "Default" project is created/kept in sync from these.
    MERCHANT_ADDRESS: tronAddress.optional().or(z.literal("").transform(() => undefined)),
    API_SECRET_KEY: z
      .string()
      .min(24, "must be at least 24 characters (use `openssl rand -hex 32`)")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    WEBHOOK_URL: optionalUrl,
    WEBHOOK_SECRET: optionalStr,
    ALLOW_SIMULATION: bool,
    // --- Dashboard bootstrap: creates this admin on first start if no admin exists yet.
    ADMIN_EMAIL: z.email().optional().or(z.literal("").transform(() => undefined)),
    ADMIN_PASSWORD: z.string().min(12, "must be at least 12 characters").optional().or(z.literal("").transform(() => undefined)),
    // --- Chain access
    TRONGRID_API_KEY: optionalStr,
    TRONGRID_API_URL: optionalUrl,
    TOKEN_CONTRACT: tronAddress.optional().or(z.literal("").transform(() => undefined)),
    TOKEN_SYMBOL: z.string().default("USDT"),
    TOKEN_DECIMALS: z.coerce.number().int().min(0).max(18).default(6),
    // --- Behaviour
    INVOICE_TTL_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(30),
    UNIQUE_AMOUNT_SLOTS: z.coerce.number().int().min(10).max(999_999).default(9_999),
    POLL_INTERVAL_SECONDS: z.coerce.number().min(3).max(300).default(10),
    SESSION_TTL_HOURS: z.coerce.number().min(1).max(24 * 30).default(12),
    // --- Server
    PORT: z.coerce.number().int().default(8080),
    HOST: z.string().default("0.0.0.0"),
    PUBLIC_URL: z.url().default("http://localhost:8080"),
    DATABASE_PATH: z.string().default("./data/qirsh.db"),
    BRAND_NAME: z.string().default("Qirsh"),
    BRAND_COLOR: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default("#007a3d"),
    TRUST_PROXY: bool,
    /** Allow webhook URLs on localhost/private networks (local development only). */
    ALLOW_PRIVATE_WEBHOOKS: bool,
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    // --- Forwarder mode (optional): a deposit address per invoice, swept to the project wallet by a fee payer.
    FEE_PAYER_PRIVATE_KEY: optionalStr,
    FEE_PAYER_PRIVATE_KEY_FILE: optionalStr,
    /** Per-network key files. They override FEE_PAYER_PRIVATE_KEY[_FILE] for that network, so testnets never share the mainnet key. */
    FEE_PAYER_PRIVATE_KEY_FILE_MAINNET: optionalStr,
    FEE_PAYER_PRIVATE_KEY_FILE_NILE: optionalStr,
    FEE_PAYER_PRIVATE_KEY_FILE_SHASTA: optionalStr,
    /** The operator's wallet that receives sweep fees (USDT). Unset = no fees. Per-network values override the general one. */
    FEE_COLLECTOR_ADDRESS: optionalAddress,
    FEE_COLLECTOR_ADDRESS_MAINNET: optionalAddress,
    FEE_COLLECTOR_ADDRESS_NILE: optionalAddress,
    FEE_COLLECTOR_ADDRESS_SHASTA: optionalAddress,
    /** Sweep fee per forwarder invoice for projects that have not set their own, in token units. 0 = no fee. */
    SWEEP_FEE_DEFAULT: decimal("SWEEP_FEE_DEFAULT").default("0"),
    /** Token units (USDT) per 1 TRX, entered by the operator. Only used to recommend a sweep fee in the dashboard. */
    TRX_USDT_RATE: decimal("TRX_USDT_RATE").optional().or(z.literal("").transform(() => undefined)),
    FORWARDER_FACTORY_MAINNET: optionalAddress,
    FORWARDER_FACTORY_NILE: optionalAddress,
    FORWARDER_FACTORY_SHASTA: optionalAddress,
    SWEEP_FEE_LIMIT_TRX: decimal("SWEEP_FEE_LIMIT_TRX").default("50"),
    SWEEP_MIN_AMOUNT: decimal("SWEEP_MIN_AMOUNT").default("1"),
    SWEEP_STRAY_MIN_AMOUNT: decimal("SWEEP_STRAY_MIN_AMOUNT").default("10"),
    SWEEP_PROJECT_DAILY_BUDGET_TRX: decimal("SWEEP_PROJECT_DAILY_BUDGET_TRX").default("1000"),
    FORWARDER_MAX_OPEN_INVOICES: z.coerce.number().int().min(1).max(1_000_000).default(2000),
    FEE_WALLET_MIN_TRX: decimal("FEE_WALLET_MIN_TRX").default("100"),
    DEPOSIT_MODE: z.enum(["amount", "forwarder"]).default("amount"),
    // --- Payer wallet: overpayments become a balance the customer can spend at the next checkout or withdraw.
    PAYER_WALLET: boolOn,
    /** Network fee taken from the payer's balance for a withdrawal, in token units. The store keeps it for the TRX it burns. */
    WALLET_WITHDRAW_FEE: decimal("WALLET_WITHDRAW_FEE").default("3"),
    // --- Public site: landing page, docs and legal pages.
    LANDING_PAGE: boolOn,
    LEGAL_PAGES: boolOn,
    /** Who runs this instance, as named in the legal pages. Defaults to BRAND_NAME. */
    OPERATOR_NAME: shortText,
    OPERATOR_CONTACT: shortText,
    OPERATOR_JURISDICTION: shortText,
    LEGAL_EFFECTIVE_DATE: shortText,
    // --- Qirsh iOS apps: universal links and push (all optional).
    /** Comma-separated "TEAMID.bundle.id" values for /.well-known/apple-app-site-association. Empty answers 404. */
    APPLE_APP_IDS: z
      .string()
      .optional()
      .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean))
      .refine((ids) => ids.every((id) => /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/.test(id)), 'each value must look like "ABCDE12345.online.qirsh.wallet"'),
    /** APNs token auth. Push is on only when all three are set; otherwise it is a quiet no-op. */
    APNS_KEY_ID: optionalStr,
    APNS_TEAM_ID: optionalStr,
    APNS_KEY_PATH: optionalStr,
    /** The apns-topic (bundle id) per app. */
    APNS_TOPIC_BUSINESS: z.string().trim().min(1).default("online.qirsh.business"),
    APNS_TOPIC_WALLET: z.string().trim().min(1).default("online.qirsh.wallet"),
  });

/** Every environment variable the server reads (docs/configuration.md must document each one). */
export const ENV_VARIABLES = Object.keys(EnvShape.shape);

const EnvSchema = EnvShape.superRefine((env, ctx) => {
  if (env.WEBHOOK_URL && (!env.WEBHOOK_SECRET || env.WEBHOOK_SECRET.length < 24)) {
    ctx.addIssue({ code: "custom", path: ["WEBHOOK_SECRET"], message: "required (24+ chars) when WEBHOOK_URL is set" });
  }
  if (env.ALLOW_SIMULATION && env.NETWORK === "mainnet") {
    ctx.addIssue({ code: "custom", path: ["ALLOW_SIMULATION"], message: "cannot be enabled on mainnet" });
  }
  if (env.API_SECRET_KEY && !env.MERCHANT_ADDRESS) {
    ctx.addIssue({ code: "custom", path: ["MERCHANT_ADDRESS"], message: "required when API_SECRET_KEY is set" });
  }
  if (Boolean(env.ADMIN_EMAIL) !== Boolean(env.ADMIN_PASSWORD)) {
    ctx.addIssue({ code: "custom", path: ["ADMIN_PASSWORD"], message: "set ADMIN_EMAIL and ADMIN_PASSWORD together" });
  }
  if (env.FEE_PAYER_PRIVATE_KEY && env.FEE_PAYER_PRIVATE_KEY_FILE) {
    ctx.addIssue({ code: "custom", path: ["FEE_PAYER_PRIVATE_KEY_FILE"], message: "set FEE_PAYER_PRIVATE_KEY or FEE_PAYER_PRIVATE_KEY_FILE, not both" });
  }
  const feeLimit = safeParse(env.SWEEP_FEE_LIMIT_TRX, 6);
  if (feeLimit === undefined || feeLimit < 1_000_000 || feeLimit > 1_000_000_000) {
    ctx.addIssue({ code: "custom", path: ["SWEEP_FEE_LIMIT_TRX"], message: "must be between 1 and 1000 TRX" });
  }
  for (const key of ["SWEEP_PROJECT_DAILY_BUDGET_TRX", "FEE_WALLET_MIN_TRX"] as const) {
    if (safeParse(env[key], 6) === undefined) ctx.addIssue({ code: "custom", path: [key], message: "must be a TRX amount with at most 6 decimals" });
  }
  if (compareDecimals(env.SWEEP_STRAY_MIN_AMOUNT, env.SWEEP_MIN_AMOUNT) < 0) {
    ctx.addIssue({ code: "custom", path: ["SWEEP_STRAY_MIN_AMOUNT"], message: "must be at least SWEEP_MIN_AMOUNT" });
  }
  if (env.TRX_USDT_RATE !== undefined) {
    try {
      parseRate(env.TRX_USDT_RATE);
    } catch (err) {
      ctx.addIssue({ code: "custom", path: ["TRX_USDT_RATE"], message: (err as Error).message });
    }
  }
  if (env.DEPOSIT_MODE === "forwarder") {
    const networkKeyFile = env[`FEE_PAYER_PRIVATE_KEY_FILE_${env.NETWORK.toUpperCase()}` as "FEE_PAYER_PRIVATE_KEY_FILE_NILE"];
    if (!env.FEE_PAYER_PRIVATE_KEY && !env.FEE_PAYER_PRIVATE_KEY_FILE && !networkKeyFile) {
      ctx.addIssue({ code: "custom", path: ["DEPOSIT_MODE"], message: "forwarder mode needs FEE_PAYER_PRIVATE_KEY (or _FILE)" });
    }
    const factoryKey = `FORWARDER_FACTORY_${env.NETWORK.toUpperCase()}` as "FORWARDER_FACTORY_NILE";
    if (!env[factoryKey] && !NETWORKS[env.NETWORK].forwarderFactory) {
      ctx.addIssue({ code: "custom", path: ["DEPOSIT_MODE"], message: `forwarder mode needs ${factoryKey}` });
    }
  }
});

function safeParse(value: string, decimals: number): number | undefined {
  try {
    return parseAmount(value, decimals);
  } catch {
    return undefined;
  }
}

/** Compares two non-negative decimal strings exactly (no floats). */
function compareDecimals(a: string, b: string): number {
  const [aw = "0", af = ""] = a.split(".");
  const [bw = "0", bf = ""] = b.split(".");
  const len = Math.max(af.length, bf.length);
  const x = BigInt(aw + af.padEnd(len, "0"));
  const y = BigInt(bw + bf.padEnd(len, "0"));
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface NetworkInfo {
  name: Network;
  apiUrl: string;
  explorerTxUrl: string;
  token: { contract: string; symbol: string; decimals: number };
  /** Forwarder factory for new forwarder-mode invoices on this network (env overrides the built-in one). */
  forwarderFactory?: string;
  /** The operator's wallet that receives sweep fees on this network. Undefined = fees are off (0). */
  feeCollector?: string;
}

/** A fee payer key. The key is behind a function so JSON.stringify(config) cannot leak it. */
export interface FeePayerConfig {
  address: string;
  privateKey(): Uint8Array;
}

export interface ForwarderConfig {
  /** The general key (FEE_PAYER_PRIVATE_KEY or _FILE), when one is configured. Prefer feePayerFor(). */
  feePayer?: FeePayerConfig;
  /** The key that signs for each network: FEE_PAYER_PRIVATE_KEY_FILE_<NETWORK> if set, else the general key. */
  feePayers: Partial<Record<Network, FeePayerConfig>>;
  /** SWEEP_FEE_DEFAULT: sweep fee (token units, decimal string) of projects without their own setting. */
  sweepFeeDefault: string;
  /** TRX_USDT_RATE: token units per 1 TRX (decimal string). Only for the dashboard's fee recommendation. */
  trxUsdtRate?: string;
  /** Hard cap per sweep transaction, sun. */
  sweepFeeLimitSun: number;
  /** Token units (decimal string): smallest balance swept without an admin's force; also the minimum invoice. */
  sweepMinAmount: string;
  /** Token units: balances that did not pay an invoice are swept automatically only from this amount. */
  sweepStrayMinAmount: string;
  /** Rolling 24 h fee cap per project, sun. 0 = no cap. */
  projectDailyBudgetSun: number;
  maxOpenInvoices: number;
  feeWalletMinSun: number;
}

/** The env-configured single project, kept for backwards compatibility and one-store setups. */
export interface LegacyProjectConfig {
  network: Network;
  merchantAddress: string;
  apiSecretKey?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  allowSimulation: boolean;
  depositMode: "amount" | "forwarder";
}

export interface Config {
  /** Default network for new projects. */
  network: Network;
  networks: Record<Network, NetworkInfo>;
  tronGridApiKey?: string;
  legacy?: LegacyProjectConfig;
  admin?: { email: string; password: string };
  invoiceTtlMs: number;
  uniqueAmountSlots: number;
  pollIntervalMs: number;
  sessionTtlMs: number;
  port: number;
  host: string;
  publicUrl: string;
  databasePath: string;
  brand: { name: string; color: string };
  trustProxy: boolean;
  allowPrivateWebhooks: boolean;
  logLevel: string;
  forwarder: ForwarderConfig;
  wallet: WalletConfig;
  site: SiteConfig;
  apps: AppsConfig;
}

/** The Qirsh iOS apps: universal links and push. */
export interface AppsConfig {
  /** "TEAMID.bundle.id" values served in the apple-app-site-association file. Empty: the file answers 404. */
  appleAppIds: string[];
  /** Present only when APNS_KEY_ID, APNS_TEAM_ID and APNS_KEY_PATH are all set. The key is read from disk at start. */
  apns?: { keyId: string; teamId: string; keyPath: string };
  apnsTopics: { business: string; wallet: string };
}

/** The payer wallet (PAYER_WALLET): store credit from overpayments. */
export interface WalletConfig {
  enabled: boolean;
  /** WALLET_WITHDRAW_FEE: token units (decimal string) a withdrawal costs the payer. */
  withdrawFee: string;
}

/** The public pages around the gateway: landing page and legal pages. */
export interface SiteConfig {
  landingPage: boolean;
  legalPages: boolean;
  /** Filled into the legal templates. Missing values show a "not completed" note on those pages. */
  operator: { name: string; contact?: string; jurisdiction?: string; effectiveDate?: string };
}

export function loadConfig(
  source: Record<string, string | undefined> = process.env,
  opts: { readFile?: (path: string) => string } = {},
): Config {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const env = parsed.data;
  let feeKey: Uint8Array | undefined;
  try {
    feeKey = loadPrivateKey({ key: env.FEE_PAYER_PRIVATE_KEY, file: env.FEE_PAYER_PRIVATE_KEY_FILE }, opts.readFile);
  } catch (err) {
    // loadPrivateKey never puts the key into its messages.
    throw new Error(`Invalid configuration:\n  - FEE_PAYER_PRIVATE_KEY: ${(err as Error).message}`);
  }
  const feePayers: Partial<Record<Network, FeePayerConfig>> = {};
  const general = feeKey ? feePayerOf(feeKey) : undefined;
  for (const name of Object.keys(NETWORKS) as Network[]) {
    const variable = `FEE_PAYER_PRIVATE_KEY_FILE_${name.toUpperCase()}` as "FEE_PAYER_PRIVATE_KEY_FILE_NILE";
    let own: Uint8Array | undefined;
    try {
      own = loadPrivateKey({ file: env[variable] }, opts.readFile);
    } catch (err) {
      throw new Error(`Invalid configuration:\n  - ${variable}: ${(err as Error).message.replace("FEE_PAYER_PRIVATE_KEY_FILE", variable)}`);
    }
    const payer = own ? feePayerOf(own) : general;
    if (payer) feePayers[name] = payer;
  }
  const collectorEnv: Record<Network, string | undefined> = {
    mainnet: env.FEE_COLLECTOR_ADDRESS_MAINNET ?? env.FEE_COLLECTOR_ADDRESS,
    nile: env.FEE_COLLECTOR_ADDRESS_NILE ?? env.FEE_COLLECTOR_ADDRESS,
    shasta: env.FEE_COLLECTOR_ADDRESS_SHASTA ?? env.FEE_COLLECTOR_ADDRESS,
  };
  const factoryEnv: Record<Network, string | undefined> = {
    mainnet: env.FORWARDER_FACTORY_MAINNET,
    nile: env.FORWARDER_FACTORY_NILE,
    shasta: env.FORWARDER_FACTORY_SHASTA,
  };
  const networks = Object.fromEntries(
    (Object.keys(NETWORKS) as Network[]).map((name) => {
      const net = NETWORKS[name];
      const isDefault = name === env.NETWORK;
      return [
        name,
        {
          name,
          apiUrl: (isDefault && env.TRONGRID_API_URL) || net.apiUrl,
          explorerTxUrl: net.explorerTx,
          token: {
            contract: (isDefault && env.TOKEN_CONTRACT) || net.usdtContract,
            symbol: isDefault ? env.TOKEN_SYMBOL : "USDT",
            decimals: isDefault ? env.TOKEN_DECIMALS : 6,
          },
          forwarderFactory: factoryEnv[name] ?? net.forwarderFactory,
          feeCollector: collectorEnv[name],
        } satisfies NetworkInfo,
      ];
    }),
  ) as Record<Network, NetworkInfo>;
  for (const key of ["SWEEP_MIN_AMOUNT", "SWEEP_STRAY_MIN_AMOUNT", "SWEEP_FEE_DEFAULT", "WALLET_WITHDRAW_FEE"] as const) {
    if (safeParse(env[key], networks[env.NETWORK].token.decimals) === undefined) {
      throw new Error(`Invalid configuration:\n  - ${key}: has more decimals than the token`);
    }
  }
  // The collector receives fees and nothing else: it must not be an address that plays another role.
  for (const name of Object.keys(networks) as Network[]) {
    const collector = networks[name].feeCollector;
    if (!collector) continue;
    const variable = env[`FEE_COLLECTOR_ADDRESS_${name.toUpperCase()}` as "FEE_COLLECTOR_ADDRESS_NILE"] ? `FEE_COLLECTOR_ADDRESS_${name.toUpperCase()}` : "FEE_COLLECTOR_ADDRESS";
    const clash =
      Object.values(feePayers).some((p) => p.address === collector) || general?.address === collector
        ? "the fee payer wallet (its key is on the server; fees must go to a wallet whose key is not)"
        : collector === networks[name].token.contract
          ? "the token contract"
          : collector === networks[name].forwarderFactory
            ? "the forwarder factory"
            : env.MERCHANT_ADDRESS === collector && name === env.NETWORK
              ? "MERCHANT_ADDRESS (the fee collector must not be a project wallet)"
              : undefined;
    if (clash) throw new Error(`Invalid configuration:\n  - ${variable}: must not be ${clash}`);
  }

  return {
    network: env.NETWORK,
    networks,
    tronGridApiKey: env.TRONGRID_API_KEY,
    legacy: env.MERCHANT_ADDRESS
      ? {
          network: env.NETWORK,
          merchantAddress: env.MERCHANT_ADDRESS,
          apiSecretKey: env.API_SECRET_KEY,
          webhookUrl: env.WEBHOOK_URL,
          webhookSecret: env.WEBHOOK_SECRET,
          allowSimulation: env.ALLOW_SIMULATION,
          depositMode: env.DEPOSIT_MODE,
        }
      : undefined,
    admin: env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : undefined,
    invoiceTtlMs: env.INVOICE_TTL_MINUTES * 60_000,
    uniqueAmountSlots: env.UNIQUE_AMOUNT_SLOTS,
    pollIntervalMs: env.POLL_INTERVAL_SECONDS * 1000,
    sessionTtlMs: env.SESSION_TTL_HOURS * 3_600_000,
    port: env.PORT,
    host: env.HOST,
    publicUrl: env.PUBLIC_URL.replace(/\/+$/, ""),
    databasePath: env.DATABASE_PATH,
    brand: { name: env.BRAND_NAME, color: env.BRAND_COLOR },
    trustProxy: env.TRUST_PROXY,
    allowPrivateWebhooks: env.ALLOW_PRIVATE_WEBHOOKS,
    logLevel: env.LOG_LEVEL,
    forwarder: {
      feePayer: general,
      feePayers,
      sweepFeeDefault: env.SWEEP_FEE_DEFAULT,
      trxUsdtRate: env.TRX_USDT_RATE,
      sweepFeeLimitSun: parseAmount(env.SWEEP_FEE_LIMIT_TRX, 6),
      sweepMinAmount: env.SWEEP_MIN_AMOUNT,
      sweepStrayMinAmount: env.SWEEP_STRAY_MIN_AMOUNT,
      projectDailyBudgetSun: parseAmount(env.SWEEP_PROJECT_DAILY_BUDGET_TRX, 6),
      maxOpenInvoices: env.FORWARDER_MAX_OPEN_INVOICES,
      feeWalletMinSun: parseAmount(env.FEE_WALLET_MIN_TRX, 6),
    },
    wallet: { enabled: env.PAYER_WALLET, withdrawFee: env.WALLET_WITHDRAW_FEE },
    apps: {
      appleAppIds: env.APPLE_APP_IDS,
      apns:
        env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_KEY_PATH
          ? { keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID, keyPath: env.APNS_KEY_PATH }
          : undefined,
      apnsTopics: { business: env.APNS_TOPIC_BUSINESS, wallet: env.APNS_TOPIC_WALLET },
    },
    site: {
      landingPage: env.LANDING_PAGE,
      legalPages: env.LEGAL_PAGES,
      operator: {
        name: env.OPERATOR_NAME ?? env.BRAND_NAME,
        contact: env.OPERATOR_CONTACT,
        jurisdiction: env.OPERATOR_JURISDICTION,
        effectiveDate: env.LEGAL_EFFECTIVE_DATE,
      },
    },
  };
}

function feePayerOf(key: Uint8Array): FeePayerConfig {
  const copy = Uint8Array.from(key);
  const address = addressFromPrivateKey(copy);
  const holder = { address, privateKey: () => Uint8Array.from(copy) };
  // Belt and braces: nothing that serializes the config can reach the key.
  Object.defineProperty(holder, "privateKey", { enumerable: false });
  Object.defineProperty(holder, "toJSON", { enumerable: false, value: () => ({ address }) });
  return holder;
}

/** Minimum sweep / stray amounts in token base units for a network. */
export function sweepMinimums(config: Config, network: Network): { min: number; stray: number } {
  const d = config.networks[network].token.decimals;
  return { min: parseAmount(config.forwarder.sweepMinAmount, d), stray: parseAmount(config.forwarder.sweepStrayMinAmount, d) };
}

/**
 * TRON transactions carry no chain id: only the reference block ties one to a network. A testnet node that answers
 * a build request with a mainnet reference block gets a signature that is valid on mainnet. So one fee payer key
 * must not sign for mainnet and a testnet. Returns a warning when this server is set up to do that.
 */
export function sharedFeeKeyWarning(config: Config): string | undefined {
  const mainnet = feePayerFor(config, "mainnet");
  if (!mainnet || !config.networks.mainnet.forwarderFactory) return undefined;
  const testnets = (Object.keys(config.networks) as Network[]).filter(
    (n) => n !== "mainnet" && config.networks[n].forwarderFactory && feePayerFor(config, n)?.address === mainnet.address,
  );
  if (!testnets.length) return undefined;
  return (
    `The fee payer key signs for mainnet and ${testnets.join(", ")}. A malicious testnet node could get it to sign ` +
    `transactions that are valid on mainnet and burn the fee wallet's mainnet TRX. Give each testnet its own key ` +
    `(${testnets.map((n) => `FEE_PAYER_PRIVATE_KEY_FILE_${n.toUpperCase()}`).join(", ")}), run testnets on a separate ` +
    `instance, or remove ${testnets.map((n) => `FORWARDER_FACTORY_${n.toUpperCase()}`).join(" and ")}.`
  );
}

/** The fee payer that signs for `network`, if a key is configured for it. */
export function feePayerFor(config: Config, network: Network): FeePayerConfig | undefined {
  return config.forwarder.feePayers[network];
}

/** True when at least one network has a fee payer key. */
export function hasFeePayer(config: Config): boolean {
  return Object.keys(config.forwarder.feePayers).length > 0;
}

/** WALLET_WITHDRAW_FEE in base units of a network's token. */
export function walletWithdrawFee(config: Config, network: Network): number {
  return parseAmount(config.wallet.withdrawFee, config.networks[network].token.decimals);
}

/** SWEEP_FEE_DEFAULT in base units of a network's token. */
export function sweepFeeDefault(config: Config, network: Network): number {
  return parseAmount(config.forwarder.sweepFeeDefault, config.networks[network].token.decimals);
}
