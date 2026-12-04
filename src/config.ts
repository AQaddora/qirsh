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

const EnvSchema = z
  .object({
    NETWORK: z.enum(["mainnet", "nile", "shasta"]).default("nile"),
    MERCHANT_ADDRESS: tronAddress,
    API_SECRET_KEY: z.string().min(24, "must be at least 24 characters (use `openssl rand -hex 32`)"),
    WEBHOOK_URL: z.url().optional().or(z.literal("").transform(() => undefined)),
    WEBHOOK_SECRET: z.string().optional(),
    TRONGRID_API_KEY: z.string().optional(),
    TRONGRID_API_URL: z.url().optional(),
    TOKEN_CONTRACT: tronAddress.optional().or(z.literal("").transform(() => undefined)),
    TOKEN_SYMBOL: z.string().default("USDT"),
    TOKEN_DECIMALS: z.coerce.number().int().min(0).max(18).default(6),
    INVOICE_TTL_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(30),
    UNIQUE_AMOUNT_SLOTS: z.coerce.number().int().min(10).max(999_999).default(9_999),
    POLL_INTERVAL_SECONDS: z.coerce.number().min(3).max(300).default(10),
    PORT: z.coerce.number().int().default(8080),
    HOST: z.string().default("0.0.0.0"),
    PUBLIC_URL: z.url().default("http://localhost:8080"),
    DATABASE_PATH: z.string().default("./data/trongate.db"),
    BRAND_NAME: z.string().default("TronGate"),
    BRAND_COLOR: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default("#26a17b"),
    ALLOW_SIMULATION: bool,
    TRUST_PROXY: bool,
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  })
  .superRefine((env, ctx) => {
    if (env.WEBHOOK_URL && (!env.WEBHOOK_SECRET || env.WEBHOOK_SECRET.length < 24)) {
      ctx.addIssue({ code: "custom", path: ["WEBHOOK_SECRET"], message: "required (24+ chars) when WEBHOOK_URL is set" });
    }
    if (env.ALLOW_SIMULATION && env.NETWORK === "mainnet") {
      ctx.addIssue({ code: "custom", path: ["ALLOW_SIMULATION"], message: "cannot be enabled on mainnet" });
    }
  });

export interface Config {
  network: Network;
  merchantAddress: string;
  apiSecretKey: string;
  webhookUrl?: string;
  webhookSecret?: string;
  tronGrid: { apiUrl: string; apiKey?: string };
  explorerTxUrl: string;
  token: { contract: string; symbol: string; decimals: number };
  invoiceTtlMs: number;
  uniqueAmountSlots: number;
  pollIntervalMs: number;
  port: number;
  host: string;
  publicUrl: string;
  databasePath: string;
  brand: { name: string; color: string };
  allowSimulation: boolean;
  trustProxy: boolean;
  logLevel: string;
}

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const env = parsed.data;
  const net = NETWORKS[env.NETWORK];
  return {
    network: env.NETWORK,
    merchantAddress: env.MERCHANT_ADDRESS,
    apiSecretKey: env.API_SECRET_KEY,
    webhookUrl: env.WEBHOOK_URL,
    webhookSecret: env.WEBHOOK_SECRET,
    tronGrid: { apiUrl: env.TRONGRID_API_URL ?? net.apiUrl, apiKey: env.TRONGRID_API_KEY || undefined },
    explorerTxUrl: net.explorerTx,
    token: { contract: env.TOKEN_CONTRACT ?? net.usdtContract, symbol: env.TOKEN_SYMBOL, decimals: env.TOKEN_DECIMALS },
    invoiceTtlMs: env.INVOICE_TTL_MINUTES * 60_000,
    uniqueAmountSlots: env.UNIQUE_AMOUNT_SLOTS,
    pollIntervalMs: env.POLL_INTERVAL_SECONDS * 1000,
    port: env.PORT,
    host: env.HOST,
    publicUrl: env.PUBLIC_URL.replace(/\/+$/, ""),
    databasePath: env.DATABASE_PATH,
    brand: { name: env.BRAND_NAME, color: env.BRAND_COLOR },
    allowSimulation: env.ALLOW_SIMULATION,
    trustProxy: env.TRUST_PROXY,
    logLevel: env.LOG_LEVEL,
  };
}
