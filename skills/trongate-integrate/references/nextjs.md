# Next.js (App Router)

`lib/trongate.ts`
```ts
import "server-only";
import { TronGate } from "trongate-sdk";
export const trongate = new TronGate({ baseUrl: process.env.TRONGATE_URL!, apiKey: process.env.TRONGATE_API_KEY! });
```

Server action (never a client component — the API key must stay on the server):
```ts
"use server";
import { redirect } from "next/navigation";
import { trongate } from "@/lib/trongate";

export async function payWithUsdt(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } }); // + check it belongs to the session user
  const invoice = await trongate.createInvoice({
    amount: order.total.toFixed(2),
    order_id: order.id,
    success_url: `${process.env.NEXT_PUBLIC_SITE_URL}/orders/${order.id}`,
    cancel_url: `${process.env.NEXT_PUBLIC_SITE_URL}/cart`,
  });
  await db.order.update({ where: { id: order.id }, data: { trongateInvoiceId: invoice.id } });
  redirect(invoice.checkout_url);
}
```

`app/api/webhooks/trongate/route.ts`
```ts
import { constructWebhookEvent } from "trongate-sdk";

export const runtime = "nodejs"; // needs node:crypto
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const raw = await req.text(); // raw body — do NOT use req.json() before verifying
  let event;
  try {
    event = constructWebhookEvent(raw, req.headers.get("trongate-signature"), process.env.TRONGATE_WEBHOOK_SECRET!);
  } catch {
    return new Response("invalid signature", { status: 400 });
  }
  const inv = event.data.invoice;
  if (event.type === "invoice.paid") {
    await db.order.updateMany({ where: { id: inv.order_id!, status: { not: "PAID" } }, data: { status: "PAID", txId: inv.tx_id } });
  }
  return new Response("ok");
}
```

If middleware protects `/api/*`, exclude `/api/webhooks/trongate`.
