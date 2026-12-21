import { createHmac, timingSafeEqual } from "node:crypto";

export type InvoiceStatus = "pending" | "confirming" | "paid" | "expired";
export type Locale = "en" | "ar";

export interface Invoice {
  id: string;
  object: "invoice";
  /** The project (store) this invoice belongs to. */
  project_id: string;
  status: InvoiceStatus;
  order_id: string | null;
  /** The price you asked for, e.g. "25". */
  amount: string;
  /**
   * The exact amount the customer must send. Unique-amount mode: price + tiny unique offset, e.g. "25.004213".
   * Forwarder mode: the round price, plus the network fee when the customer pays it.
   */
  amount_due: string;
  /**
   * Forwarder mode with sweep fees: the fee bound into this invoice's deposit address, who bears it and the
   * operator wallet that receives it. `payer: "customer"` means it is included in amount_due; `payer: "merchant"`
   * means it comes out of what your wallet receives. null in unique-amount mode and when fees are off.
   */
  network_fee: { amount: string; payer: "merchant" | "customer"; collector: string } | null;
  /** What your wallet receives for this invoice: amount_paid (amount_due until it is paid) minus the network fee. */
  amount_net: string;
  currency: string;
  network: string;
  chain?: string;
  token_contract: string;
  pay_address: string;
  checkout_url: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  success_url: string | null;
  cancel_url: string | null;
  tx_id: string | null;
  tx_url: string | null;
  from_address: string | null;
  /** Amount actually received on-chain once paid (may differ from amount_due if settled manually). */
  amount_paid: string | null;
  /** True when the merchant settled this invoice by assigning an unmatched transfer in the dashboard. */
  settled_manually: boolean;
  locale: Locale | null;
  created_at: string;
  expires_at: string;
  paid_at: string | null;
  /** "amount": matched by unique digits on the project wallet. "forwarder": a deposit address per invoice, round amount. */
  deposit_mode: "amount" | "forwarder";
  /** Confirmed total sent to pay_address. Can be below amount_due (partial) or above it (overpaid). */
  amount_received: string;
  /** Forwarder mode: moving the funds from the deposit address to the project wallet. Accounting only; fulfil on invoice.paid. */
  sweep: {
    status: "queued" | "broadcast" | "swept" | "failed" | "skipped";
    tx_id: string | null;
    tx_url: string | null;
    /** What reached your wallet. */
    amount_swept: string;
    /** What reached the operator's fee collector (at most network_fee.amount, once per invoice). */
    fee_paid: string;
    swept_at: string | null;
    attempts: number;
    error: string | null;
  } | null;
  /**
   * Forwarder mode: everything pay_address is derived from. With these, anyone can flush the address through the
   * factory by hand; the funds can only reach `destination`, and at most `fee_units` of `fee_token` the `collector`.
   */
  forwarder: {
    factory: string | null;
    destination: string | null;
    salt: string | null;
    /** Contract generation: 2 is current. 1 = an address from before sweep fees. */
    version: number;
    collector: string | null;
    fee_token: string | null;
    /** The bound fee in base units, as the factory takes it. "0" when there is no fee. */
    fee_units: string;
  } | null;
}

export interface CreateInvoiceParams {
  chain?: string;
  /** Decimal string is safest ("19.99"). */
  amount: string | number;
  /** Your order id. Makes creation idempotent: retries return the same open invoice. */
  order_id?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  success_url?: string;
  cancel_url?: string;
  ttl_minutes?: number;
  /** Checkout language; "ar" renders right-to-left. Defaults to the shopper's browser language. */
  locale?: Locale;
}

export type WebhookEventType = "invoice.confirming" | "invoice.paid" | "invoice.expired" | "invoice.swept";

export interface WebhookEvent {
  chain?: string;
  id: string;
  type: WebhookEventType;
  created_at: string;
  data: { invoice: Invoice };
}

export class QirshError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "QirshError";
  }
}

export interface QirshOptions {
  /** Base URL of your gateway, e.g. "https://pay.example.com". */
  baseUrl: string;
  /** API_SECRET_KEY of the gateway. Server-side only — never ship it to a browser. */
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class Qirsh {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: QirshOptions) {
    if (!opts.baseUrl) throw new Error("Qirsh: baseUrl is required");
    if (!opts.apiKey) throw new Error("Qirsh: apiKey is required");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
  }

  createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    return this.request("POST", "/api/v1/invoices", params);
  }

  /** Accepts an invoice id or your order_id. */
  getInvoice(idOrOrderId: string): Promise<Invoice> {
    return this.request("GET", `/api/v1/invoices/${encodeURIComponent(idOrOrderId)}`);
  }

  listInvoices(params: { status?: InvoiceStatus; limit?: number } = {}): Promise<{ data: Invoice[] }> {
    const q = new URLSearchParams();
    if (params.status) q.set("status", params.status);
    if (params.limit) q.set("limit", String(params.limit));
    return this.request("GET", `/api/v1/invoices${q.size ? `?${q}` : ""}`);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    if (!res.ok) {
      throw new QirshError(data.error?.message ?? `HTTP ${res.status}`, res.status, data.error?.code ?? "http_error");
    }
    return data as T;
  }
}

export const SIGNATURE_HEADER = "qirsh-signature";

/**
 * True when the money received covers `orderTotal` (a decimal string like "49.90").
 * Uses `amount_paid` when present. Compares integer units, never floats.
 */
export function coversOrderTotal(invoice: Pick<Invoice, "amount" | "amount_paid">, orderTotal: string): boolean {
  return toUnits(invoice.amount_paid ?? invoice.amount) >= toUnits(orderTotal);
}

function toUnits(amount: string, decimals = 6): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new QirshError(`Invalid amount "${amount}"`, 400, "invalid_amount");
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0").slice(0, decimals) || "0");
}

/**
 * Verifies a webhook and returns the parsed event. Throws if the signature is
 * invalid or older than `toleranceSeconds`.
 *
 * IMPORTANT: pass the *raw* request body exactly as received, not re-serialized JSON.
 */
export function constructWebhookEvent(
  rawBody: string | Buffer,
  signatureHeader: string | string[] | undefined | null,
  secret: string,
  toleranceSeconds = 300,
): WebhookEvent {
  const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
  const header = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!verifyWebhookSignature(body, header, secret, toleranceSeconds)) {
    throw new QirshError("Invalid webhook signature", 400, "invalid_signature");
  }
  return JSON.parse(body) as WebhookEvent;
}

export function verifyWebhookSignature(
  rawBody: string,
  header: string | undefined | null,
  secret: string,
  toleranceSeconds = 300,
): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
