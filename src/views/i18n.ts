/**
 * Checkout translations. To add a language: add its code to SUPPORTED_LOCALES,
 * add a dictionary with every key of `en`, and (for right-to-left scripts) add it to RTL.
 */
export const SUPPORTED_LOCALES = ["en", "ar"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
const RTL: ReadonlySet<Locale> = new Set(["ar"]);

const en = {
  secureCheckout: "Secure checkout",
  testnet: "Testnet · {network} · no real funds",
  sendExactly: "Send exactly",
  sendAmount: "Send",
  sendRemaining: "Still to send",
  hintForwarder: "This address is only for this payment. Send {amount} {symbol} on TRON (TRC-20). Do not send any other coin or token to it.",
  partialReceived: "Received {received} of {amount} {symbol}. Send the remaining {remaining}.",
  footerForwarder: "Non-custodial · this address can only pay out to the merchant's wallet · Powered by",
  networkFee: "Network fee {amount} {symbol} (included)",
  copyAmount: "Copy amount",
  copyAddress: "Copy address",
  hint: "The highlighted digits identify your payment. Sending a different amount can delay confirmation.",
  qrAlt: "QR code for the payment address",
  toAddress: "To this {symbol} (TRC-20) address",
  payWithTronLink: "Pay with TronLink",
  stepPending: "Waiting for payment",
  stepConfirming: "Confirming on TRON",
  stepPaid: "Payment complete",
  cancel: "Cancel and return to store",
  detectedTitle: "Payment detected",
  detectedBody: "Your transaction is on the TRON network and is being confirmed. This usually takes under a minute. You can keep this page open.",
  paidTitle: "Payment received",
  viewTx: "View transaction ↗",
  returnToStore: "Return to store",
  redirecting: "Redirecting you back…",
  expiredTitle: "This invoice expired",
  expiredBody: "Don't send funds to it. If you already paid, contact the store with your transaction ID. Payments sent before the deadline are still credited automatically.",
  backToStore: "Back to store",
  footer: "Non-custodial · funds go straight to the merchant's wallet · Powered by",
  poweredBy: "Powered by",
  notFoundTitle: "Invoice not found",
  notFoundBody: "Check the link you were given or start checkout again from the store.",
  pageTitle: "Pay {amount} {symbol}",
  terms: "Terms",
  privacy: "Privacy",
  // client-side strings (sent to checkout.js)
  copied: "Copied to clipboard",
  timeLeft: "{time} left",
  expired: "Expired",
  txSent: "Transaction sent. Waiting for confirmation…",
  unlockTronLink: "Unlock TronLink and try again.",
  cancelled: "Payment cancelled",
};

export type Messages = typeof en;

const ar: Messages = {
  secureCheckout: "دفع آمن",
  testnet: "شبكة تجريبية · {network} · بدون أموال حقيقية",
  sendExactly: "أرسل المبلغ بالضبط",
  sendAmount: "أرسل",
  sendRemaining: "المتبقي للإرسال",
  hintForwarder: "هذا العنوان مخصص لهذه الدفعة فقط. أرسل {amount} {symbol} على شبكة TRON ‏(TRC-20). لا ترسل أي عملة أو رمز آخر إليه.",
  partialReceived: "تم استلام {received} من {amount} {symbol}. أرسل المبلغ المتبقي {remaining}.",
  footerForwarder: "غير احتجازي · هذا العنوان لا يدفع إلا إلى محفظة التاجر · مدعوم من",
  networkFee: "رسوم الشبكة {amount} {symbol} (مشمولة في المبلغ)",
  copyAmount: "نسخ المبلغ",
  copyAddress: "نسخ العنوان",
  hint: "الأرقام المميزة تحدد دفعتك. إرسال مبلغ مختلف قد يؤخر التأكيد.",
  qrAlt: "رمز QR لعنوان الدفع",
  toAddress: "إلى عنوان {symbol} هذا (TRC-20)",
  payWithTronLink: "ادفع عبر TronLink",
  stepPending: "بانتظار الدفع",
  stepConfirming: "جارٍ التأكيد على TRON",
  stepPaid: "اكتمل الدفع",
  cancel: "إلغاء والعودة إلى المتجر",
  detectedTitle: "تم رصد الدفعة",
  detectedBody: "معاملتك على شبكة TRON وجارٍ تأكيدها. يستغرق ذلك عادة أقل من دقيقة. يمكنك إبقاء هذه الصفحة مفتوحة.",
  paidTitle: "تم استلام الدفعة",
  viewTx: "عرض المعاملة ↗",
  returnToStore: "العودة إلى المتجر",
  redirecting: "جارٍ إعادتك…",
  expiredTitle: "انتهت صلاحية هذه الفاتورة",
  expiredBody: "لا ترسل أموالًا إليها. إذا دفعت بالفعل، تواصل مع المتجر وأرسل معرّف المعاملة. الدفعات المرسلة قبل الموعد النهائي تُحتسب تلقائيًا.",
  backToStore: "العودة إلى المتجر",
  footer: "غير احتجازي · تصل الأموال مباشرة إلى محفظة التاجر · مدعوم من",
  poweredBy: "مدعوم من",
  notFoundTitle: "الفاتورة غير موجودة",
  notFoundBody: "تحقق من الرابط الذي وصلك أو ابدأ الدفع من جديد من المتجر.",
  pageTitle: "ادفع {amount} {symbol}",
  terms: "الشروط",
  privacy: "الخصوصية",
  copied: "تم النسخ",
  timeLeft: "متبقٍ {time}",
  expired: "منتهية",
  txSent: "تم إرسال المعاملة. بانتظار التأكيد…",
  unlockTronLink: "افتح قفل TronLink وحاول مرة أخرى.",
  cancelled: "تم إلغاء الدفع",
};

const DICTS: Record<Locale, Messages> = { en, ar };
export const CLIENT_KEYS = ["copied", "timeLeft", "expired", "txSent", "unlockTronLink", "cancelled", "partialReceived", "sendRemaining"] as const;

export function isLocale(v: unknown): v is Locale {
  return typeof v === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(v);
}

/** Picks a locale: explicit query param, then the invoice's locale, then Accept-Language, then English. */
export function resolveLocale(query: unknown, invoiceLocale: string | null | undefined, acceptLanguage: string | undefined): Locale {
  if (isLocale(query)) return query;
  if (isLocale(invoiceLocale)) return invoiceLocale;
  for (const part of (acceptLanguage ?? "").split(",")) {
    const tag = part.split(";")[0]!.trim().toLowerCase().split("-")[0];
    if (isLocale(tag)) return tag;
  }
  return "en";
}

export function translator(locale: Locale) {
  const dict = DICTS[locale];
  const t = (key: keyof Messages, vars: Record<string, string | number> = {}) =>
    dict[key].replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
  return {
    locale,
    dir: RTL.has(locale) ? ("rtl" as const) : ("ltr" as const),
    t,
    clientMessages: Object.fromEntries(CLIENT_KEYS.map((k) => [k, dict[k]])),
  };
}

export type Translator = ReturnType<typeof translator>;
