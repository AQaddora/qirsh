import { describe, expect, it } from "vitest";
import { encodeArgs, encodeUint, fromHex, selector, toHex } from "../src/tron/abi.js";
import { TronRpc, TronRpcError, type SignedTx } from "../src/tron/rpc.js";
import { TronSigner } from "../src/tron/signer.js";
import { TxVerificationError, verifyTriggerTx } from "../src/tron/tx.js";

/** A fake TronGrid: routes by path, records every request. */
function fakeNode(routes: Record<string, (body: Record<string, unknown> | undefined, n: number) => Response | Promise<Response>>) {
  const calls: { path: string; body?: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const counts = new Map<string, number>();
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ path: url.pathname, body, headers: { ...(init?.headers as Record<string, string>) } });
    const n = (counts.get(url.pathname) ?? 0) + 1;
    counts.set(url.pathname, n);
    const route = routes[url.pathname];
    if (!route) return new Response("not found", { status: 404 });
    return route(body, n);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const rpcWith = (routes: Parameters<typeof fakeNode>[0], opts: { apiKey?: string } = {}) => {
  const node = fakeNode(routes);
  const rpc = new TronRpc("https://nile.example", { fetch: node.fetchImpl, minIntervalMs: 0, retryDelaysMs: [0, 0], ...opts });
  return { rpc, calls: node.calls };
};

const OWNER = "TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC";
const FACTORY = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
const hexText = (s: string) => toHex(new TextEncoder().encode(s));
function errorString(msg: string): string {
  const b = new TextEncoder().encode(msg);
  const padded = new Uint8Array(Math.ceil(b.length / 32) * 32);
  padded.set(b);
  return "08c379a0" + toHex(encodeArgs([{ dynamic: new Uint8Array([...encodeUint(b.length), ...padded]) }]));
}

describe("TronRpc constant calls", () => {
  it("maps an OK constant call", async () => {
    const { rpc, calls } = rpcWith({
      "/wallet/triggerconstantcontract": () =>
        json({ result: { result: true }, energy_used: 1234, energy_penalty: 0, constant_result: ["00".repeat(31) + "2a"], transaction: { ret: [{}] } }),
    });
    const r = await rpc.callConstant({ owner: OWNER, contract: FACTORY, selector: "isDeployed(address,bytes32)", parameter: "00" });
    expect(r).toEqual({ ok: true, result: "00".repeat(31) + "2a", energyUsed: 1234 });
    expect(calls[0]!.body).toMatchObject({ owner_address: OWNER, contract_address: FACTORY, function_selector: "isDeployed(address,bytes32)", visible: true });
  });

  it("returns reverts instead of throwing, with a decoded reason", async () => {
    const { rpc } = rpcWith({
      "/wallet/triggerconstantcontract": () =>
        json({ result: { result: true, message: "REVERT opcode executed" }, constant_result: [""], transaction: { ret: [{ ret: "FAILED" }] } }),
      "/walletsolidity/triggerconstantcontract": () =>
        json({ result: { result: true, message: hexText("REVERT opcode executed") }, energy_used: 50, constant_result: [errorString("TG: balanceOf failed")], transaction: { ret: [{ ret: "FAILED" }] } }),
    });
    const a = await rpc.callConstant({ owner: OWNER, contract: FACTORY, selector: "x()", parameter: "" });
    expect(a.ok).toBe(false);
    expect(a.revertReason).toBe("REVERT opcode executed");
    const b = await rpc.callConstant({ owner: OWNER, contract: FACTORY, selector: "x()", parameter: "", solid: true });
    expect(b).toMatchObject({ ok: false, energyUsed: 50, revertReason: "TG: balanceOf failed" });
  });

  it("treats a FAILED ret as not ok even when result is true", async () => {
    const { rpc } = rpcWith({
      "/wallet/triggerconstantcontract": () => json({ result: { result: true }, constant_result: [""], transaction: { ret: [{ ret: "FAILED" }] } }),
    });
    expect((await rpc.callConstant({ owner: OWNER, contract: FACTORY, selector: "x()", parameter: "" })).ok).toBe(false);
  });
});

describe("TronRpc transport", () => {
  it("retries reads on 429 and 5xx, then gives up", async () => {
    const ok = rpcWith({ "/wallet/getaccount": (_b, n) => (n < 3 ? new Response("slow down", { status: n === 1 ? 429 : 503 }) : json({ balance: 5 })) });
    expect(await ok.rpc.account(OWNER)).toMatchObject({ exists: true, balanceSun: 5 });
    expect(ok.calls).toHaveLength(3);

    const bad = rpcWith({ "/wallet/getaccount": () => new Response("slow down", { status: 429 }) });
    await expect(bad.rpc.account(OWNER)).rejects.toMatchObject({ code: "http_429", retryable: true });
    expect(bad.calls).toHaveLength(3);
  });

  it("does not retry a 4xx or a node error", async () => {
    const a = rpcWith({ "/wallet/getaccount": () => new Response("bad", { status: 400 }) });
    await expect(a.rpc.account(OWNER)).rejects.toMatchObject({ code: "http_400", retryable: false });
    expect(a.calls).toHaveLength(1);
    const b = rpcWith({ "/wallet/getaccount": () => json({ Error: "class org.tron.core.exception.BadItemException : bad" }) });
    await expect(b.rpc.account(OWNER)).rejects.toMatchObject({ code: "node_error", retryable: false });
  });

  it("retries network errors", async () => {
    let n = 0;
    const rpc = new TronRpc("https://nile.example", {
      minIntervalMs: 0,
      retryDelaysMs: [0, 0],
      fetch: (async () => {
        if (++n < 2) throw new TypeError("fetch failed");
        return json({});
      }) as typeof fetch,
    });
    expect(await rpc.account(OWNER)).toMatchObject({ exists: false, balanceSun: 0 });
    expect(n).toBe(2);
  });

  it("sends the API key only when one is configured", async () => {
    const withKey = rpcWith({ "/wallet/getaccount": () => json({}) }, { apiKey: "k-123" });
    await withKey.rpc.account(OWNER);
    expect(withKey.calls[0]!.headers["TRON-PRO-API-KEY"]).toBe("k-123");
    const without = rpcWith({ "/wallet/getaccount": () => json({}) });
    await without.rpc.account(OWNER);
    expect(Object.keys(without.calls[0]!.headers)).not.toContain("TRON-PRO-API-KEY");
  });
});

describe("TronRpc broadcast", () => {
  const signed: SignedTx = { txID: "ab".repeat(32), raw_data: {}, raw_data_hex: "0a00", visible: true, signature: ["00".repeat(65)] };

  it("accepts result: true and DUP_TRANSACTION_ERROR", async () => {
    const a = rpcWith({ "/wallet/broadcasttransaction": () => json({ result: true, txid: signed.txID }) });
    await expect(a.rpc.broadcast(signed)).resolves.toBeUndefined();
    expect(a.calls[0]!.body).toMatchObject({ txID: signed.txID, raw_data_hex: "0a00", signature: signed.signature, visible: true });
    const b = rpcWith({ "/wallet/broadcasttransaction": () => json({ code: "DUP_TRANSACTION_ERROR", message: hexText("dup") }) });
    await expect(b.rpc.broadcast(signed)).resolves.toBeUndefined();
  });

  it.each(["SERVER_BUSY", "NO_CONNECTION", "NOT_ENOUGH_EFFECTIVE_CONNECTION", "BLOCK_UNSOLIDIFIED", "SOMETHING_NEW"])(
    "%s: fate unknown (retryable), never retried by itself",
    async (code) => {
      const { rpc, calls } = rpcWith({ "/wallet/broadcasttransaction": () => json({ code, message: hexText("busy") }) });
      await expect(rpc.broadcast(signed)).rejects.toMatchObject({ code, retryable: true });
      expect(calls).toHaveLength(1);
    },
  );

  it.each([
    "SIGERROR",
    "CONTRACT_VALIDATE_ERROR",
    "CONTRACT_EXE_ERROR",
    "BANDWITH_ERROR",
    "TAPOS_ERROR",
    "TOO_BIG_TRANSACTION_ERROR",
    "TRANSACTION_EXPIRATION_ERROR",
    "OTHER_ERROR",
  ])("%s: rejected for good", async (code) => {
    const { rpc } = rpcWith({ "/wallet/broadcasttransaction": () => json({ code, message: hexText("Validate signature error") }) });
    const err = await rpc.broadcast(signed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TronRpcError);
    expect(err).toMatchObject({ code, retryable: false });
    expect((err as Error).message).toContain("Validate signature error");
  });

  it("HTTP 429/5xx and network errors are retryable and sent once", async () => {
    for (const status of [429, 500, 502]) {
      const { rpc, calls } = rpcWith({ "/wallet/broadcasttransaction": () => new Response("x", { status }) });
      await expect(rpc.broadcast(signed)).rejects.toMatchObject({ retryable: true });
      expect(calls).toHaveLength(1);
    }
    let n = 0;
    const rpc = new TronRpc("https://nile.example", {
      minIntervalMs: 0,
      fetch: (async () => {
        n++;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as typeof fetch,
    });
    await expect(rpc.broadcast(signed)).rejects.toMatchObject({ code: "network", retryable: true });
    expect(n).toBe(1);
  });
});

describe("TronRpc reads", () => {
  const TXID = "ff669a50e7db71857638b4436c25b39ca422cf1c187e8080871471e17a22f583";

  it("transactionInfo: {} is undefined, solid and full paths", async () => {
    const { rpc, calls } = rpcWith({ "/walletsolidity/gettransactioninfobyid": () => json({}), "/wallet/gettransactioninfobyid": () => json({}) });
    expect(await rpc.transactionInfo(TXID, true)).toBeUndefined();
    expect(await rpc.transactionInfo(TXID, false)).toBeUndefined();
    expect(calls.map((c) => c.path)).toEqual(["/walletsolidity/gettransactioninfobyid", "/wallet/gettransactioninfobyid"]);
    expect(calls[0]!.body).toMatchObject({ value: TXID });
  });

  it("transactionInfo maps receipts, logs and revert reasons", async () => {
    const { rpc } = rpcWith({
      "/walletsolidity/gettransactioninfobyid": (_b, n) =>
        json(
          n === 1
            ? {
                id: TXID,
                fee: 11_250_000,
                blockNumber: 61_000_000,
                blockTimeStamp: 1796464800000,
                contractResult: ["00".repeat(32)],
                receipt: { energy_usage_total: 112_500, energy_fee: 11_250_000, result: "SUCCESS" },
                log: [{ address: "eca9bc828a3005b9a3b909f2cc5c2a54794de05f", topics: ["F5C342AF" + "00".repeat(28)], data: "00".repeat(32) }],
              }
            : {
                id: TXID,
                fee: 345_000,
                blockNumber: 61_000_001,
                blockTimeStamp: 1796464803000,
                result: "FAILED",
                resMessage: hexText("REVERT opcode executed"),
                contractResult: [errorString("TG: token did not move")],
                receipt: { energy_usage_total: 3450, result: "REVERT" },
              },
        ),
    });
    const ok = await rpc.transactionInfo(TXID, true);
    expect(ok).toEqual({
      blockNumber: 61_000_000,
      blockTimestamp: 1796464800000,
      feeSun: 11_250_000,
      energyUsed: 112_500,
      result: "SUCCESS",
      logs: [{ address: FACTORY, topics: ["f5c342af" + "00".repeat(28)], data: "00".repeat(32) }],
    });
    const failed = await rpc.transactionInfo(TXID, true);
    expect(failed).toMatchObject({ result: "REVERT", revertReason: "TG: token did not move", feeSun: 345_000, logs: [] });
  });

  it("transactionInfo refuses an answer about another transaction", async () => {
    const { rpc } = rpcWith({ "/wallet/gettransactioninfobyid": () => json({ id: "00".repeat(32), fee: 1 }) });
    await expect(rpc.transactionInfo(TXID, false)).rejects.toBeInstanceOf(TronRpcError);
  });

  it("account, accountResource, contractInfo, energy price and the latest block", async () => {
    let paramCalls = 0;
    let clock = 0;
    const node = fakeNode({
      "/wallet/getaccount": (b) =>
        json(
          b?.address === OWNER
            ? {
                address: OWNER,
                balance: 250_000_000,
                frozenV2: [{ amount: 7_000_000 }, { type: "ENERGY", amount: 500_000_000 }, { type: "TRON_POWER" }],
                delegated_frozenV2_balance_for_bandwidth: 1_000_000,
                acquired_delegated_frozenV2_balance_for_bandwidth: 2_000_000,
                account_resource: { delegated_frozenV2_balance_for_energy: 3_000_000, acquired_delegated_frozenV2_balance_for_energy: 40_000_000 },
              }
            : {},
        ),
      "/wallet/getaccountresource": () => json({ freeNetLimit: 600, freeNetUsed: 100, NetLimit: 50, NetUsed: 80, EnergyLimit: 90_000, EnergyUsed: 10_000 }),
      "/wallet/getcontractinfo": (b) => json(b?.value === FACTORY ? { runtimecode: "6080ABCD", smart_contract: {} } : {}),
      "/wallet/getchainparameters": () => {
        paramCalls++;
        return json({ chainParameter: [{ key: "getMaxFeeLimit", value: 15_000_000_000 }, { key: "getEnergyFee", value: 100 }] });
      },
      "/walletsolidity/getnowblock": () => json({ blockID: "x", block_header: { raw_data: { number: 61_000_000, timestamp: 1796464800000 } } }),
    });
    const rpc = new TronRpc("https://nile.example", { fetch: node.fetchImpl, minIntervalMs: 0, now: () => clock });
    expect(await rpc.account(OWNER)).toEqual({
      exists: true,
      balanceSun: 250_000_000,
      staked: { energySun: 500_000_000, bandwidthSun: 7_000_000 },
      delegatedOut: { energySun: 3_000_000, bandwidthSun: 1_000_000 },
      delegatedIn: { energySun: 40_000_000, bandwidthSun: 2_000_000 },
    });
    expect(await rpc.account(FACTORY)).toMatchObject({ exists: false, balanceSun: 0, staked: { energySun: 0, bandwidthSun: 0 } });
    expect(await rpc.accountResource(OWNER)).toEqual({
      energyAvailable: 80_000,
      bandwidthAvailable: 500,
      energyLimit: 90_000,
      energyUsed: 10_000,
      netLimit: 50,
      netUsed: 80,
      freeNetLimit: 600,
      freeNetUsed: 100,
    });
    expect(await rpc.contractInfo(FACTORY)).toEqual({ runtimeCode: "6080abcd" });
    expect(await rpc.contractInfo(OWNER)).toBeUndefined();
    expect(await rpc.energyPriceSun()).toBe(100);
    clock += 9 * 60_000;
    expect(await rpc.energyPriceSun()).toBe(100);
    expect(paramCalls).toBe(1);
    clock += 2 * 60_000;
    await rpc.energyPriceSun();
    expect(paramCalls).toBe(2);
    expect(await rpc.latestBlock(true)).toEqual({ number: 61_000_000, timestamp: 1796464800000 });
  });
});

// ---------------------------------------------------------------- build -> verify -> sign -> broadcast

const RAW_HEX =
  "0a028fd82208f763f8ba9621b80140e0bf96ada4345acf01081f12ca010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e74726163741294010a15417e5f4552091a69125d5dfcb7b8c2659029395bdf121541eca9bc828a3005b9a3b909f2cc5c2a54794de05f22643ce3efa9000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05fabababababababababababababababababababababababababababababababab000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f70c3f792ada434900180e1eb17";
const TXID = "ff669a50e7db71857638b4436c25b39ca422cf1c187e8080871471e17a22f583";
const SIGNATURE =
  "32333bbfe84cac887a8c29abbc0774bd05f6d4fe3789676addbe25e4f9b2c03f2bd671992fbdd9a1440a589a4624e5db00c797390729ccfdad90661cd80f6cbf00";
/** flush(destination, 0xabab..ab, token) arguments of the fixture. */
const PARAM = "000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f" + "ab".repeat(32) + "000000000000000000000000eca9bc828a3005b9a3b909f2cc5c2a54794de05f";

describe("build, verify, sign, broadcast", () => {
  const SIG = "flush(address,bytes32,address)";

  it("signs exactly what we asked for and broadcasts it", async () => {
    const { rpc, calls } = rpcWith({
      "/wallet/triggersmartcontract": () => json({ result: { result: true }, transaction: { txID: TXID, raw_data_hex: RAW_HEX, raw_data: { fee_limit: 50_000_000 }, visible: true } }),
      "/wallet/broadcasttransaction": () => json({ result: true, txid: TXID }),
    });
    const signer = new TronSigner(fromHex("00".repeat(31) + "01"));
    const unsigned = await rpc.buildTrigger({ owner: signer.address, contract: FACTORY, selector: SIG, parameter: PARAM, feeLimitSun: 50_000_000 });
    expect(calls[0]!.body).toMatchObject({ owner_address: OWNER, contract_address: FACTORY, function_selector: SIG, parameter: PARAM, fee_limit: 50_000_000, call_value: 0, visible: true });
    const verified = verifyTriggerTx(unsigned, {
      owner: signer.address,
      contract: FACTORY,
      data: new Uint8Array([...selector(SIG), ...fromHex(PARAM)]),
      feeLimitSun: 50_000_000,
      maxFeeLimitSun: 50_000_000,
      now: 1796464753603,
      allowedSelectors: new Set(["3ce3efa9"]), // the fixture is a v1 flush; signing is selector-agnostic
    });
    await rpc.broadcast(signer.sign(verified));
    expect(calls[1]!.path).toBe("/wallet/broadcasttransaction");
    expect(calls[1]!.body).toMatchObject({ txID: TXID, raw_data_hex: RAW_HEX, signature: [SIGNATURE] });
  });

  it("refuses to sign when the node returns another transaction than the one we asked for", async () => {
    const { rpc } = rpcWith({
      // We ask for a 40 TRX fee limit; the node returns the 50 TRX fixture.
      "/wallet/triggersmartcontract": () => json({ result: { result: true }, transaction: { txID: TXID, raw_data_hex: RAW_HEX, raw_data: {}, visible: true } }),
    });
    const unsigned = await rpc.buildTrigger({ owner: OWNER, contract: FACTORY, selector: SIG, parameter: PARAM, feeLimitSun: 40_000_000 });
    const data = new Uint8Array([...selector(SIG), ...fromHex(PARAM)]);
    const base = { owner: OWNER, contract: FACTORY, data, maxFeeLimitSun: 50_000_000, now: 1796464753603, allowedSelectors: new Set(["3ce3efa9"]) };
    expect(() => verifyTriggerTx(unsigned, { ...base, feeLimitSun: 40_000_000 })).toThrow(TxVerificationError);
    // ... or a txID that does not hash from raw_data_hex
    expect(() => verifyTriggerTx({ ...unsigned, txID: "00".repeat(32) }, { ...base, feeLimitSun: 50_000_000 })).toThrow(/txID/);
  });

  it("surfaces a failed build as an error", async () => {
    const { rpc } = rpcWith({
      "/wallet/triggersmartcontract": () => json({ result: { code: "CONTRACT_VALIDATE_ERROR", message: hexText("No contract or not a smart contract") } }),
    });
    await expect(rpc.buildTrigger({ owner: OWNER, contract: FACTORY, selector: SIG, parameter: PARAM, feeLimitSun: 1 })).rejects.toMatchObject({
      code: "CONTRACT_VALIDATE_ERROR",
      message: expect.stringContaining("No contract"),
    });
    await expect(rpc.buildTrigger({ owner: OWNER, contract: FACTORY, selector: SIG, parameter: PARAM, feeLimitSun: 0 })).rejects.toThrow(/fee limit/);
  });

  it("builds a deployment with consume_user_resource_percent 100", async () => {
    const { rpc, calls } = rpcWith({
      "/wallet/deploycontract": () => json({ txID: TXID, raw_data_hex: RAW_HEX, raw_data: {}, visible: true, contract_address: "41de3cd07e63cebc686e0e3ac68a1bf3984509e1fc" }),
    });
    const tx = await rpc.buildDeploy({ owner: OWNER, bytecode: "6080", abi: "[]", name: "TronGateForwarderFactory", feeLimitSun: 1_500_000_000, originEnergyLimit: 10_000_000 });
    expect(tx.contract_address).toBe("41de3cd07e63cebc686e0e3ac68a1bf3984509e1fc");
    expect(calls[0]!.body).toMatchObject({
      owner_address: OWNER,
      bytecode: "6080",
      fee_limit: 1_500_000_000,
      call_value: 0,
      consume_user_resource_percent: 100,
      origin_energy_limit: 10_000_000,
      visible: true,
    });
  });
});
