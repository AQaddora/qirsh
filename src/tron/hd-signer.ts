/**
 * HD mode, private half (issue #19). The only code that turns the mnemonic into keys.
 *
 * It holds the mnemonic's root key in a #private field and signs one sweep step at a time. For every step it:
 *   1. re-derives the deposit address from (account, index) and requires it to match the plan,
 *   2. checks the step against its OWN policy (project wallet and token per account, caps), not the server's word,
 *   3. has tx.ts rebuild the node-built transaction byte for byte (verifySystemTx / verifyHdTokenTransfer),
 *   4. derives the one key that owns the transaction, signs, checks the signature recovers, and wipes the key.
 *
 * There is no method that returns a private key, a child xprv, the seed or the mnemonic, and no method that signs
 * anything other than a verified step. This is the second signing path next to TronSigner; AGENTS.md names both.
 * It belongs in the signer process (or with whatever holds the vault), never inside the gateway server.
 */
import { inspect } from "node:util";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { encodeAddress, encodeUint, fromHex, selector, toHex, concatBytes } from "./abi.js";
import { addressFromPublicKey } from "./address.js";
import { FEE_WALLET_ACCOUNT, HdKeyError, addressFromCompressedPublicKey, checkAccount, checkIndex, hdAccountPath, hdAddressPath } from "./hd.js";
import type { HdStep, HdStepSigner, HdSweepPlan } from "./hd-sweep.js";
import type { SignedTx, UnsignedTx } from "./rpc.js";
import { isVerifiedTx, verifiedOwner, verifyHdTokenTransfer, verifySystemTx, type VerifiedTx } from "./tx.js";

export interface HdProjectPolicy {
  /** The project wallet: the only address this account's deposits may pay. */
  wallet: string;
  /** The token contract (USDT) its deposits hold. */
  token: string;
}

export interface HdSignerPolicy {
  /** Per account (1 and up): where its deposits may go. An account not listed here cannot be swept at all. */
  projects: ReadonlyMap<number, HdProjectPolicy>;
  caps: {
    /** TRX sent to activate an address. */
    maxActivationSun: number;
    /** TRX top-up for energy, and the most a deposit address may return. */
    maxTopupSun: number;
    /** Stake lent (or taken back) per delegation. */
    maxDelegateSun: number;
    /** Fee limit of the token transfer. */
    maxFeeLimitSun: number;
  };
}

export class HdSignerError extends Error {
  override name = "HdSignerError";
}

const TRANSFER_SELECTOR = selector("transfer(address,uint256)");

/** ABI call data for transfer(to, amount). */
export function tokenTransferData(to: string, amount: bigint): Uint8Array {
  return concatBytes(TRANSFER_SELECTOR, encodeAddress(to), encodeUint(amount));
}

export class HdSigner implements HdStepSigner {
  readonly #root: HDKey;
  readonly #policy: HdSignerPolicy;
  readonly #now: () => number;
  /** Fee wallet: m/44'/195'/0'/0/0. */
  readonly feeWallet: string;

  constructor(mnemonic: string, policy: HdSignerPolicy, opts: { now?: () => number } = {}) {
    if (typeof mnemonic !== "string" || !validateMnemonic(mnemonic.trim().normalize("NFKD"), wordlist)) {
      // Never echo the input.
      throw new HdSignerError("HdSigner: the mnemonic is not a valid BIP-39 English phrase");
    }
    const seed = mnemonicToSeedSync(mnemonic.trim().normalize("NFKD"));
    try {
      this.#root = HDKey.fromMasterSeed(seed);
    } finally {
      seed.fill(0);
    }
    for (const [account, p] of policy.projects) {
      checkAccount(account);
      if (account === FEE_WALLET_ACCOUNT) throw new HdSignerError("HdSigner: account 0 is the fee wallet, not a project");
      if (!p.wallet || !p.token) throw new HdSignerError(`HdSigner: account ${account} needs a wallet and a token`);
    }
    for (const [name, v] of Object.entries(policy.caps)) {
      if (!Number.isSafeInteger(v) || v <= 0) throw new HdSignerError(`HdSigner: cap ${name} must be a positive integer`);
    }
    this.#policy = { projects: new Map(policy.projects), caps: { ...policy.caps } };
    this.#now = opts.now ?? Date.now;
    this.feeWallet = this.#address(FEE_WALLET_ACCOUNT, 0);
  }

  /** The account-level xpub the server stores for a project. Public data, but it reveals every address of the account. */
  xpub(account: number): string {
    checkAccount(account);
    if (account === FEE_WALLET_ACCOUNT) throw new HdSignerError("HdSigner: account 0 is the fee wallet");
    return this.#root.derive(hdAccountPath(account)).publicExtendedKey;
  }

  #address(account: number, index: number): string {
    const child = this.#root.derive(hdAddressPath(account, index));
    try {
      return addressFromCompressedPublicKey(child.publicKey!);
    } finally {
      child.wipePrivateData();
    }
  }

  signStep(plan: HdSweepPlan, step: HdStep, tx: UnsignedTx, opts: { returnAmountSun?: number } = {}): SignedTx {
    if (!plan.steps.includes(step)) throw new HdSignerError("HdSigner: the step is not part of the plan");
    const { account, index, address } = plan.deposit;
    checkAccount(account);
    checkIndex(index);
    const project = this.#policy.projects.get(account);
    if (!project || account === FEE_WALLET_ACCOUNT) throw new HdSignerError(`HdSigner: account ${account} is not an HD project here`);
    const deposit = this.#address(account, index);
    if (deposit !== address) throw new HdSignerError("HdSigner: the deposit address does not match its account and index");

    const caps = this.#policy.caps;
    const fw = this.feeWallet;
    const now = this.#now();
    const need = (ok: boolean, why: string) => {
      if (!ok) throw new HdSignerError(`HdSigner: ${why}`);
    };

    let verified: VerifiedTx;
    let owner: { account: number; index: number; address: string };
    switch (step.kind) {
      case "activate":
      case "topup": {
        need(step.from === fw && step.to === deposit, "a top-up goes from the fee wallet to this deposit address only");
        const cap = step.kind === "activate" ? caps.maxActivationSun : caps.maxTopupSun;
        verified = verifySystemTx(tx, { tx: { kind: "trx", owner: fw, to: deposit, amountSun: step.amountSun }, maxSun: cap, now });
        owner = { account: FEE_WALLET_ACCOUNT, index: 0, address: fw };
        break;
      }
      case "delegate":
      case "undelegate": {
        need(step.from === fw && step.to === deposit, "energy is lent from the fee wallet to this deposit address only");
        verified = verifySystemTx(tx, {
          tx: { kind: step.kind, owner: fw, receiver: deposit, balanceSun: step.balanceSun },
          maxSun: caps.maxDelegateSun,
          now,
        });
        owner = { account: FEE_WALLET_ACCOUNT, index: 0, address: fw };
        break;
      }
      case "transfer": {
        need(step.from === deposit, "a token transfer must come from the deposit address");
        need(step.to === project.wallet && plan.destination === project.wallet, "the destination is not this project's wallet");
        need(step.token === project.token, "the token is not this project's token");
        need(typeof step.amount === "bigint" && step.amount > 0n, "the amount must be positive base units");
        verified = verifyHdTokenTransfer(tx, {
          owner: deposit,
          contract: project.token,
          data: tokenTransferData(project.wallet, step.amount),
          feeLimitSun: step.feeLimitSun,
          maxFeeLimitSun: caps.maxFeeLimitSun,
          now,
        });
        owner = { account, index, address: deposit };
        break;
      }
      case "return": {
        need(step.from === deposit && step.to === fw, "leftover TRX goes back to the fee wallet only");
        const amount = opts.returnAmountSun;
        need(typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 && amount <= step.maxSun, "bad return amount");
        verified = verifySystemTx(tx, {
          tx: { kind: "trx", owner: deposit, to: fw, amountSun: amount! },
          maxSun: Math.min(step.maxSun, caps.maxTopupSun),
          now,
        });
        owner = { account, index, address: deposit };
        break;
      }
      default:
        throw new HdSignerError("HdSigner: unknown step");
    }
    need(isVerifiedTx(verified) && verifiedOwner(verified) === owner.address, "the verified transaction has another owner");
    return this.#sign(verified, owner);
  }

  #sign(tx: VerifiedTx, owner: { account: number; index: number; address: string }): SignedTx {
    const hash = sha256(fromHex(tx.raw_data_hex));
    if (toHex(hash) !== tx.txID.toLowerCase()) throw new HdSignerError("HdSigner: txID does not match raw_data_hex");
    const child = this.#root.derive(hdAddressPath(owner.account, owner.index));
    try {
      if (!child.privateKey || addressFromCompressedPublicKey(child.publicKey!) !== owner.address) {
        throw new HdKeyError("HdSigner: derived key does not own the transaction");
      }
      const sig = secp256k1.sign(hash, child.privateKey, { lowS: true });
      const recovered = addressFromPublicKey(sig.recoverPublicKey(hash).toRawBytes(false));
      if (recovered !== owner.address) throw new HdSignerError("HdSigner: signature does not recover to the owner");
      const signature = toHex(sig.toCompactRawBytes()) + sig.recovery.toString(16).padStart(2, "0");
      return { txID: tx.txID, raw_data: tx.raw_data, raw_data_hex: tx.raw_data_hex, visible: true, signature: [signature] };
    } finally {
      child.wipePrivateData();
    }
  }

  toJSON(): string {
    return `[HdSigner fee wallet ${this.feeWallet}]`;
  }

  [inspect.custom](): string {
    return this.toJSON();
  }
}
