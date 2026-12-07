/**
 * The chain port for payer-wallet withdrawals. A withdrawal is an ordinary TRC-20 `transfer(to, amount)` from the
 * project wallet. The gateway builds it, checks the node's bytes (tx.ts), hands it to the merchant to sign in
 * TronLink, checks that the signature recovers to the project wallet, and broadcasts it. No key is involved on
 * the server side: this port only talks to the node.
 */
import type { Network, Config } from "../config.js";
import { concatBytes, encodeAddress, encodeUint, selector, selectorHex, toHex } from "./abi.js";
import { TronRpc, type SignedTx, type UnsignedTx } from "./rpc.js";

export const TRANSFER_SIGNATURE = "transfer(address,uint256)";
/** The one selector a withdrawal transaction may carry. */
export const TRANSFER_SELECTORS: ReadonlySet<string> = new Set([selectorHex(TRANSFER_SIGNATURE)]);

/** selector ++ abi(to, amount): the call data of a TRC-20 transfer. */
export function transferCallData(to: string, amount: bigint | number): Uint8Array {
  return concatBytes(selector(TRANSFER_SIGNATURE), encodeAddress(to), encodeUint(amount));
}

export type TransferStatus = { state: "pending" } | { state: "success" } | { state: "failed"; reason: string } | { state: "unknown" };

export interface TokenTransferRequest {
  network: Network;
  /** The project wallet (T...). */
  owner: string;
  token: string;
  to: string;
  amount: bigint;
  feeLimitSun: number;
  /** transferCallData(to, amount), precomputed by the caller so both sides agree on the bytes. */
  data: Uint8Array;
}

export interface WithdrawalChain {
  /** Asks the node to build the transfer. Untrusted until verifyTriggerTx accepts it. */
  buildTokenTransfer(req: TokenTransferRequest): Promise<UnsignedTx>;
  /** Sends a merchant-signed transaction. Throws TronRpcError. */
  broadcast(network: Network, tx: SignedTx): Promise<void>;
  /** Fate of a broadcast transaction on the solidity node. */
  transferStatus(network: Network, txId: string): Promise<TransferStatus>;
}

export class TronWithdrawalChain implements WithdrawalChain {
  private readonly rpcs = new Map<Network, TronRpc>();

  constructor(
    private readonly config: Config,
    private readonly opts: { fetch?: typeof fetch; now?: () => number } = {},
  ) {}

  rpc(network: Network): TronRpc {
    let rpc = this.rpcs.get(network);
    if (!rpc) {
      rpc = new TronRpc(this.config.networks[network].apiUrl, {
        apiKey: network === "mainnet" ? this.config.tronGridApiKey : undefined,
        fetch: this.opts.fetch,
        now: this.opts.now,
      });
      this.rpcs.set(network, rpc);
    }
    return rpc;
  }

  buildTokenTransfer(req: TokenTransferRequest): Promise<UnsignedTx> {
    return this.rpc(req.network).buildTrigger({
      owner: req.owner,
      contract: req.token,
      selector: TRANSFER_SIGNATURE,
      parameter: toHex(req.data.subarray(4)),
      feeLimitSun: req.feeLimitSun,
    });
  }

  broadcast(network: Network, tx: SignedTx): Promise<void> {
    return this.rpc(network).broadcast(tx);
  }

  async transferStatus(network: Network, txId: string): Promise<TransferStatus> {
    const info = await this.rpc(network).transactionInfo(txId, true);
    if (!info) return { state: "unknown" };
    if (info.result === "SUCCESS") return { state: "success" };
    return { state: "failed", reason: info.revertReason ? `${info.result}: ${info.revertReason}` : info.result };
  }
}
