/**
 * HD address book (issue #19): one deposit address per invoice, from the project's account xpub.
 *
 * Index allocation is one UPDATE ... RETURNING inside an IMMEDIATE transaction, so two connections (two gateway
 * processes on one database) serialize on SQLite's write lock and never get the same index. The counter only grows
 * (a trigger enforces it) and rows are never deleted, so an index is not reused after an invoice is deleted, a
 * transaction rolls back, or the process restarts: a rolled-back allocation leaves a gap, never a repeat.
 */
import type { Network } from "./config.js";
import type { DB } from "./db.js";
import { MAX_HD_INDEX, hdDepositAddress, parseAccountXpub } from "./tron/hd.js";

export interface HdAccountRow {
  project_id: string;
  network: Network;
  account: number;
  xpub: string;
  next_index: number;
  created_at: number;
}

export interface HdAddress {
  projectId: string;
  index: number;
  address: string;
}

export class HdAddressError extends Error {
  override name = "HdAddressError";
}

export class HdAddressBook {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Binds a project to an account of the mnemonic. The xpub must be the account key m/44'/195'/<account>' (the signer
   * prints it); an xprv or any other depth is refused. A project is bound once and never rebound.
   */
  register(projectId: string, network: Network, account: number, xpub: string): HdAccountRow {
    const key = parseAccountXpub(xpub);
    if ((key.index & 0x7fffffff) !== account) throw new HdAddressError("The xpub belongs to another account number");
    const existing = this.account(projectId);
    if (existing) {
      if (existing.xpub === xpub.trim() && existing.account === account && existing.network === network) return existing;
      throw new HdAddressError("This project already has an HD account");
    }
    try {
      this.db
        .prepare(`INSERT INTO hd_accounts (project_id, network, account, xpub, next_index, created_at) VALUES (?, ?, ?, ?, 0, ?)`)
        .run(projectId, network, account, xpub.trim(), this.now());
    } catch (err) {
      if ((err as { code?: string }).code?.startsWith("SQLITE_CONSTRAINT")) {
        throw new HdAddressError("That account or xpub is already used by another project");
      }
      throw err;
    }
    return this.account(projectId)!;
  }

  account(projectId: string): HdAccountRow | undefined {
    return this.db.prepare(`SELECT * FROM hd_accounts WHERE project_id = ?`).get(projectId) as HdAccountRow | undefined;
  }

  /** Hands out the next index of the project and records its address. Never returns an index twice. */
  allocate(projectId: string, invoiceId: string | null = null): HdAddress {
    const run = this.db.transaction((): HdAddress => {
      const row = this.db
        .prepare(
          `UPDATE hd_accounts SET next_index = next_index + 1
           WHERE project_id = ? AND next_index <= ?
           RETURNING next_index - 1 AS idx, xpub`,
        )
        .get(projectId, MAX_HD_INDEX) as { idx: number; xpub: string } | undefined;
      if (!row) {
        if (!this.account(projectId)) throw new HdAddressError("The project has no HD account");
        throw new HdAddressError("The project's HD account has no indexes left");
      }
      const address = hdDepositAddress(row.xpub, row.idx);
      this.db
        .prepare(`INSERT INTO hd_addresses (project_id, idx, address, invoice_id, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(projectId, row.idx, address, invoiceId, this.now());
      return { projectId, index: row.idx, address };
    });
    // IMMEDIATE takes the write lock before reading, so concurrent allocators queue (busy_timeout) instead of racing.
    return run.immediate();
  }

  /** The recorded address for (project, index), e.g. for the sweeper and the signer's plan. */
  lookup(projectId: string, index: number): HdAddress | undefined {
    const row = this.db.prepare(`SELECT address FROM hd_addresses WHERE project_id = ? AND idx = ?`).get(projectId, index) as
      | { address: string }
      | undefined;
    return row && { projectId, index, address: row.address };
  }

  byAddress(address: string): (HdAddress & { invoiceId: string | null }) | undefined {
    const row = this.db.prepare(`SELECT project_id, idx, invoice_id FROM hd_addresses WHERE address = ?`).get(address) as
      | { project_id: string; idx: number; invoice_id: string | null }
      | undefined;
    return row && { projectId: row.project_id, index: row.idx, address, invoiceId: row.invoice_id };
  }
}
