/**
 * `/app/v1/wallet`: the payer ledger as JSON for the Qirsh Wallet app. The app proves control of an address with the
 * same TIP-191 challenge as the `/wallet` page (signed on the phone with the wallet key; no key reaches the server),
 * then uses the session token as its bearer. Every read and write goes through WalletService, the ledger's only writer.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config, Network } from "../config.js";
import { InvoiceError } from "../invoices.js";
import { formatAmount } from "../money.js";
import type { ProjectService } from "../projects.js";
import type { PushService } from "../push.js";
import { isValidTronAddress } from "../tron/address.js";
import type { WalletService } from "../wallet.js";
import { installErrorHandler } from "./project-api.js";

interface Deps {
  config: Config;
  projects: ProjectService;
  wallet: WalletService;
  push: PushService;
}

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const amountText = z.string().trim().regex(/^(0|[1-9]\d*)(\.\d+)?$/, 'must be a decimal like "2.5"').max(40);
const iso = (ms: number) => new Date(ms).toISOString();

export async function appWalletRoutes(app: FastifyInstance, { config, projects, wallet, push }: Deps) {
  if (!wallet.enabled) return;
  installErrorHandler(app);
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });

  app.post("/wallet/challenge", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const { address } = z.object({ address: tronAddress }).strict().parse(req.body);
    return wallet.challenge(address);
  });

  app.post("/wallet/session", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = z.object({ address: tronAddress, nonce: z.string().max(64), signature: z.string().max(200) }).strict().parse(req.body);
    const session = wallet.openSession(body.address, body.nonce, body.signature);
    if (!session) return reply.code(401).send({ error: { code: "bad_signature", message: "The signature does not match the challenge for this address." } });
    return { session_token: session.token, expires_at: session.expires_at };
  });

  await app.register(async (payer) => {
    payer.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      const auth = req.headers.authorization ?? "";
      const address = wallet.sessionAddress(auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
      if (!address) return reply.code(401).send({ error: { code: "unauthorized", message: "Sign in with your wallet first." } });
      req.payer = address;
    });

    /** One row per store, network and token where this address ever had credit. */
    payer.get("/wallet/balances", async (req) => ({
      address: req.payer!,
      data: wallet.accountsFor(req.payer!).map((a) => {
        const net = config.networks[a.network];
        return {
          project_id: a.project_id,
          store_name: projects.get(a.project_id)?.name ?? null,
          balance: formatAmount(a.balance, net.token.decimals),
          currency: net.token.symbol,
          network: a.network,
          token_contract: a.token_contract,
          withdraw_fee: formatAmount(wallet.withdrawFee(a.network), net.token.decimals),
          updated_at: iso(a.updated_at),
        };
      }),
    }));

    /** Ledger entries, newest first. Signed amounts: credits are positive, debits negative. */
    payer.get("/wallet/history", async (req) => {
      const q = z.object({ project_id: z.string().max(64).optional() }).parse(req.query ?? {});
      const networks = new Map(wallet.accountsFor(req.payer!).map((a) => [a.id, a.network] as [string, Network]));
      const rows = wallet.entriesFor(req.payer!).filter((e) => !q.project_id || e.project_id === q.project_id);
      return {
        data: rows.map((e) => {
          const d = config.networks[networks.get(e.account_id) ?? config.network].token.decimals;
          return {
            id: e.id,
            project_id: e.project_id,
            kind: e.kind,
            amount: formatAmount(e.amount, d),
            balance_after: formatAmount(e.balance_after, d),
            invoice_id: e.invoice_id,
            withdrawal_id: e.withdrawal_id,
            at: iso(e.created_at),
          };
        }),
      };
    });

    payer.get("/wallet/withdrawals", async (req) => ({ data: wallet.withdrawalsFor(req.payer!).map((w) => wallet.withdrawalToJson(w)) }));

    /** `?quote=1` is a dry run: the fee and what would arrive, nothing stored. Without it the request is made. */
    payer.post("/wallet/withdrawals", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
      const { quote } = z.object({ quote: z.enum(["0", "1", "true", "false"]).optional() }).parse(req.query ?? {});
      const body = z.object({ project_id: z.string().max(64), amount: amountText, to_address: z.string().trim().max(64) }).strict().parse(req.body);
      const project = projects.get(body.project_id);
      if (!project) throw new InvoiceError("Store not found.", 404, "not_found");
      if (quote === "1" || quote === "true") {
        if (!isValidTronAddress(body.to_address)) throw new InvoiceError("Enter a valid TRON address (T...).", 400, "invalid_request");
        return { quote: true, ...wallet.quote(project, body.amount, req.payer!) };
      }
      const w = wallet.requestWithdrawal(project, req.payer!, body.to_address, body.amount);
      return reply.code(201).send(wallet.withdrawalToJson(w));
    });

    /** APNs token of this Qirsh Wallet install, for the address the session proved. */
    payer.put("/wallet/push", async (req) => {
      const body = z
        .object({ apns_token: z.string().regex(/^[0-9a-fA-F]{32,200}$/, "must be the hex APNs device token"), environment: z.enum(["sandbox", "production"]) })
        .strict()
        .parse(req.body);
      push.setWalletToken(req.payer!, { apnsToken: body.apns_token.toLowerCase(), environment: body.environment });
      return { ok: true, push_enabled: push.enabled };
    });

    payer.post<{ Params: { id: string } }>("/wallet/withdrawals/:id/cancel", async (req) => wallet.withdrawalToJson(wallet.cancelWithdrawal(req.params.id, req.payer!)));
  });
}
