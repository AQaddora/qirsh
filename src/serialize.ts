import type { Config } from "./config.js";
import type { InvoiceRow } from "./invoices.js";
import { formatAmount } from "./money.js";

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

/** The invoice as returned to the merchant's backend (authenticated API + webhooks). */
export function invoiceToJson(inv: InvoiceRow, config: Config) {
  const net = config.networks[inv.network];
  const d = net.token.decimals;
  return {
    id: inv.id,
    object: "invoice" as const,
    project_id: inv.project_id,
    status: inv.status,
    order_id: inv.order_id ?? inv.order_ref,
    amount: formatAmount(inv.amount_base, d),
    amount_due: formatAmount(inv.amount_due, d),
    currency: net.token.symbol,
    network: inv.network === "mainnet" ? "tron" : `tron-${inv.network}`,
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
          amount_swept: formatAmount(inv.amount_swept, d),
          swept_at: iso(inv.swept_at),
          attempts: inv.sweep_attempts,
          error: inv.sweep_error,
        }
      : null,
    forwarder:
      inv.deposit_mode === "forwarder"
        ? { factory: inv.forwarder_factory, destination: inv.forwarder_destination, salt: inv.forwarder_salt }
        : null,
  };
}

export type InvoiceJson = ReturnType<typeof invoiceToJson>;

/** The subset safe to show the paying customer (no metadata, no internal ids). */
export function invoiceToPublicJson(inv: InvoiceRow, config: Config) {
  const full = invoiceToJson(inv, config);
  const d = config.networks[inv.network].token.decimals;
  return {
    id: full.id,
    status: full.status,
    amount_due: full.amount_due,
    currency: full.currency,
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
