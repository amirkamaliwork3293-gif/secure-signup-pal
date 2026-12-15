/**
 * تحلیل‌گر نیت «دستیار هوشمند صوتی» — کاملاً محلی، قطعی (deterministic) و بدون
 * هیچ AI/API. سبک نگارش قواعد دقیقاً مثل `persian-nlu.ts` است: نرمال‌سازی متن،
 * جدول کلمات عددی، و امتیازدهی تطبیق رشته (همان `scoreProduct`).
 *
 * ورودی: متن رونویسی‌شده‌ی گفتار.
 * خروجی: یکی از نیت‌های زیر —
 *   customer_debt       بدهکار / طلبکار / تسویه مشتری
 *   expense             ثبت هزینه (با تاریخ شمسی اختیاری)
 *   product_add         افزودن کالا به فهرست محصولات
 *   product_price_edit  ویرایش قیمت کالا
 *   reminder            یادآوری با تاریخ شمسی و ساعت
 *   open_reminders       نمایش برنامه/یادآوری‌های یک روز
 *   open_invoice        باز کردن فاکتورهای یک مشتری
 *   query               سؤال گزارشی (فقط خواندن)
 *   manual_ledger       ثبت فروش/سود/یادداشت روزانه بدون فاکتور
 *   invoice_item        پیش‌فرض: همان رفتار فعلی «ثبت صوتی فاکتور»
 *   unknown             هیچ‌کدام
 *
 * قاعده‌ی مهم: دستورهای عملی (فاکتور، بدهی، هزینه، محصول، یادآوری) دست‌نخورده
 * می‌مانند. جمله‌ی نامرتبط یا سؤال نامشخص دیگر به «کالا پیدا نشد» نمی‌افتد.
 */

import {
  customerBalance,
  customerFullName,
  invoicesOfCustomer,
  jalaliToTimestamp,
  parseJalaliInput,
  toJalali,
  toJalaliInputDate,
  type Customer,
  type Expense,
  type Invoice,
  type ManualLedgerEntry,
  type ManualLedgerKind,
  type Product,
} from "@/lib/store";
import {
  extractSpokenMobile,
  isClearProductWinner,
  matchProducts,
  normalizeFa,
  parseVoiceText,
  stripSpokenMobile,
  type ParseResult,
  type ParsedCandidate,
} from "@/lib/voice/persian-nlu";
import {
  NUMBER_WORDS,
  collectAmountRuns,
  tokenToNumber,
} from "@/lib/voice/fa-amount";
import { isClearPersonWinner, matchPersons, scorePersonName } from "@/lib/voice/person-match";
import { parseProductVoiceText, type ParsedProductItem } from "@/lib/voice/product-nlu";
import {
  buildQueryAnswer,
  type QueryKind,
  type QueryRange,
  type QuerySpec,
} from "@/lib/voice/assistant-queries";

// ─── انواع ────────────────────────────────────────────────────────────────────

export type AssistantContext = {
  products: Product[];
  customers: Customer[];
  invoices: Invoice[];
  expenses: Expense[];
  /** ثبت‌های دستی فروش/سود روز — برای پاسخ گزارش‌ها */
  manualLedger?: ManualLedgerEntry[];
  /** «اکنون» — فقط برای تاریخ‌های نسبی و تست */
  now?: number;
};

export type CustomerCandidate = { customer: Customer; score: number };

/**
 * نقش حساب مشتری در زبان فروشنده:
 *   debtor   = مشتری به ما بدهکار است (مانده مثبت)
 *   creditor = مشتری از ما طلبکار است (مانده منفی)
 *   settle   = تسویه / پرداخت روی مانده‌ی موجود
 */
export type CustomerLedgerRole = "debtor" | "creditor" | "settle";

export type AssistantIntent =
  | { kind: "balance_lookup"; raw: string; ids: string[]; heading: string }
  | {
      kind: "customer_debt";
      raw: string;
      /** نامی که از جمله استخراج شد (برای نمایش و ساخت مشتری جدید) */
      customerName: string;
      amount: number;
      role: CustomerLedgerRole;
      /** تسویه بدون مبلغ → کل مانده در لحظه‌ی اجرا */
      settleAll: boolean;
      /** اگر کاربر تاریخ تراکنش گفته باشد (نه موعد تسویه) */
      at?: number;
      /** موعد تسویه شمسی YYYY/MM/DD — «تا تاریخ ۳۰ مهر» */
      settlementDate?: string;
      /** موبایل گفته‌شده همراه نام */
      phone?: string;
      /** نزدیک‌ترین مشتری‌های موجود، مرتب بر اساس امتیاز */
      candidates: CustomerCandidate[];
      /** یک تطبیق واضح وجود دارد → بدون پرسیدن ثبت شود */
      clearWinner: boolean;
    }
  | {
      kind: "expense";
      raw: string;
      title: string;
      amount: number;
      /** دوره‌ی تکرار به روز (۳۰ = ماهانه، ۷ = هفتگی، ۳۶۵ = سالانه) */
      recurringDays?: number;
      /** اگر کاربر تاریخ گفته باشد، وگرنه «اکنون» */
      at: number;
      dateSpoken: boolean;
    }
  | {
      kind: "product_price_edit";
      raw: string;
      productPhrase: string;
      price: number;
      candidates: ParsedCandidate[];
      clearWinner: boolean;
      /** کاربر گفته «همه‌شون»/«هرچی …» → پیشنهاد اعمال روی همه‌ی موارد مشابه */
      applyAllHint: boolean;
    }
  | {
      kind: "reminder";
      raw: string;
      title: string;
      dueAt: number;
      /** ساعت گفته نشد و ۹ صبح فرض شد */
      timeDefaulted: boolean;
      /** تاریخ گفته نشد و «امروز» فرض شد */
      dateDefaulted: boolean;
      recurringDays?: number;
    }
  | {
      kind: "open_reminders";
      raw: string;
      /** روزی که باید در صفحهٔ یادآوری‌ها باز شود */
      at: number;
    }
  | { kind: "query"; raw: string; queryKind: QueryKind; answer: string }
  | {
      kind: "product_add";
      raw: string;
      items: ParsedProductItem[];
    }
  | {
      kind: "open_invoice";
      raw: string;
      customerName: string;
      candidates: CustomerCandidate[];
      invoices: Invoice[];
      clearWinner: boolean;
    }
  | {
      kind: "manual_ledger";
      raw: string;
      entryKind: ManualLedgerKind;
      amount: number;
      title: string;
      at: number;
      dateSpoken: boolean;
    }
  | { kind: "invoice_item"; raw: string; result: ParseResult }
  | { kind: "unknown"; raw: string; reason: string };

// ─── اعداد و مبالغ ────────────────────────────────────────────────────────────

/**
 * انتخاب «مبلغ» از میان عبارت‌های عددی جمله: اولویت با عبارتی که واحد پول یا
 * ضریب (هزار/میلیون) دارد؛ در نبودش آخرین عبارت عددی. بقیه‌ی توکن‌ها برگردانده
 * می‌شوند تا از آن‌ها نام/عنوان ساخته شود (اعداد داخل نام کالا حفظ می‌شوند).
 */
function extractAmount(tokens: string[]): { amount: number; restTokens: string[] } {
  const runs = collectAmountRuns(tokens);
  if (runs.length === 0) return { amount: 0, restTokens: tokens };
  const anchored = runs.filter((r) => r.hasAnchor);
  const pool = anchored.length > 0 ? anchored : runs;
  const chosen = pool[pool.length - 1];
  const restTokens = [...tokens.slice(0, chosen.from), ...tokens.slice(chosen.to)];
  return { amount: chosen.amount, restTokens };
}

// ─── ابزارهای متن ─────────────────────────────────────────────────────────────

const FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";

function digitsToLatin(s: string): string {
  let out = "";
  for (const ch of s) {
    const fi = FA_DIGITS.indexOf(ch);
    const ai = AR_DIGITS.indexOf(ch);
    if (fi >= 0) out += String(fi);
    else if (ai >= 0) out += String(ai);
    else out += ch;
  }
  return out;
}

/**
 * نرمال‌سازی «نیمه‌کامل» — مثل normalizeFa است ولی «/» و «:» را نگه می‌دارد،
 * چون تاریخ شمسی («۴/۴/۱۴۰۵») و ساعت («۱۳:۳۰») بدون آن‌ها از دست می‌روند.
 * normalizeFa عمداً دست نمی‌خورد؛ این تابع فقط برای نیت «یادآوری» است.
 */
function normalizeKeepSeparators(input: string): string {
  return digitsToLatin(input)
    .replace(/‌/g, " ")
    .replace(/[ي]/g, "ی")
    .replace(/[ك]/g, "ک")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ؤ]/g, "و")
    .replace(/[ئ]/g, "ی")
    .replace(/[ً-ْ]/g, "")
    .replace(/[^؀-ۿ0-9a-zA-Z\s.:/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(s: string): string[] {
  return s.split(" ").filter(Boolean);
}

function joinClean(tokens: string[], isNoise: (t: string) => boolean): string {
  return tokens
    .filter((t) => !isNoise(t))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── تطبیق مشتری (نام کوچک متفاوت = شخص دیگر، نه برنده‌ی فامیلی) ─────────────

function matchCustomers(phrase: string, list: Customer[]): CustomerCandidate[] {
  return matchPersons(phrase, list).map((c) => ({ customer: c.customer, score: c.score }));
}

// ─── الگوهای تشخیص نیت ────────────────────────────────────────────────────────
// همه‌ی الگوها روی متنِ نرمال‌شده نوشته شده‌اند (آ→ا، ي→ی، بدون نیم‌فاصله).

const RE_REMINDER =
  /یاداور|یادم بنداز|یادم باشه|به یادم|یادآوری|الارم|آلارم|یادم نره|یادُم نره|ریمایندر|بیدارم کن|یاد من باش/;
const RE_PRICE_EDIT =
  /ویرایش قیمت|تغییر قیمت|قیمت جدید|قیمتش? ?(رو|را)? ?(عوض|اصلاح|تغییر)|قیمت.*(بشه|بشود|بکن|کن|بذار|بزن)|قیمتش? ?(بشه|بشود)/;
/** طلبکار = مشتری از ما طلب دارد (مانده منفی). جدا از «بدهکار». */
const RE_CREDITOR = /طلبکار|(بهش|به او|بهشون) بدهکارم|بدهکارم به|به .{1,40} بدهکارم|از من طلب/;
const RE_DEBTOR = /بدهکار|بدهی|طلب داره|طلب دارد|نسیه اش|نسیه|بدهکاره|بدهکارشه|ازش طلب/;
const RE_SETTLE = /تسویه|پرداخت کرد|واریز کرد|صاف کرد|حساب ?(رو|را)? ?داد|پس داد/;
const RE_LEDGER = /طلبکار|بدهکار|بدهی|طلب|نسیه اش|تسویه|پرداخت کرد|واریز کرد/;
const RE_EXPENSE = /هزینه|اجاره|قبض|حقوق|فیش|خرج|قسط|پول آب|پول برق|پول گاز|شارژ ساختمان/;
const RE_APPLY_ALL = /همه|همشون|همه شون|تمام|هرچی|هر چی|هرچه/;
/** افزودن کالا به فهرست محصولات — نه به فاکتور جاری */
const RE_PRODUCT_ADD =
  /ثبت محصول|محصول جدید|(?:به|تو|در|روی)\s+محصولات\w*|(?:به|تو|در)\s+کالاها?\w*|لیست کالا|موجودی .{0,24}اضافه/;
const RE_TO_INVOICE = /به فاکتور|روی فاکتور|تو فاکتور/;
const RE_OPEN_INVOICE =
  /فاکتور.{0,48}(باز کن|بازکن|نشون بده|نشان بده|بیار|بده ببینم|پیدا کن|چیه|چیست|کجاست)|باز کن.{0,24}فاکتور|(برو( به)?|ببر( به)?) فاکتور/;
/** ثبت فروش/سود روزانه بدون فاکتور — جدا از سؤال «چقدر فروختم» */
const RE_MANUAL_SALES = /فروش|فروشم|فروختم|درآمد|درامد/;
const RE_MANUAL_PROFIT = /سود|سودم|سوددهی|سوداوری|درآوردم|در اوردم/;
const RE_LEDGER_WRITE = /ثبت کن|ثبت بکن|بنویس|یادداشت|بزن تو گزارش/;
const RE_QUESTION_MARKERS = /چقدر|چقد|چنده|چیه|چیست|گزارش|\bبگو\b/;

/** نشانه‌ی سؤال / گزارش — برای جدا کردن پرسش از دستور ثبت */
function looksLikeQuestion(norm: string): boolean {
  return /(چقدر|چقد|چند\s*تا|چندتا|چنده|چیه|چیست|کیه|کیست|گزارش|بگو\b|داشتم|کردم|فروختم|درآوردم|در اوردم|گیرم|وضعیت حساب|حسابش|بدهکاره|طلبکاره)/.test(
    norm,
  );
}

function extractQueryRange(norm: string): QueryRange | undefined {
  if (/دیروز/.test(norm)) return "yesterday";
  if (/امروز/.test(norm)) return "today";
  if (/این\s*هفته|هفته\s*(ی\s*)?(جاری|الان)/.test(norm)) return "week";
  if (/این\s*ماه|ماه\s*(جاری|الان)|ماه\s*چقدر/.test(norm)) return "month";
  if (/امسال|این\s*سال|سال\s*(جاری|الان)/.test(norm)) return "year";
  if (/(از\s*اول|از\s*ابتدا|تا\s*الان|کل\s*(سود|فروش|هزینه)|همه\s*(ی\s*)?(سود|فروش))/.test(norm))
    return "all";
  return undefined;
}

const QUERY_NAME_NOISE = new Set([
  "است",
  "هست",
  "هستش",
  "شد",
  "شده",
  "چقدر",
  "چقد",
  "چند",
  "چیه",
  "چیست",
  "کیه",
  "بگو",
  "گزارش",
  "وضعیت",
  "حساب",
  "حسابش",
  "مانده",
  "داره",
  "دارد",
  "دارم",
  "هست",
  "من",
  "رو",
  "را",
  "به",
  "از",
  "برای",
  "و",
]);

function extractQueryCustomerName(norm: string): string {
  return joinClean(tokensOf(norm), (t) => {
    if (HONORIFICS.has(t) || QUERY_NAME_NOISE.has(t) || isWhenNoise(t)) return true;
    return /^(بدهکار|طلبکار|بدهی|طلب|چقدر|چند)/.test(t);
  });
}

/**
 * تشخیص نیت پرسشی. الگوهای خاص‌تر اول می‌آیند تا «پرسودترین» با «چقدر سود»
 * قاطی نشود، و سؤال وضعیت مشتری قبل از دستور ثبت بدهی گرفته شود.
 */
function detectQuery(norm: string): QuerySpec | null {
  const range = extractQueryRange(norm);
  const q = looksLikeQuestion(norm);
  const reportCue = q || !!range || /^(سود|سودم|فروش|فروشم|گزارش)$/.test(norm);

  if (/(پرسود|پر سود|بیشترین سود|سود اورترین|سوداورترین)/.test(norm)) {
    return { kind: "most_profitable", range };
  }
  if (/(کم سود|کمسود|کمترین سود|بی سود|بیسود)/.test(norm)) {
    return { kind: "least_profitable", range };
  }
  if (/(بهترین مشتری|مشتری برتر|وفادارترین مشتری|بیشترین خرید)/.test(norm)) {
    return { kind: "best_customers", range };
  }
  if (/(پرفروش|پر فروش|بیشترین فروش|بیشتر فروش رفته)/.test(norm)) {
    return { kind: "top_selling", range };
  }
  if (/(کم\s*بود|رو\s*به\s*اتمام|موجودی\s*کم|کالاهای?\s*تمام|ته\s*کشید)/.test(norm) && reportCue) {
    return { kind: "low_stock" };
  }
  if (/(چند\s*(تا\s*)?فاکتور|تعداد فاکتور|چند فاکتور)/.test(norm)) {
    return { kind: "invoice_count", range };
  }

  const genericDebtors =
    /چند\s*تا\s*بدهکار|چندتا بدهکار|تعداد بدهکار|بدهکارها|بدهکاران|جمع بدهی|چقدر طلب(?!کار)|طلبم چقدر/.test(
      norm,
    );
  const genericCreditors = /چند\s*تا\s*طلبکار|چندتا طلبکار|طلبکارها|طلبکاران|جمع طلبکاری/.test(
    norm,
  );
  if (genericDebtors) return { kind: "debtors" };
  if (genericCreditors) return { kind: "creditors" };

  if (
    (/(وضعیت حساب|حسابش|مانده حساب)/.test(norm) || (/(بدهکار|طلبکار|بدهی)/.test(norm) && q)) &&
    !genericDebtors &&
    !genericCreditors
  ) {
    const customerName = extractQueryCustomerName(norm);
    if (customerName) return { kind: "customer_status", customerName };
    if (/(طلبکار)/.test(norm)) return { kind: "creditors" };
    if (/(بدهکار|بدهی)/.test(norm)) return { kind: "debtors" };
  }

  if (/(سود\s*خالص|سود\s*بعد|سود\s*واقعی|برام\s*موند|چقدر\s*برام)/.test(norm)) {
    return { kind: "net_profit", range };
  }
  if (/(سود|سودم|سوددهی|سوداوری|درآوردم|در اوردم|گیرم)/.test(norm) && reportCue) {
    return { kind: "profit", range };
  }

  if (/(فروش|فروختم|فروشم|درآمد)/.test(norm) && !RE_PRODUCT_ADD.test(norm) && reportCue) {
    return { kind: "sales", range };
  }

  if (RE_EXPENSE.test(norm)) {
    const expenseQuestion = /(چقدر|جمع|گزارش|داشتم|کردم|چیه)/.test(norm);
    const money = collectAmountRuns(tokensOf(norm)).some((r) => r.hasAnchor || r.amount >= 1000);
    // «چقدر هزینه کردم» / «هزینه این ماه» سؤال است؛ «ماهانه ۴۵ میلیون هزینه اجاره» ثبت است
    if (expenseQuestion || (range && !money)) {
      return { kind: "expenses", range };
    }
  }

  if (/گزارش/.test(norm) && (q || range || /^گزارش/.test(norm))) {
    return { kind: "snapshot", range };
  }

  return null;
}

/** افزودن به فهرست محصولات — جمله‌بندی آزاد («به محصولاتم اضافه کن») */
function looksLikeProductAdd(norm: string): boolean {
  if (RE_TO_INVOICE.test(norm)) return false;
  if (RE_PRODUCT_ADD.test(norm)) return true;
  const catalog = /محصول|کالاها|لیست کالا/.test(norm);
  const addToList = /اضافه(?:\s*(?:شود|بشه|کن(?:م|ید|ین)?|بکن(?:م)?))|بذار|بگذار/.test(norm);
  if (addToList && catalog) return true;
  // «۱۵۰ عدد پیراهن با قیمت ۲۰۰ هزار اضافه شود» بدون گفتن «محصولات»
  if (/اضافه شود|اضافه بشه/.test(norm) && /قیمت|هر\s*عدد/.test(norm)) return true;
  return false;
}

/** «۲ تا نون»، «سه عدد شیر»، «به فاکتور اضافه کن» — دستور ثبت فاکتور است */
function looksLikeInvoiceCommand(norm: string): boolean {
  if (RE_TO_INVOICE.test(norm)) return true;
  if (/\d+(\.\d+)?\s*(تا|عدد|کیلو|کیلوگرم|گرم|دونه|دونا|تاي)/.test(norm)) return true;
  if (/هر\s*(عدد|تا|دونه|کدوم|کدام)/.test(norm) && collectAmountRuns(tokensOf(norm)).some((r) => r.hasAnchor)) {
    return true;
  }
  const tokens = tokensOf(norm);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokenToNumber(tokens[i]) === undefined) continue;
    if (/^(تا|عدد|کیلو|کیلوگرم|گرم|دونه|دونا)$/.test(tokens[i + 1])) return true;
  }
  return false;
}

// ─── واژه‌های بی‌اثر هر نیت ───────────────────────────────────────────────────

const HONORIFICS = new Set([
  "اقا",
  "اقای",
  "خانم",
  "خانوم",
  "جناب",
  "حاج",
  "حاجی",
  "مهندس",
  "دکتر",
  "سید",
  "استاد",
  "سرکار",
]);

/** ماه‌های شمسی بعد از normalizeFa (آ → ا) */
const JMONTH_INDEX: Record<string, number> = {
  فروردین: 1,
  اردیبهشت: 2,
  خرداد: 3,
  تیر: 4,
  مرداد: 5,
  شهریور: 6,
  مهر: 7,
  ابان: 8,
  اذر: 9,
  دی: 10,
  بهمن: 11,
  اسفند: 12,
};

const DAY_WORDS: Record<string, number> = {
  ...NUMBER_WORDS,
  اول: 1,
  یکم: 1,
  دوم: 2,
  سوم: 3,
  چهارم: 4,
  پنجم: 5,
  ششم: 6,
  هفتم: 7,
  هشتم: 8,
  نهم: 9,
  دهم: 10,
  یازدهم: 11,
  دوازدهم: 12,
  سیزدهم: 13,
  چهاردهم: 14,
  پانزدهم: 15,
  پونزدهم: 15,
  شانزدهم: 16,
  شونزدهم: 16,
  هفدهم: 17,
  هجدهم: 18,
  هیجدهم: 18,
  نوزدهم: 19,
  بیستم: 20,
  سیام: 30,
};

const DEBT_NOISE = new Set([
  "است",
  "هست",
  "شد",
  "شده",
  "میشه",
  "بشه",
  "بهش",
  "به",
  "از",
  "برای",
  "بابت",
  "من",
  "رو",
  "را",
  "هم",
  "حساب",
  "کرد",
  "کرده",
  "مبلغ",
  "دیگه",
  "ثبت",
  "کن",
  "بنویس",
  "بزن",
  "نسیه",
  "و",
  "شماره",
  "تلفن",
  "موبایل",
  "همراه",
  "تا",
  "تاریخ",
  "مهلت",
  "سررسید",
  "موعد",
  "تسویه",
  "با",
]);

function isDebtNoise(t: string): boolean {
  if (HONORIFICS.has(t) || DEBT_NOISE.has(t) || isWhenNoise(t)) return true;
  return /^(بدهکار|طلبکار|بدهی|طلب|داره|دارد|دارم|پرداخت|تسویه|واریز|پس)/.test(t);
}

const EXPENSE_NOISE = new Set([
  "است",
  "هست",
  "شد",
  "شده",
  "میشه",
  "بشه",
  "برای",
  "بابت",
  "من",
  "رو",
  "را",
  "هم",
  "مبلغ",
  "ثبت",
  "کن",
  "بنویس",
  "بزن",
  "یه",
  "یک",
  "هر",
  "ماه",
  "هفته",
  "سال",
  "روز",
  "ماهانه",
  "ماهیانه",
  "هرماه",
  "هفتگی",
  "سالانه",
  "روزانه",
  "پرداخت",
  "و",
]);

function isExpenseNoise(t: string): boolean {
  if (EXPENSE_NOISE.has(t) || isWhenNoise(t)) return true;
  return /^(هزینه|خرج)/.test(t);
}

const LEDGER_NOISE = new Set([
  "است",
  "هست",
  "شد",
  "شده",
  "بود",
  "بوده",
  "میشه",
  "بشه",
  "من",
  "رو",
  "را",
  "هم",
  "مبلغ",
  "ثبت",
  "کن",
  "بنویس",
  "بزن",
  "یه",
  "یک",
  "و",
  "تو",
  "در",
  "گزارش",
  "دفتر",
  "داشتم",
  "کردم",
  "فروختم",
  "فروش",
  "فروشم",
  "سود",
  "سودم",
  "سوددهی",
  "درآمد",
  "درامد",
  "تومان",
  "تومن",
  "ریال",
]);

function isLedgerNoise(t: string): boolean {
  if (LEDGER_NOISE.has(t) || isWhenNoise(t)) return true;
  return /^(درآوردم|گیرم|یادداشت)/.test(t);
}

function hasSpokenMoney(norm: string): boolean {
  const runs = collectAmountRuns(tokensOf(norm));
  return runs.some((r) => r.hasAnchor || r.amount >= 1000);
}

/**
 * «امروز صد میلیون فروش داشتم» ثبت است؛ «امروز چقدر فروش داشتم» سؤال است.
 * مبلغ + (فروش/سود/درآمد/ثبت کن) و بدون واژه‌ی پرسشی.
 */
function looksLikeManualLedger(norm: string): boolean {
  if (RE_QUESTION_MARKERS.test(norm)) return false;
  if (RE_PRICE_EDIT.test(norm) || RE_PRODUCT_ADD.test(norm) || RE_REMINDER.test(norm)) return false;
  if (RE_OPEN_INVOICE.test(norm) || RE_TO_INVOICE.test(norm)) return false;
  if (
    RE_LEDGER.test(norm) ||
    RE_CREDITOR.test(norm) ||
    RE_SETTLE.test(norm) ||
    RE_DEBTOR.test(norm)
  )
    return false;
  if (RE_EXPENSE.test(norm) && !RE_MANUAL_SALES.test(norm) && !RE_MANUAL_PROFIT.test(norm))
    return false;
  if (!hasSpokenMoney(norm)) return false;
  if (RE_MANUAL_SALES.test(norm) || RE_MANUAL_PROFIT.test(norm) || RE_LEDGER_WRITE.test(norm))
    return true;
  // «امروز ۱۰۰ میلیون داشتم» بدون واژه فروش/سود — برای فروشنده معمولاً یعنی فروش روز
  if (/(داشتم|کردم|بود)/.test(norm) && !looksLikeInvoiceCommand(norm)) return true;
  return false;
}

function parseManualLedger(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const now = ctx.now ?? Date.now();
  const when = extractWhen(raw, now, 12);
  const work = when.restNorm || norm;
  const { amount, restTokens } = extractAmount(tokensOf(work));
  if (amount <= 0) {
    return {
      kind: "unknown",
      raw,
      reason:
        "مبلغ را نفهمیدم. مثلاً بگویید «امروز صد میلیون فروش داشتم» یا «پنجاه میلیون سود کردم».",
    };
  }
  const hasSales = RE_MANUAL_SALES.test(norm);
  const hasProfit = RE_MANUAL_PROFIT.test(norm);
  let entryKind: ManualLedgerKind = "sales";
  if (hasProfit && !hasSales) entryKind = "profit";
  else if (hasSales) entryKind = "sales";
  else if (RE_LEDGER_WRITE.test(norm) && !hasSales && !hasProfit) entryKind = "note";
  const cleaned = joinClean(restTokens, isLedgerNoise);
  const fallback =
    entryKind === "profit" ? "سود روز" : entryKind === "note" ? "یادداشت روز" : "فروش روز";
  return {
    kind: "manual_ledger",
    raw,
    entryKind,
    amount,
    title: cleaned || fallback,
    at: when.dateSpoken || when.timeSpoken ? when.at : now,
    dateSpoken: when.dateSpoken,
  };
}

const PRICE_EDIT_NOISE = new Set([
  "ویرایش",
  "تغییر",
  "اصلاح",
  "عوض",
  "کن",
  "بکن",
  "بشه",
  "بشود",
  "شود",
  "بذار",
  "بگذار",
  "بزن",
  "به",
  "را",
  "رو",
  "جدید",
  "همه",
  "همشون",
  "شون",
  "تمام",
  "هرچی",
  "هرچه",
  "چی",
  "هر",
  "که",
  "داشت",
  "دارد",
  "داره",
  "بود",
  "باشه",
  "هست",
  "است",
  "میشه",
  "شد",
  "شده",
  "مبلغ",
  "بفروش",
  "از",
  "این",
  "اون",
  "و",
]);

function isPriceEditNoise(t: string): boolean {
  if (PRICE_EDIT_NOISE.has(t)) return true;
  return /^قیمت/.test(t);
}

const REMINDER_NOISE = new Set([
  "ساعت",
  "تاریخ",
  "دقیقه",
  "صبح",
  "عصر",
  "شب",
  "ظهر",
  "بعدازظهر",
  "بعد",
  "از",
  "فردا",
  "پس",
  "پسفردا",
  "امروز",
  "دیروز",
  "هفته",
  "ماه",
  "سال",
  "روز",
  "دیگه",
  "اینده",
  "هر",
  "نیم",
  "ربع",
  "و",
  "برای",
  "را",
  "رو",
  "که",
  "به",
  "کن",
  "بکن",
  "بزن",
  "بذار",
  "یه",
  "یک",
  "ثبت",
  "هفتگی",
  "ماهانه",
  "ماهیانه",
  "سالانه",
  "روزانه",
]);

function isReminderNoise(t: string): boolean {
  if (REMINDER_NOISE.has(t) || isWhenNoise(t)) return true;
  return /^(یاداور|یادم|یاد|بنداز|باشه|الارم|نره)/.test(t) || /^\d+$/.test(t);
}

function isWhenNoise(t: string): boolean {
  if (t in JMONTH_INDEX) return true;
  return /^(تاریخ|ساعت|دقیقه|صبح|عصر|شب|ظهر|بعدازظهر|فردا|پسفردا|امروز|دیروز|هفته|ماه|سال|روز|دیگه|اینده|نیم|ربع)$/.test(
    t,
  );
}

// ─── تکرارشونده ───────────────────────────────────────────────────────────────

function detectRecurringDays(norm: string): number | undefined {
  if (/ماهانه|ماهیانه|هرماه|هر ماه/.test(norm)) return 30;
  if (/هفتگی|هر هفته/.test(norm)) return 7;
  if (/سالانه|هر سال/.test(norm)) return 365;
  if (/روزانه|هر روز/.test(norm)) return 1;
  return undefined;
}

// ─── تاریخ و ساعت شمسی (روز، ماه، سال — به ترتیب ایرانی) ───────────────────────

type TimePart = { h: number; min: number; matched: string };
type DatePart = { jy: number; jm: number; jd: number; matched: string };

type WhenPart = {
  at: number;
  date: DatePart | null;
  time: TimePart | null;
  offset: number | null;
  dateSpoken: boolean;
  timeSpoken: boolean;
  /** متن بدون عبارت تاریخ/ساعت — برای استخراج نام/عنوان */
  restNorm: string;
};

const PERIOD_TOKENS = new Set(["صبح", "عصر", "شب", "ظهر", "بعدازظهر", "بعد", "از"]);

/** عدد ساعت/دقیقه: «۲۲»، «هفده»، «بیست و دو»، «چهل و پنج» */
function parseFaClockInt(
  tokens: string[],
  i: number,
  max: number,
): { n: number; next: number } | null {
  if (i >= tokens.length) return null;
  const t = tokens[i];
  if (/^\d{1,2}$/.test(t)) {
    const n = parseInt(t, 10);
    if (n >= 0 && n <= max) return { n, next: i + 1 };
    return null;
  }
  const w = NUMBER_WORDS[t];
  if (w === undefined) return null;
  if (w >= 20 && w <= 50 && w % 10 === 0 && tokens[i + 1] === "و") {
    const ones = NUMBER_WORDS[tokens[i + 2]];
    if (ones !== undefined && ones >= 1 && ones <= 9) {
      const n = w + ones;
      if (n <= max) return { n, next: i + 3 };
    }
  }
  if (w <= max) return { n: w, next: i + 1 };
  return null;
}

function skipPeriodTokens(tokens: string[], i: number): number {
  while (i < tokens.length && PERIOD_TOKENS.has(tokens[i])) i++;
  return i;
}

function applyClockPeriod(h: number, semi: string): number {
  const evening = /عصر|شب|بعد از ظهر|بعدازظهر/.test(semi);
  const noon = /ظهر/.test(semi) && !/بعد ?از ?ظهر|بعدازظهر/.test(semi);
  if (evening && h === 12) return 0;
  if ((evening || noon) && h < 12) return h + 12;
  if (/صبح/.test(semi) && h === 12) return 0;
  return h;
}

function extractTime(rawSemi: string): TimePart | null {
  const semi = rawSemi
    .replace(/ساعت(\d)/g, "ساعت $1")
    .replace(/(\d{1,2})\s*و\s*(\d{1,2})/g, "$1 و $2")
    .replace(/(\d{1,2})دقیقه/g, "$1 دقیقه")
    .replace(/\s+/g, " ")
    .trim();

  const colon = semi.match(/(?:ساعت\s+)?(\d{1,2})\s*:\s*(\d{1,2})/);
  if (colon) {
    const h = applyClockPeriod(parseInt(colon[1], 10), semi);
    const min = parseInt(colon[2], 10);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return { h, min, matched: colon[0] };
    }
  }

  const tokens = tokensOf(semi);
  const saatIdx = tokens.indexOf("ساعت");
  if (saatIdx >= 0) {
    const hour = parseFaClockInt(tokens, saatIdx + 1, 23);
    if (hour) {
      let i = skipPeriodTokens(tokens, hour.next);
      let min = 0;
      if (tokens[i] === "و") {
        if (tokens[i + 1] === "نیم") {
          min = 30;
          i += 2;
        } else if (tokens[i + 1] === "ربع") {
          min = 15;
          i += 2;
        } else if (tokens[i + 1] === "سه" && tokens[i + 2] === "ربع") {
          min = 45;
          i += 3;
        } else {
          const minute = parseFaClockInt(tokens, i + 1, 59);
          if (minute) {
            min = minute.n;
            i = minute.next;
            if (tokens[i] === "دقیقه") i++;
          }
        }
      }
      i = skipPeriodTokens(tokens, i);
      const h = applyClockPeriod(hour.n, semi);
      if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
        return { h, min, matched: tokens.slice(saatIdx, i).join(" ") };
      }
    }
  }

  // «۲۲ و ۱۷ دقیقه» بدون گفتن کلمه‌ی ساعت
  const loose = tokensOf(semi);
  for (let i = 0; i < loose.length; i++) {
    if (loose[i] === "ساعت") continue;
    const hour = parseFaClockInt(loose, i, 23);
    if (!hour || loose[hour.next] !== "و") continue;
    const minute = parseFaClockInt(loose, hour.next + 1, 59);
    if (!minute) continue;
    let end = minute.next;
    if (loose[end] !== "دقیقه") continue;
    end++;
    const h = applyClockPeriod(hour.n, semi);
    if (h >= 0 && h <= 23) {
      return { h, min: minute.n, matched: loose.slice(i, end).join(" ") };
    }
  }
  return null;
}

/**
 * تاریخ عددی. ترتیب ایرانی: روز / ماه / سال («۴/۴/۱۴۰۵»).
 * اگر بخش اول ۳–۴ رقمی باشد سال فرض می‌شود («۱۴۰۵/۴/۴»).
 */
function extractNumericJalali(semi: string): DatePart | null {
  const m = semi.match(/(?:تاریخ\s+)?(\d{1,4})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{1,4})/);
  if (m) {
    const a = m[1];
    const b = m[2];
    const c = m[3];
    const ymd = a.length >= 3 ? `${a}/${b}/${c}` : `${c}/${b}/${a}`;
    const parsed = parseJalaliInput(ymd);
    if (parsed && parsed.jy >= 1300 && parsed.jy <= 1500) {
      return { ...parsed, matched: m[0] };
    }
  }
  const spaced = semi.match(/تاریخ\s+(\d{1,2})\s+(\d{1,2})\s+(\d{3,4})/);
  if (spaced) {
    const parsed = parseJalaliInput(`${spaced[3]}/${spaced[2]}/${spaced[1]}`);
    if (parsed && parsed.jy >= 1300 && parsed.jy <= 1500) {
      return { ...parsed, matched: spaced[0] };
    }
  }
  return null;
}

function parseDayAtEnd(tokens: string[]): { day: number; used: number } | null {
  if (tokens.length === 0) return null;
  const last = tokens[tokens.length - 1];
  if (tokens.length >= 3 && tokens[tokens.length - 2] === "و") {
    const tens = DAY_WORDS[tokens[tokens.length - 3]];
    const ones = DAY_WORDS[last];
    if (tens && ones && tens >= 20 && ones <= 9) {
      const n = tens + ones;
      if (n >= 1 && n <= 31) return { day: n, used: 3 };
    }
  }
  if (/^\d{1,2}$/.test(last)) {
    const n = parseInt(last, 10);
    if (n >= 1 && n <= 31) return { day: n, used: 1 };
  }
  const n = DAY_WORDS[last];
  if (n !== undefined && n >= 1 && n <= 31) return { day: n, used: 1 };
  return null;
}

function parseYearPhrase(tokens: string[], fallbackYear: number): { year: number; used: number } {
  let t = tokens;
  let usedPrefix = 0;
  if (t[0] === "سال") {
    t = t.slice(1);
    usedPrefix = 1;
  }
  if (t.length === 0) return { year: fallbackYear, used: 0 };
  if (/^\d{3,4}$/.test(t[0])) {
    const y = parseInt(t[0], 10);
    if (y >= 1300 && y <= 1500) return { year: y, used: usedPrefix + 1 };
  }
  const runs = collectAmountRuns(t);
  const y = runs[0]?.amount;
  if (y && y >= 1300 && y <= 1500) return { year: y, used: usedPrefix + runs[0].to };
  return { year: fallbackYear, used: 0 };
}

/**
 * «چهار تیر ۱۴۰۵»، «پانزدهم فروردین»، «تاریخ بیست اردیبهشت هزار و چهارصد و پنج»
 * ترتیب ایرانی: اول روز، بعد ماه، بعد سال (سال اگر گفته نشود سال جاری است).
 */
function extractSpokenJalali(norm: string, now: number): DatePart | null {
  const tokens = tokensOf(norm);
  const monthIdx = tokens.findIndex((t) => t in JMONTH_INDEX);
  if (monthIdx < 0) return null;

  const jm = JMONTH_INDEX[tokens[monthIdx]];
  const today = toJalali(now);
  const fallbackYear = today?.jy ?? 1405;

  const lookback = tokens.slice(Math.max(0, monthIdx - 4), monthIdx);
  const dayHit = parseDayAtEnd(lookback);
  if (!dayHit) return null;
  const jd = dayHit.day;

  const yearHit = parseYearPhrase(tokens.slice(monthIdx + 1, monthIdx + 8), fallbackYear);

  const dayTokenStart = monthIdx - dayHit.used;
  const historyToken = dayTokenStart > 0 && tokens[dayTokenStart - 1] === "تاریخ" ? 1 : 0;
  const from = dayTokenStart - historyToken;
  const to = monthIdx + 1 + yearHit.used;
  const matched = tokens.slice(from, to).join(" ");
  return { jy: yearHit.year, jm, jd, matched };
}

function relativeDayOffset(norm: string): { days: number; matched: string } | null {
  if (/پس فردا|پسفردا/.test(norm)) {
    return { days: 2, matched: /پس ?فردا/.exec(norm)?.[0] ?? "پسفردا" };
  }
  if (/فردا/.test(norm)) return { days: 1, matched: "فردا" };
  if (/دیروز/.test(norm)) return { days: -1, matched: "دیروز" };
  const week = norm.match(/هفته (دیگه|بعد|اینده)/);
  if (week) return { days: 7, matched: week[0] };
  const month = norm.match(/ماه (دیگه|بعد|اینده)/);
  if (month) return { days: 30, matched: month[0] };
  if (/امروز/.test(norm)) return { days: 0, matched: "امروز" };
  return null;
}

function toTimestamp(
  date: DatePart | null,
  time: TimePart | null,
  offset: number | null,
  now: number,
  defaultHour: number,
): number {
  const today = toJalali(now);
  const h = time ? time.h : defaultHour;
  const min = time ? time.min : 0;
  try {
    if (date) return jalaliToTimestamp(date.jy, date.jm, date.jd, h, min);
    if (today) {
      return jalaliToTimestamp(today.jy, today.jm, today.jd, h, min) + (offset ?? 0) * 86_400_000;
    }
  } catch {
    return now;
  }
  return now;
}

/**
 * استخراج تاریخ و ساعت از هر دستور (یادآوری، هزینه، تراکنش مشتری).
 * defaultHour: یادآوری ۹ صبح؛ هزینه/تراکنش اگر فقط تاریخ گفته شد ۱۲ ظهر.
 */
function extractWhen(raw: string, now: number, defaultHour: number): WhenPart {
  const semi = normalizeKeepSeparators(raw);
  const norm = normalizeFa(raw);
  const time = extractTime(semi);
  const date = extractNumericJalali(semi) ?? extractSpokenJalali(norm, now);
  const rel = date ? null : relativeDayOffset(norm);

  let rest = semi;
  if (date) rest = rest.replace(date.matched, " ");
  if (time) rest = rest.replace(time.matched, " ");
  if (rel) rest = rest.replace(rel.matched, " ");
  rest = rest.replace(/تاریخ/g, " ");

  return {
    at: toTimestamp(date, time, rel?.days ?? null, now, defaultHour),
    date,
    time,
    offset: rel?.days ?? null,
    dateSpoken: !!(date || rel),
    timeSpoken: !!time,
    restNorm: normalizeFa(rest),
  };
}

function detectLedgerRole(norm: string): CustomerLedgerRole {
  if (RE_SETTLE.test(norm)) return "settle";
  if (RE_CREDITOR.test(norm)) return "creditor";
  return "debtor";
}

/** «تا تاریخ ۳۰ مهر» / «مهلت ۱۵ فروردین» → موعد تسویه، نه زمان ثبت تراکنش */
function peelDueDate(raw: string, now: number): { dueAt?: number; restRaw: string } {
  const semi = normalizeKeepSeparators(raw);
  const m = semi.match(/\s+(تا(?:\s*تاریخ)?|مهلت|سررسید|موعد(?:\s*تسویه)?)\s+(.+)$/);
  if (!m || m.index === undefined) return { restRaw: raw };
  const dueWhen = extractWhen(m[2], now, 9);
  if (!dueWhen.dateSpoken) return { restRaw: raw };
  return { dueAt: dueWhen.at, restRaw: semi.slice(0, m.index).trim() };
}

// ─── نیت‌ها ───────────────────────────────────────────────────────────────────

function parseCustomerDebt(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const now = ctx.now ?? Date.now();
  const phone = extractSpokenMobile(raw);
  const peeled = peelDueDate(stripSpokenMobile(raw), now);
  const settlementDate = peeled.dueAt ? toJalaliInputDate(peeled.dueAt) : undefined;
  const when = extractWhen(peeled.restRaw, now, 12);
  const role = detectLedgerRole(norm);
  const work = when.restNorm || normalizeFa(peeled.restRaw) || norm;
  const { amount, restTokens } = extractAmount(tokensOf(work));
  const name = joinClean(restTokens, isDebtNoise);
  const settleAll = role === "settle" && amount <= 0;

  if (!settleAll && amount <= 0) {
    return {
      kind: "unknown",
      raw,
      reason:
        role === "settle"
          ? "مبلغ تسویه را نفهمیدم. مبلغ را بگویید یا بگویید «آقای … تسویه کرد» تا کل مانده صفر شود."
          : "مبلغ را نفهمیدم. مثلاً بگویید «آقای شهریاری ۲۵۰ هزار تومان بدهکار است».",
    };
  }
  if (!name) {
    return { kind: "unknown", raw, reason: "نام مشتری را نفهمیدم. نام را همراه مبلغ بگویید." };
  }
  const candidates = matchCustomers(name, ctx.customers);
  if (role === "settle" && candidates.length === 0) {
    return {
      kind: "unknown",
      raw,
      reason: `مشتری‌ای با نام «${name}» پیدا نشد؛ برای تسویه باید از قبل در فهرست باشد.`,
    };
  }
  return {
    kind: "customer_debt",
    raw,
    customerName: name,
    amount: settleAll ? 0 : amount,
    role,
    settleAll,
    at: when.dateSpoken || when.timeSpoken ? when.at : undefined,
    settlementDate,
    phone,
    candidates,
    clearWinner: isClearPersonWinner(candidates),
  };
}

function parseExpense(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const now = ctx.now ?? Date.now();
  const when = extractWhen(raw, now, 12);
  const work = when.restNorm || norm;
  const { amount, restTokens } = extractAmount(tokensOf(work));
  if (amount <= 0) {
    return {
      kind: "unknown",
      raw,
      reason: "مبلغ هزینه را نفهمیدم. مثلاً بگویید «ماهانه ۴۵ میلیون هزینه اجاره خانه».",
    };
  }
  const cleaned = joinClean(restTokens, isExpenseNoise);
  const title = cleaned || "هزینه";
  return {
    kind: "expense",
    raw,
    title,
    amount,
    recurringDays: detectRecurringDays(norm),
    at: when.dateSpoken || when.timeSpoken ? when.at : now,
    dateSpoken: when.dateSpoken,
  };
}

function parseProductPriceEdit(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const { amount, restTokens } = extractAmount(tokensOf(norm));
  if (amount <= 0) {
    return {
      kind: "unknown",
      raw,
      reason: "قیمت جدید را نفهمیدم. مثلاً بگویید «تیشرت مشکی ویرایش قیمت ۴۵ هزار تومان».",
    };
  }
  const phrase = joinClean(restTokens, isPriceEditNoise);
  const candidates = phrase ? matchProducts(phrase, ctx.products) : [];
  return {
    kind: "product_price_edit",
    raw,
    productPhrase: phrase,
    price: amount,
    candidates,
    clearWinner: isClearProductWinner(candidates),
    applyAllHint: RE_APPLY_ALL.test(norm),
  };
}

function looksLikeOpenReminders(raw: string, norm: string, now: number): boolean {
  if (/یادم بنداز|یادم باشه|یادم نره|بیدارم کن|به یادم/.test(norm)) return false;
  const hasNoun = /برنامه|یاداور|یادآوری|الارم|آلارم/.test(norm);
  if (!hasNoun) return false;

  const show =
    /نشان(?:م)? بده|نشون(?:م)? بده|نمایش(?: بده)?|باز کن|بازکن|برو(?: به)?|ببینم|بیار|لیست/.test(
      norm,
    );
  const plural = /(?:یاداور(?:ی)?|یادآوری|الارم|آلارم|برنامه)\s*ها/.test(norm);
  const isProgram = /برنامه/.test(norm);
  const time = extractTime(normalizeKeepSeparators(raw));
  const day = !!(
    relativeDayOffset(norm) ||
    extractNumericJalali(normalizeKeepSeparators(raw)) ||
    extractSpokenJalali(norm, now)
  );

  if (/بذار|بگذار|ثبت کن/.test(norm) && !show) return false;
  if (time && !show && !plural && !isProgram) return false;
  if (show) return true;
  if (plural && (day || !time)) return true;
  if (isProgram && (show || day || plural)) return true;
  return false;
}

function parseOpenReminders(raw: string, ctx: AssistantContext): AssistantIntent {
  const now = ctx.now ?? Date.now();
  const when = extractWhen(raw, now, 12);
  return {
    kind: "open_reminders",
    raw,
    at: when.dateSpoken ? when.at : now,
  };
}

function parseReminder(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const now = ctx.now ?? Date.now();
  const when = extractWhen(raw, now, 9);
  const title = joinClean(tokensOf(when.restNorm), isReminderNoise) || "یادآوری";
  return {
    kind: "reminder",
    raw,
    title,
    dueAt: when.at,
    timeDefaulted: !when.timeSpoken,
    dateDefaulted: !when.dateSpoken,
    recurringDays: detectRecurringDays(norm),
  };
}

function stripProductAddNoise(norm: string): string {
  return norm
    .replace(/ثبت\s*محصول(ات)?/g, " ")
    .replace(/محصول\s*جدید/g, " ")
    .replace(/(?:به|تو|در|روی)\s+محصولات\w*/g, " ")
    .replace(/محصولات\w*/g, " ")
    .replace(/(?:به|تو|در)\s+کالاها?\w*/g, " ")
    .replace(/لیست\s+کالاها?\w*/g, " ")
    .replace(/موجودی/g, " ")
    .replace(/اضافه(?:\s*(?:شود|بشه|کن(?:م|ید|ین)?|بکن(?:م)?))?/g, " ")
    .replace(/بذار|بگذار/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseProductAdd(raw: string, norm: string): AssistantIntent {
  const cleaned = stripProductAddNoise(norm);
  const result = parseProductVoiceText(cleaned || raw);
  const items = result.items.filter((i) => i.name.trim());
  if (items.length === 0) {
    return {
      kind: "unknown",
      raw,
      reason:
        "مشخصات محصول را نفهمیدم. مثلاً بگویید «۲۰ تا شلوار هر عدد یک میلیون تومان به محصولات اضافه کن».",
    };
  }
  return { kind: "product_add", raw, items };
}

const OPEN_INVOICE_NOISE = new Set([
  "فاکتور",
  "فاکتورش",
  "فاکتورها",
  "فاکتورهای",
  "باز",
  "کن",
  "بازکن",
  "نشون",
  "نشان",
  "بده",
  "ببینم",
  "بیار",
  "برام",
  "برایم",
  "برو",
  "ببر",
  "پیدا",
  "رو",
  "را",
  "به",
  "از",
  "تو",
  "در",
  "اون",
  "این",
  "مربوط",
  "مال",
  "چیه",
  "چیست",
  "کجاست",
  "و",
]);

function isOpenInvoiceNoise(t: string): boolean {
  return HONORIFICS.has(t) || OPEN_INVOICE_NOISE.has(t);
}

function invoicesMatchingName(name: string, ctx: AssistantContext): Invoice[] {
  const seen = new Set<string>();
  const out: Invoice[] = [];
  const add = (inv: Invoice) => {
    if (seen.has(inv.id)) return;
    seen.add(inv.id);
    out.push(inv);
  };
  const customers = matchCustomers(name, ctx.customers);
  for (const c of customers) {
    for (const inv of invoicesOfCustomer(c.customer, ctx.invoices)) add(inv);
  }
  for (const inv of ctx.invoices) {
    const c = inv.customer;
    if (!c) continue;
    const fake = {
      id: inv.id,
      firstName: c.firstName || "",
      lastName: c.lastName,
      phone: c.phone,
      createdAt: 0,
      txs: [],
    };
    if (scorePersonName(name, fake) >= 0.4) add(inv);
  }
  return out;
}

function parseOpenInvoice(raw: string, norm: string, ctx: AssistantContext): AssistantIntent {
  const name = joinClean(tokensOf(norm), isOpenInvoiceNoise);
  if (!name) {
    return {
      kind: "unknown",
      raw,
      reason: "نام مشتری را نفهمیدم. مثلاً بگویید «فاکتور آقای کمالی را باز کن».",
    };
  }
  const candidates = matchCustomers(name, ctx.customers);
  const invoices = invoicesMatchingName(name, ctx);
  return {
    kind: "open_invoice",
    raw,
    customerName: name,
    candidates,
    invoices,
    clearWinner: isClearPersonWinner(candidates),
  };
}

const balanceNoise = new Set(
  `سلام لطفا میشه میتونی میخوام بدونم بهم ما پیش مشتری حسابش حسابو حسابم مانده مونده وضعیت جمع کل
   نسیه چقدر چقد چقدره چقده چقدری چند چنده چندتومنه تومن تومنه تومان پول ریال هستش داریم چی چیه
   بگو بده نشون نشان نمایش بیار بالا ببینم بررسی می خوام تونی هستم هستیم بهمون باید بدم بدهیم بگیرم یا نه
   ازم ازمون نزد برام بفرما بگید بگی بگو ببین بفرمایید الان بمونه باقی هنوز چطوره چطوریه`.split(
    /\s+/,
  ),
);

function lookupBalance(raw: string, norm: string, customers: Customer[]): AssistantIntent | null {
  const phrase = norm.replace(/[؟،؛.]/g, " ").trim();
  if (!/حساب|بدهی|بدهکار|طلب|نسیه|تسویه|مونده|مانده/.test(phrase)) return null;
  const creditors =
    /طلبکار(?: ?ها|ان|ام|ا(?= |$))|به (?:کی|چه کسی|کیا|چه کسانی) بدهکارم|(?:^| )(?:کی|کیا|چه کسی|چه کسانی) (?:ازم |از من |از ما |ازمون )طلب|^(?:کی|کیا|چه کسی|چه کسانی) طلبکار/.test(
      phrase,
    );
  const debtors =
    /بدهکار(?: ?ها|ان|ام|ا(?= |$))|از (?:کی|چه کسی|کیا|چه کسانی) طلب|(?:^| )(?:کی|کیا|چه کسی|چه کسانی) (?:به من |بهم |به ما |بهمون )?بدهکار/.test(
      phrase,
    );
  if ((creditors || debtors) && !/چند ?تا|تعداد|جمع|مجموع/.test(phrase)) {
    const heading = creditors ? "طلبکاران از شما" : "بدهکاران به شما";
    const ids = customers
      .map((customer) => ({
        id: customer.id,
        amount: customerBalance(customer) * (creditors ? -1 : 1),
      }))
      .filter(({ amount }) => amount > 0)
      .sort((left, right) => right.amount - left.amount)
      .map(({ id }) => id);
    return { kind: "balance_lookup", raw, ids, heading };
  }
  const question =
    /چقد|چند|چیه|چطور|نشون بده|نشان بده|نمایش بده|بگو|بگی|بیار|ببینم|وضعیت|یا نه|تسویه شده$/.test(
      phrase,
    ) || /[?؟]/.test(raw);
  if (
    !question &&
    (!/^(?:مانده |مونده )?حساب /.test(phrase) ||
      /\d|تومان|تومن|پرداخت|تسویه|ثبت|اضافه|کرد|داد|بزن|کن/.test(phrase))
  )
    return null;
  if (/(چند ?تا|تعداد) (بدهکار|طلبکار)/.test(phrase)) return null;
  const name = tokensOf(phrase)
    .filter(
      (word) =>
        !HONORIFICS.has(word) &&
        !DEBT_NOISE.has(word) &&
        !balanceNoise.has(word) &&
        !/^(بدهکار|طلبکار|بدهی|طلب|داره|دارد|دارم|پرداخت|تسویه|واریز)/.test(word),
    )
    .join(" ");
  if (!name && detectQuery(norm)) return null;
  if (!name)
    return {
      kind: "unknown",
      raw,
      reason: "نام مشتری را هم بگویید؛ مثلاً «حساب امیرحسین کمالی چقدره؟»",
    };
  const compact = name.replaceAll(" ", "");
  const ids = customers
    .filter((customer) => {
      const parts = tokensOf(normalizeFa(customerFullName(customer)));
      return parts.some((_, start) => {
        let candidate = "";
        for (const part of parts.slice(start)) {
          candidate += part;
          if (candidate === compact) return true;
          if (!compact.startsWith(candidate)) break;
        }
        return false;
      });
    })
    .map(({ id }) => id);
  if (!ids.length)
    return {
      kind: "unknown",
      raw,
      reason: `مشتری‌ای با نام «${name}» پیدا نشد. نام یا نام خانوادگی را بررسی کنید.`,
    };
  return { kind: "balance_lookup", raw, ids, heading: "حساب کدام مشتری را می‌خواهید؟" };
}

// ─── تابع اصلی ────────────────────────────────────────────────────────────────

/**
 * تشخیص نیت یک دستور صوتی. ترتیب بررسی مهم است:
 *   ۱) نمایش برنامه/یادآوری‌های یک روز — پیش از ثبت یادآوری
 *   ۲) یادآوری
 *   ۳) باز کردن فاکتور — پیش از بدهی، چون «فاکتور آقای …» نام مشتری دارد
 *   ۴) ثبت فروش/سود دستی — پیش از سؤال، چون «امروز صد میلیون فروش داشتم» ثبت است نه پرسش
 *   ۵) سؤال گزارشی — پیش از «بدهی»، چون «چند تا بدهکار دارم؟» / «چقدر سود داشتم» فقط سؤال است
 *   ۶) ویرایش قیمت
 *   ۷) افزودن محصول به فهرست کالاها
 *   ۸) بدهی / طلبکاری / تسویه مشتری
 *   ۹) هزینه
 *   ۱۰) فاکتور فقط اگر کالا تطبیق شد یا جمله واقعاً دستور ثبت کالا باشد
 *   ۱۱) وگرنه unknown با راهنما — نه «کالایی پیدا نشد»
 */
export function splitAssistantCommands(text: string): string[] {
  return text.split(/(?:[؛;\n]+|(?:^|\s)(?:دستور بعدی|و بعدش|و سپس)(?:[،,:]|\s)+)/u)
    .map(command => command.trim()).filter(Boolean);
}

export function parseAssistantCommand(text: string, context: AssistantContext): AssistantIntent {
  const raw = (text ?? "").trim().replace(/^(?:(?:سلام|کامیکس|لطفاً|لطفا|میشه|می‌شه)[،,؟\s]+)+/u, "").trim();
  const norm = normalizeFa(raw);
  if (!norm) return { kind: "unknown", raw, reason: "چیزی شنیده نشد." };

  if (/(?:^|\s)(?:ثبت نکن|اضافه نکن|لغو کن|بی خیال|بیخیال)(?:$|[\s،.!؟])/.test(norm)) {
    return { kind: "unknown", raw, reason: "این دستور اجرا نشد." };
  }
  const now = context.now ?? Date.now();
  if (looksLikeOpenReminders(raw, norm, now)) return parseOpenReminders(raw, context);
  if (RE_REMINDER.test(norm)) return parseReminder(raw, norm, context);
  if (RE_OPEN_INVOICE.test(norm)) return parseOpenInvoice(raw, norm, context);
  if (looksLikeManualLedger(norm)) return parseManualLedger(raw, norm, context);

  const balance = lookupBalance(raw, norm, context.customers);
  if (balance) return balance;

  const query = detectQuery(norm);
  if (query) {
    return {
      kind: "query",
      raw,
      queryKind: query.kind,
      answer: buildQueryAnswer(query, {
        products: context.products,
        invoices: context.invoices,
        customers: context.customers,
        expenses: context.expenses,
        manualLedger: context.manualLedger,
        now: context.now,
      }),
    };
  }

  if (looksLikeProductAdd(norm)) return parseProductAdd(raw, norm);
  if (RE_PRICE_EDIT.test(norm)) return parseProductPriceEdit(raw, norm, context);
  if (
    RE_LEDGER.test(norm) ||
    RE_CREDITOR.test(norm) ||
    RE_SETTLE.test(norm) ||
    RE_DEBTOR.test(norm)
  ) {
    return parseCustomerDebt(raw, norm, context);
  }
  if (RE_EXPENSE.test(norm)) return parseExpense(raw, norm, context);

  const result = parseVoiceText(raw, context.products);
  const anyCatalog = result.items.some((i) => i.candidates.length > 0);
  const anyPricedCustom = result.items.some((i) => (i.unitPrice ?? 0) > 0);
  if (anyCatalog || anyPricedCustom || looksLikeInvoiceCommand(norm)) {
    return { kind: "invoice_item", raw, result };
  }

  if (looksLikeQuestion(norm)) {
    return {
      kind: "unknown",
      raw,
      reason:
        "سؤال را شنیدم، ولی نوع گزارش را تشخیص ندادم. مثلاً بگویید «امروز چقدر سود داشتم»، «این ماه چقدر فروختم»، یا «چند تا بدهکار دارم».",
    };
  }

  return {
    kind: "unknown",
    raw,
    reason:
      "متوجه نشدم. می‌توانید دستور ثبت بدهید (مثل «۲ تا نون»، «امروز صد میلیون فروش داشتم» یا «آقای … بدهکار است») یا سؤال بپرسید (مثل «امروز چقدر سود داشتم»).",
  };
}

/**
 * تبدیل نقش زبانی به نوع تراکنش store:
 *   بدهکار → debt (مانده مثبت)
 *   طلبکار → payment (مانده منفی، یعنی ما به مشتری بدهکاریم)
 *   تسویه روی ماندهٔ مثبت → payment ؛ روی ماندهٔ منفی → debt
 */
export function resolveCustomerTx(
  role: CustomerLedgerRole,
  amount: number,
  settleAll: boolean,
  customer?: Customer,
): { type: "debt" | "payment"; amount: number; note: string } | { error: string } {
  if (role === "debtor") {
    if (amount <= 0) return { error: "مبلغ بدهی نامعتبر است." };
    return { type: "debt", amount, note: "ثبت طلب (دستیار صوتی)" };
  }
  if (role === "creditor") {
    if (amount <= 0) return { error: "مبلغ طلبکاری نامعتبر است." };
    return { type: "payment", amount, note: "بدهی ما به مشتری (دستیار صوتی)" };
  }
  if (!customer) return { error: "برای تسویه باید مشتری از قبل در فهرست باشد." };
  const balance = customerBalance(customer);
  if (settleAll) {
    if (balance > 0) return { type: "payment", amount: balance, note: "تسویه کامل (دستیار صوتی)" };
    if (balance < 0)
      return { type: "debt", amount: -balance, note: "تسویه طلب مشتری (دستیار صوتی)" };
    return { error: `حساب «${customerFullName(customer)}» از قبل تسویه است.` };
  }
  if (amount <= 0) return { error: "مبلغ تسویه نامعتبر است." };
  if (balance < 0) return { type: "debt", amount, note: "تسویه طلب مشتری (دستیار صوتی)" };
  return { type: "payment", amount, note: "تسویه / پرداخت (دستیار صوتی)" };
}
