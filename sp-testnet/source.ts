import {
  withIds,
  type TransferPage,
  type TransferQuery,
  type TransferSource,
  type Trc20Transfer,
} from "../src/tron/trongrid.js";

const native = "0x" + "0".repeat(40);
const addressPattern = /^0x[0-9a-f]{40}$/;
const hashPattern = /^0x[0-9a-f]{64}$/;

function lower(value: unknown) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function quantity(value: unknown) {
  return typeof value === "string" && /^0x(0|[1-9a-f][0-9a-f]{0,63})$/i.test(value) ? BigInt(value) : -1n;
}

export class SpSource implements TransferSource {
  private readonly tracked = new Map<string, Set<string>>();

  constructor(private readonly rpc: (method: string, params: unknown[]) => Promise<any>) {}

  track(address: string, hash: string): void {
    const to = lower(address);
    const id = lower(hash);
    if (!addressPattern.test(to) || to === native || !hashPattern.test(id))
      throw new Error("Invalid SP recipient or transaction hash");
    const ids = this.tracked.get(to) ?? new Set<string>();
    ids.add(id);
    this.tracked.set(to, ids);
  }

  forget(address: string, hash: string): void {
    const to = lower(address);
    const ids = this.tracked.get(to);
    ids?.delete(lower(hash));
    if (!ids?.size) this.tracked.delete(to);
  }

  async incomingTransfers(query: TransferQuery): Promise<TransferPage> {
    const to = lower(query.address);
    const ids = this.tracked.get(to);
    if (!query.confirmed || query.tokenContract !== native || !ids?.size) return { transfers: [], complete: true };
    if (quantity(await this.rpc("eth_chainId", [])) !== 78756n) throw new Error("Expected SP testnet chain 78756");
    const head = quantity(await this.rpc("eth_blockNumber", []));
    const transfers: Omit<Trc20Transfer, "id">[] = [];
    for (const txId of [...ids]) {
      const [tx, receipt] = await Promise.all([
        this.rpc("eth_getTransactionByHash", [txId]),
        this.rpc("eth_getTransactionReceipt", [txId]),
      ]);
      if (!tx || !receipt || quantity(receipt.status) !== 1n) continue;
      if (lower(tx.hash) !== txId || lower(receipt.transactionHash) !== txId) continue;
      if (tx.chainId != null && quantity(tx.chainId) !== 78756n) continue;
      const from = lower(tx.from);
      if (!addressPattern.test(from) || from === to || from === native || lower(receipt.from) !== from) continue;
      if (lower(tx.to) !== to || lower(receipt.to) !== to || tx.input !== "0x") continue;
      const amount = quantity(tx.value);
      const height = quantity(receipt.blockNumber);
      if (amount <= 0n || height < 0n || height > head || height !== quantity(tx.blockNumber)) continue;
      const blockHash = lower(receipt.blockHash);
      if (!hashPattern.test(blockHash) || lower(tx.blockHash) !== blockHash) continue;
      const block = await this.rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
      if (!block || quantity(block.number) !== height || lower(block.hash) !== blockHash) continue;
      if (!Array.isArray(block.transactions) || !block.transactions.some((id: unknown) => lower(id) === txId)) continue;
      const blockTimestamp = Number(quantity(block.timestamp) * 1000n);
      if (!Number.isSafeInteger(blockTimestamp) || blockTimestamp <= 0 || blockTimestamp < query.minTimestamp) continue;
      if ((await this.rpc("eth_getCode", [to, receipt.blockNumber])) !== "0x") continue;
      transfers.push({
        txId,
        from,
        to,
        tokenContract: native,
        value: amount.toString(),
        blockTimestamp,
        type: "Transfer",
      });
    }
    transfers.sort((a, b) => a.blockTimestamp - b.blockTimestamp);
    return { transfers: withIds(transfers.filter((t) => ids.has(t.txId))), complete: true };
  }
}
