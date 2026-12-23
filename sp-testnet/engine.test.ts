import { expect, test, vi } from "vitest";
import { parseEther, toQuantity } from "ethers";
import { checkout } from "./engine.js";
import { SpSource } from "./source.js";

test("Qirsh verifies exact native payments and delivers one signed event", async () => {
  const to = "0x" + "a".repeat(40),
    from = "0x" + "b".repeat(40),
    blockHash = "0x" + "f".repeat(64);
  const common = { to, from, blockHash, blockNumber: "0x9" };
  const good = "0x" + "c".repeat(64),
    bad = "0x" + "d".repeat(64);
  let due = 0n;
  const api = await checkout(
    new SpSource(async (method, [hash]) => {
      switch (method) {
        case "eth_chainId":
          return toQuantity(78756);
        case "eth_blockNumber":
          return common.blockNumber;
        case "eth_getTransactionByHash":
          return { ...common, hash, input: "0x", value: toQuantity(hash === good ? due : due - 1n) };
        case "eth_getTransactionReceipt":
          return { ...common, transactionHash: hash, status: "0x1" };
        case "eth_getBlockByNumber":
          return {
            number: common.blockNumber,
            hash: blockHash,
            timestamp: toQuantity(Math.floor(Date.now() / 1000)),
            transactions: [good, bad],
          };
        case "eth_getCode":
          return "0x";
        default:
          throw new Error(method);
      }
    }),
  );
  try {
    const inv = api.create(to, "1.25");
    expect(api.create(to, "1.250000")).toEqual(inv);
    expect(() => api.create(to, "1.26")).toThrow(/different amount/);
    due = parseEther(inv.amount_due);
    expect(inv.pay_address).toBe(to);
    expect(await api.check(inv.id, bad)).toMatchObject({ status: "pending", events: 0 });
    for (const result of await Promise.all([api.check(inv.id, good), api.check(inv.id, good)]))
      expect(result).toMatchObject({ status: "paid", events: 1, tx_id: good });
  } finally {
    await api.close();
  }
});

test("an expired invoice stays unpaid without querying the RPC", async () => {
  const rpc = vi.fn();
  vi.useFakeTimers({ toFake: ["Date"] });
  let api: Awaited<ReturnType<typeof checkout>> | undefined;
  try {
    api = await checkout(new SpSource(rpc));
    const inv = api.create("0x" + "1".repeat(40), "1");
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect(await api.check(inv.id, "0x" + "2".repeat(64))).toMatchObject({ status: "expired", events: 0 });
    expect(rpc).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await api?.close();
  }
});
