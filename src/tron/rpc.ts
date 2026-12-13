/**
 * TronGrid full/solidity node HTTP API: constant calls, building and broadcasting transactions, transaction
 * receipts, account balances. Only the fee payer's sweeps and the factory deployment use the write half.
 *
 * Transactions returned by the build methods are UNTRUSTED. Run them through tx.ts (verifyTriggerTx /
 * verifyDeployTx) before signing; TronSigner refuses anything else.
 */
import { evmToTron } from "./address.js";
import { decodeRevertReason, fromHex } from "./abi.js";

export class TronRpcError extends Error {
  override name = "TronRpcError";
  constructor(
    message: string,
    readonly code: string,
    /** For broadcast: the fate of the transaction is unknown. For reads: worth trying again later. */
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface UnsignedTx {
  txID: string;
  raw_data_hex: string;
  raw_data: unknown;
  visible: true;
}
export interface SignedTx extends UnsignedTx {
  signature: string[];
}

export interface TxLog {
  /** Emitting contract, T... */
  address: string;
  /** 64 hex chars each, lowercase, no 0x. */
  topics: string[];
  data: string;
}

export interface TxInfo {
  blockNumber: number;
  blockTimestamp: number;
  /** Total TRX burnt, sun. */
  feeSun: number;
  energyUsed: number;
  /** receipt.result, e.g. SUCCESS, REVERT, OUT_OF_ENERGY. */
  result: "SUCCESS" | string;
  /** Decoded from contractResult[0] (Error(string)) or resMessage. */
  revertReason?: string;
  logs: TxLog[];
}

export interface TronRpcOptions {
  /** Sent as TRON-PRO-API-KEY only when set. */
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Pause between two requests of this instance. */
  minIntervalMs?: number;
  /** Delays before the retries of a read (default 500 ms, 1500 ms). */
  retryDelaysMs?: number[];
  /** Clock for the energy price cache (tests). */
  now?: () => number;
}

/** Broadcast codes after which the transaction can never land. Anything else unknown is treated as "fate unknown". */
const BROADCAST_REJECTED = new Set([
  "SIGERROR",
  "CONTRACT_VALIDATE_ERROR",
  "CONTRACT_EXE_ERROR",
  "BANDWITH_ERROR",
  "TAPOS_ERROR",
  "TOO_BIG_TRANSACTION_ERROR",
  "TRANSACTION_EXPIRATION_ERROR",
  "OTHER_ERROR",
]);

const ENERGY_PRICE_TTL_MS = 10 * 60_000;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Node messages are often hex-encoded UTF-8. Decode when it looks like that, else return as is. */
export function decodeNodeMessage(message: unknown): string | undefined {
  if (typeof message !== "string" || message === "") return undefined;
  if (/^(?:[0-9a-fA-F]{2})+$/.test(message)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(fromHex(message));
      if (/^[\x20-\x7e\t\r\n]*$/.test(text)) return text;
    } catch {
      /* not text */
    }
  }
  return message;
}

/** Sun amounts per resource. */
export interface ResourceSun {
  energySun: number;
  bandwidthSun: number;
}

export interface AccountInfo {
  exists: boolean;
  balanceSun: number;
  /** TRX this account staked for itself (frozenV2). */
  staked: ResourceSun;
  /** Staked TRX whose resources this account delegated to others. */
  delegatedOut: ResourceSun;
  /** Resources other accounts delegated to this one, as the TRX behind them. */
  delegatedIn: ResourceSun;
}

export interface AccountResources {
  energyAvailable: number;
  bandwidthAvailable: number;
  /** Energy from staking and delegations (per day, regenerating), and what is used of it now. */
  energyLimit: number;
  energyUsed: number;
  /** Staked bandwidth, and the daily free bandwidth every activated account gets. */
  netLimit: number;
  netUsed: number;
  freeNetLimit: number;
  freeNetUsed: number;
}

function num(v: unknown, what: string, fallback = 0): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new TronRpcError(`Unexpected ${what} from node`, "bad_response", true);
  return v;
}

/** Log and contract addresses come back as 20-byte hex, 41-prefixed hex or base58. */
function normalizeLogAddress(a: unknown): string {
  if (typeof a !== "string") throw new TronRpcError("Unexpected log address from node", "bad_response", true);
  if (/^[0-9a-fA-F]{40}$/.test(a)) return evmToTron(fromHex(a));
  if (/^41[0-9a-fA-F]{40}$/.test(a)) return evmToTron(fromHex(a.slice(2)));
  return a;
}

function checkUnsignedTx(v: unknown): UnsignedTx {
  if (
    !isObject(v) ||
    typeof v.txID !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(v.txID) ||
    typeof v.raw_data_hex !== "string" ||
    !/^(?:[0-9a-fA-F]{2})+$/.test(v.raw_data_hex)
  ) {
    throw new TronRpcError("Node returned no usable transaction", "bad_response", true);
  }
  return { txID: v.txID, raw_data_hex: v.raw_data_hex, raw_data: v.raw_data, visible: true };
}

export class TronRpc {
  private readonly fetchImpl: typeof fetch;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly retryDelaysMs: number[];
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private energyPrice?: { value: number; at: number };

  constructor(
    private readonly baseUrl: string,
    opts: TronRpcOptions = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.apiKey = opts.apiKey || undefined;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.minIntervalMs = opts.minIntervalMs ?? 80;
    this.retryDelaysMs = opts.retryDelaysMs ?? [500, 1500];
    this.now = opts.now ?? Date.now;
  }

  // ---------------------------------------------------------------- transport

  /** Serializes requests through one queue with minIntervalMs between them. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.lastRequestAt = Date.now();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** One HTTP round trip. Throws TronRpcError; `retryable` for 429/5xx, timeouts and network errors. */
  private async requestOnce(path: string, body?: Json): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body) headers["content-type"] = "application/json";
    if (this.apiKey) headers["TRON-PRO-API-KEY"] = this.apiKey;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: body ? "POST" : "GET",
        headers,
        body: body ? JSON.stringify({ ...body, visible: true }) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new TronRpcError(`TronGrid request failed: ${(err as Error).message}`, "network", true);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      const retryable = res.status === 429 || res.status >= 500;
      throw new TronRpcError(`TronGrid HTTP ${res.status}: ${text}`, `http_${res.status}`, retryable);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new TronRpcError("TronGrid answered with invalid JSON", "bad_response", true);
    }
    if (isObject(json) && typeof json.Error === "string") {
      throw new TronRpcError(`TronGrid node error: ${json.Error.slice(0, 300)}`, "node_error", false);
    }
    return json;
  }

  /** A read: retried on retryable failures with the configured delays. */
  private async read(path: string, body?: Json): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      try {
        const json = await this.enqueue(() => this.requestOnce(path, body));
        if (!isObject(json)) throw new TronRpcError("TronGrid answered with a non-object", "bad_response", true);
        return json;
      } catch (err) {
        const delay = this.retryDelaysMs[attempt];
        if (!(err instanceof TronRpcError) || !err.retryable || delay === undefined) throw err;
        await sleep(delay);
      }
    }
  }

  // ---------------------------------------------------------------- calls

  /** /wallet/triggerconstantcontract, or /walletsolidity/… when solid. Never throws for a revert. */
  async callConstant(p: {
    owner: string;
    contract: string;
    /** Function signature, e.g. "balancesOf(address,address[])". */
    selector: string;
    /** ABI-encoded arguments, hex without 0x. */
    parameter: string;
    solid?: boolean;
  }): Promise<{ ok: boolean; result: string; energyUsed: number; revertReason?: string }> {
    const json = await this.read(p.solid ? "/walletsolidity/triggerconstantcontract" : "/wallet/triggerconstantcontract", {
      owner_address: p.owner,
      contract_address: p.contract,
      function_selector: p.selector,
      parameter: p.parameter,
    });
    const result = isObject(json.result) ? json.result : {};
    const tx = isObject(json.transaction) ? json.transaction : {};
    const ret0 = Array.isArray(tx.ret) && isObject(tx.ret[0]) ? tx.ret[0] : {};
    const constant = Array.isArray(json.constant_result) && typeof json.constant_result[0] === "string" ? json.constant_result[0] : "";
    const ok = result.result === true && !result.message && ret0.ret !== "FAILED";
    const energyUsed = num(json.energy_used, "energy_used");
    if (ok) return { ok, result: constant, energyUsed };
    const revertReason = decodeRevertReason(constant) ?? decodeNodeMessage(result.message) ?? (typeof result.code === "string" ? result.code : "reverted");
    return { ok, result: constant, energyUsed, revertReason };
  }

  /** /wallet/triggersmartcontract with call_value 0. The result is untrusted until verifyTriggerTx accepts it. */
  async buildTrigger(p: { owner: string; contract: string; selector: string; parameter: string; feeLimitSun: number }): Promise<UnsignedTx> {
    if (!Number.isSafeInteger(p.feeLimitSun) || p.feeLimitSun <= 0) throw new Error("buildTrigger: a positive fee limit is required");
    const json = await this.read("/wallet/triggersmartcontract", {
      owner_address: p.owner,
      contract_address: p.contract,
      function_selector: p.selector,
      parameter: p.parameter,
      fee_limit: p.feeLimitSun,
      call_value: 0,
    });
    const result = isObject(json.result) ? json.result : {};
    if (result.result !== true) {
      const code = typeof result.code === "string" ? result.code : "build_failed";
      throw new TronRpcError(`triggersmartcontract failed: ${decodeNodeMessage(result.message) ?? code}`, code, false);
    }
    return checkUnsignedTx(json.transaction);
  }

  /** /wallet/deploycontract. The result is untrusted until verifyDeployTx accepts it. */
  async buildDeploy(p: {
    owner: string;
    bytecode: string;
    /** JSON string of the ABI. */
    abi: string;
    name: string;
    feeLimitSun: number;
    originEnergyLimit: number;
  }): Promise<UnsignedTx & { contract_address: string }> {
    if (!Number.isSafeInteger(p.feeLimitSun) || p.feeLimitSun <= 0) throw new Error("buildDeploy: a positive fee limit is required");
    const json = await this.read("/wallet/deploycontract", {
      owner_address: p.owner,
      abi: p.abi,
      bytecode: p.bytecode,
      name: p.name,
      fee_limit: p.feeLimitSun,
      call_value: 0,
      consume_user_resource_percent: 100,
      origin_energy_limit: p.originEnergyLimit,
    });
    const tx = checkUnsignedTx(json);
    if (typeof json.contract_address !== "string") throw new TronRpcError("deploycontract returned no contract_address", "bad_response", true);
    return { ...tx, contract_address: json.contract_address };
  }

  /** /wallet/broadcasttransaction. Resolves when the node accepted it. Never retried here. */
  async broadcast(tx: SignedTx): Promise<void> {
    let json: unknown;
    try {
      json = await this.enqueue(() =>
        this.requestOnce("/wallet/broadcasttransaction", {
          txID: tx.txID,
          raw_data: tx.raw_data,
          raw_data_hex: tx.raw_data_hex,
          signature: tx.signature,
        }),
      );
    } catch (err) {
      if (err instanceof TronRpcError && err.code === "node_error") {
        // The node could not even parse it: it did not enter the pool.
        throw err;
      }
      if (err instanceof TronRpcError) throw new TronRpcError(err.message, err.code, true);
      throw new TronRpcError(`broadcast failed: ${(err as Error).message}`, "network", true);
    }
    if (!isObject(json)) throw new TronRpcError("broadcast: unexpected answer", "bad_response", true);
    if (json.result === true) return;
    const code = typeof json.code === "string" ? json.code : "UNKNOWN";
    if (code === "DUP_TRANSACTION_ERROR") return;
    const message = `broadcast ${code}: ${decodeNodeMessage(json.message) ?? ""}`.trim();
    if (BROADCAST_REJECTED.has(code)) throw new TronRpcError(message, code, false);
    // SERVER_BUSY, NO_CONNECTION, NOT_ENOUGH_EFFECTIVE_CONNECTION, BLOCK_UNSOLIDIFIED, and anything we do not
    // recognise: the fate of the transaction is unknown.
    throw new TronRpcError(message, code, true);
  }

  /** gettransactioninfobyid on the solidity node (solid) or the full node; undefined when the node answers {}. */
  async transactionInfo(txId: string, solid: boolean): Promise<TxInfo | undefined> {
    if (!/^[0-9a-fA-F]{64}$/.test(txId)) throw new Error("transactionInfo: bad txId");
    const json = await this.read(solid ? "/walletsolidity/gettransactioninfobyid" : "/wallet/gettransactioninfobyid", { value: txId });
    if (Object.keys(json).length === 0) return undefined;
    if (typeof json.id !== "string" || json.id.toLowerCase() !== txId.toLowerCase()) {
      throw new TronRpcError("gettransactioninfobyid answered for another transaction", "bad_response", true);
    }
    const receipt = isObject(json.receipt) ? json.receipt : {};
    const contractResult = Array.isArray(json.contractResult) && typeof json.contractResult[0] === "string" ? json.contractResult[0] : undefined;
    const result = typeof receipt.result === "string" ? receipt.result : json.result === "FAILED" ? "FAILED" : "SUCCESS";
    const logs = Array.isArray(json.log) ? json.log : [];
    const info: TxInfo = {
      blockNumber: num(json.blockNumber, "blockNumber"),
      blockTimestamp: num(json.blockTimeStamp, "blockTimeStamp"),
      feeSun: num(json.fee, "fee"),
      energyUsed: num(receipt.energy_usage_total, "energy_usage_total"),
      result,
      logs: logs.map((l) => {
        if (!isObject(l)) throw new TronRpcError("Unexpected log from node", "bad_response", true);
        return {
          address: normalizeLogAddress(l.address),
          topics: Array.isArray(l.topics) ? l.topics.map((t) => String(t).toLowerCase()) : [],
          data: typeof l.data === "string" ? l.data.toLowerCase() : "",
        };
      }),
    };
    if (result !== "SUCCESS") {
      const reason = decodeRevertReason(contractResult) ?? decodeNodeMessage(json.resMessage);
      if (reason !== undefined) info.revertReason = reason;
    }
    return info;
  }

  /** /wallet/getaccount. A never-activated address answers {}. Staked and delegated amounts are in sun (Stake 2.0). */
  async account(address: string): Promise<AccountInfo> {
    const json = await this.read("/wallet/getaccount", { address });
    const none = { energySun: 0, bandwidthSun: 0 };
    if (Object.keys(json).length === 0) return { exists: false, balanceSun: 0, staked: none, delegatedOut: none, delegatedIn: none };
    const staked = { energySun: 0, bandwidthSun: 0 };
    for (const f of Array.isArray(json.frozenV2) ? json.frozenV2 : []) {
      if (!isObject(f)) continue;
      const amount = num(f.amount, "frozenV2.amount");
      if (f.type === "ENERGY") staked.energySun += amount;
      else if (f.type === undefined || f.type === "BANDWIDTH") staked.bandwidthSun += amount;
    }
    const res = isObject(json.account_resource) ? json.account_resource : {};
    return {
      exists: true,
      balanceSun: num(json.balance, "balance"),
      staked,
      delegatedOut: {
        energySun: num(res.delegated_frozenV2_balance_for_energy, "delegated energy"),
        bandwidthSun: num(json.delegated_frozenV2_balance_for_bandwidth, "delegated bandwidth"),
      },
      delegatedIn: {
        energySun: num(res.acquired_delegated_frozenV2_balance_for_energy, "acquired energy"),
        bandwidthSun: num(json.acquired_delegated_frozenV2_balance_for_bandwidth, "acquired bandwidth"),
      },
    };
  }

  /** /wallet/getaccountresource: what the account can spend without burning TRX, and its limits. */
  async accountResource(address: string): Promise<AccountResources> {
    const j = await this.read("/wallet/getaccountresource", { address });
    const pos = (n: number) => Math.max(0, n);
    const energyLimit = num(j.EnergyLimit, "EnergyLimit");
    const energyUsed = num(j.EnergyUsed, "EnergyUsed");
    const netLimit = num(j.NetLimit, "NetLimit");
    const netUsed = num(j.NetUsed, "NetUsed");
    const freeNetLimit = num(j.freeNetLimit, "freeNetLimit");
    const freeNetUsed = num(j.freeNetUsed, "freeNetUsed");
    return {
      energyAvailable: pos(energyLimit - energyUsed),
      bandwidthAvailable: pos(freeNetLimit - freeNetUsed) + pos(netLimit - netUsed),
      energyLimit,
      energyUsed,
      netLimit,
      netUsed,
      freeNetLimit,
      freeNetUsed,
    };
  }

  /** /wallet/getcontractinfo; undefined when there is no contract at the address. */
  async contractInfo(address: string): Promise<{ runtimeCode: string } | undefined> {
    const json = await this.read("/wallet/getcontractinfo", { value: address });
    if (typeof json.runtimecode !== "string" || json.runtimecode === "") return undefined;
    return { runtimeCode: json.runtimecode.toLowerCase() };
  }

  /** getchainparameters.getEnergyFee (sun per energy), cached for 10 minutes. */
  async energyPriceSun(): Promise<number> {
    const now = this.now();
    if (this.energyPrice && now - this.energyPrice.at < ENERGY_PRICE_TTL_MS) return this.energyPrice.value;
    const json = await this.read("/wallet/getchainparameters");
    const params = Array.isArray(json.chainParameter) ? json.chainParameter : [];
    const entry = params.find((p): p is Json => isObject(p) && p.key === "getEnergyFee");
    const value = entry ? num(entry.value, "getEnergyFee", -1) : -1;
    if (value <= 0) throw new TronRpcError("getchainparameters has no getEnergyFee", "bad_response", true);
    this.energyPrice = { value, at: now };
    return value;
  }

  /** Latest block (solid: the latest solidified block). Its timestamp is chain time. */
  async latestBlock(solid: boolean): Promise<{ number: number; timestamp: number }> {
    const json = await this.read(solid ? "/walletsolidity/getnowblock" : "/wallet/getnowblock");
    const header = isObject(json.block_header) ? json.block_header : {};
    const raw = isObject(header.raw_data) ? header.raw_data : {};
    const number = num(raw.number, "block number", -1);
    const timestamp = num(raw.timestamp, "block timestamp", -1);
    if (number < 0 || timestamp <= 0) throw new TronRpcError("getnowblock returned no block", "bad_response", true);
    return { number, timestamp };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
