import { Wallet, randomBytes, hexlify, formatEther, parseEther, keccak256, ZeroAddress, toQuantity } from "ethers";
import { validAmount } from "./amount.js";

const $ = (id) => document.getElementById(id);
const wallet = () => new Wallet(hexlify(randomBytes(32)));
const payer = wallet(),
  treasury = wallet();
const chainId = 78756;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isHash = (h) => /^0x[a-f0-9]{64}$/i.test(h);
let deposit,
  invoice,
  payment,
  sweep,
  claim,
  busy = false,
  en = false,
  swept = false;
let message = ["请先领取测试币，再创建订单。", "Claim tokens, then create an invoice."];
const t = (cn, eng) => (en ? eng : cn);
const say = (...args) => {
  $("message").textContent = t(...(message = args));
};
const statuses = { pending: ["待付款", "Pending"], paid: ["已付款", "Paid"], expired: ["已过期", "Expired"] };
const labels = [...document.querySelectorAll("[data-en]")].map((el) => [el, el.textContent]);
function render() {
  const pending = invoice?.status === "pending";
  $("status").textContent = t(...(statuses[invoice?.status] ?? ["未创建", "No invoice"]));
  $("claim").disabled = busy;
  $("create").disabled = busy || (!!invoice && !swept && invoice.status !== "expired");
  $("amount").disabled = $("create").disabled;
  $("pay").disabled = busy || !pending || !!payment || !!$("txHash").value.trim();
  $("check").disabled = busy || !invoice;
  $("verify").disabled = busy || !pending || !isHash($("txHash").value.trim());
  $("sweep").disabled = busy || invoice?.status !== "paid" || invoice.events !== 1 || !!sweep;
  $("events").textContent = invoice?.events ?? 0;
  $("address").textContent = deposit?.address ?? "—";
  $("invoiceId").textContent = invoice?.id ?? "—";
  $("due").textContent = invoice?.amount_due ?? "—";
  for (const [id, h] of Object.entries({ claimTx: claim, payTx: invoice?.tx_id || payment, sweepTx: sweep })) {
    $(id).hidden = !isHash(h);
    if (isHash(h)) $(id).href = "https://blockscan-test.stapleport.com/tx/" + h;
  }
}
$("lang").onclick = () => {
  en = !en;
  document.documentElement.lang = en ? "en" : "zh-CN";
  $("lang").textContent = en ? "中文" : "EN";
  for (const [el, cn] of labels) el.textContent = t(cn, el.dataset.en);
  say(...message);
  render();
};
$("txHash").oninput = render;
$("payer").textContent = payer.address;
$("treasury").textContent = treasury.address;
for (const id of ["address", "payer", "treasury"])
  $(id).onclick = async () => {
    if ($(id).textContent === "—" || busy) return;
    try {
      await navigator.clipboard.writeText($(id).textContent);
      say("地址已复制。", "Address copied.");
    } catch {
      say("请手动复制地址。", "Copy the address manually.");
    }
  };
async function post(url, body) {
  const headers = { "content-type": "application/json" };
  if (url.startsWith("/")) headers["x-qirsh"] = "sp-testnet";
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(new URL(url, location.href).hostname + " HTTP " + res.status);
  return res.json();
}
async function rpc(method, params = []) {
  const data = await post("https://rpc-test.stapleport.com", { jsonrpc: "2.0", method, params, id: 1 });
  if (data.error) throw new Error(method + " " + data.error.message);
  return data.result;
}
async function network() {
  if (BigInt(await rpc("eth_chainId")) !== BigInt(chainId)) throw new Error("Expected SP Testnet 78756");
}
const balance = async (w) => BigInt(await rpc("eth_getBalance", [w.address, "latest"]));
async function balances() {
  const [a, b] = await Promise.all([balance(payer), balance(treasury)]);
  $("balance").textContent = formatEther(a);
  $("received").textContent = formatEther(b);
}
async function confirmed(hash) {
  for (let i = 0; i < 30; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt?.transactionHash?.toLowerCase() === hash.toLowerCase()) {
      if (receipt.status === "0x1") return;
      if (receipt.status === "0x0") {
        if (hash === payment) payment = null;
        if (hash === sweep) sweep = null;
        if (hash === claim) claim = null;
        throw new Error(t("交易执行失败。", "Transaction reverted."));
      }
    }
    await pause(1000);
  }
  throw new Error(t("回执未返回，请稍后重新查询，勿重复打款。", "Receipt pending. Check again without paying twice."));
}
async function transfer(from, to, amount) {
  const [funds, price, nonce, code] = await Promise.all([
    balance(from),
    rpc("eth_gasPrice"),
    rpc("eth_getTransactionCount", [from.address, "pending"]),
    rpc("eth_getCode", [to.address, "latest"]),
  ]);
  const gasPrice = BigInt(price) * 2n,
    gasLimit = 21000n,
    fee = gasPrice * gasLimit;
  const value = amount ?? funds - fee;
  if (value <= 0n || funds < value + fee)
    throw new Error(t("余额不足，请先领币并预留 Gas。", "Insufficient funds including gas. Claim tokens first."));
  if (
    code !== "0x" ||
    BigInt(
      await rpc("eth_estimateGas", [
        { from: from.address, to: to.address, value: toQuantity(value), gasPrice: toQuantity(gasPrice) },
      ]),
    ) > gasLimit
  )
    throw new Error("Unexpected SP transfer gas");
  const raw = await from.signTransaction({
    type: 0,
    chainId,
    nonce: Number(BigInt(nonce)),
    gasLimit,
    gasPrice,
    to: to.address,
    value,
  });
  const hash = keccak256(raw);
  if (from === payer) payment = hash;
  else sweep = hash;
  render();
  if ((await rpc("eth_sendRawTransaction", [raw])) !== hash) throw new Error("Unexpected transaction hash");
  await confirmed(hash);
}
async function check(hash) {
  invoice = await post("/check", { id: invoice.id, hash });
  if (sweep && !swept) {
    await confirmed(sweep);
    swept = true;
  }
  await balances();
  if (invoice.status === "paid") {
    if (!invoice.events) return say("已付款，回调待确认，请稍后查询。", "Paid. Check again for webhook delivery.");
    if (invoice.events !== 1) return say("回调数量异常，暂停归集。", "Unexpected webhook count. Sweep disabled.");
    if (swept) return say("已归集至商户钱包，Gas 从订单余额扣除。", "Swept to merchant wallet after gas.");
    return say("Qirsh 已确认付款并验签回调，可以归集。", "Payment and webhook signature verified. Ready to sweep.");
  }
  if (invoice.status === "expired") return say("订单已过期，请重新创建。", "Invoice expired. Create a new one.");
  if (hash)
    return say(
      "尚未匹配，请核对交易、地址和精确应付金额。",
      "No match yet. Check the transaction, address and exact amount.",
    );
  say("暂无付款交易。外部钱包打款后请填交易哈希验款。", "No payment submitted. For external payments enter the hash.");
}
function action(id, fn) {
  $(id).onclick = async () => {
    if (busy) return;
    busy = true;
    render();
    say("正在连接 SP 测试链…", "Connecting to SP Testnet…");
    try {
      await network();
      await fn();
    } catch (e) {
      say("操作未完成 · " + e.message, "Action incomplete · " + e.message);
    } finally {
      busy = false;
      render();
    }
  };
}
let claiming = false;
action("claim", async () => {
  say("正在领取测试币，等待链上确认…", "Claiming test tokens. Waiting for confirmation…");
  if (!claiming) {
    const data = await post("https://faucet.stapleport.com/v1/claim", {
      chainId,
      asset: ZeroAddress,
      target: payer.address,
    });
    if (!isHash(data.txHash)) throw new Error(t("领币失败，请稍后重试。", "Faucet unavailable. Retry later."));
    claim = data.txHash;
    claiming = true;
    render();
  }
  try {
    await confirmed(claim);
  } finally {
    if (!claim) claiming = false;
  }
  claiming = false;
  await balances();
  say("测试币已到账。", "Test tokens received.");
});
action("create", async () => {
  const amount = $("amount").value.trim();
  if (!validAmount(amount))
    throw new Error(t("请输入 0.01 至 99，最多 6 位小数。", "Enter 0.01 to 99 with up to six decimals."));
  const next = wallet();
  const inv = await post("/invoices", { address: next.address, amount });
  if (inv.pay_address !== next.address.toLowerCase() || inv.chain !== "sp-testnet") throw new Error("Invalid invoice");
  invoice = inv;
  deposit = next;
  payment = sweep = null;
  swept = false;
  $("txHash").value = "";
  say(
    "Qirsh 已加上识别尾数，点击打款会自动发送精确金额。",
    "Qirsh adds a unique suffix. Pay to send the exact amount.",
  );
});
action("pay", async () => {
  invoice = await post("/check", { id: invoice.id });
  if (invoice.status !== "pending") return check();
  say("正在向订单地址打款，等待 Qirsh 验款…", "Sending payment and waiting for Qirsh verification…");
  await transfer(payer, deposit, parseEther(invoice.amount_due));
  await check(payment);
});
action("check", async () => {
  if (payment && invoice.status === "pending") await confirmed(payment);
  await check(payment || $("txHash").value.trim() || undefined);
});
action("verify", () => check($("txHash").value.trim()));
action("sweep", async () => {
  say("正在从订单地址归集至商户钱包…", "Sweeping funds to the merchant wallet…");
  await transfer(deposit, treasury);
  swept = true;
  await check();
});
if (!navigator.language.toLowerCase().startsWith("zh")) $("lang").click();
say(...message);
render();
$("balance").textContent = $("received").textContent = "0";
