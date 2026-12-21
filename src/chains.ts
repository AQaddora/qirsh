import { feePayerFor, type Config, type Network, type NetworkInfo } from "./config.js";
import type { TransferSource } from "./tron/trongrid.js";

export interface InvoiceChain {
  token: NetworkInfo["token"];
  ledgerDecimals: number;
  explorerTxUrl: string;
  feePayer: string | undefined;
  source: TransferSource;
}

export function invoiceChain(config: Config, chain: string, network: Network) {
  if (chain === "tron") {
    const { token, explorerTxUrl } = config.networks[network];
    return { token, ledgerDecimals: token.decimals, explorerTxUrl, feePayer: feePayerFor(config, network)?.address, source: undefined };
  }
  return config.invoiceChains?.get(chain)?.[network];
}
