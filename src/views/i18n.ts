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
  // payer wallet (checkout and /wallet)
  walletPay: "Pay from your wallet balance",
  walletLink: "Your wallet",
  walletNote: "Paid too much? The extra becomes a balance at this store. Use it here next time or withdraw it from",
  walletTitle: "Your wallet",
  walletIntro: "Store credit from payments you made with this address: anything you paid above an invoice stays here. Spend it at the next checkout of that store, or withdraw it. The network fee of a withdrawal comes out of your balance.",
  walletConnect: "Connect with TronLink",
  walletSigning: "Confirm the signature in TronLink…",
  walletEmptyAll: "No balance yet for this address.",
  walletBalances: "Balances",
  walletHistory: "History",
  walletWithdrawals: "Withdrawals",
  walletWithdraw: "Withdraw",
  walletToAddress: "To this TRON address",
  walletAmount: "Amount",
  walletQuote: "You will receive {net} {symbol}: {amount} minus the {fee} network fee, which you pay.",
  walletRequest: "Request withdrawal",
  walletRequested: "Requested. The store sends it from its wallet, usually within a day.",
  walletCancel: "Cancel",
  walletSignOut: "Sign out",
  walletStatus_requested: "Waiting for the store",
  walletStatus_broadcast: "Sending",
  walletStatus_sent: "Sent",
  walletStatus_failed: "Failed, balance returned",
  walletStatus_rejected: "Declined by the store, balance returned",
  walletStatus_cancelled: "Cancelled",
  walletKind_overpayment: "Overpayment credited",
  walletKind_payment: "Used at checkout",
  walletKind_withdrawal: "Withdrawal",
  walletKind_withdrawal_fee: "Withdrawal network fee",
  walletKind_reversal: "Returned to balance",
  walletNoTronLink: "Install TronLink, or open this page in a wallet browser, to sign in with your address.",
  // client-side strings (sent to checkout.js)
  walletOffer: "Use {amount} {symbol} from your balance at this store? {remaining} {symbol} will stay to send.",
  walletOfferFull: "Use {amount} {symbol} from your balance at this store? Nothing will be left to send.",
  walletNone: "No balance at this store for {address}.",
  walletApplied: "Balance applied.",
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
  walletPay: "ادفع من رصيد محفظتك",
  walletLink: "محفظتك",
  walletNote: "دفعت أكثر من المطلوب؟ الزيادة تصبح رصيدًا لك عند هذا المتجر. استخدمها هنا في المرة القادمة أو اسحبها من",
  walletTitle: "محفظتك",
  walletIntro: "رصيد من دفعاتك بهذا العنوان: أي مبلغ دفعته فوق قيمة الفاتورة يبقى هنا. استخدمه عند الدفع التالي لنفس المتجر، أو اسحبه. رسوم الشبكة للسحب تُخصم من رصيدك.",
  walletConnect: "الاتصال عبر TronLink",
  walletSigning: "أكّد التوقيع في TronLink…",
  walletEmptyAll: "لا يوجد رصيد لهذا العنوان بعد.",
  walletBalances: "الأرصدة",
  walletHistory: "السجل",
  walletWithdrawals: "السحوبات",
  walletWithdraw: "سحب",
  walletToAddress: "إلى عنوان TRON هذا",
  walletAmount: "المبلغ",
  walletQuote: "ستستلم {net} {symbol}: {amount} ناقص رسوم الشبكة {fee} التي تدفعها أنت.",
  walletRequest: "طلب السحب",
  walletRequested: "تم الطلب. يرسله المتجر من محفظته، عادة خلال يوم.",
  walletCancel: "إلغاء",
  walletSignOut: "تسجيل الخروج",
  walletStatus_requested: "بانتظار المتجر",
  walletStatus_broadcast: "جارٍ الإرسال",
  walletStatus_sent: "تم الإرسال",
  walletStatus_failed: "فشل، وأُعيد الرصيد",
  walletStatus_rejected: "رفضه المتجر، وأُعيد الرصيد",
  walletStatus_cancelled: "أُلغي",
  walletKind_overpayment: "زيادة في الدفع أُضيفت",
  walletKind_payment: "استُخدم عند الدفع",
  walletKind_withdrawal: "سحب",
  walletKind_withdrawal_fee: "رسوم شبكة السحب",
  walletKind_reversal: "أُعيد إلى الرصيد",
  walletNoTronLink: "ثبّت TronLink أو افتح هذه الصفحة في متصفح المحفظة لتسجيل الدخول بعنوانك.",
  walletOffer: "استخدام {amount} {symbol} من رصيدك عند هذا المتجر؟ سيبقى {remaining} {symbol} للإرسال.",
  walletOfferFull: "استخدام {amount} {symbol} من رصيدك عند هذا المتجر؟ لن يبقى شيء للإرسال.",
  walletNone: "لا يوجد رصيد عند هذا المتجر للعنوان {address}.",
  walletApplied: "تم تطبيق الرصيد.",
  copied: "تم النسخ",
  timeLeft: "متبقٍ {time}",
  expired: "منتهية",
  txSent: "تم إرسال المعاملة. بانتظار التأكيد…",
  unlockTronLink: "افتح قفل TronLink وحاول مرة أخرى.",
  cancelled: "تم إلغاء الدفع",
};

const DICTS: Record<Locale, Messages> = { en, ar };
export const CLIENT_KEYS = [
  "copied", "timeLeft", "expired", "txSent", "unlockTronLink", "cancelled", "partialReceived", "sendRemaining",
  "walletOffer", "walletOfferFull", "walletNone", "walletApplied", "walletSigning", "walletNoTronLink",
] as const;
/** Strings the wallet page's script needs (statuses and ledger kinds are looked up by suffix). */
export const WALLET_CLIENT_KEYS = (Object.keys(en) as (keyof Messages)[]).filter((k) => k.startsWith("wallet"));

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
    walletMessages: Object.fromEntries(WALLET_CLIENT_KEYS.map((k) => [k, dict[k]])),
  };
}

export type Translator = ReturnType<typeof translator>;
