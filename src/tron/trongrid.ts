/**
 * Minimal TronGrid client for reading incoming TRC-20 transfers.
 * Docs: https://developers.tron.network/reference/get-trc20-transaction-info-by-account-address
 */

export interface Trc20Transfer {
  /** Stable id: "<txId>:<to>:<value>", suffixed ":<n>" for the n-th identical event in one transaction. */
  id: string;
  txId: string;
  from: string;
  to: string;
  tokenContract: string;
  value: string; // integer string in token base units
  blockTimestamp: number;
  type: string;
}

export interface TransferQuery {
  address: string;
  tokenContract: string;
  minTimestamp: number;
  confirmed: boolean;
}

export interface TransferPage {
  /** Oldest first. */
  transfers: Trc20Transfer[];
  /** False when the page cap was hit and newer transfers remain; the caller resumes from the last one. */
  complete: boolean;
}

/** Anything that can list incoming transfers. Swap it for a fake in tests or for another provider. */
export interface TransferSource {
  incomingTransfers(query: TransferQuery): Promise<TransferPage>;
}

/** Assigns stable ids, distinguishing identical transfer events inside one transaction (batch payouts). */
export function withIds(transfers: Omit<Trc20Transfer, "id">[]): Trc20Transfer[] {
  const seen = new Map<string, number>();
  return transfers.map((t) => {
    const base = `${t.txId}:${t.to}:${t.value}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { ...t, id: n === 0 ? base : `${base}:${n}` };
  });
}

interface TronGridResponse {
  success?: boolean;
  error?: string;
  data?: Array<{
    transaction_id: string;
    from: string;
    to: string;
    value: string;
    type: string;
    block_timestamp: number;
    token_info?: { address?: string };
  }>;
  meta?: { fingerprint?: string };
}

export class TronGridClient implements TransferSource {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxPages = 10,
  ) {}

  async incomingTransfers(q: TransferQuery): Promise<TransferPage> {
    const out: Omit<Trc20Transfer, "id">[] = [];
    let fingerprint: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const url = new URL(`/v1/accounts/${encodeURIComponent(q.address)}/transactions/trc20`, this.baseUrl);
      url.searchParams.set("only_to", "true");
      url.searchParams.set("contract_address", q.tokenContract);
      url.searchParams.set("min_timestamp", String(Math.max(0, Math.floor(q.minTimestamp))));
      url.searchParams.set("order_by", "block_timestamp,asc");
      url.searchParams.set("limit", "200");
      url.searchParams.set(q.confirmed ? "only_confirmed" : "only_unconfirmed", "true");
      if (fingerprint) url.searchParams.set("fingerprint", fingerprint);

      const res = await this.fetchImpl(url, {
        headers: { accept: "application/json", ...(this.apiKey ? { "TRON-PRO-API-KEY": this.apiKey } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`TronGrid HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as TronGridResponse;
      if (body.success === false) throw new Error(`TronGrid error: ${body.error ?? "unknown"}`);

      for (const t of body.data ?? []) {
        // Defence in depth: never trust a transfer for another token or recipient.
        if (t.type !== "Transfer" || t.to !== q.address) continue;
        if (t.token_info?.address && t.token_info.address !== q.tokenContract) continue;
        out.push({
          txId: t.transaction_id,
          from: t.from,
          to: t.to,
          tokenContract: q.tokenContract,
          value: t.value,
          blockTimestamp: t.block_timestamp,
          type: t.type,
        });
      }
      fingerprint = body.meta?.fingerprint;
      if (!fingerprint) return { transfers: withIds(out), complete: true };
    }
    return { transfers: withIds(out), complete: false };
  }
}
