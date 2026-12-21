import { invoiceChain } from "./chains.js";
import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { InvoiceError } from "./invoices.js";
import { formatAmount } from "./money.js";
import { projectSweepFee, type ProjectRow, type SweepFeePayer } from "./projects.js";
import { FORWARDER_VERSION, forwarderAddress, forwarderSaltForInvoice, type ForwarderTerms } from "./tron/create2.js";
import type { ForwarderChain } from "./tron/forwarder-chain.js";

export interface FactoryRow {
  network: Network;
  address: string;
  implementation: string;
  clone_code_hash: string;
  deploy_tx_id: string | null;
  verified_at: number;
  /** Contract generation. Only FORWARDER_VERSION factories derive addresses or are flushed through. */
  version: number;
}

export interface Requirement {
  id: "fee_payer" | "factory_configured" | "factory_verified" | "fee_wallet" | "destination" | "token" | "fee_collector";
  ok: boolean;
  message: string;
}

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Salt used only to probe the on-chain derivation for a project's wallet (never an invoice's). */
const PROBE_SALT = forwarderSaltForInvoice("requirements-probe");

export const EXCHANGE_NOTICE =
  "Use a wallet you control. Sweeps are sent by a contract, and some exchanges do not credit deposits that come from contracts.";

export interface RequirementsResult {
  ok: boolean;
  factory?: string;
  checks: Requirement[];
}

/** How long a requirements checklist is reused (it reads the chain). */
export const REQUIREMENTS_TTL_MS = 60_000;

/** Owns the forwarder_factories table and the checks around enabling forwarder mode. */
export class ForwarderService {
  private readonly requirementsCache = new Map<string, { at: number; value: RequirementsResult }>();
  private readonly requirementsInFlight = new Map<string, Promise<RequirementsResult>>();

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly chain: ForwarderChain | undefined,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Any registered factory, including v1 ones kept for old invoices. Sync, DB only. */
  factory(network: Network, address: string): FactoryRow | undefined {
    return this.db.prepare("SELECT * FROM forwarder_factories WHERE network = ? AND address = ?").get(network, address) as FactoryRow | undefined;
  }

  /** A factory of the current contract generation: the only kind addresses are derived from and flushed through. */
  current(network: Network, address: string): FactoryRow | undefined {
    const row = this.factory(network, address);
    return row && row.version === FORWARDER_VERSION ? row : undefined;
  }

  /**
   * The fee terms a new invoice of `project` gets. No collector for the network means no fee at all, whatever the
   * project's setting says.
   */
  feeTerms(project: ProjectRow): { collector: string | null; feeToken: string | null; fee: number; payer: SweepFeePayer } {
    const net = this.config.networks[project.network];
    const fee = net.feeCollector ? projectSweepFee(project, this.config) : 0;
    if (fee <= 0 || !net.feeCollector) return { collector: null, feeToken: null, fee: 0, payer: project.sweep_fee_payer };
    return { collector: net.feeCollector, feeToken: net.token.contract, fee, payer: project.sweep_fee_payer };
  }

  factories(): FactoryRow[] {
    return this.db.prepare("SELECT * FROM forwarder_factories ORDER BY network, verified_at").all() as FactoryRow[];
  }

  /** Verifies on-chain and stores the row. Idempotent. */
  async register(network: Network, address: string, deployTxId?: string): Promise<FactoryRow> {
    const existing = this.current(network, address);
    if (existing) {
      if (deployTxId && !existing.deploy_tx_id) {
        this.db.prepare("UPDATE forwarder_factories SET deploy_tx_id = ? WHERE network = ? AND address = ?").run(deployTxId, network, address);
      }
      this.adopt(network, address);
      return this.factory(network, address)!;
    }
    if (!this.chain) throw new Error("No chain access to verify the factory");
    // A v1 row is verified again against this build's artifact: a v1 factory fails here and stays unusable.
    let verified: { implementation: string; cloneCodeHash: string };
    try {
      verified = await this.chain.verifyFactory(network, address);
    } catch (err) {
      if (this.factory(network, address)) {
        throw new Error(
          `${(err as Error).message}. This is a factory of an older contract version: deploy the current one with ` +
            `"npm run admin -- deploy-factory --network ${network} --force" and set FORWARDER_FACTORY_${network.toUpperCase()} to it.`,
        );
      }
      throw err;
    }
    const { implementation, cloneCodeHash } = verified;
    const row: FactoryRow = {
      network,
      address,
      implementation,
      clone_code_hash: cloneCodeHash,
      deploy_tx_id: deployTxId ?? null,
      verified_at: this.now(),
      version: FORWARDER_VERSION,
    };
    this.db
      .prepare(
        `INSERT INTO forwarder_factories (network, address, implementation, clone_code_hash, deploy_tx_id, verified_at, version)
         VALUES (@network, @address, @implementation, @clone_code_hash, @deploy_tx_id, @verified_at, @version)
         ON CONFLICT (network, address) DO UPDATE SET implementation = excluded.implementation, clone_code_hash = excluded.clone_code_hash,
           verified_at = excluded.verified_at, version = excluded.version`,
      )
      .run(row);
    this.log.info({ network, address, implementation, version: FORWARDER_VERSION }, "forwarder factory verified");
    this.adopt(network, address);
    return this.factory(network, address)!;
  }

  /**
   * Moves forwarder-mode projects that still point at an older-generation factory to the network's configured,
   * verified factory. Only the configured factory is adopted, and only for projects whose own factory is unusable;
   * the destination of new invoices stays each project's own wallet.
   */
  private adopt(network: Network, address: string): void {
    if (this.config.networks[network].forwarderFactory !== address) return;
    const res = this.db
      .prepare(
        `UPDATE projects SET forwarder_factory = ?, updated_at = ?
         WHERE deposit_mode = 'forwarder' AND network = ? AND forwarder_factory <> ?
           AND forwarder_factory IN (SELECT address FROM forwarder_factories WHERE network = ? AND version <> ?)`,
      )
      .run(address, this.now(), network, address, network, FORWARDER_VERSION);
    if (res.changes) this.log.info({ network, factory: address, projects: res.changes }, "projects moved from an older factory to the current one");
  }

  /** Configured factories that are not registered yet. */
  missing(): { network: Network; address: string }[] {
    return (Object.keys(this.config.networks) as Network[])
      .map((network) => ({ network, address: this.config.networks[network].forwarderFactory }))
      .filter((f): f is { network: Network; address: string } => Boolean(f.address) && !this.current(f.network, f.address!));
  }

  /** Registers every configured factory that is not in the table yet. Never throws. */
  async refresh(): Promise<void> {
    for (const f of this.missing()) {
      try {
        await this.register(f.network, f.address);
      } catch (err) {
        this.log.error({ err: String(err), network: f.network, factory: f.address }, "forwarder factory could not be verified");
      }
    }
  }

  /** True when `address` is a deposit address this gateway handed out. */
  isDepositAddress(network: Network, address: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM invoices WHERE deposit_mode = 'forwarder' AND network = ? AND pay_address = ? LIMIT 1").get(network, address),
    );
  }

  /**
   * The checklist shown next to the toggle. Enabling the mode requires every check to pass.
   *
   * It costs several chain reads, and those share one rate-limited RPC queue with the watcher and the sweeper, so
   * results are cached per (project, network, wallet, factory) for REQUIREMENTS_TTL_MS and concurrent callers share
   * one computation. `fresh` (an admin enabling the mode) skips the cache but still joins a computation in flight.
   */
  async requirements(project: ProjectRow, opts: { fresh?: boolean } = {}): Promise<RequirementsResult> {
    const key = [project.id, project.network, project.merchant_address, this.config.networks[project.network].forwarderFactory ?? "", project.sweep_fee ?? "", project.sweep_fee_payer].join("|");
    const inFlight = this.requirementsInFlight.get(key);
    if (inFlight) return inFlight;
    const cached = this.requirementsCache.get(key);
    if (!opts.fresh && cached && this.now() - cached.at < REQUIREMENTS_TTL_MS) return cached.value;
    const run = this.computeRequirements(project)
      .then((value) => {
        if (this.requirementsCache.size > 1000) this.requirementsCache.clear();
        this.requirementsCache.set(key, { at: this.now(), value });
        return value;
      })
      .finally(() => this.requirementsInFlight.delete(key));
    this.requirementsInFlight.set(key, run);
    return run;
  }

  private async computeRequirements(project: ProjectRow): Promise<RequirementsResult> {
    const checks: Requirement[] = [];
    const add = (id: Requirement["id"], ok: boolean, message: string) => checks.push({ id, ok, message });
    const net = this.config.networks[project.network];
    const feePayer = invoiceChain(this.config, "tron", project.network)?.feePayer;
    const factoryAddress = net.forwarderFactory;

    add("fee_payer", Boolean(feePayer), feePayer ? `Fee wallet ${feePayer}` : `FEE_PAYER_PRIVATE_KEY is not set on the server for ${project.network}.`);
    add(
      "factory_configured",
      Boolean(factoryAddress),
      factoryAddress ? `Factory ${factoryAddress}` : `No forwarder factory for ${project.network}. Set FORWARDER_FACTORY_${project.network.toUpperCase()}.`,
    );

    let factory: FactoryRow | undefined;
    if (factoryAddress) {
      try {
        factory = this.current(project.network, factoryAddress) ?? (await this.register(project.network, factoryAddress));
        add("factory_verified", true, "The factory's on-chain code matches the committed contracts.");
      } catch (err) {
        add("factory_verified", false, `Factory verification failed: ${(err as Error).message}`);
      }
    } else {
      add("factory_verified", false, "No factory to verify.");
    }

    if (feePayer && this.chain) {
      try {
        const fw = await this.chain.feeWallet(project.network);
        const warnings: string[] = [];
        if (fw.level === "low") warnings.push(`balance is low (${trx(fw.balanceSun)} TRX)`);
        if (fw.tokenBalance > 0n) warnings.push("it holds the payment token: move these funds out, this wallet's key is on the server");
        if (!fw.exists || fw.level === "empty") {
          add("fee_wallet", false, `The fee wallet has ${trx(fw.balanceSun)} TRX on ${project.network}. Send it TRX for sweep fees.`);
        } else {
          add("fee_wallet", true, warnings.length ? `Fee wallet ready, but ${warnings.join("; ")}.` : `Fee wallet holds ${trx(fw.balanceSun)} TRX.`);
        }
      } catch (err) {
        add("fee_wallet", false, `Could not read the fee wallet: ${(err as Error).message}`);
      }
    } else {
      add("fee_wallet", false, "No fee wallet.");
    }

    const wallet = project.merchant_address;
    const forbidden = new Map<string, string>([[net.token.contract, "the token contract"]]);
    if (feePayer) forbidden.set(feePayer, "the fee wallet");
    if (net.feeCollector) forbidden.set(net.feeCollector, "the operator's fee collector");
    if (factoryAddress) forbidden.set(factoryAddress, "the factory");
    if (factory) forbidden.set(factory.implementation, "the forwarder logic contract");
    if (forbidden.has(wallet)) {
      add("destination", false, `The project wallet is ${forbidden.get(wallet)}. Use a wallet you control.`);
    } else if (this.isDepositAddress(project.network, wallet)) {
      add("destination", false, "The project wallet is a deposit address of this gateway.");
    } else if (factory && this.chain) {
      try {
        // Probed with the fee terms a new invoice of this project would get.
        const { collector, feeToken, fee } = this.feeTerms(project);
        const terms: ForwarderTerms = { destination: wallet, collector, feeToken, fee: BigInt(fee), salt: PROBE_SALT };
        const onChain = await this.chain.forwarderAddressOnChain({ network: project.network, factory: factory.address, ...terms });
        const local = forwarderAddress({ factory: factory.address, cloneCodeHash: factory.clone_code_hash, ...terms });
        add("destination", onChain === local, onChain === local ? "Deposit addresses for this wallet derive correctly." : "On-chain and local deposit addresses differ.");
      } catch (err) {
        add("destination", false, `Could not check the address derivation: ${(err as Error).message}`);
      }
    } else {
      add("destination", false, "Needs a verified factory.");
    }

    if (factory && this.chain) {
      try {
        await this.chain.balances({ network: project.network, factory: factory.address, token: net.token.contract, holders: [wallet], solid: true });
        add("token", true, `${net.token.symbol} (${net.token.contract}) answers balanceOf.`);
      } catch (err) {
        add("token", false, `The token contract did not answer: ${(err as Error).message}`);
      }
    } else {
      add("token", false, "Needs a verified factory.");
    }

    // Sweep fee: informational unless the collector is unusable. No collector simply means no fee.
    const collector = net.feeCollector;
    const fee = this.feeTerms(project);
    const amount = `${formatAmount(fee.fee, net.token.decimals)} ${net.token.symbol}`;
    if (!collector) {
      add("fee_collector", true, "No fee collector is configured (FEE_COLLECTOR_ADDRESS): sweeps are free for this project.");
    } else if (collector === feePayer || collector === factoryAddress || collector === factory?.implementation || this.isDepositAddress(project.network, collector)) {
      add("fee_collector", false, "The fee collector is the fee wallet, a contract of this gateway or one of its deposit addresses. Use a separate wallet.");
    } else if (fee.fee === 0) {
      add("fee_collector", true, `Fee collector ${collector}. This project's sweep fee is 0.`);
    } else {
      add("fee_collector", true, `Each invoice pays a ${amount} network fee to ${collector} (${fee.payer === "customer" ? "added to what the customer pays" : "deducted from what the wallet receives"}).`);
    }

    return { ok: checks.every((c) => c.ok), factory: factory?.address, checks };
  }

  /**
   * Allocates the deposit address for a new invoice, with the fee terms bound into it. Sync, DB only. Fails closed:
   * no address is ever derived from a factory of another contract generation.
   */
  allocate(
    project: ProjectRow,
    invoiceId: string,
  ): { payAddress: string; factory: string; salt: string; destination: string; version: number; collector: string | null; feeToken: string | null; fee: number; payer: SweepFeePayer } {
    const factory = project.forwarder_factory ? this.current(project.network, project.forwarder_factory) : undefined;
    if (!factory) {
      throw new InvoiceError("Deposit addresses are unavailable for this project right now. Try again shortly.", 503, "forwarder_unavailable");
    }
    const salt = forwarderSaltForInvoice(invoiceId);
    const destination = project.merchant_address;
    const { collector, feeToken, fee, payer } = this.feeTerms(project);
    if (collector !== null && (collector === destination || collector === invoiceChain(this.config, "tron", project.network)?.feePayer)) {
      throw new InvoiceError("The fee collector is misconfigured for this project. Deposit addresses are unavailable.", 503, "forwarder_unavailable");
    }
    const payAddress = forwarderAddress({ factory: factory.address, cloneCodeHash: factory.clone_code_hash, destination, collector, feeToken, fee: BigInt(fee), salt });
    return { payAddress, factory: factory.address, salt, destination, version: factory.version, collector, feeToken, fee, payer };
  }
}

const trx = (sun: number) => formatAmount(sun, 6);
