/**
 * HD mode sweeps (issue #19): plan and run the moves that empty one deposit address into its project wallet.
 *
 * The deposit address holds USDT and no TRX. The fee wallet (account 0 of the same mnemonic) pays for the sweep:
 *
 *   delegate strategy: [activate] -> DelegateResource(ENERGY) -> token transfer -> UnDelegateResource
 *   top-up strategy:   TRX top-up (activates too) -> token transfer -> return leftover TRX to the fee wallet
 *
 * Activation is needed because a TRC-20 receipt does not create a TRON account, and DelegateResource requires an
 * activated receiver. The 1 sun sent to activate stays at the address: returning it would cost more than it is worth. The planner is pure; the runner builds each step on the chain port, has the signer sign it
 * (the signer re-checks every step against its own policy) and broadcasts it, one step at a time.
 *
 * Money is integer: sun and base units only, BigInt where a product can pass 2^53.
 */
import type { SignedTx, UnsignedTx } from "./rpc.js";

/** Sun sent to activate an address that will be lent energy. The sender also pays the 1 TRX account creation fee. */
export const ACTIVATION_SUN = 1;
/** Smallest DelegateResource balance the network accepts. */
export const MIN_DELEGATION_SUN = 1_000_000;
/** Energy margin over the dry run, as in the forwarder sweeper (13/10). */
export const ENERGY_MARGIN_NUM = 13n;
export const ENERGY_MARGIN_DEN = 10n;

export interface HdDeposit {
  /** Account of the mnemonic that owns this project (1 and up). */
  account: number;
  index: number;
  address: string;
  /** Whether the address is an activated TRON account already. */
  activated: boolean;
}

export interface HdPlanInput {
  deposit: HdDeposit;
  /** Project wallet: the only place the token may go. */
  destination: string;
  token: string;
  /** Token base units at the deposit address. */
  amount: bigint;
  /** Energy of the transfer, from a dry run with owner = deposit address. */
  energy: number;
  energyPriceSun: number;
  feeWallet: {
    address: string;
    balanceSun: number;
    /** getcandelegatedmaxsize for ENERGY, in sun of stake. */
    delegatableEnergySun: number;
  };
  /** getaccountresource: TotalEnergyLimit and TotalEnergyWeight (weight in whole TRX). */
  network: { totalEnergyLimit: number; totalEnergyWeight: number };
  /** Hard caps (config). The signer enforces its own copy of these. */
  caps: { maxDelegateSun: number; maxTopupSun: number; maxFeeLimitSun: number };
}

export type HdStep =
  | { kind: "activate"; from: string; to: string; amountSun: number }
  | { kind: "delegate"; from: string; to: string; balanceSun: number }
  | { kind: "topup"; from: string; to: string; amountSun: number }
  | { kind: "transfer"; from: string; token: string; to: string; amount: bigint; feeLimitSun: number }
  | { kind: "undelegate"; from: string; to: string; balanceSun: number }
  /** Sends the deposit address's whole TRX balance (read when the step runs, at most maxSun) to the fee wallet. */
  | { kind: "return"; from: string; to: string; maxSun: number };

export interface HdSweepPlan {
  strategy: "delegate" | "topup";
  deposit: HdDeposit;
  destination: string;
  steps: HdStep[];
  /** TRX the fee wallet burns or sends at most, for the cost line (activation fee included). */
  maxTrxSpentSun: number;
}

export class HdPlanError extends Error {
  override name = "HdPlanError";
  constructor(
    message: string,
    readonly code: "nothing_to_sweep" | "fee_limit" | "no_funds" | "bad_input",
  ) {
    super(message);
  }
}

/** Mainnet account creation fee (developers.tron.network/docs/account), plus 0.1 TRX when no bandwidth is staked. */
export const ACCOUNT_CREATION_FEE_SUN = 1_100_000;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Energy with the margin applied, rounded up. */
export function energyWithMargin(energy: number): bigint {
  return ceilDiv(BigInt(energy) * ENERGY_MARGIN_NUM, ENERGY_MARGIN_DEN);
}

/**
 * Stake (sun) that yields at least `energy` energy: energy = stakeSun / 1e6 * totalEnergyLimit / totalEnergyWeight.
 * Never below the 1 TRX minimum.
 */
export function stakeForEnergy(energy: bigint, totalEnergyLimit: number, totalEnergyWeight: number): number {
  if (!(totalEnergyLimit > 0) || !(totalEnergyWeight > 0)) throw new HdPlanError("network energy totals missing", "bad_input");
  const sun = ceilDiv(energy * BigInt(totalEnergyWeight) * 1_000_000n, BigInt(totalEnergyLimit));
  const out = sun < BigInt(MIN_DELEGATION_SUN) ? BigInt(MIN_DELEGATION_SUN) : sun;
  if (out > BigInt(Number.MAX_SAFE_INTEGER)) throw new HdPlanError("stake out of range", "bad_input");
  return Number(out);
}

export function planHdSweep(p: HdPlanInput): HdSweepPlan {
  if (p.amount <= 0n) throw new HdPlanError("nothing to sweep", "nothing_to_sweep");
  if (!Number.isSafeInteger(p.energy) || p.energy <= 0) throw new HdPlanError("dry-run energy missing", "bad_input");
  if (!Number.isSafeInteger(p.energyPriceSun) || p.energyPriceSun <= 0) throw new HdPlanError("energy price missing", "bad_input");
  if (p.destination === p.deposit.address || p.destination === p.feeWallet.address) {
    throw new HdPlanError("destination must be the project wallet", "bad_input");
  }

  const energy = energyWithMargin(p.energy);
  const burnSun = energy * BigInt(p.energyPriceSun);
  if (burnSun > BigInt(p.caps.maxFeeLimitSun)) {
    throw new HdPlanError(`the transfer needs up to ${burnSun} sun of energy, above the fee limit ${p.caps.maxFeeLimitSun}`, "fee_limit");
  }
  // Fee limit of the transfer: what the energy would cost if burned. With delegated energy nothing is burned.
  const feeLimitSun = Math.max(Number(burnSun), 1_000_000);
  const fw = p.feeWallet.address;
  const dep = p.deposit.address;
  const creation = p.deposit.activated ? 0 : ACCOUNT_CREATION_FEE_SUN;

  const stake = stakeForEnergy(energy, p.network.totalEnergyLimit, p.network.totalEnergyWeight);
  if (stake <= p.feeWallet.delegatableEnergySun && stake <= p.caps.maxDelegateSun) {
    const steps: HdStep[] = [];
    if (!p.deposit.activated) steps.push({ kind: "activate", from: fw, to: dep, amountSun: ACTIVATION_SUN });
    steps.push({ kind: "delegate", from: fw, to: dep, balanceSun: stake });
    steps.push({ kind: "transfer", from: dep, token: p.token, to: p.destination, amount: p.amount, feeLimitSun });
    steps.push({ kind: "undelegate", from: fw, to: dep, balanceSun: stake });
    const spent = creation + (p.deposit.activated ? 0 : ACTIVATION_SUN);
    if (spent > p.feeWallet.balanceSun) throw new HdPlanError("the fee wallet cannot pay the activation", "no_funds");
    return { strategy: "delegate", deposit: p.deposit, destination: p.destination, steps, maxTrxSpentSun: spent };
  }

  // No stake to lend: send TRX for the energy. The top-up also activates the address.
  const topup = Number(burnSun);
  if (topup > p.caps.maxTopupSun) throw new HdPlanError(`top-up ${topup} sun is above the cap ${p.caps.maxTopupSun}`, "fee_limit");
  if (topup + creation > p.feeWallet.balanceSun) throw new HdPlanError("the fee wallet cannot pay the top-up", "no_funds");
  return {
    strategy: "topup",
    deposit: p.deposit,
    destination: p.destination,
    steps: [
      { kind: "topup", from: fw, to: dep, amountSun: topup },
      { kind: "transfer", from: dep, token: p.token, to: p.destination, amount: p.amount, feeLimitSun },
      { kind: "return", from: dep, to: fw, maxSun: topup },
    ],
    maxTrxSpentSun: topup + creation,
  };
}

// ------------------------------------------------------------------ running a plan

/** What the runner needs from the chain. Build methods return UNTRUSTED node-built transactions. */
export interface HdChain {
  buildTrxTransfer(from: string, to: string, amountSun: number): Promise<UnsignedTx>;
  buildDelegate(from: string, receiver: string, balanceSun: number): Promise<UnsignedTx>;
  buildUndelegate(from: string, receiver: string, balanceSun: number): Promise<UnsignedTx>;
  buildTokenTransfer(from: string, token: string, to: string, amount: bigint, feeLimitSun: number): Promise<UnsignedTx>;
  broadcast(tx: SignedTx): Promise<void>;
  /** Resolves when the transaction is in a block; rejects if it failed or was dropped. */
  waitConfirmed(txId: string): Promise<void>;
  trxBalanceSun(address: string): Promise<number>;
  /** Free bandwidth the address has left today (TRON gives every activated account 600 a day). */
  freeBandwidth(address: string): Promise<number>;
  /** Sun burned per bandwidth point when the free allowance is used up (1,000 on mainnet). */
  bandwidthPriceSun(): Promise<number>;
}

/**
 * Bandwidth a transaction uses: its serialized size once signed, plus the 64 bytes java-tron reserves for the result.
 * raw (with its 3-byte field header) + one 65-byte signature (with its 2-byte header) + 64.
 */
export function bandwidthOf(rawLength: number): number {
  return rawLength + 3 + 67 + 64;
}

/** Leftover TRX below this is not worth a transaction; it stays at the address. */
export const MIN_RETURN_SUN = 1_000;

/** The signer as the runner sees it: it gets the plan step and the node-built transaction, and checks both. */
export interface HdStepSigner {
  signStep(plan: HdSweepPlan, step: HdStep, tx: UnsignedTx, opts?: { returnAmountSun?: number }): SignedTx;
}

export interface HdSweepResult {
  txIds: { kind: HdStep["kind"]; txId: string }[];
  returnedSun: number;
}

/**
 * Runs the plan step by step. If the token transfer fails, the runner still takes the delegated energy back
 * (or returns the top-up) before it rethrows, so no stake is left lent out.
 */
export async function runHdSweep(plan: HdSweepPlan, chain: HdChain, signer: HdStepSigner): Promise<HdSweepResult> {
  const result: HdSweepResult = { txIds: [], returnedSun: 0 };
  const send = async (step: HdStep, tx: UnsignedTx, opts?: { returnAmountSun?: number }) => {
    const signed = signer.signStep(plan, step, tx, opts);
    await chain.broadcast(signed);
    await chain.waitConfirmed(signed.txID);
    result.txIds.push({ kind: step.kind, txId: signed.txID });
  };
  const cleanup = plan.steps.filter((s) => s.kind === "undelegate" || s.kind === "return");
  let failure: unknown;

  for (const step of plan.steps) {
    if (step.kind === "undelegate" || step.kind === "return") continue;
    try {
      switch (step.kind) {
        case "activate":
        case "topup":
          await send(step, await chain.buildTrxTransfer(step.from, step.to, step.amountSun));
          break;
        case "delegate":
          await send(step, await chain.buildDelegate(step.from, step.to, step.balanceSun));
          break;
        case "transfer":
          await send(step, await chain.buildTokenTransfer(step.from, step.token, step.to, step.amount, step.feeLimitSun));
          break;
      }
    } catch (err) {
      failure = err;
      break;
    }
  }

  const delegated = result.txIds.some((t) => t.kind === "delegate");
  const toppedUp = result.txIds.some((t) => t.kind === "topup");
  for (const step of cleanup) {
    if (step.kind === "undelegate" && delegated) {
      await send(step, await chain.buildUndelegate(step.from, step.to, step.balanceSun));
    } else if (step.kind === "return" && toppedUp) {
      const r = await returnableTx(chain, step);
      if (r) {
        await send(step, r.tx, { returnAmountSun: r.amount });
        result.returnedSun = r.amount;
      }
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

/**
 * The return transaction for a top-up's leftover TRX. The token transfer used most of the address's 600 free bandwidth,
 * so the return often has to burn TRX for its own bandwidth: the amount sent is the balance minus that burn. The size
 * depends on the amount's varint length, so it is rebuilt until it is stable.
 */
async function returnableTx(chain: HdChain, step: Extract<HdStep, { kind: "return" }>): Promise<{ tx: UnsignedTx; amount: number } | undefined> {
  const balance = Math.min(await chain.trxBalanceSun(step.from), step.maxSun);
  if (balance < MIN_RETURN_SUN) return undefined;
  const free = await chain.freeBandwidth(step.from);
  const price = await chain.bandwidthPriceSun();
  let amount = balance;
  for (let i = 0; i < 4; i++) {
    const tx = await chain.buildTrxTransfer(step.from, step.to, amount);
    const bw = bandwidthOf(tx.raw_data_hex.length / 2);
    const want = Math.min(step.maxSun, bw <= free ? balance : balance - bw * price);
    if (want < MIN_RETURN_SUN) return undefined;
    if (want === amount) return { tx, amount };
    amount = want;
  }
  return undefined;
}
