import { invoiceChain } from "./chains.js";
import type { Config } from "./config.js";
import type { InvoiceRow } from "./invoices.js";
import { formatAmount } from "./money.js";

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

/** The invoice as returned to the merchant's backend (authenticated API + webhooks). */
export function invoiceToJson(inv: InvoiceRow, config: Config) {
  const net = invoiceChain(config, inv.chain, inv.network);
  if (!net) throw new Error("Missing invoice chain");
  const d = net.ledgerDecimals;
  const fee = inv.deposit_mode === "forwarder" && inv.fee_amount > 0 && inv.fee_collector ? inv.fee_amount : 0;
  return {
    id: inv.id,
    object: "invoice" as const,
    project_id: inv.project_id,
    status: inv.status,
    order_id: inv.order_id ?? inv.order_ref,
    amount: formatAmount(inv.amount_base, d),
    amount_due: formatAmount(inv.amount_due, d),
    /**
     * The sweep fee bound into the deposit address (forwarder mode with a fee collector), else null. With payer
     * "customer" it is included in amount_due; with payer "merchant" it comes out of what the wallet receives.
     */
    network_fee: fee > 0 ? { amount: formatAmount(fee, d), payer: (inv.fee_payer ?? "merchant") as "merchant" | "customer", collector: inv.fee_collector! } : null,
    /** What the project wallet receives for this invoice: amount_paid (amount_due until it is paid) minus the network fee. */
    amount_net: formatAmount(Math.max(0, (inv.amount_paid ?? inv.amount_due) - fee), d),
    currency: net.token.symbol,
    chain: inv.chain,
    network: inv.network === "mainnet" ? inv.chain : `${inv.chain}-${inv.network}`,
    token_contract: inv.token_contract,
    pay_address: inv.pay_address,
    checkout_url: `${config.publicUrl}/pay/${inv.id}`,
    description: inv.description,
    metadata: inv.metadata ? (JSON.parse(inv.metadata) as Record<string, unknown>) : null,
    success_url: inv.success_url,
    cancel_url: inv.cancel_url,
    tx_id: inv.tx_id,
    tx_url: inv.tx_id ? `${net.explorerTxUrl}${inv.tx_id}` : null,
    from_address: inv.from_address,
    amount_paid: inv.amount_paid == null ? null : formatAmount(inv.amount_paid, d),
    settled_manually: Boolean(inv.settled_manually),
    locale: inv.locale,
    created_at: iso(inv.created_at),
    expires_at: iso(inv.expires_at),
    paid_at: iso(inv.paid_at),
    deposit_mode: inv.deposit_mode,
    /** What arrived at the pay address (forwarder mode); amount mode mirrors amount_paid. */
    amount_received: formatAmount(inv.deposit_mode === "forwarder" ? inv.amount_received : (inv.amount_paid ?? 0), d),
    sweep: inv.sweep_status
      ? {
          status: inv.sweep_status,
          tx_id: inv.sweep_tx_id,
          tx_url: inv.sweep_tx_id ? `${net.explorerTxUrl}${inv.sweep_tx_id}` : null,
          /** What reached the project wallet. */
          amount_swept: formatAmount(Math.max(0, inv.amount_swept - inv.fee_paid), d),
          /** What reached the fee collector. */
          fee_paid: formatAmount(inv.fee_paid, d),
          swept_at: iso(inv.swept_at),
          attempts: inv.sweep_attempts,
          error: inv.sweep_error,
        }
      : null,
    forwarder:
      inv.deposit_mode === "forwarder"
        ? {
            factory: inv.forwarder_factory,
            destination: inv.forwarder_destination,
            salt: inv.forwarder_salt,
            /** Contract generation. Everything below, with factory/destination/salt, is what a manual flush needs. */
            version: inv.forwarder_version ?? 1,
            collector: fee > 0 ? inv.fee_collector : null,
            fee_token: fee > 0 ? inv.token_contract : null,
            /** The bound fee in base units (the uint256 the factory takes). */
            fee_units: String(fee),
          }
        : null,
  };
}

export type InvoiceJson = ReturnType<typeof invoiceToJson>;

/** The subset safe to show the paying customer (no metadata, no internal ids). */
export function invoiceToPublicJson(inv: InvoiceRow, config: Config) {
  const full = invoiceToJson(inv, config);
  const d = invoiceChain(config, inv.chain, inv.network)!.ledgerDecimals;
  return {
    id: full.id,
    status: full.status,
    amount_due: full.amount_due,
    /** Shown on the checkout only when the customer pays it (it is part of amount_due). */
    network_fee: full.network_fee?.payer === "customer" ? { amount: full.network_fee.amount } : null,
    currency: full.currency,
    chain: full.chain,
    network: full.network,
    pay_address: full.pay_address,
    description: full.description,
    expires_at: full.expires_at,
    tx_id: full.tx_id,
    tx_url: full.tx_url,
    success_url: full.status === "paid" ? full.success_url : null,
    cancel_url: full.cancel_url,
    deposit_mode: inv.deposit_mode,
    amount_received: full.amount_received,
    amount_detected: formatAmount(inv.deposit_mode === "forwarder" ? inv.amount_detected : 0, d),
    amount_remaining: formatAmount(inv.deposit_mode === "forwarder" ? Math.max(0, inv.amount_due - inv.amount_detected) : inv.amount_due, d),
    server_time: new Date().toISOString(),
  };
}
