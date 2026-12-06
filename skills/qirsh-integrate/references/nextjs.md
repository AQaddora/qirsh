# Next.js (App Router)

`lib/qirsh.ts`
```ts
import "server-only";
import { Qirsh } from "qirsh-sdk";
export const qirsh = new Qirsh({ baseUrl: process.env.QIRSH_URL!, apiKey: process.env.QIRSH_API_KEY! });
```

Server action (never a client component — the API key must stay on the server):
```ts
"use server";
import { redirect } from "next/navigation";
import { qirsh } from "@/lib/qirsh";

export async function payWithUsdt(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } }); // + check it belongs to the session user
  const invoice = await qirsh.createInvoice({
    amount: order.total.toFixed(2),
    order_id: order.id,
    success_url: `${process.env.NEXT_PUBLIC_SITE_URL}/orders/${order.id}`,
    cancel_url: `${process.env.NEXT_PUBLIC_SITE_URL}/cart`,
  });
  await db.order.update({ where: { id: order.id }, data: { qirshInvoiceId: invoice.id } });
  redirect(invoice.checkout_url);
}
```

`app/api/webhooks/qirsh/route.ts`
```ts
import { constructWebhookEvent } from "qirsh-sdk";

export const runtime = "nodejs"; // needs node:crypto
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const raw = await req.text(); // raw body — do NOT use req.json() before verifying
  let event;
  try {
    event = constructWebhookEvent(raw, req.headers.get("qirsh-signature"), process.env.QIRSH_WEBHOOK_SECRET!);
  } catch {
    return new Response("invalid signature", { status: 400 });
  }
  const inv = event.data.invoice;
  if (event.type === "invoice.paid" && inv.order_id) {
    const order = await db.order.findUnique({ where: { id: inv.order_id } });
    if (order && order.status !== "PAID") {
      const covered = cents(inv.amount_paid ?? inv.amount) >= cents(order.total.toFixed(2));
      // updateMany with a status guard keeps this idempotent under concurrent retries.
      await db.order.updateMany({
        where: { id: order.id, status: { notIn: ["PAID", "NEEDS_REVIEW"] } },
        data: { status: covered ? "PAID" : "NEEDS_REVIEW", txId: inv.tx_id },
      });
    }
  }
  return new Response("ok");
}

/** "49.9" → 4990. Never compare amounts as strings or floats. */
function cents(amount: string) {
  const [whole, frac = ""] = amount.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
}
```

If middleware protects `/api/*`, exclude `/api/webhooks/qirsh`.
