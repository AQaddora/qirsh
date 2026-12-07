/**
 * The payer wallet: store credit from overpayments.
 *
 * When a customer pays more than an invoice asked for, the extra lands in the store's wallet like the rest. It used
 * to be a "refund due" the merchant had to send back on-chain. Now it becomes a balance in the customer's name (the
 * address they paid from) at that store: the ledger here says the store owes it. The customer proves control of
 * the address by signing a challenge in TronLink (src/tron/message.ts), then spends the balance at the next
 * checkout of that store or asks for a withdrawal. A withdrawal is sent by the store (a TRC-20 transfer signed by
 * the project wallet in the dashboard, verified and broadcast here); the network fee comes out of the balance.
 *
 * Nothing here holds or moves funds by itself: this is bookkeeping between a store and its customers.
 */
import { randomBytes } from "node:crypto";
import { walletWithdrawFee, type Config, type Network } from "./config.js";
import type { DB } from "./db.js";
import { newId } from "./ids.js";
import { InvoiceError, type InvoiceRow, type InvoiceService } from "./invoices.js";
import { formatAmount, parseAmount } from "./money.js";
import type { ProjectRow, ProjectService } from "./projects.js";
import { isValidTronAddress } from "./tron/address.js";
import { verifyMessageV2 } from "./tron/message.js";
import type { SignedTx, UnsignedTx } from "./tron/rpc.js";
import { TronRpcError } from "./tron/rpc.js";
import { recoverSignerAddress } from "./tron/signer.js";
import { TxVerificationError, verifyTriggerTx } from "./tron/tx.js";
import { transferCallData, TRANSFER_SELECTORS, type WithdrawalChain } from "./tron/withdraw-chain.js";

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export type EntryKind = "overpayment" | "payment" | "withdrawal" | "withdrawal_fee" | "reversal";
export type WithdrawalStatus = "requested" | "broadcast" | "sent" | "failed" | "rejected" | "cancelled";

export interface AccountRow {
  id: string;
  project_id: string;
  network: Network;
  token_contract: string;
  address: string;
  balance: number;
  created_at: number;
  updated_at: number;
}

export interface EntryRow {
  id: string;
  account_id: string;
  kind: EntryKind;
  amount: number;
  balance_after: number;
  invoice_id: string | null;
  withdrawal_id: string | null;
  note: string | null;
  created_at: number;
}

export interface WithdrawalRow {
  id: string;
  account_id: string;
  project_id: string;
  network: Network;
  address: string;
  to_address: string;
  amount: number;
  fee: number;
  net: number;
  status: WithdrawalStatus;
  tx_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  broadcast_at: number | null;
  sent_at: number | null;
}

const MIN = 60_000;
/** A challenge must be signed within this time. */
export const CHALLENGE_TTL_MS = 10 * MIN;
/** A signed-in payer session lasts this long. */
export const SESSION_TTL_MS = 30 * MIN;
/** A broadcast transfer the solidity node still does not know after this long is treated as dropped. */
const BROADCAST_TIMEOUT_MS = 30 * MIN;

export class WalletService {
  private readonly challenges = new Map<string, { address: string; message: string; expiresAt: number }>();
  private readonly sessions = new Map<string, { address: string; expiresAt: number }>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly invoices: InvoiceService,
    private readonly projects: ProjectService,
    private readonly chain: WithdrawalChain | undefined,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.config.wallet.enabled;
  }

  // ------------------------------------------------------------------ ledger

  /**
   * On `invoice.paid`: what arrived above what was due on-chain becomes the sender's balance at the store. Once per
   * invoice. Simulated payments and transfers from the store's own addresses credit nothing.
   */
  creditOverpayment(inv: InvoiceRow): EntryRow | undefined {
    if (!this.enabled || inv.status !== "paid" || inv.amount_paid == null) return undefined;
    const surplus = inv.amount_paid - inv.wallet_applied - inv.amount_due;
    if (surplus <= 0) return undefined;
    const project = this.projects.get(inv.project_id);
    const from = inv.from_address;
    if (!project || !isValidTronAddress(from) || from === inv.pay_address || from === project.merchant_address) return undefined;
    // A deposit address paid by several senders: the surplus is not one person's money. Left to the merchant.
    const senders = (
      this.db.prepare("SELECT COUNT(DISTINCT from_address) AS n FROM transfers WHERE invoice_id = ? AND confirmed = 1").get(inv.id) as { n: number }
    ).n;
    if (senders > 1) {
      this.log.warn({ invoiceId: inv.id, senders, surplus }, "overpayment from several senders is not credited automatically");
      return undefined;
    }
    return this.db.transaction(() => {
      const already = this.db.prepare("SELECT 1 FROM wallet_entries WHERE invoice_id = ? AND kind = 'overpayment'").get(inv.id);
      if (already) return undefined;
      const account = this.accountFor({ ...project, network: inv.network }, inv.token_contract, from);
      const entry = this.post(account, "overpayment", surplus, { invoiceId: inv.id });
      this.log.info({ invoiceId: inv.id, address: from, amount: surplus }, "overpayment credited to the payer's wallet");
      return entry;
    })();
  }

  /** The payer's balance at a store, in the token of `network` (the project's current one unless an invoice says otherwise). */
  balance(project: Pick<ProjectRow, "id" | "network">, address: string, tokenContract = this.config.networks[project.network].token.contract): number {
    const row = this.db
      .prepare("SELECT balance FROM wallet_accounts WHERE project_id = ? AND network = ? AND token_contract = ? AND address = ?")
      .get(project.id, project.network, tokenContract, address) as { balance: number } | undefined;
    return row?.balance ?? 0;
  }

  /** Every customer balance at a store on its current network and token, largest first. */
  accounts(project: Pick<ProjectRow, "id" | "network">): AccountRow[] {
    return this.db
      .prepare("SELECT * FROM wallet_accounts WHERE project_id = ? AND network = ? AND token_contract = ? AND balance > 0 ORDER BY balance DESC, created_at")
      .all(project.id, project.network, this.config.networks[project.network].token.contract) as AccountRow[];
  }

  /** A payer's accounts across stores (only ones that ever had a credit). */
  accountsFor(address: string): AccountRow[] {
    return this.db.prepare("SELECT * FROM wallet_accounts WHERE address = ? ORDER BY created_at").all(address) as AccountRow[];
  }

  entries(projectId: string, address: string): EntryRow[] {
    return this.db
      .prepare(
        `SELECT e.* FROM wallet_entries e JOIN wallet_accounts a ON a.id = e.account_id
         WHERE a.project_id = ? AND a.address = ? ORDER BY e.created_at, e.rowid`,
      )
      .all(projectId, address) as EntryRow[];
  }

  entriesFor(address: string, limit = 200): (EntryRow & { project_id: string })[] {
    return this.db
      .prepare(
        `SELECT e.*, a.project_id FROM wallet_entries e JOIN wallet_accounts a ON a.id = e.account_id
         WHERE a.address = ? ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?`,
      )
      .all(address, limit) as (EntryRow & { project_id: string })[];
  }

  private accountFor(project: Pick<ProjectRow, "id" | "network">, tokenContract: string, address: string): AccountRow {
    const existing = this.db
      .prepare("SELECT * FROM wallet_accounts WHERE project_id = ? AND network = ? AND token_contract = ? AND address = ?")
      .get(project.id, project.network, tokenContract, address) as AccountRow | undefined;
    if (existing) return existing;
    const now = this.now();
    const row: AccountRow = { id: newId("wa"), project_id: project.id, network: project.network, token_contract: tokenContract, address, balance: 0, created_at: now, updated_at: now };
    this.db
      .prepare(
        `INSERT INTO wallet_accounts (id, project_id, network, token_contract, address, balance, created_at, updated_at)
         VALUES (@id, @project_id, @network, @token_contract, @address, @balance, @created_at, @updated_at)`,
      )
      .run(row);
    return row;
  }

  /** Appends a ledger entry and moves the balance. Must run inside a transaction. Throws on an overdraft. */
  private post(account: AccountRow, kind: EntryKind, amount: number, ref: { invoiceId?: string; withdrawalId?: string; note?: string } = {}): EntryRow {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new Error("wallet: entry amount must be a non-zero integer");
    const current = (this.db.prepare("SELECT balance FROM wallet_accounts WHERE id = ?").get(account.id) as { balance: number }).balance;
    const after = current + amount;
    if (after < 0) throw new InvoiceError("Not enough balance.", 400, "insufficient_balance");
    const now = this.now();
    const entry: EntryRow = {
      id: newId("we"),
      account_id: account.id,
      kind,
      amount,
      balance_after: after,
      invoice_id: ref.invoiceId ?? null,
      withdrawal_id: ref.withdrawalId ?? null,
      note: ref.note ?? null,
      created_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO wallet_entries (id, account_id, kind, amount, balance_after, invoice_id, withdrawal_id, note, created_at)
         VALUES (@id, @account_id, @kind, @amount, @balance_after, @invoice_id, @withdrawal_id, @note, @created_at)`,
      )
      .run(entry);
    this.db.prepare("UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE id = ?").run(after, now, account.id);
    return entry;
  }

  // ------------------------------------------------------------------ proving control of an address

  /** A one-time text for the payer to sign. Shown by TronLink as is. */
  challenge(address: string): { nonce: string; message: string; expires_at: string } {
    this.sweep();
    const nonce = randomBytes(16).toString("hex");
    const expiresAt = this.now() + CHALLENGE_TTL_MS;
    const message = [
      `${this.config.brand.name} wallet`,
      "",
      "Sign to prove you control this address. This does not send a transaction and costs nothing.",
      "",
      `Site: ${this.config.publicUrl}`,
      `Address: ${address}`,
      `Nonce: ${nonce}`,
      `Issued: ${new Date(this.now()).toISOString()}`,
    ].join("\n");
    this.challenges.set(nonce, { address, message, expiresAt });
    return { nonce, message, expires_at: new Date(expiresAt).toISOString() };
  }

  /** Spends a challenge: a valid signature by `address` over its text opens a session. */
  openSession(address: string, nonce: string, signature: string): { token: string; expires_at: string } | undefined {
    this.sweep();
    const ch = this.challenges.get(nonce);
    if (!ch || ch.address !== address) return undefined;
    if (!verifyMessageV2(ch.message, signature, address)) return undefined;
    // Spent on success only: a wrong signature does not burn the challenge the wallet is still signing.
    this.challenges.delete(nonce);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + SESSION_TTL_MS;
    this.sessions.set(token, { address, expiresAt });
    return { token, expires_at: new Date(expiresAt).toISOString() };
  }

  sessionAddress(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const s = this.sessions.get(token);
    if (!s) return undefined;
    if (s.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return undefined;
    }
    return s.address;
  }

  private sweep() {
    const now = this.now();
    for (const [k, v] of this.challenges) if (v.expiresAt <= now) this.challenges.delete(k);
    for (const [k, v] of this.sessions) if (v.expiresAt <= now) this.sessions.delete(k);
  }

  // ------------------------------------------------------------------ paying from the wallet

  /** What the checkout can offer: the payer's balance at this store and how much of it this invoice can take. */
  offer(inv: InvoiceRow, address: string) {
    const balance = this.balance({ id: inv.project_id, network: inv.network }, address, inv.token_contract);
    const { amount, full } = this.invoices.walletApplicable(inv, balance);
    const d = this.decimals(inv.network);
    return {
      balance: formatAmount(balance, d),
      applicable: formatAmount(amount, d),
      /** What would still be due on-chain after applying it. */
      remaining: formatAmount(full ? 0 : inv.amount_due - amount, d),
      full,
    };
  }

  /** Debits the balance and applies it to the invoice, in one transaction. 409 when nothing can be applied. */
  applyToInvoice(inv: InvoiceRow, address: string): InvoiceRow {
    const project = this.projects.get(inv.project_id);
    if (!project) throw new InvoiceError("Invoice not found.", 404, "not_found");
    return this.db.transaction(() => {
      const scope = { id: inv.project_id, network: inv.network };
      const balance = this.balance(scope, address, inv.token_contract);
      const { amount } = this.invoices.walletApplicable(this.invoices.get(inv.id)!, balance);
      if (amount <= 0) throw new InvoiceError("Nothing from the wallet can be applied to this invoice.", 409, "wallet_not_applicable");
      const account = this.accountFor(scope, inv.token_contract, address);
      this.post(account, "payment", -amount, { invoiceId: inv.id });
      const updated = this.invoices.applyWalletCredit(inv.id, amount, address);
      this.log.info({ invoiceId: inv.id, address, amount, paid: updated.status === "paid" }, "wallet credit applied to an invoice");
      return updated;
    })();
  }

  // ------------------------------------------------------------------ withdrawals

  withdrawFee(network: Network): number {
    return walletWithdrawFee(this.config, network);
  }

  quote(project: ProjectRow, amountText: string, address: string) {
    const d = this.decimals(project.network);
    const amount = parseAmount(amountText, d);
    const fee = this.withdrawFee(project.network);
    return {
      amount: formatAmount(amount, d),
      fee: formatAmount(fee, d),
      net: formatAmount(Math.max(0, amount - fee), d),
      currency: this.config.networks[project.network].token.symbol,
      balance: formatAmount(this.balance(project, address), d),
    };
  }

  /** The payer asks for `amount` of their balance; the fee comes out of it and the rest is sent to `toAddress`. */
  requestWithdrawal(project: ProjectRow, address: string, toAddress: string, amountText: string): WithdrawalRow {
    const d = this.decimals(project.network);
    const amount = parseAmount(amountText, d);
    const fee = this.withdrawFee(project.network);
    if (!isValidTronAddress(toAddress)) throw new InvoiceError("Enter a valid TRON address (T...).", 400, "invalid_request");
    if (toAddress === project.merchant_address) throw new InvoiceError("That is the store's own wallet.", 400, "invalid_request");
    if (amount <= fee) throw new InvoiceError(`The amount must be more than the ${formatAmount(fee, d)} network fee.`, 400, "amount_too_small");
    return this.db.transaction(() => {
      if (amount > this.balance(project, address)) throw new InvoiceError("Not enough balance.", 400, "insufficient_balance");
      const account = this.accountFor(project, this.config.networks[project.network].token.contract, address);
      const now = this.now();
      const row: WithdrawalRow = {
        id: newId("wd"),
        account_id: account.id,
        project_id: project.id,
        network: project.network,
        address,
        to_address: toAddress,
        amount,
        fee,
        net: amount - fee,
        status: "requested",
        tx_id: null,
        error: null,
        created_at: now,
        updated_at: now,
        broadcast_at: null,
        sent_at: null,
      };
      this.db
        .prepare(
          `INSERT INTO wallet_withdrawals (id, account_id, project_id, network, address, to_address, amount, fee, net, status, tx_id, error, created_at, updated_at, broadcast_at, sent_at)
           VALUES (@id, @account_id, @project_id, @network, @address, @to_address, @amount, @fee, @net, @status, @tx_id, @error, @created_at, @updated_at, @broadcast_at, @sent_at)`,
        )
        .run(row);
      this.post(account, "withdrawal", -row.net, { withdrawalId: row.id });
      if (fee > 0) this.post(account, "withdrawal_fee", -fee, { withdrawalId: row.id });
      this.log.info({ withdrawalId: row.id, address, to: toAddress, amount, fee }, "withdrawal requested");
      return row;
    })();
  }

  getWithdrawal(id: string): WithdrawalRow | undefined {
    return this.db.prepare("SELECT * FROM wallet_withdrawals WHERE id = ?").get(id) as WithdrawalRow | undefined;
  }

  withdrawalsFor(address: string, limit = 100): WithdrawalRow[] {
    return this.db.prepare("SELECT * FROM wallet_withdrawals WHERE address = ? ORDER BY created_at DESC LIMIT ?").all(address, limit) as WithdrawalRow[];
  }

  withdrawalsOf(projectId: string, limit = 200): WithdrawalRow[] {
    return this.db
      .prepare(
        `SELECT * FROM wallet_withdrawals WHERE project_id = ?
         ORDER BY CASE status WHEN 'requested' THEN 0 WHEN 'broadcast' THEN 1 ELSE 2 END, created_at DESC LIMIT ?`,
      )
      .all(projectId, limit) as WithdrawalRow[];
  }

  /** The payer takes a request back. Only while the store has not sent it. */
  cancelWithdrawal(id: string, address: string): WithdrawalRow {
    return this.db.transaction(() => {
      const w = this.getWithdrawal(id);
      if (!w || w.address !== address) throw new InvoiceError("Withdrawal not found.", 404, "not_found");
      if (w.status !== "requested") throw new InvoiceError(`This withdrawal is ${w.status}.`, 409, "invalid_state");
      return this.close(w, "cancelled", null);
    })();
  }

  /** The store declines a request; the balance comes back. */
  rejectWithdrawal(project: ProjectRow, id: string, reason: string | undefined): WithdrawalRow {
    return this.db.transaction(() => {
      const w = this.getWithdrawal(id);
      if (!w || w.project_id !== project.id) throw new InvoiceError("Withdrawal not found.", 404, "not_found");
      if (w.status !== "requested") throw new InvoiceError(`This withdrawal is ${w.status}.`, 409, "invalid_state");
      return this.close(w, "rejected", reason ?? null);
    })();
  }

  /** Ends a withdrawal without a transfer and returns amount + fee to the balance. Inside a transaction. */
  private close(w: WithdrawalRow, status: "cancelled" | "rejected" | "failed", error: string | null): WithdrawalRow {
    const now = this.now();
    const res = this.db
      .prepare("UPDATE wallet_withdrawals SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status IN ('requested','broadcast')")
      .run(status, error, now, w.id);
    if (res.changes === 0) return this.getWithdrawal(w.id)!;
    const account = this.db.prepare("SELECT * FROM wallet_accounts WHERE id = ?").get(w.account_id) as AccountRow;
    this.post(account, "reversal", w.amount, { withdrawalId: w.id, note: status });
    this.log.info({ withdrawalId: w.id, status, error }, "withdrawal closed, balance returned");
    return this.getWithdrawal(w.id)!;
  }

  private expectation(project: ProjectRow, w: WithdrawalRow) {
    const token = this.config.networks[project.network].token.contract;
    const feeLimitSun = this.config.forwarder.sweepFeeLimitSun;
    return { owner: project.merchant_address, contract: token, data: transferCallData(w.to_address, w.net), feeLimitSun, maxFeeLimitSun: feeLimitSun, now: this.now(), allowedSelectors: TRANSFER_SELECTORS };
  }

  /**
   * Builds the TRC-20 transfer for the merchant to sign. The node's bytes are checked against what we asked for
   * before they are shown to TronLink, so a lying node cannot get the merchant to sign something else.
   */
  async prepareWithdrawal(project: ProjectRow, id: string): Promise<{ withdrawal: WithdrawalRow; tx: UnsignedTx; expires_at: string }> {
    const w = this.getWithdrawal(id);
    if (!w || w.project_id !== project.id) throw new InvoiceError("Withdrawal not found.", 404, "not_found");
    if (w.status !== "requested") throw new InvoiceError(`This withdrawal is ${w.status}.`, 409, "invalid_state");
    if (!this.chain) throw new InvoiceError("Withdrawals are unavailable on this server.", 503, "unavailable");
    const expect = this.expectation(project, w);
    const built = await this.chain.buildTokenTransfer({
      network: project.network,
      owner: project.merchant_address,
      token: expect.contract,
      to: w.to_address,
      amount: BigInt(w.net),
      feeLimitSun: expect.feeLimitSun,
      data: expect.data,
    });
    const verified = verifyTriggerTx(built, expect);
    return { withdrawal: w, tx: { txID: verified.txID, raw_data_hex: verified.raw_data_hex, raw_data: built.raw_data, visible: true }, expires_at: new Date(verified.expiration).toISOString() };
  }

  /** Takes the merchant-signed transaction, checks it is ours and theirs, and broadcasts it. */
  async submitWithdrawal(project: ProjectRow, id: string, signed: SignedTx): Promise<WithdrawalRow> {
    const w = this.getWithdrawal(id);
    if (!w || w.project_id !== project.id) throw new InvoiceError("Withdrawal not found.", 404, "not_found");
    if (w.status !== "requested") throw new InvoiceError(`This withdrawal is ${w.status}.`, 409, "invalid_state");
    if (!this.chain) throw new InvoiceError("Withdrawals are unavailable on this server.", 503, "unavailable");
    let txId: string;
    try {
      txId = verifyTriggerTx(signed, this.expectation(project, w)).txID;
    } catch (err) {
      if (err instanceof TxVerificationError) throw new InvoiceError(`The transaction is not the withdrawal we prepared: ${err.message}`, 400, "tx_mismatch");
      throw err;
    }
    const signature = Array.isArray(signed.signature) && typeof signed.signature[0] === "string" ? signed.signature[0] : undefined;
    let signer: string | undefined;
    try {
      signer = signature ? recoverSignerAddress(txId, signature) : undefined;
    } catch {
      signer = undefined;
    }
    if (signer !== project.merchant_address) throw new InvoiceError("The signature is not from this project's wallet.", 400, "wrong_signer");
    // Claim the withdrawal before the node call: a cancel, a reject or a second submit racing the broadcast must
    // lose, or the payer could be paid on-chain and refunded at the same time.
    const now = this.now();
    const claimed = this.db
      .prepare("UPDATE wallet_withdrawals SET status = 'broadcast', tx_id = ?, broadcast_at = ?, updated_at = ? WHERE id = ? AND status = 'requested'")
      .run(txId, now, now, id);
    if (claimed.changes === 0) throw new InvoiceError(`This withdrawal is ${this.getWithdrawal(id)?.status ?? "gone"}.`, 409, "invalid_state");
    try {
      await this.chain.broadcast(project.network, { txID: txId, raw_data: signed.raw_data, raw_data_hex: signed.raw_data_hex, visible: true, signature: [signature!] });
    } catch (err) {
      if (err instanceof TronRpcError && !err.retryable) {
        // The node refused it outright: nothing is in flight, the merchant can try again.
        this.db
          .prepare("UPDATE wallet_withdrawals SET status = 'requested', tx_id = NULL, broadcast_at = NULL, updated_at = ? WHERE id = ? AND status = 'broadcast' AND tx_id = ?")
          .run(this.now(), id, txId);
        throw new InvoiceError(`The network refused the transaction: ${err.message}`, 502, "broadcast_failed");
      }
      // Fate unknown (timeout, busy node): stays `broadcast`; poll() settles it, or returns the balance after 30 minutes.
      this.log.warn({ withdrawalId: id, txId, err: (err as Error).message }, "withdrawal broadcast outcome unknown");
      throw new InvoiceError("The network did not answer. The withdrawal is being followed; do not send it again.", 502, "broadcast_unknown");
    }
    this.log.info({ withdrawalId: id, txId }, "withdrawal broadcast");
    return this.getWithdrawal(id)!;
  }

  /**
   * Credit applied to an invoice that expired unpaid goes back to the payer once the invoice can no longer settle
   * (an hour after expiry, the late-settlement window). Until then a transfer sent in time still settles it with
   * the credit counted.
   */
  returnExpiredCredits(): number {
    let n = 0;
    for (const inv of this.invoices.expiredWithWalletCredit()) {
      this.db.transaction(() => {
        // The account the credit was taken from: the invoice's "payment" entry.
        const account = this.db
          .prepare("SELECT a.* FROM wallet_entries e JOIN wallet_accounts a ON a.id = e.account_id WHERE e.invoice_id = ? AND e.kind = 'payment'")
          .get(inv.id) as AccountRow | undefined;
        if (!account) {
          this.log.error({ invoiceId: inv.id }, "expired invoice holds wallet credit with no payment entry");
          return;
        }
        if (!this.invoices.clearWalletCredit(inv.id)) return;
        this.post(account, "reversal", inv.wallet_applied, { invoiceId: inv.id, note: "expired" });
        n++;
      })();
    }
    if (n) this.log.info({ count: n }, "wallet credit of expired invoices returned");
    return n;
  }

  /** Follows broadcast withdrawals to their end (sent, or failed with the balance returned), and returns expired credit. */
  async poll(): Promise<void> {
    try {
      this.returnExpiredCredits();
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "could not return expired wallet credit");
    }
    if (!this.chain) return;
    const open = this.db.prepare("SELECT * FROM wallet_withdrawals WHERE status = 'broadcast'").all() as WithdrawalRow[];
    for (const w of open) {
      try {
        const status = await this.chain.transferStatus(w.network, w.tx_id!);
        const now = this.now();
        if (status.state === "success") {
          this.db.prepare("UPDATE wallet_withdrawals SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND status = 'broadcast'").run(now, now, w.id);
          this.log.info({ withdrawalId: w.id, txId: w.tx_id }, "withdrawal sent");
        } else if (status.state === "failed") {
          this.db.transaction(() => this.close(w, "failed", status.reason))();
        } else if (status.state === "unknown" && (w.broadcast_at ?? w.updated_at) < now - BROADCAST_TIMEOUT_MS) {
          this.db.transaction(() => this.close(w, "failed", "The transaction was not found on chain."))();
        }
      } catch (err) {
        this.log.warn({ withdrawalId: w.id, err: (err as Error).message }, "could not read a withdrawal's status");
      }
    }
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.poll(), Math.max(this.config.pollIntervalMs, 10_000));
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ------------------------------------------------------------------ JSON

  private decimals(network: Network) {
    return this.config.networks[network].token.decimals;
  }

  accountToJson(a: AccountRow) {
    const project = this.projects.get(a.project_id);
    const net = this.config.networks[a.network];
    return {
      project_id: a.project_id,
      store: project?.name ?? null,
      network: a.network === "mainnet" ? "tron" : `tron-${a.network}`,
      currency: net.token.symbol,
      address: a.address,
      balance: formatAmount(a.balance, net.token.decimals),
      withdraw_fee: formatAmount(this.withdrawFee(a.network), net.token.decimals),
      updated_at: iso(a.updated_at),
    };
  }

  entryToJson(e: EntryRow & { project_id?: string }, network: Network) {
    const d = this.decimals(network);
    const inv = e.invoice_id ? this.invoices.get(e.invoice_id) : undefined;
    return {
      id: e.id,
      project_id: e.project_id,
      kind: e.kind,
      amount: formatAmount(e.amount, d),
      balance_after: formatAmount(e.balance_after, d),
      invoice: inv ? { id: inv.id, description: inv.description, order_id: inv.order_id ?? inv.order_ref } : null,
      withdrawal_id: e.withdrawal_id,
      note: e.note,
      created_at: iso(e.created_at),
    };
  }

  withdrawalToJson(w: WithdrawalRow) {
    const net = this.config.networks[w.network];
    const d = net.token.decimals;
    return {
      id: w.id,
      project_id: w.project_id,
      store: this.projects.get(w.project_id)?.name ?? null,
      address: w.address,
      to_address: w.to_address,
      amount: formatAmount(w.amount, d),
      fee: formatAmount(w.fee, d),
      net: formatAmount(w.net, d),
      currency: net.token.symbol,
      status: w.status,
      tx_id: w.tx_id,
      tx_url: w.tx_id ? `${net.explorerTxUrl}${w.tx_id}` : null,
      error: w.error,
      created_at: iso(w.created_at),
      updated_at: iso(w.updated_at),
      sent_at: iso(w.sent_at),
    };
  }
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
