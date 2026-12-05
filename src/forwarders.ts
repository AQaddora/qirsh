import type { Config, Network } from "./config.js";
import type { DB } from "./db.js";
import { InvoiceError } from "./invoices.js";
import { formatAmount } from "./money.js";
import type { ProjectRow } from "./projects.js";
import { forwarderAddress, forwarderSaltForInvoice } from "./tron/create2.js";
import type { ForwarderChain } from "./tron/forwarder-chain.js";

export interface FactoryRow {
  network: Network;
  address: string;
  implementation: string;
  clone_code_hash: string;
  deploy_tx_id: string | null;
  verified_at: number;
}

export interface Requirement {
  id: "fee_payer" | "factory_configured" | "factory_verified" | "fee_wallet" | "destination" | "token";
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

  /** Sync, DB only. Used by invoice creation. */
  factory(network: Network, address: string): FactoryRow | undefined {
    return this.db.prepare("SELECT * FROM forwarder_factories WHERE network = ? AND address = ?").get(network, address) as FactoryRow | undefined;
  }

  factories(): FactoryRow[] {
    return this.db.prepare("SELECT * FROM forwarder_factories ORDER BY network, verified_at").all() as FactoryRow[];
  }

  /** Verifies on-chain and stores the row. Idempotent. */
  async register(network: Network, address: string, deployTxId?: string): Promise<FactoryRow> {
    const existing = this.factory(network, address);
    if (existing) {
      if (deployTxId && !existing.deploy_tx_id) {
        this.db.prepare("UPDATE forwarder_factories SET deploy_tx_id = ? WHERE network = ? AND address = ?").run(deployTxId, network, address);
      }
      return this.factory(network, address)!;
    }
    if (!this.chain) throw new Error("No chain access to verify the factory");
    const { implementation, cloneCodeHash } = await this.chain.verifyFactory(network, address);
    const row: FactoryRow = {
      network,
      address,
      implementation,
      clone_code_hash: cloneCodeHash,
      deploy_tx_id: deployTxId ?? null,
      verified_at: this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO forwarder_factories (network, address, implementation, clone_code_hash, deploy_tx_id, verified_at)
         VALUES (@network, @address, @implementation, @clone_code_hash, @deploy_tx_id, @verified_at) ON CONFLICT DO NOTHING`,
      )
      .run(row);
    this.log.info({ network, address, implementation }, "forwarder factory verified");
    return this.factory(network, address)!;
  }

  /** Configured factories that are not registered yet. */
  missing(): { network: Network; address: string }[] {
    return (Object.keys(this.config.networks) as Network[])
      .map((network) => ({ network, address: this.config.networks[network].forwarderFactory }))
      .filter((f): f is { network: Network; address: string } => Boolean(f.address) && !this.factory(f.network, f.address!));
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
    const key = [project.id, project.network, project.merchant_address, this.config.networks[project.network].forwarderFactory ?? ""].join("|");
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
    const feePayer = this.config.forwarder.feePayer?.address;
    const factoryAddress = net.forwarderFactory;

    add("fee_payer", Boolean(feePayer), feePayer ? `Fee wallet ${feePayer}` : "FEE_PAYER_PRIVATE_KEY is not set on the server.");
    add(
      "factory_configured",
      Boolean(factoryAddress),
      factoryAddress ? `Factory ${factoryAddress}` : `No forwarder factory for ${project.network}. Set FORWARDER_FACTORY_${project.network.toUpperCase()}.`,
    );

    let factory: FactoryRow | undefined;
    if (factoryAddress) {
      try {
        factory = this.factory(project.network, factoryAddress) ?? (await this.register(project.network, factoryAddress));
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
    if (factoryAddress) forbidden.set(factoryAddress, "the factory");
    if (factory) forbidden.set(factory.implementation, "the forwarder logic contract");
    if (forbidden.has(wallet)) {
      add("destination", false, `The project wallet is ${forbidden.get(wallet)}. Use a wallet you control.`);
    } else if (this.isDepositAddress(project.network, wallet)) {
      add("destination", false, "The project wallet is a deposit address of this gateway.");
    } else if (factory && this.chain) {
      try {
        const onChain = await this.chain.forwarderAddressOnChain({ network: project.network, factory: factory.address, destination: wallet, salt: PROBE_SALT });
        const local = forwarderAddress({ factory: factory.address, cloneCodeHash: factory.clone_code_hash, destination: wallet, salt: PROBE_SALT });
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

    return { ok: checks.every((c) => c.ok), factory: factory?.address, checks };
  }

  /** Allocates the deposit address for a new invoice. Sync, DB only. Fails closed. */
  allocate(project: ProjectRow, invoiceId: string): { payAddress: string; factory: string; salt: string; destination: string } {
    const factory = project.forwarder_factory ? this.factory(project.network, project.forwarder_factory) : undefined;
    if (!factory) {
      throw new InvoiceError("Deposit addresses are unavailable for this project right now. Try again shortly.", 503, "forwarder_unavailable");
    }
    const salt = forwarderSaltForInvoice(invoiceId);
    const destination = project.merchant_address;
    const payAddress = forwarderAddress({ factory: factory.address, cloneCodeHash: factory.clone_code_hash, destination, salt });
    return { payAddress, factory: factory.address, salt, destination };
  }
}

const trx = (sun: number) => formatAmount(sun, 6);
