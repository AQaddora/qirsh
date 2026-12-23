import { expect, test, vi } from "vitest";
import { SpSource } from "./source.js";

const to = "0x" + "a".repeat(40);
const from = "0x" + "b".repeat(40);
const hash = "0x" + "c".repeat(64);
const blockHash = "0x" + "d".repeat(64);
const query = { address: to, tokenContract: "0x" + "0".repeat(40), confirmed: true, minTimestamp: 16000 };

function fixture() {
  const common = { to, from, blockNumber: "0x9", blockHash };
  const tx = { ...common, hash, input: "0x", value: "0xde0b6b3a7640001", chainId: "0x" + (78756).toString(16) };
  const receipt = { ...common, transactionHash: hash, status: "0x1" };
  const block = { number: common.blockNumber, hash: blockHash, timestamp: "0x10", transactions: [hash] };
  const data: Record<string, unknown> = {
    eth_chainId: tx.chainId,
    eth_blockNumber: "0x9",
    eth_getTransactionByHash: tx,
    eth_getTransactionReceipt: receipt,
    eth_getBlockByNumber: block,
    eth_getCode: "0x",
  };
  const rpc = vi.fn(async (method: string, _params: unknown[]) => data[method]);
  const source = new SpSource(rpc);
  source.track(to, hash);
  return { source, rpc, data, tx, receipt, block };
}

test("deduplicates by normalized hash, keeps wei exact, and forgets the payment", async () => {
  const { source, rpc, tx } = fixture();
  source.track(to.toUpperCase(), hash.toUpperCase());
  tx.from = from.toUpperCase();
  const value = "1000000000000000001";
  expect(await source.incomingTransfers(query)).toEqual({
    complete: true,
    transfers: [
      {
        id: `${hash}:${to}:${value}`,
        txId: hash,
        from,
        to,
        value,
        type: "Transfer",
        tokenContract: query.tokenContract,
        blockTimestamp: 16000,
      },
    ],
  });
  expect(rpc).toHaveBeenCalledWith("eth_getBlockByNumber", ["0x9", false]);
  expect(rpc).toHaveBeenCalledWith("eth_getCode", [to, "0x9"]);
  expect(rpc).toHaveBeenCalledTimes(6);
  source.forget(to, hash.toUpperCase());
  expect((await source.incomingTransfers(query)).transfers).toEqual([]);
  expect(rpc).toHaveBeenCalledTimes(6);
});

test("skips unrelated queries without scanning", async () => {
  const { source, rpc } = fixture();
  for (const change of [{ confirmed: false }, { tokenContract: from }, { address: from }]) {
    expect((await source.incomingTransfers({ ...query, ...change })).transfers).toEqual([]);
  }
  expect(rpc).not.toHaveBeenCalled();
  expect(() => source.track(to, "0x1234")).toThrow();
});

test("fails closed on another network", async () => {
  const { source, data } = fixture();
  data.eth_chainId = "0x1";
  await expect(source.incomingTransfers(query)).rejects.toThrow("78756");
});

test.each([
  ["eth_getTransactionReceipt", null],
  ["eth_blockNumber", "0x8"],
  ["eth_getCode", "0x60"],
  ["eth_getTransactionReceipt", { status: "0x0" }],
  ["eth_getTransactionReceipt", { transactionHash: blockHash }],
  ["eth_getTransactionReceipt", { blockHash: hash }],
  ["eth_getTransactionReceipt", { to: from }],
  ["eth_getTransactionByHash", { input: "0x01" }],
  ["eth_getTransactionByHash", { to: from }],
  ["eth_getTransactionByHash", { value: "0x0" }],
  ["eth_getTransactionByHash", { chainId: "0x1" }],
  ["eth_getTransactionByHash", { blockNumber: "0x8" }],
  ["eth_getBlockByNumber", { hash }],
  ["eth_getBlockByNumber", { number: "0x8" }],
  ["eth_getBlockByNumber", { transactions: [] }],
  ["eth_getBlockByNumber", { timestamp: "0xf" }],
  ["eth_getBlockByNumber", { timestamp: "oops" }],
] as const)("rejects %s with %j", async (method, change) => {
  const { source, data } = fixture();
  if (change && typeof change === "object") Object.assign(data[method] as object, change);
  else data[method] = change;
  expect((await source.incomingTransfers(query)).transfers).toEqual([]);
});
