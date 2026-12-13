/**
 * Admin CLI. Talks to the database directly (run it where the server runs, with the same env).
 *
 *   npm run admin -- create-admin <email> [name]   create an admin and print a generated password
 *   npm run admin -- reset-password <email>        print a new password and sign the user out everywhere
 *   npm run admin -- list-users
 *
 * Forwarder mode (docs/design/forwarders.md, section 5):
 *
 *   fee-wallet new                                         generate a fee-payer key locally (nothing is stored)
 *   fee-wallet                                             fee payer address and per-network status
 *   deploy-factory --network <n> [--fee-limit-trx 500] [--force]
 *   verify-factory --network <n> [address]                 verify on-chain and register a factory
 *   sweep <invoice> [--trx | --token <T…>] [--force]       one sweep, synchronously
 *   forwarders [--project <id>] [--unswept]                CSV of deposit addresses
 *   recover-forwarder --network <n> --factory <T…> --destination <T…> (--invoice <id> | --invoices-file <path> | --project <id> --customer <ref>)
 *                     [--collector <T…>] [--fee <amount>] [--token <T…> | --trx] [--send]
 *                                                          works without the database. The fee terms are part of
 *                                                          the address: they default to FEE_COLLECTOR_ADDRESS and
 *                                                          SWEEP_FEE_DEFAULT; pass --fee 0 for a fee-less address.
 */
import { readFileSync } from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { loadConfig, sweepFeeDefault, type Config, type Network } from "./config.js";
import { openDatabase, type DB } from "./db.js";
import { ForwarderService } from "./forwarders.js";
import { InvoiceService } from "./invoices.js";
import { formatAmount, parseAmount } from "./money.js";
import { Sweeper } from "./sweeper.js";
import { toHex } from "./tron/abi.js";
import { addressFromPrivateKey, isValidTronAddress } from "./tron/address.js";
import { forwarderAddress, forwarderSaltForCustomer, forwarderSaltForInvoice } from "./tron/create2.js";
import { TronForwarderChain, type Asset } from "./tron/forwarder-chain.js";
import { generatePassword, UserService } from "./users.js";

/** `--name value` and `--flag`. Everything else is positional. */
function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(a.slice(2))) {
      flags[a.slice(2)] = next;
      i++;
    } else {
      flags[a.slice(2)] = true;
    }
  }
  return { positional, flags };
}
const BOOLEAN_FLAGS = new Set(["force", "trx", "send", "unswept"]);

const consoleLog = {
  info: () => {},
  warn: (obj: object, msg?: string) => console.warn(msg ?? "", JSON.stringify(obj)),
  error: (obj: object, msg?: string) => console.error(msg ?? "", JSON.stringify(obj)),
};

function str(flags: Record<string, string | true>, name: string): string | undefined {
  const v = flags[name];
  if (v === true) throw new Error(`--${name} needs a value`);
  return v;
}

function networkFlag(config: Config, flags: Record<string, string | true>): Network {
  const n = str(flags, "network");
  if (!n) throw new Error(`--network is required (${Object.keys(config.networks).join(", ")})`);
  if (!(n in config.networks)) throw new Error(`Unknown network ${n}. Use one of: ${Object.keys(config.networks).join(", ")}`);
  return n as Network;
}

function addressFlag(flags: Record<string, string | true>, name: string): string {
  const v = str(flags, name);
  if (!v || !isValidTronAddress(v)) throw new Error(`--${name} must be a TRON address (T…)`);
  return v;
}

function assetFlag(flags: Record<string, string | true>): Asset | undefined {
  if (flags.trx && flags.token) throw new Error("Use --trx or --token, not both");
  if (flags.trx) return { kind: "trx" };
  if (flags.token !== undefined) return { kind: "token", contract: addressFlag(flags, "token") };
  return undefined;
}

const csv = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function services(config: Config, db: DB) {
  let forwarders: ForwarderService | undefined;
  const chain = new TronForwarderChain(config, { isKnownFactory: (n, a) => Boolean(forwarders?.current(n, a)) });
  forwarders = new ForwarderService(db, config, chain, consoleLog);
  const invoices = new InvoiceService(db, config);
  invoices.useForwarders(forwarders);
  const sweeper = new Sweeper(db, config, invoices, forwarders, chain, consoleLog);
  return { chain, forwarders, invoices, sweeper };
}

function feeWalletNew() {
  const key = secp256k1.utils.randomPrivateKey();
  const address = addressFromPrivateKey(key);
  console.log(`Fee wallet address: ${address}
Private key (shown once, not stored anywhere): ${toHex(key)}

Put the key in a file readable only by the gateway's user and set FEE_PAYER_PRIVATE_KEY_FILE=/path/to/file
(or FEE_PAYER_PRIVATE_KEY=<key>). Use a different key per network: FEE_PAYER_PRIVATE_KEY_FILE_NILE,
FEE_PAYER_PRIVATE_KEY_FILE_MAINNET and FEE_PAYER_PRIVATE_KEY_FILE_SHASTA override the general one.
Then send this address some TRX: each sweep costs about 11 to 13 TRX, so 100 to 300 TRX covers a few
weeks for most stores. Keep nothing else in this wallet. To get that TRX back from the stores, set
FEE_COLLECTOR_ADDRESS (a different wallet, its key not on the server) and SWEEP_FEE_DEFAULT.`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [command, arg1, ...rest] = positional;

  // Needs no config and no database.
  if (command === "fee-wallet" && arg1 === "new") return feeWalletNew();

  const config = loadConfig();

  // Disaster recovery: works without the database (section 5.5).
  if (command === "recover-forwarder") return recoverForwarder(config, flags);

  const db = openDatabase(config.databasePath);
  const users = new UserService(db, config.sessionTtlMs);
  try {
    switch (command) {
      case "create-admin": {
        if (!arg1) throw new Error("usage: create-admin <email> [name]");
        const { user, password } = await users.create({ email: arg1, name: rest.join(" ") || undefined, role: "admin" });
        console.log(`Created admin ${user.email}\nPassword: ${password}\nSign in at ${config.publicUrl}/admin and change it.`);
        break;
      }
      case "reset-password": {
        const user = arg1 ? users.getByEmail(arg1) : undefined;
        if (!user) throw new Error(`No user with email ${arg1 ?? "(missing)"}`);
        const password = generatePassword();
        await users.setPassword(user.id, password);
        console.log(`New password for ${user.email}: ${password}`);
        break;
      }
      case "list-users":
        for (const u of users.list()) {
          console.log(`${u.role.padEnd(6)} ${u.disabled ? "disabled " : ""}${u.email}  projects: ${u.project_ids.join(", ") || "-"}`);
        }
        break;
      case "fee-wallet": {
        const { chain } = services(config, db);
        if (!chain.feePayer) {
          console.log("No fee wallet is configured. Create one with: npm run admin -- fee-wallet new");
          break;
        }
        console.log("Fee wallets:");
        for (const n of Object.keys(config.networks) as Network[]) {
          const payer = chain.feePayerFor(n);
          if (!payer) {
            console.log(`  ${n.padEnd(8)} no fee payer key`);
            continue;
          }
          const collector = config.networks[n].feeCollector;
          console.log(`  ${n.padEnd(8)} fee wallet ${payer}, fee collector ${collector ?? "not set (sweeps are free)"}`);
          try {
            const w = await chain.feeWallet(n);
            const token = w.tokenBalance > 0n ? `, holds ${formatAmount(w.tokenBalance, config.networks[n].token.decimals)} ${config.networks[n].token.symbol} (move it out)` : "";
            console.log(`  ${n.padEnd(8)} ${w.level.padEnd(5)} ${formatAmount(w.balanceSun, 6)} TRX, ${w.energyAvailable} energy${w.exists ? "" : " (account not activated)"}${token}`);
          } catch (err) {
            console.log(`  ${n.padEnd(8)} error: ${(err as Error).message}`);
          }
        }
        break;
      }
      case "deploy-factory": {
        const network = networkFlag(config, flags);
        const { chain, forwarders } = services(config, db);
        if (!chain.feePayerFor(network)) throw new Error("Set FEE_PAYER_PRIVATE_KEY (or _FILE) first: the fee wallet pays for the deployment.");
        const existing = config.networks[network].forwarderFactory;
        if (existing && !flags.force) throw new Error(`A factory is already configured for ${network} (${existing}). Use --force to deploy another.`);
        const feeLimitTrx = Number(str(flags, "fee-limit-trx") ?? "500");
        if (!Number.isInteger(feeLimitTrx) || feeLimitTrx < 1 || feeLimitTrx > 15_000) throw new Error("--fee-limit-trx must be a whole number of TRX (1-15000)");
        const w = await chain.feeWallet(network);
        console.log(`Deploying from ${chain.feePayerFor(network)} (${formatAmount(w.balanceSun, 6)} TRX) on ${network}…`);
        const res = await chain.deployFactory(network, { feeLimitSun: feeLimitTrx * 1_000_000 });
        await forwarders.register(network, res.address, res.txId);
        console.log(`Factory deployed and verified: ${res.address}
Transaction: ${config.networks[network].explorerTxUrl}${res.txId}
Energy used: ${res.energyUsed}, fee: ${formatAmount(res.feeSun, 6)} TRX

Add to the environment and restart:
FORWARDER_FACTORY_${network.toUpperCase()}=${res.address}`);
        break;
      }
      case "verify-factory": {
        const network = networkFlag(config, flags);
        const address = arg1 ?? config.networks[network].forwarderFactory;
        if (!address || !isValidTronAddress(address)) throw new Error("usage: verify-factory --network <n> [address] (or set FORWARDER_FACTORY_<NETWORK>)");
        const { forwarders } = services(config, db);
        const row = await forwarders.register(network, address);
        console.log(`Factory ${row.address} on ${network} is verified.\nImplementation: ${row.implementation}\nClone code hash: ${row.clone_code_hash}`);
        break;
      }
      case "sweep": {
        if (!arg1) throw new Error("usage: sweep <invoice> [--trx | --token <T…>] [--force]");
        const { sweeper, forwarders, invoices } = services(config, db);
        await forwarders.refresh();
        const inv = invoices.get(arg1);
        if (!inv) throw new Error(`Invoice ${arg1} not found`);
        const res = await sweeper.sweepAndWait(arg1, { force: Boolean(flags.force), asset: assetFlag(flags) });
        const link = res.txId ? `${config.networks[inv.network].explorerTxUrl}${res.txId}` : "";
        if (res.state === "success") {
          console.log(`Swept. ${link}\nFee: ${formatAmount(res.feeSun, 6)} TRX, energy: ${res.energyUsed}`);
        } else if (res.state === "failed") {
          console.log(`Sweep failed: ${res.reason}. ${link}`);
          process.exitCode = 1;
        } else if (res.state === "pending") {
          console.log(`Sent, not confirmed yet. The sweeper will keep checking it. ${link}`);
        } else {
          console.log(`Nothing sent: ${res.message ?? "unknown"}`);
          process.exitCode = 1;
        }
        break;
      }
      case "forwarders": {
        const project = str(flags, "project");
        const rows = db
          .prepare(
            `SELECT i.id, i.pay_address, i.forwarder_factory, i.forwarder_destination, i.forwarder_salt, i.amount_received, i.amount_swept,
                    i.sweep_status, i.status, i.network, i.forwarder_version, i.fee_collector, i.fee_amount, i.fee_paid, i.token_contract
               FROM invoices i
              WHERE i.deposit_mode = 'forwarder' ${project ? "AND i.project_id = ?" : ""} ${flags.unswept ? "AND i.amount_received > i.amount_swept" : ""}
              ORDER BY i.created_at`,
          )
          .all(...(project ? [project] : [])) as {
          id: string;
          pay_address: string;
          forwarder_factory: string;
          forwarder_destination: string;
          forwarder_salt: string;
          amount_received: number;
          amount_swept: number;
          sweep_status: string | null;
          status: string;
          network: Network;
          forwarder_version: number | null;
          fee_collector: string | null;
          fee_amount: number;
          fee_paid: number;
          token_contract: string;
        }[];
        // collector, fee_token and fee_units are, with factory/destination/salt, the arguments of a manual flush.
        console.log("invoice,address,factory,destination,salt,received,swept,status,sweep_status,network,version,collector,fee_token,fee_units,fee_paid");
        for (const r of rows) {
          const d = config.networks[r.network].token.decimals;
          console.log(
            [
              r.id, r.pay_address, r.forwarder_factory, r.forwarder_destination, r.forwarder_salt, formatAmount(r.amount_received, d), formatAmount(r.amount_swept, d),
              r.status, r.sweep_status ?? "", r.network, r.forwarder_version ?? 1, r.fee_amount > 0 ? r.fee_collector : "", r.fee_amount > 0 ? r.token_contract : "",
              r.fee_amount, formatAmount(r.fee_paid, d),
            ]
              .map(csv)
              .join(","),
          );
        }
        break;
      }
      default:
        console.log(
          "Commands: create-admin <email> [name] | reset-password <email> | list-users | fee-wallet [new] | deploy-factory --network <n> | " +
            "verify-factory --network <n> [address] | sweep <invoice> [--trx|--token T…] [--force] | forwarders [--project id] [--unswept] | " +
            "recover-forwarder --network <n> --factory T… --destination T… (--invoice <id> | --project <id> --customer <ref>) [--collector T…] [--fee <amount>] [--trx|--token T…] [--send]",
        );
        process.exitCode = command ? 1 : 0;
    }
  } finally {
    db.close();
  }
}

/**
 * Derives deposit addresses from invoice ids alone (or a customer's address from the project id and the customer
 * ref) and optionally flushes them. No database.
 */
async function recoverForwarder(config: Config, flags: Record<string, string | true>) {
  const network = networkFlag(config, flags);
  const factory = addressFlag(flags, "factory");
  const destination = addressFlag(flags, "destination");
  const file = str(flags, "invoices-file");
  const single = str(flags, "invoice");
  const customer = str(flags, "customer");
  const project = str(flags, "project");
  if (customer !== undefined && !project) throw new Error("--customer needs --project <id>");
  // Customer addresses never carry a sweep fee.
  if (customer !== undefined) flags = { ...flags, fee: "0" };
  const ids = customer !== undefined
    ? [customer]
    : file
      ? readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : single
        ? [single]
        : [];
  if (!ids.length) throw new Error("--invoice <id>, --invoices-file <path> or --project <id> --customer <ref> is required");
  const saltOf = (id: string) => (customer !== undefined ? forwarderSaltForCustomer(project!, id) : forwarderSaltForInvoice(id));
  const asset = assetFlag(flags) ?? { kind: "token" as const, contract: config.networks[network].token.contract };
  const net = config.networks[network];
  // The fee terms are part of every address. Without the database they come from the flags, else from the
  // environment (what new invoices of a project without its own fee get). --fee 0 means a fee-less address.
  const feeText = str(flags, "fee");
  const fee = feeText !== undefined ? parseAmount(feeText, net.token.decimals) : net.feeCollector || flags.collector ? sweepFeeDefault(config, network) : 0;
  const collector = fee > 0 ? (flags.collector !== undefined ? addressFlag(flags, "collector") : net.feeCollector) : undefined;
  if (fee > 0 && !collector) throw new Error("--fee needs --collector <T…> (or FEE_COLLECTOR_ADDRESS)");
  const terms = { destination, collector: collector ?? null, feeToken: fee > 0 ? net.token.contract : null, fee: BigInt(fee) };
  console.log(
    fee > 0
      ? `Fee terms: ${formatAmount(fee, net.token.decimals)} ${net.token.symbol} (${fee} base units) to ${collector}. If an address shows no balance, check the invoice's own fee (forwarder.fee_units in its JSON).`
      : "Fee terms: none (fee-less addresses). Addresses created with a sweep fee need --collector and --fee.",
  );

  // The factory is verified on-chain here; only that factory may be flushed through.
  let verified = false;
  const chain = new TronForwarderChain(config, { isKnownFactory: (n, a) => verified && n === network && a === factory });
  const { cloneCodeHash } = await chain.verifyFactory(network, factory);
  verified = true;
  if (flags.send && !chain.feePayerFor(network)) throw new Error("--send needs FEE_PAYER_PRIVATE_KEY (or _FILE)");
  for (const id of ids) {
    const salt = saltOf(id);
    const address = forwarderAddress({ factory, cloneCodeHash, ...terms, salt });
    let balance = "?";
    if (asset.kind === "token") {
      try {
        const [b = 0n] = await chain.balances({ network, factory, token: asset.contract, holders: [address], solid: false });
        balance = asset.contract === net.token.contract ? `${formatAmount(b, net.token.decimals)} ${net.token.symbol}` : `${b} (base units)`;
      } catch (err) {
        balance = `error: ${(err as Error).message}`;
      }
    }
    console.log(`${id}  ${address}  salt ${salt}  balance ${balance}`);
    if (!flags.send) continue;
    const req = { network, factory, ...terms, salt, asset };
    const est = await chain.estimateFlush(req);
    if (!est.ok) {
      console.log(`  not sent: dry run reverted (${est.reason})`);
      continue;
    }
    if (est.amount + est.fee === 0n) {
      console.log("  not sent: nothing to move");
      continue;
    }
    if (est.fee > 0n) console.log(`  fee to the collector: ${formatAmount(est.fee, net.token.decimals)} ${net.token.symbol}`);
    const feeLimit = Math.min(config.forwarder.sweepFeeLimitSun, Math.max(1_000_000, Math.floor((est.energy * 13 + 9) / 10) * est.energyPriceSun));
    const tx = await chain.prepareFlush(req, feeLimit);
    await chain.broadcast(network, tx);
    console.log(`  sent: ${net.explorerTxUrl}${tx.txId}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
