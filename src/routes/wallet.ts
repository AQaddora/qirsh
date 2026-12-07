/**
 * The payer wallet's public routes: the wallet page, proving control of an address, the balances, paying an
 * invoice from the balance, and withdrawal requests. Everything a payer does is tied to the address they signed
 * for; the server never sees a key.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../config.js";
import { InvoiceError, type InvoiceService } from "../invoices.js";
import type { ProjectService } from "../projects.js";
import { invoiceToPublicJson } from "../serialize.js";
import { isValidTronAddress } from "../tron/address.js";
import { resolveLocale, translator } from "../views/i18n.js";
import { walletAppPage } from "../views/wallet-app.js";
import type { WalletService } from "../wallet.js";
import { installErrorHandler } from "./project-api.js";
import { securityHeaders } from "./public.js";

interface Deps {
  config: Config;
  invoices: InvoiceService;
  projects: ProjectService;
  wallet: WalletService;
}

const tronAddress = z.string().trim().refine(isValidTronAddress, "must be a valid TRON address (T...)");
const amountText = z.string().trim().regex(/^(0|[1-9]\d*)(\.\d+)?$/, 'must be a decimal like "2.5"').max(40);

declare module "fastify" {
  interface FastifyRequest {
    /** The TRON address this payer session proved control of. */
    payer?: string;
  }
}

export async function walletRoutes(app: FastifyInstance, { config, invoices, projects, wallet }: Deps) {
  if (!wallet.enabled) return;
  installErrorHandler(app);
  app.addHook("onSend", securityHeaders);

  app.get<{ Querystring: { lang?: string } }>("/wallet", async (req, reply) => {
    const i18n = translator(resolveLocale(req.query.lang, undefined, req.headers["accept-language"]));
    return reply.type("text/html; charset=utf-8").header("vary", "accept-language").send(walletAppPage(config, i18n));
  });

  app.post("/wallet/challenge", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const { address } = z.object({ address: tronAddress }).parse(req.body);
    return wallet.challenge(address);
  });

  app.post("/wallet/session", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = z.object({ address: tronAddress, nonce: z.string().max(64), signature: z.string().max(200) }).parse(req.body);
    const session = wallet.openSession(body.address, body.nonce, body.signature);
    if (!session) return reply.code(401).send({ error: { code: "bad_signature", message: "The signature does not match the challenge for this address." } });
    return session;
  });

  // Everything below needs a payer session (Authorization: Bearer <token> from /wallet/session).
  await app.register(async (payer) => {
    payer.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
      const auth = req.headers.authorization ?? "";
      const address = wallet.sessionAddress(auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
      if (!address) return reply.code(401).send({ error: { code: "unauthorized", message: "Sign in with your wallet first." } });
      req.payer = address;
    });

    payer.get("/wallet/me", async (req) => {
      const address = req.payer!;
      const accounts = wallet.accountsFor(address);
      const byProject = new Map(accounts.map((a) => [a.project_id, a]));
      return {
        address,
        accounts: accounts.map((a) => wallet.accountToJson(a)),
        entries: wallet.entriesFor(address).map((e) => wallet.entryToJson(e, byProject.get(e.project_id)!.network)),
        withdrawals: wallet.withdrawalsFor(address).map((w) => wallet.withdrawalToJson(w)),
      };
    });

    payer.get("/wallet/withdrawals/quote", async (req) => {
      const q = z.object({ project_id: z.string().max(64), amount: amountText }).parse(req.query ?? {});
      const project = projects.get(q.project_id);
      if (!project) throw new InvoiceError("Store not found.", 404, "not_found");
      return wallet.quote(project, q.amount, req.payer!);
    });

    payer.post("/wallet/withdrawals", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
      const body = z.object({ project_id: z.string().max(64), to_address: z.string().trim().max(64), amount: amountText }).parse(req.body);
      const project = projects.get(body.project_id);
      if (!project) throw new InvoiceError("Store not found.", 404, "not_found");
      const w = wallet.requestWithdrawal(project, req.payer!, body.to_address, body.amount);
      return reply.code(201).send(wallet.withdrawalToJson(w));
    });

    payer.post<{ Params: { wid: string } }>("/wallet/withdrawals/:wid/cancel", async (req) => wallet.withdrawalToJson(wallet.cancelWithdrawal(req.params.wid, req.payer!)));

    /** What this payer's balance can do for an invoice. */
    payer.get<{ Params: { id: string } }>("/pay/:id/wallet", async (req) => {
      const inv = invoices.get(req.params.id);
      if (!inv) throw new InvoiceError("Invoice not found.", 404, "not_found");
      return wallet.offer(inv, req.payer!);
    });

    /** Takes as much of the balance as the invoice can use. Returns the invoice as the checkout sees it. */
    payer.post<{ Params: { id: string } }>("/pay/:id/wallet/apply", async (req) => {
      const inv = invoices.get(req.params.id);
      if (!inv) throw new InvoiceError("Invoice not found.", 404, "not_found");
      return invoiceToPublicJson(wallet.applyToInvoice(inv, req.payer!), config);
    });
  });
}
