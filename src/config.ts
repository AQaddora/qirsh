import { z } from "zod";
import { isValidTronAddress } from "./tron/address.js";

export const NETWORKS = {
  mainnet: {
    apiUrl: "https://api.trongrid.io",
    explorerTx: "https://tronscan.org/#/transaction/",
    usdtContract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  },
  nile: {
    apiUrl: "https://nile.trongrid.io",
    explorerTx: "https://nile.tronscan.org/#/transaction/",
    usdtContract: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
  },
  shasta: {
    apiUrl: "https://api.shasta.trongrid.io",
    explorerTx: "https://shasta.tronscan.org/#/transaction/",
    usdtContract: "TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs",
  },
} as const;

export type Network = keyof typeof NETWORKS;

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const bool = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

const optionalUrl = z.url().optional().or(z.literal("").transform(() => undefined));
const optionalStr = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const EnvSchema = z
  .object({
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
    DATABASE_PATH: z.string().default("./data/trongate.db"),
    BRAND_NAME: z.string().default("TronGate"),
    BRAND_COLOR: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default("#26a17b"),
    TRUST_PROXY: bool,
    /** Allow webhook URLs on localhost/private networks (local development only). */
    ALLOW_PRIVATE_WEBHOOKS: bool,
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  })
  .superRefine((env, ctx) => {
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
  });

export interface NetworkInfo {
  name: Network;
  apiUrl: string;
  explorerTxUrl: string;
  token: { contract: string; symbol: string; decimals: number };
}

/** The env-configured single project, kept for backwards compatibility and one-store setups. */
export interface LegacyProjectConfig {
  network: Network;
  merchantAddress: string;
  apiSecretKey?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  allowSimulation: boolean;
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
}

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const env = parsed.data;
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
        } satisfies NetworkInfo,
      ];
    }),
  ) as Record<Network, NetworkInfo>;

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
  };
}
