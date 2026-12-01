import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { invoiceCustomerDebt, invoiceTotals, purchaseTotals } from "@/lib/invoice-math";
import { namesReferToSamePerson, phonesLikelySame } from "@/lib/search";
import {
  mergeOpenInvoiceBoard,
  historyIds,
  extractOpenInvoices,
  rowId as boardRowId,
} from "@/lib/store-merge";
import {
  catalogArraysDiffer,
  catalogHasVandalPrice,
  catalogLooksVandalized,
  catalogRowId,
  isProtectedCatalogField,
  mergeInvoicePricesFromCloud,
  mergeProductPricesFromCloud,
  compactTombstones,
  mergeSettingsFromCloud,
  changedSettingKeys,
  mergeTombstoneMaps,
  mergeNestedLedger,
  mergeRowsDelta,
  preferCloudValue,
  rowIdsMissingOrDifferent,
  unionMergeById,
  withoutTombstonedRows,
  type NestedLedgerOptions,
  type TombstoneMap,
} from "@/lib/catalog-integrity";
import {
  stockDeltasForSoldItems,
  expandRecipeForQty,
  ingredientsUsedOnSale,
  type RecipeIngredient,
  type ProductionEvent,
} from "@/lib/production";
import { dueAtReadyToNotify } from "@/lib/reminder-notifications";
import {
  applyStockDelta,
  purchaseEditStockDeltas,
  purchaseQtyInProductUnit,
  purchaseUnitCostInProductUnit,
} from "@/lib/stock-moves";
import { roundQty } from "@/lib/units";
import { amountToPersianWords } from "@/lib/amount-words";
import { coerceProductNumbers, type HealthFix } from "@/lib/data-health";
import type { CustomerField, InvoicePartyField } from "@/lib/customer-fields";
import type { ReceiptSettings } from "@/lib/receipt";
import { buildCustomerIndex, matchCustomer } from "@/lib/customer-link";
import { WRITE_BLOCKED_EVENT } from "@/lib/subscription-access";
import { isCapacitor } from "@/lib/isWebView";
import {
  isCapacitorOfflineReadOnly,
  notifyOfflineWriteBlocked,
  ONLINE_CONFIRMED_EVENT,
} from "@/lib/online-status";
import { rememberCloudRead } from "@/lib/offline-cache";
import { canFlushCloudPush, shouldAbortHydrate } from "@/lib/account-isolation";
import { findProductByCode } from "@/lib/barcode-match";
import {
  ensureRealtimeSync,
  isRealtimeSyncConnected,
  startRealtimeSync,
  stopRealtimeSync,
} from "@/lib/realtime-sync";
import { missingUserDataColumnFromError, stripMissingUserDataColumn } from "@/lib/user-data-schema";

// ─── Types ───────────────────────────────────────────────────────────────────

export type Product = {
  id: string;
  name: string;
  price: number;
  category: string;
  code: string;
  stock: number;
  description?: string;
  lowStockThreshold?: number;
  /** قیمت خرید — برای محاسبه سود و زیان (اختیاری) */
  buyPrice?: number;
  /** قیمت مصرف‌کننده (اختیاری) */
  consumerPrice?: number;
  /** قیمت فروشنده/همکار (اختیاری) */
  sellerPrice?: number;
  /** درصد تخفیف پیشنهادی (اختیاری) */
  discountPercent?: number;
  /** واحد فروش: «عدد» یا واحدهای وزنی وقتی فروش وزنی فعال باشد */
  unit?: string;
  /** قیمت عمده/کارتنی (اختیاری) — برای فروش تعداد بالا */
  wholesalePrice?: number;
  /** حداقل تعداد برای اعمال خودکار قیمت عمده (اختیاری) */
  wholesaleMinQty?: number;
  /** تاریخ انقضا (timestamp میلی‌ثانیه) — کاملاً اختیاری */
  expiryAt?: number;
  /**
   * فرمول تولید اختیاری: مواد لازم برای ساخت یک واحد از این محصول.
   * اگر خالی باشد، فروش فقط موجودی خود محصول را کم می‌کند.
   */
  recipe?: RecipeIngredient[];
  /**
   * اگر false باشد این محصول اصلاً با انبار کار ندارد
   * (خدمات، مشاوره، تعمیرات، دیجیتال و هر چیز بدون موجودی).
   * موجودی کم نمی‌شود، هشدار اتمام نمی‌آید و در انبار دیده نمی‌شود.
   * پیش‌فرض / undefined یعنی پیگیری موجودی فعال است.
   */
  trackStock?: boolean;
  /** زمان آخرین ویرایش این ردیف — برای برنده شدن نسخهٔ تازه‌تر هنگام ادغام ابری */
  updatedAt?: number;
};

export const COUNT_UNIT = "عدد";
export const WEIGHT_UNITS = ["کیلوگرم", "گرم"] as const;

/**
 * تعریف یک واحد فروش دلخواه (کیلوگرم، متر، متر مربع، متر مکعب، لیتر، بسته و...).
 * کاربر می‌تواند از میان واحدهای پیش‌فرض انتخاب کند یا واحد جدید تعریف کند.
 */
export type UnitDef = {
  /** نام یکتای واحد، مثلاً «کیلوگرم» یا «متر مربع» */
  name: string;
  /** آیا برای این واحد مقدار اعشاری مجاز است؟ (وزن/مساحت/حجم: بله — عدد/بسته: خیر) */
  allowDecimal: boolean;
};

export const DEFAULT_UNITS: UnitDef[] = [
  { name: COUNT_UNIT, allowDecimal: false },
  { name: "کیلوگرم", allowDecimal: true },
  { name: "گرم", allowDecimal: true },
];

/** فهرست واحدهای فعلی فروشگاه (پیش‌فرض‌ها + واحدهای سفارشی که کاربر اضافه کرده) */
export function getUnitDefs(): UnitDef[] {
  const custom = settings.get().units;
  if (!custom || custom.length === 0) return DEFAULT_UNITS;
  return custom.some((u) => u.name === COUNT_UNIT) ? custom : [DEFAULT_UNITS[0], ...custom];
}

/** ذخیره‌ی فهرست کامل واحدها (جایگزین می‌کند، نه اضافه) */
export function saveUnitDefs(list: UnitDef[]) {
  settings.save({ ...settings.get(), units: list });
}

/** افزودن یک واحد جدید (اگر نام تکراری نباشد) */
export function addUnitDef(u: UnitDef): UnitDef[] {
  const list = getUnitDefs();
  if (list.some((x) => x.name === u.name)) return list;
  const next = [...list, u];
  saveUnitDefs(next);
  return next;
}

/** حذف یک واحد از فهرست تعریف‌شده‌ها (واحد پایه‌ی «عدد» قابل حذف نیست) */
export function removeUnitDef(name: string): UnitDef[] {
  if (name === COUNT_UNIT) return getUnitDefs();
  const next = getUnitDefs().filter((u) => u.name !== name);
  saveUnitDefs(next);
  return next;
}

export function isWeightUnit(unit?: string): boolean {
  if (!unit || unit === COUNT_UNIT) return false;
  const def = getUnitDefs().find((u) => u.name === unit);
  if (def) return def.allowDecimal;
  // واحد سفارشیِ ناشناس (مثلاً داده‌ی قدیمی) — برای اطمینان، اعشار مجاز فرض می‌شود
  return true;
}

export type Category = {
  id: string;
  name: string;
  color?: string;
};

export type InvoiceItem = {
  productId: string;
  name: string;
  price: number;
  quantity: number;
  /** قیمت خرید در لحظه فروش — برای گزارش سود */
  buyPrice?: number;
  /** واحد فروش (عدد / کیلوگرم / گرم) */
  unit?: string;
  /** درصد تخفیفی که در لحظه‌ی فروش روی این کالا اعمال شده (در صورت وجود) */
  discountPercent?: number;
  /** قیمت اصلی قبل از تخفیف — فقط وقتی تخفیفی اعمال شده باشد */
  originalPrice?: number;
};

export type CustomerInfo = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  /**
   * شناسه مشتری ذخیره‌شده. اگر باشد، فاکتور فقط به همان مشتری وصل می‌ماند
   * و با هم‌نام‌ها قاطی نمی‌شود. فاکتورهای قدیمی این فیلد را ندارند.
   */
  customerId?: string;
};

export type PaymentMethod = "cash" | "card" | "credit" | "check";

/**
 * یک برگ چک دریافتی — منطبق با روال صیادی ایران.
 * تاریخ سررسید به‌صورت ISO (YYYY-MM-DD) یا شمسی (YYYY/MM/DD) ذخیره می‌شود.
 */
export type InvoiceCheque = {
  id: string;
  /** مبلغ این برگ چک (تومان) */
  amount: number;
  /** شماره سریال چک (اختیاری) */
  serial?: string;
  /** شناسه صیادی ۱۶ رقمی */
  sayadi?: string;
  /** نام بانک عهده */
  bankName?: string;
  /** تاریخ سررسید */
  dueDate?: string;
  /** نام صادرکننده / عهده (معمولاً مشتری) */
  drawerName?: string;
  /** شماره حساب عهده (اختیاری) */
  accountNumber?: string;
};

export const PAYMENT_LABEL: Record<PaymentMethod, string> = {
  cash: "نقد",
  card: "کارت",
  credit: "نسیه",
  check: "چک",
};

export type Invoice = {
  id: string;
  createdAt: number;
  items: InvoiceItem[];
  total: number;
  customer?: CustomerInfo;
  shopName?: string;
  /** آدرس فروشگاه — از تنظیمات، برای نمایش روی فاکتور */
  shopAddress?: string;
  /** شماره تماس فروشگاه — از تنظیمات، برای نمایش روی فاکتور */
  shopPhone?: string;
  /** لوگوی فروشگاه — از تنظیمات، برای نمایش روی فاکتور چاپی/PDF (اختیاری) */
  shopLogoUrl?: string;
  paymentMethod?: PaymentMethod;
  /** مبلغ نقد پرداخت‌شده (برای نسیهٔ جزئی یا فاکتور چک با پیش‌پرداخت نقدی) */
  paidAmount?: number;
  /** مبلغ چک صادرشده توسط مشتری (برای روش پرداخت «چک») — مجموع چک‌ها */
  checkAmount?: number;
  /** شماره چک — اختیاری؛ برای سازگاری با فاکتورهای قدیمیِ تک‌چکی */
  checkNumber?: string;
  /** تاریخ سررسید چک (ISO یا شمسی YYYY/MM/DD) — اختیاری؛ سررسیدِ زودترین چک */
  checkDueDate?: string;
  /**
   * فهرست چک‌های دریافتی برای یک خرید (سیستم صیادی ایران).
   * مشتری ممکن است چند برگ چک با سررسیدهای مختلف بدهد.
   * فیلدهای checkAmount / checkNumber / checkDueDate برای سازگاری نگه داشته شده‌اند.
   */
  cheques?: InvoiceCheque[];
  /** توضیحات اختیاری فاکتور — در صورت وجود، روی فاکتور چاپی/PDF/اشتراک‌گذاری هم نمایش داده می‌شود */
  notes?: string;
  /** جمع اقلام پیش از تخفیف کل فاکتور */
  subtotal?: number;
  /** درصد تخفیف روی کل فاکتور (۰ تا ۱۰۰) */
  discountPercent?: number;
  /** مبلغ تخفیف کل فاکتور (اگر درصد وارد شود، از روی آن محاسبه می‌شود) */
  discountAmount?: number;
  /** درصد مالیات روی کل فاکتور (۰ تا ۱۰۰) — روی «جمع اقلام − تخفیف» اعمال می‌شود (اختیاری) */
  taxPercent?: number;
  /**
   * مقدار خانه‌های سفارشی «طراح فاکتور» که کاربر هنگام ثبت فاکتور پر کرده است.
   * کلید = شناسه‌ی فیلد در قالب فاکتور.
   */
  customFields?: Record<string, string>;
  /**
   * عنوان سند چاپی — مثلاً «پیش‌فاکتور». خالی یعنی همان «فاکتور فروش».
   * روی فاکتور ثبت‌شده در تاریخچه ذخیره نمی‌شود.
   */
  documentTitle?: string;
  /** زمان آخرین ویرایش — برای اینکه در ادغام بین دستگاه‌ها آخرین ویرایش برنده شود */
  updatedAt?: number;
  /**
   * اطلاعات تکمیلی مشتری که روی همین فاکتور چاپ می‌شود (کد ملی، نام شرکت، …) —
   * عکس لحظهٔ صدور؛ ویرایش بعدی پروندهٔ مشتری این فاکتور را عوض نمی‌کند.
   */
  customerFields?: InvoicePartyField[];
  /**
   * (اختیاری) حساب/کارتی که پول دریافتیِ همین فاکتور به آن واریز شده — فقط مبلغ
   * واقعاً پرداخت‌شده (نقد/کارت)، نه بخش نسیه یا چک. فاکتورهای قدیمی ندارند.
   */
  accountId?: string;
};

/** عنوان نمایشی سند فاکتور (چاپ / پیش‌نمایش / PDF) */
export function invoiceDocumentTitle(inv: Pick<Invoice, "documentTitle">): string {
  const t = inv.documentTitle?.trim();
  return t || "فاکتور فروش";
}

// ─── Purchase invoices (خرید از تامین‌کننده) ─────────────────────────────────

export type PurchaseItem = {
  /** اگر کالا از قبل در انبار موجود بوده، شناسه‌اش؛ وگرنه خالی و با ثبت، کالای جدید ساخته می‌شود */
  productId: string;
  name: string;
  quantity: number;
  /** قیمت خرید واحد در این فاکتور — بعد از ثبت، قیمت خرید کالا به‌روزرسانی می‌شود */
  buyPrice: number;
  /** قیمت فروش پیشنهادی برای کالای جدید (اختیاری، فقط هنگام ساخت کالای جدید) */
  sellPrice?: number;
  /**
   * واحد مقدار و «قیمت خرید» همین ردیف. برای کالای موجود معمولاً همان واحد کالاست؛
   * کالای کیلوگرمی را می‌توان گرمی هم خرید (unit = «گرم»). موجودی و قیمت خرید کالا
   * هنگام ثبت به واحد خود کالا تبدیل می‌شوند (‎@/lib/stock-moves‎).
   */
  unit?: string;
  /** واحد خود کالا در لحظهٔ ثبت این ردیف (برای ردیف‌های قدیمی خالی است) */
  productUnit?: string;
  category?: string;
};

export type Purchase = {
  id: string;
  createdAt: number;
  items: PurchaseItem[];
  total: number;
  supplierName?: string;
  supplierPhone?: string;
  /** شناسه مشتری/تامین‌کننده در دفتر مشتریان — برای وصل ماندن فاکتور خرید نسیه */
  supplierCustomerId?: string;
  note?: string;
  paymentMethod?: PaymentMethod;
  /** مبلغ نقد پرداخت‌شده از این فاکتور خرید (اگر نسیه/چک بود، باقی بدهی به تامین‌کننده است) */
  paidAmount?: number;
  /** نام فروشگاه — از تنظیمات، برای نمایش روی فاکتور چاپی */
  shopName?: string;
  /** لوگوی فروشگاه — از تنظیمات، برای نمایش روی فاکتور چاپی/PDF (اختیاری) */
  shopLogoUrl?: string;
  /** درصد تخفیف روی کل فاکتور خرید (۰ تا ۱۰۰) */
  discountPercent?: number;
  /** مبلغ تخفیف کل فاکتور خرید */
  discountAmount?: number;
  /** اطلاعات تکمیلی تامین‌کننده روی همین فاکتور (عکس لحظهٔ ثبت) */
  supplierFields?: InvoicePartyField[];
};

export function emptyPurchase(): Purchase {
  return { id: cryptoId(), createdAt: Date.now(), items: [], total: 0, paymentMethod: "cash" };
}

export function recalcPurchase(p: Purchase): Purchase {
  return { ...p, total: purchaseTotals(p).total };
}

// ─── Customers / Debtors ─────────────────────────────────────────────────────

export type CustomerTx = {
  id: string;
  /** debt = بدهی جدید، payment = پرداخت/تسویه (مانده منفی = طلبکار) */
  type: "debt" | "payment";
  amount: number;
  note?: string;
  at: number;
  /** اگر بدهی از ثبت فاکتور فروش نسیه ایجاد شده باشد */
  invoiceId?: string;
  /** اگر طلبکاری از ثبت فاکتور خرید نسیه ایجاد شده باشد */
  purchaseId?: string;
};

export type Customer = {
  id: string;
  firstName: string;
  lastName?: string;
  phone?: string;
  note?: string;
  createdAt: number;
  txs: CustomerTx[];
  /**
   * تاریخ تسویه توافقی (اختیاری) به‌صورت شمسی YYYY/MM/DD.
   * اگر مانده بدهی صفر شود، هنگام ثبت پرداخت پاک می‌شود.
   */
  settlementDate?: string;
  /** فیلدهای اختصاصی (کد ملی، نام شرکت، …) — ‎@/lib/customer-fields‎ */
  fields?: CustomerField[];
};

/** مانده حساب مشتری: مثبت یعنی بدهکار است */
export function customerBalance(c: Customer): number {
  return c.txs.reduce((s, t) => s + (t.type === "debt" ? t.amount : -t.amount), 0);
}

/** وضعیت هشدار موعد تسویه مشتری بدهکار */
export type SettlementAlertKind = "overdue" | "today" | "tomorrow";

/** فاصله روز تا تاریخ شمسی YYYY/MM/DD (منفی = گذشته). نامعتبر → null */
export function jalaliDaysFromToday(dateStr?: string): number | null {
  if (!dateStr) return null;
  const p = parseJalaliInput(dateStr);
  if (!p) return null;
  return Math.round((jalaliToTimestamp(p.jy, p.jm, p.jd, 0, 0) - todayStartTs()) / 86_400_000);
}

/**
 * اگر مشتری بدهکار باشد و تاریخ تسویه امروز، فردا یا عقب‌افتاده باشد،
 * نوع هشدار را برمی‌گرداند؛ در غیر این صورت null.
 */
export function settlementAlertKind(c: Customer): SettlementAlertKind | null {
  if (customerBalance(c) <= 0) return null;
  const days = jalaliDaysFromToday(c.settlementDate);
  if (days == null) return null;
  if (days < 0) return "overdue";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return null;
}

/** مشتریان بدهکاری که موعد تسویه‌شان امروز، فردا یا گذشته است */
export function dueSettlementCustomers(list: Customer[]): Array<{
  customer: Customer;
  kind: SettlementAlertKind;
}> {
  const rank: Record<SettlementAlertKind, number> = { overdue: 0, today: 1, tomorrow: 2 };
  return list
    .map((customer) => {
      const kind = settlementAlertKind(customer);
      return kind ? { customer, kind } : null;
    })
    .filter((x): x is { customer: Customer; kind: SettlementAlertKind } => x != null)
    .sort(
      (a, b) =>
        rank[a.kind] - rank[b.kind] || customerBalance(b.customer) - customerBalance(a.customer),
    );
}

/** متن آماده‌ی پیامک یادآور بدهی — قابل ویرایش قبل از ارسال نیمه‌دستی */
export function buildDebtReminderText(c: Customer, shopName: string): string {
  const amount = customerBalance(c);
  const due = c.settlementDate ? formatJalaliYmd(c.settlementDate) : "";
  const dueLine = due ? `\nموعد تسویه: ${due}` : "";
  return (
    `سلام ${customerFullName(c)} عزیز،\n` +
    `یادآور بدهی شما به ${shopName || "فروشگاه ما"}:\n` +
    `مبلغ: ${formatToman(amount)}${dueLine}\n` +
    `لطفاً در اولین فرصت نسبت به تسویه اقدام بفرمایید. با تشکر.`
  );
}

export function customerFullName(c: Customer): string {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
}

/** نام تامین‌کننده فاکتور خرید را به فیلدهای مشتری تبدیل می‌کند */
export function supplierToCustomerInfo(
  name?: string,
  phone?: string,
  customerId?: string,
): CustomerInfo {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || undefined,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : undefined,
    phone: phone?.trim() || undefined,
    customerId: customerId || undefined,
  };
}

/**
 * آیا این فاکتور فروش متعلق به همین مشتری است؟
 * اولویت: شناسه ذخیره‌شده → شماره تلفن (اگر روی فاکتور باشد) → نام کامل یکسان.
 * اشتراک فامیل یا اسم کوچک به‌تنهایی کافی نیست تا فاکتورها قاطی نشوند.
 */
export function invoiceBelongsToCustomer(inv: Invoice, customer: Customer): boolean {
  const c = inv.customer;
  if (!c) return false;
  if (c.customerId) return c.customerId === customer.id;
  const invPhone = c.phone?.trim();
  if (invPhone) return phonesLikelySame(invPhone, customer.phone);
  return namesReferToSamePerson(customer, c);
}

/**
 * فاکتورهای فروشی که مشتری در آن‌ها طرف حساب بوده.
 * با allCustomers، فاکتور قدیمیِ بی‌شناسه فقط وقتی به این مشتری نسبت داده می‌شود
 * که تنها مشتریِ مطابق باشد (دو هم‌نام → به هیچ‌کدام). برای فهرست‌های بزرگ از
 * buildCustomerDocIndex (یک‌بار برای همه) استفاده کنید.
 */
export function invoicesOfCustomer(
  customer: Customer,
  allInvoices: Invoice[],
  allCustomers?: Customer[],
): Invoice[] {
  if (!allCustomers) return allInvoices.filter((inv) => invoiceBelongsToCustomer(inv, customer));
  const idx = buildCustomerIndex(
    allCustomers.some((c) => c.id === customer.id) ? allCustomers : [...allCustomers, customer],
  );
  return allInvoices.filter((inv) => {
    const m = matchCustomer(inv.customer, idx);
    return (
      (m.kind === "id" || m.kind === "phone" || m.kind === "name") && m.customer.id === customer.id
    );
  });
}

/** آیا این فاکتور خرید متعلق به همین مشتری/تامین‌کننده است؟ */
export function purchaseBelongsToCustomer(p: Purchase, customer: Customer): boolean {
  if (p.supplierCustomerId) return p.supplierCustomerId === customer.id;
  const phone = p.supplierPhone?.trim();
  if (phone) return phonesLikelySame(phone, customer.phone);
  const info = supplierToCustomerInfo(p.supplierName, p.supplierPhone);
  if (!info.firstName && !info.lastName) return false;
  return namesReferToSamePerson(customer, info);
}

/** فاکتورهای خریدی که این شخص تامین‌کننده/طرف حساب بوده (allCustomers: مثل invoicesOfCustomer) */
export function purchasesOfCustomer(
  customer: Customer,
  allPurchases: Purchase[],
  allCustomers?: Customer[],
): Purchase[] {
  if (!allCustomers) return allPurchases.filter((p) => purchaseBelongsToCustomer(p, customer));
  const idx = buildCustomerIndex(
    allCustomers.some((c) => c.id === customer.id) ? allCustomers : [...allCustomers, customer],
  );
  return allPurchases.filter((p) => {
    const m = matchCustomer(
      supplierToCustomerInfo(p.supplierName, p.supplierPhone, p.supplierCustomerId),
      idx,
    );
    return (
      (m.kind === "id" || m.kind === "phone" || m.kind === "name") && m.customer.id === customer.id
    );
  });
}

// ─── Storage Keys ────────────────────────────────────────────────────────────

const PRODUCTS_KEY = "acc.products.v2";
const CATEGORIES_KEY = "acc.categories.v1";
const INVOICE_KEY = "acc.currentInvoice.v2";
const HISTORY_KEY = "acc.invoices.v2";
const SETTINGS_KEY = "acc.settings.v1";
const CUSTOMERS_KEY = "acc.customers.v1";
const STUDENTS_KEY = "acc.students.v1";
const PURCHASES_KEY = "acc.purchases.v1";
const EXPENSES_KEY = "acc.expenses.v1";
const MANUAL_LEDGER_KEY = "acc.manual_ledger.v1";
const REMINDERS_KEY = "acc.reminders.v1";
const ACCOUNTS_KEY = "acc.accounts.v1";
const ACCOUNT_TXS_KEY = "acc.account_txs.v1";
const PRODUCTION_KEY = "acc.production.v1";
export const STORAGE_SCOPE_KEY = "kamali.auth.scope.v1";
/** آخرین کاربر واردشده — خروج نباید داده را به کلید خالی anon ببرد. */
const LAST_USER_SCOPE_KEY = "kamali.auth.lastScope.v1";
/** شناسه‌هایی که همین دستگاه عمداً حذف کرده تا از ابر برنگردند. */
const TOMBSTONE_KEY = "acc.tombstones.v1";
// Persisted set of cloud field names that have local changes not yet confirmed
// synced to the server. Survives reloads so offline edits are never dropped.
const CLOUD_DIRTY_KEY = "acc.cloudDirty.v1";
/** فاکتورهایی که از تب باز ثبت شده‌اند تا hydrate دوباره بازشان نکند */
const CLOSED_OPEN_IDS_KEY = "acc.closedOpenInvoiceIds.v1";
/**
 * کلیدهای تنظیماتی که همین دستگاه با ذخیرهٔ کاربر عوض کرده و ذخیره‌شان هنوز از
 * سرور تأیید نشده. فقط همین کلیدها هنگام ادغام بر ابر برنده‌اند؛ بقیه از ابر می‌آیند.
 */
const SETTINGS_DIRTY_KEYS_KEY = "acc.settingsDirtyKeys.v1";
/**
 * همگام‌سازی «فقط تغییرات» (مهاجرت 20261115120000):
 * - DIRTY_ROWS: برای هر ستونِ همگام‌نشده، شناسهٔ ردیف‌هایی که باید فرستاده شوند
 *   («*» یعنی کل ستون). ستونی که dirty است ولی اینجا نیامده هم «کل ستون» حساب می‌شود.
 * - TOMB_DIRTY: حذف‌هایی که هنوز رسیدنشان به سرور تأیید نشده.
 * - SYNC_CURSOR: آخرین نسخهٔ سرور که دادهٔ محلیِ همین دستگاه آن را کامل دارد.
 */
const DIRTY_ROWS_KEY = "acc.dirtyRows.v1";
const TOMB_DIRTY_KEY = "acc.tombDirty.v1";
const SYNC_CURSOR_KEY = "acc.syncCursor.v1";

// Mapping of localStorage key -> cloud column name in user_data
const CLOUD_FIELDS: Record<
  string,
  | "products"
  | "categories"
  | "invoices"
  | "current_invoice"
  | "settings"
  | "customers"
  | "students"
  | "purchases"
  | "expenses"
  | "manual_ledger"
  | "reminders"
  | "accounts"
  | "account_txs"
  | "production"
> = {
  [PRODUCTS_KEY]: "products",
  [CATEGORIES_KEY]: "categories",
  [HISTORY_KEY]: "invoices",
  [INVOICE_KEY]: "current_invoice",
  [SETTINGS_KEY]: "settings",
  [CUSTOMERS_KEY]: "customers",
  [STUDENTS_KEY]: "students",
  [PURCHASES_KEY]: "purchases",
  [EXPENSES_KEY]: "expenses",
  [MANUAL_LEDGER_KEY]: "manual_ledger",
  [REMINDERS_KEY]: "reminders",
  [ACCOUNTS_KEY]: "accounts",
  [ACCOUNT_TXS_KEY]: "account_txs",
  [PRODUCTION_KEY]: "production",
};

// Reverse map: cloud column name -> local storage key
const FIELD_TO_LOCAL_KEY: Record<string, string> = Object.fromEntries(
  Object.entries(CLOUD_FIELDS).map(([k, v]) => [v, k]),
);

/**
 * دفترهای داخل ردیف: تراکنش‌های بدهی/پرداخت مشتری و پرداخت‌های هنرجو.
 * این‌ها جدا از خود ردیف شناسه‌به‌شناسه ادغام می‌شوند تا ثبت هم‌زمان روی دو دستگاه
 * هیچ تراکنشی را گم نکند. حذف‌شان در tombstone با کلید «customers.txs» ثبت می‌شود
 * (همان کلیدی که تریگر سرور می‌شناسد).
 */
const NESTED_LEDGERS: Record<string, string> = { customers: "txs", students: "payments" };

export type AppSettings = {
  invoiceFontSize: number;
  shopName: string;
  /** منسوخ‌شده — قبلاً برای فعال/غیرفعال کردن سراسری واحدهای وزنی استفاده می‌شد.
   *  حالا واحدها همیشه در فرم هر محصول در دسترس‌اند (به فیلد «units» زیر نگاه کنید).
   *  این فیلد فقط برای سازگاری با داده‌های قدیمی نگه داشته شده و در UI استفاده نمی‌شود. */
  weightUnits?: boolean;
  /** فهرست واحدهای فروش تعریف‌شده توسط کاربر (عدد/کیلوگرم/گرم/متر/... به‌همراه مجاز بودن اعشار) */
  units?: UnitDef[];
  // ─── پروفایل عمومی فروشگاه (اختیاری) — برای صفحه عمومی /store/[id] ───
  /** آدرس فروشگاه */
  storeAddress?: string;
  /** شماره تماس‌ها (یک یا چند شماره) */
  storePhones?: string[];
  /** ساعات کاری */
  businessHours?: string;
  /** آیدی/لینک اینستاگرام */
  instagram?: string;
  /** آیدی/لینک تلگرام */
  telegram?: string;
  /** شماره/لینک واتساپ بیزینس */
  whatsapp?: string;
  /** آیدی یا شماره روبیکا */
  rubika?: string;
  /** آیدی یا شماره ایتا */
  eitaa?: string;
  /** آیدی یا شماره بله */
  bale?: string;
  /** توضیح کوتاه فروشگاه */
  storeDescription?: string;
  /** آدرس لوگو یا تصویر فروشگاه */
  logoUrl?: string;
  /** نمایش گزینه «منو» در نوار پایین — پیش‌فرض غیرفعال (برای فروشگاه‌های عادی نیازی نیست) */
  showMenuFeature?: boolean;
  /** نمایش گزینه «هنرجویان/شهریه‌پرداز» در نوار پایین — پیش‌فرض غیرفعال */
  showStudentsFeature?: boolean;
  /** نمایش بخش «طلا» (نرخ لحظه‌ای + فاکتور طلا) در نوار پایین — پیش‌فرض غیرفعال */
  showGoldFeature?: boolean;
  /** نمایش بخش «یادآوری‌ها» (پیگیری مشتریان و وظایف) در نوار پایین — پیش‌فرض فعال */
  showRemindersFeature?: boolean;
  /**
   * نمایش بخش «تولید و فرمول» — پیش‌فرض غیرفعال تا برای فروشگاه‌هایی
   * که تولید ندارند برنامه شلوغ نشود.
   */
  showProductionFeature?: boolean;
  /**
   * پیگیری موجودی انبار. پیش‌فرض فعال است.
   * اگر false باشد موجودی هنگام ثبت فاکتور کم نمی‌شود و بخش انبار پنهان است.
   */
  trackInventory?: boolean;
  /** واحد نمایش و ورود مبالغ — پیش‌فرض تومان؛ ذخیره همیشه به تومان است */
  currencyUnit?: "toman" | "rial";
  /** چیدمان سفارشی فاکتور چاپی (طراح فاکتور) — ساختار در ‎@/lib/invoice-template‎ */
  invoiceTemplate?: { [key: string]: JsonValue };
  /** تنظیمات چاپ فیش (چاپگر حرارتی) — ‎@/lib/receipt‎؛ خالی یعنی پیش‌فرض‌های بدون‌تنظیم */
  receipt?: Partial<ReceiptSettings>;
  /** اندازه کاغذ چاپ فاکتور فروش — محتوا روی همین برگه مقیاس می‌شود تا دو صفحه نشود */
  invoicePaperSize?: "A4" | "A5" | "Letter";
  /** دسته‌بندی‌های هزینه‌ی سفارشی کاربر (علاوه بر EXPENSE_CATEGORIES پیش‌فرض) */
  expenseCategories?: string[];
  /** مرحله‌ی فعلی تور شروع کار (۰ = هنوز تصمیم گرفته نشده / شروع نشده) */
  onboardingStep?: number;
  /** اگر کاربر «رد کردن آموزش» را زده باشد، تور خودکار دیگر نشان داده نمی‌شود */
  onboardingDismissed?: boolean;
  /** شناسه‌ی مراحلی که قبلاً دیده شده‌اند تا با برگشت به همان صفحه تکرار نشوند */
  onboardingCompletedSteps?: string[];
  /** دستیار هوشمند حداقل یک‌بار باز شده — فقط برای چک‌لیست شروع کار */
  assistantOpened?: boolean;
  /**
   * آیا این کاربر مشمول تور/چک‌لیست شروع کار است؟
   * فقط برای ثبت‌نام‌های جدید (از زمان انتشار این قابلیت) true می‌شود.
   * کاربران قدیمی صریحاً false می‌شوند تا تور هیچ‌وقت برایشان باز نشود.
   */
  onboardingEligible?: boolean;
  /**
   * پنجره‌ی «دانلود اپ» قبل از آموزش برای کاربر تازه‌ثبت‌نام در سایت.
   * true یعنی دیده/بسته شده و دیگر نشان داده نشود.
   */
  apkWelcomeDismissed?: boolean;
  /**
   * شناسه‌های حذف‌شده (محصول/فاکتور/مشتری/...) تا حذف یک دستگاه
   * روی گوشی و مرورگر دیگر هم اعمال شود. داخلی است و در تنظیمات دیده نمی‌شود.
   */
  catalogTombstones?: TombstoneMap;
};

/** مقدار سازگار با JSON — برای فیلدهای آزادِ ذخیره‌شده در ابر */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const DEFAULT_SETTINGS: AppSettings = {
  shopName: "فروشگاه من",
  invoiceFontSize: 13,
  invoicePaperSize: "A4",
  weightUnits: false,
  showMenuFeature: false,
  showStudentsFeature: false,
  showGoldFeature: false,
  showRemindersFeature: true,
  showProductionFeature: false,
  trackInventory: true,
};

function getStorageScope() {
  if (typeof window === "undefined") return "anon";
  return localStorage.getItem(STORAGE_SCOPE_KEY) || "anon";
}

function scopedKey(key: string, scope = getStorageScope()) {
  return `${key}:${scope}`;
}

export function setStorageScope(scope: string | null) {
  if (typeof window === "undefined") return;
  let nextScope = scope || "anon";
  if (scope) {
    if (scope !== "anon") {
      try {
        localStorage.setItem(LAST_USER_SCOPE_KEY, scope);
      } catch {}
    }
  } else {
    // خروج از حساب دادهٔ همان کاربر را پاک نمی‌کند و به کلید خالی anon نمی‌رود.
    try {
      const last = localStorage.getItem(LAST_USER_SCOPE_KEY);
      if (last) nextScope = last;
    } catch {}
  }
  localStorage.setItem(STORAGE_SCOPE_KEY, nextScope);
  window.dispatchEvent(
    new CustomEvent("store-change", { detail: { scopeChanged: true, scope: nextScope } }),
  );
}

// ─── Default categories ──────────────────────────────────────────────────────

const DEFAULT_CATEGORIES: Category[] = [
  { id: "cat-1", name: "مواد غذایی", color: "#22c55e" },
  { id: "cat-2", name: "نوشیدنی", color: "#3b82f6" },
  { id: "cat-3", name: "لبنیات", color: "#f59e0b" },
  { id: "cat-4", name: "لوازم تحریر", color: "#8b5cf6" },
  { id: "cat-5", name: "آرایشی", color: "#ec4899" },
  { id: "cat-6", name: "خدمات", color: "#6b7280" },
];

// ─── Core helpers ────────────────────────────────────────────────────────────

/**
 * اگر localStorage پر باشد (QuotaExceededError — حدود ۵ مگابایت؛ فروشگاه پرفاکتور
 * به آن می‌رسد) setItem پرتاب می‌کرد: ذخیره نیمه‌کاره می‌ماند و به ابر هم نمی‌رسید.
 * حالا مقدار تازه در حافظهٔ برنامه نگه داشته می‌شود، خواندن‌ها همان را می‌بینند،
 * به ابر فرستاده می‌شود و به کاربر هشدار داده می‌شود.
 */
const memoryOverlay = new Map<string, unknown>();

function readLocalJson(key: string): { found: boolean; value: unknown } {
  const keyWithScope = scopedKey(key);
  if (memoryOverlay.has(keyWithScope)) {
    return { found: true, value: memoryOverlay.get(keyWithScope) };
  }
  const raw = localStorage.getItem(keyWithScope);
  return raw != null ? { found: true, value: JSON.parse(raw) } : { found: false, value: null };
}

function read<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const { found, value } = readLocalJson(key);
    return found ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalOnly<T>(key: string, value: T) {
  if (typeof window === "undefined") return;
  const keyWithScope = scopedKey(key);
  try {
    localStorage.setItem(keyWithScope, JSON.stringify(value));
    memoryOverlay.delete(keyWithScope);
  } catch (e) {
    memoryOverlay.set(keyWithScope, value);
    // دادهٔ روی دیسک دیگر با نسخهٔ سرور هم‌قدم نیست: اجرای بعدی باید همه چیز را کامل بخواند
    forgetPersistedSyncCursor();
    console.error("[store] device storage refused the write; kept in memory and sent to cloud", {
      key,
      error: e,
    });
    publishSyncState({ localStorageFull: true });
  }
  // مقدار تازه را داخل خود رویداد می‌فرستیم تا مشترک‌ها مجبور نباشند کل داده را
  // دوباره از localStorage بخوانند و JSON.parse کنند — این باعث می‌شود ثبت هر
  // تغییر (ثبت پرداخت، افزودن کالا، ...) و همچنین هیدریت اولیه‌ی ابری روان‌تر شود.
  window.dispatchEvent(
    new CustomEvent("store-change", { detail: { key: keyWithScope, baseKey: key, value } }),
  );
}

/**
 * پس از انقضای اشتراک، نوشتن دادهٔ کسب‌وکار قطع می‌شود.
 * خواندن، چاپ و خروجی اکسل آزاد می‌ماند. همگام‌سازی ابریِ تغییراتِ قبلی
 * (dirty از قبل از انقضا) همچنان ارسال می‌شود.
 */
let businessWritesBlocked = false;

export function setBusinessWritesBlocked(blocked: boolean) {
  businessWritesBlocked = blocked;
}

export function areBusinessWritesBlocked(): boolean {
  return businessWritesBlocked;
}

/** اگر نوشتن مجاز نباشد رویداد UI را می‌فرستد و false برمی‌گرداند. */
export function assertBusinessWriteAllowed(): boolean {
  if (isCapacitorOfflineReadOnly()) {
    notifyOfflineWriteBlocked();
    return false;
  }
  if (!businessWritesBlocked) return true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WRITE_BLOCKED_EVENT));
  }
  return false;
}

// ─── ساعت سرور ─────────────────────────────────────────────────────────────
// برندهٔ ادغام دو نسخهٔ یک ردیف، updatedAt جدیدتر است. اگر ساعت گوشی عقب باشد،
// ویرایش‌های آن گوشی همیشه به نسخهٔ قدیمی‌تر دستگاه دیگر می‌بازد و «ذخیره نمی‌شود».
// تریگر سرور updated_at را با ساعت خودش می‌زند؛ اختلاف ساعت گوشی با سرور از
// همان پاسخ تخمین زده و در مهر زمان ردیف‌ها اصلاح می‌شود.
const CLOCK_OFFSET_KEY = "kamix.serverClockOffset.v1";
const MAX_CLOCK_OFFSET_MS = 400 * 86_400_000;
let serverClockOffsetMs = (() => {
  if (typeof window === "undefined") return 0;
  try {
    const n = Number(localStorage.getItem(CLOCK_OFFSET_KEY));
    return Number.isFinite(n) && Math.abs(n) < MAX_CLOCK_OFFSET_MS ? n : 0;
  } catch {
    return 0;
  }
})();

/** Date.now() تصحیح‌شده با ساعت سرور — فقط برای مهر updatedAt ردیف‌ها */
function syncedNow(): number {
  return Date.now() + serverClockOffsetMs;
}

/**
 * مهر زمان ویرایش تازه روی نسخهٔ قبلی همان ردیف: همیشه بعد از نسخهٔ قبلی.
 * ویرایشی که روی نسخهٔ V انجام شده باید بر V برنده شود، حتی اگر ساعت این دستگاه
 * (یا تصحیح ساعتش با سرور) عقب‌تر از زمانِ ثبت‌شده در V باشد.
 */
function editStamp(now: number, previous: unknown): number {
  const prev = Number((previous as { updatedAt?: unknown } | null | undefined)?.updatedAt);
  return Number.isFinite(prev) && prev >= now ? prev + 1 : now;
}

function noteServerClock(serverAt: string, sentStamp: string, sentAt: number, receivedAt: number) {
  // سرور مقدار ما را نگه داشته (تریگر نصب نیست) — اطلاعاتی دربارهٔ ساعتش نداریم.
  if (serverAt === sentStamp) return;
  const server = Date.parse(serverAt);
  if (!Number.isFinite(server) || receivedAt - sentAt > 10_000) return;
  const offset = server - (sentAt + receivedAt) / 2;
  if (Math.abs(offset) >= MAX_CLOCK_OFFSET_MS) return;
  // اختلاف کوچک (تأخیر شبکه) را صفر می‌گیریم تا مهرها بی‌دلیل جابه‌جا نشوند.
  serverClockOffsetMs = Math.abs(offset) < 5_000 ? 0 : Math.round(offset);
  try {
    localStorage.setItem(CLOCK_OFFSET_KEY, String(serverClockOffsetMs));
  } catch {
    /* noop */
  }
}

/**
 * فقط ردیف‌هایی که واقعاً عوض شده‌اند updatedAt می‌گیرند.
 * اگر روی همه‌ی ردیف‌ها مهر بزنیم، نسخهٔ کهنهٔ همین دستگاه هنگام ادغام
 * بر نسخهٔ تازه‌ی دستگاه دیگر برنده می‌شود.
 */
function stampChangedRows(key: string, value: unknown, changedIds?: string[]): unknown {
  if (!Array.isArray(value) || !CLOUD_FIELDS[key] || key === INVOICE_KEY) return value;
  const prev = read<unknown[]>(key, []);
  const prevById = new Map<string, unknown>();
  for (const row of prev) {
    const id = catalogRowId(row);
    if (id) prevById.set(id, row);
  }
  const now = syncedNow();
  return value.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const rec = row as Record<string, unknown>;
    const id = catalogRowId(rec);
    const old = id ? prevById.get(id) : undefined;
    if (old === rec) return rec; // همان ردیفِ حافظه — دست‌نخورده
    if (!old || typeof old !== "object") {
      changedIds?.push(id || "");
      return rec.updatedAt ? rec : { ...rec, updatedAt: now };
    }
    const a = { ...rec };
    const b = { ...(old as Record<string, unknown>) };
    delete a.updatedAt;
    delete b.updatedAt;
    // مقایسه بدون حساسیت به ترتیب کلیدها (ردیفی که از ابر آمده ترتیب jsonb دارد)
    if (!catalogArraysDiffer(a, b)) return old;
    changedIds?.push(id || "");
    return { ...rec, updatedAt: editStamp(now, old) };
  });
}

/**
 * فاکتورهای باز (پیش‌نویس): هر تبی که عوض شده updatedAt تازه می‌گیرد تا در ادغام
 * با ابر یا دستگاه دیگر، آخرین ویرایش برنده شود (نه نسخهٔ پر‌قلم‌تر). بدون این،
 * قلمی که کاربر از فاکتور حذف می‌کرد از نسخهٔ قدیمی‌تر دوباره برمی‌گشت.
 */
function stampOpenInvoices(value: unknown): unknown {
  if (!value || typeof value !== "object" || !Array.isArray((value as { open?: unknown }).open)) {
    return value;
  }
  const prevById = new Map<string, unknown>();
  for (const row of extractOpenInvoices(read<unknown>(INVOICE_KEY, null))) {
    const id = boardRowId(row);
    if (id) prevById.set(id, row);
  }
  const now = syncedNow();
  let changed = false;
  const open = (value as { open: unknown[] }).open.map((row) => {
    if (!row || typeof row !== "object") return row;
    const rec = row as Record<string, unknown>;
    const old = prevById.get(boardRowId(rec)) as Record<string, unknown> | undefined;
    if (old === rec) return rec;
    if (old) {
      const a = { ...rec };
      const b = { ...old };
      delete a.updatedAt;
      delete b.updatedAt;
      if (!catalogArraysDiffer(a, b)) return rec.updatedAt === old.updatedAt ? rec : old;
    }
    changed = true;
    return { ...rec, updatedAt: editStamp(now, old) };
  });
  return changed ? { ...(value as object), open } : value;
}

function write<T>(key: string, value: T): boolean {
  if (!assertBusinessWriteAllowed()) return false;
  // تب دیگری روی همین مرورگر با اکانت دیگری وارد شده و اسکوپ مشترک localStorage
  // عوض شده، ولی این تب هنوز اکانت قبلی است: نوشتن دادهٔ این تب در حافظهٔ اکانت دیگر ممنوع.
  if (cloudUserId && getStorageScope() !== cloudUserId) {
    console.warn("[store] write refused: storage scope belongs to another account");
    return false;
  }
  const field = CLOUD_FIELDS[key];
  const changedIds: string[] = [];
  const stamped = (
    key === INVOICE_KEY ? stampOpenInvoices(value) : stampChangedRows(key, value, changedIds)
  ) as T;
  if (field) {
    const prev = read<unknown>(key, Array.isArray(value) ? [] : null);
    rememberRemovedIds(field, prev, stamped);
    // فقط همین ردیف‌ها به سرور فرستاده می‌شوند (ردیف بدون شناسه ⇒ کل ستون)
    if (Array.isArray(stamped) && key !== INVOICE_KEY && changedIds.length) {
      addDirtyRows(field, changedIds.includes("") ? "*" : changedIds);
    }
  }
  if (key === SETTINGS_KEY) {
    for (const k of changedSettingKeys(read(SETTINGS_KEY, DEFAULT_SETTINGS), stamped)) {
      addIdToSet(SETTINGS_DIRTY_KEYS_KEY, k);
    }
  }
  writeLocalOnly(key, stamped);
  scheduleCloudPush(key, stamped);
  return true;
}

/**
 * لیستی که بیرون از store ساخته شده (setter هوک useStore یا X.save) ممکن است از
 * نسخهٔ کهنه‌تری ساخته شده باشد (مودالِ باز، await، تب دیگر). ردیفی که الان در
 * حافظه هست ولی در این لیست نیست «حذف» حساب نمی‌شود و سر جای قبلی‌اش می‌ماند.
 * حذف فقط از توابع صریح remove/deleteFromHistory که در همان لحظه
 * read → filter → write می‌کنند (پس لیستشان تازه است).
 */
function keepUndeletedRows<T>(key: string, value: T): T {
  if (!Array.isArray(value) || !CLOUD_FIELDS[key] || key === INVOICE_KEY) return value;
  const present = new Set(value.map(catalogRowId).filter(Boolean));
  const current = read<unknown[]>(key, []);
  // تراکنش داخل ردیف (مثلاً پرداخت مشتری) هم با لیست کهنه حذف نمی‌شود؛
  // حذف تراکنش فقط از customers.removeTx و توابع صریح.
  const nestedKey = NESTED_LEDGERS[CLOUD_FIELDS[key]];
  const out = nestedKey
    ? keepNestedItems(current, value, nestedKey, CLOUD_FIELDS[key])
    : [...value];
  const kept: string[] = [];
  current.forEach((row, index) => {
    const id = catalogRowId(row);
    if (!id || present.has(id)) return;
    out.splice(Math.min(index, out.length), 0, row);
    kept.push(id);
  });
  if (kept.length === 0) {
    const nestedKept = out.some((row, i) => row !== value[i]);
    if (nestedKept) {
      console.warn("[store] ledger entries missing from a list save were kept", { key });
    }
    return (nestedKept ? out : value) as T;
  }
  console.warn("[store] rows missing from a list save were kept (not deleted)", { key, ids: kept });
  return out as T;
}

function keepNestedItems(
  current: unknown[],
  next: unknown[],
  nestedKey: string,
  field: string,
): unknown[] {
  // اقلام حذف‌شدهٔ دفتر داخلی (tombstone) از لیست کهنه دوباره زنده نمی‌شوند
  const opts = { key: nestedKey, tombstoned: tombstoneSet(`${field}.${nestedKey}`) };
  const byId = new Map<string, unknown>();
  for (const row of current) {
    const id = catalogRowId(row);
    if (id) byId.set(id, row);
  }
  return next.map((row) => {
    const stored = byId.get(catalogRowId(row));
    return stored && stored !== row ? mergeNestedLedger(row, stored, opts) : row;
  });
}

function saveList<T>(key: string, list: T[]): boolean {
  return write(key, keepUndeletedRows(key, list));
}

// ─── Cloud sync ──────────────────────────────────────────────────────────────

let cloudUserId: string | null = null;
// Until the cloud row has been read for this session, we must not push local
// state up: a fresh/cleared browser could otherwise overwrite real cloud data
// with empty arrays. Restored offline edits are flushed explicitly after
// hydration finishes.
let cloudHydrated = false;
let hydrateEpoch = 0;

function clearInMemoryPush() {
  for (const k of Object.keys(pendingPush)) delete pendingPush[k];
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  pushQueuedSince = 0;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

/**
 * قبل از هر ورود/تعویض اکانت: اسکوپ حافظه همان userId شود و صف همگام‌سازی
 * کاربر قبلی دور ریخته شود تا فاکتور/کالا به اکانت دیگری نرود.
 */
export function beginUserScope(userId: string) {
  if (!userId || userId === "anon") return;
  // صف حافظه همیشه مال cloudUserId است. بعد از خروج (cloudUserId=null) هم ممکن است
  // آپلودِ ناموفقِ کاربر قبلی چیزی در صف گذاشته باشد؛ آن تغییرات با نشانهٔ dirty در
  // حافظهٔ اسکوپ‌شدهٔ همان کاربر می‌مانند و در ورود بعدی خودش دوباره فرستاده می‌شوند.
  if (cloudUserId !== userId) {
    clearInMemoryPush();
    stopRealtimeSync();
    cloudHydrated = false;
    lastCloudUpdatedAt = null;
    syncCursor = null; // فقط حافظه؛ نسخهٔ ذخیره‌شدهٔ هر حساب در کلید اسکوپ‌شدهٔ خودش می‌ماند
    deltaDisabled = false;
    hydrateEpoch += 1;
  }
  cloudUserId = userId;
  setStorageScope(userId);
}

let persistRequested = false;
/** از مرورگر/WebView می‌خواهیم حافظهٔ این سایت را هنگام کمبود فضا پاک نکند */
function requestPersistentStorage() {
  if (persistRequested || typeof navigator === "undefined") return;
  persistRequested = true;
  try {
    void navigator.storage?.persist?.().catch(() => {});
  } catch {
    /* پشتیبانی نمی‌شود */
  }
}

function markCloudHydrated() {
  cloudHydrated = true;
  hydrateRetryDelay = 2000;
  requestPersistentStorage();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("store-hydrated"));
    if (cloudUserId) startRealtimeSync(cloudUserId, onRemoteChangeSignal);
  }
}

/** دستگاه دیگری با همین حساب چیزی ذخیره کرد (یا کانال لحظه‌ای تازه وصل شد) */
function onRemoteChangeSignal(updatedAt: string | null, seq?: number | null) {
  if (updatedAt || seq != null) lastRealtimeSignalAt = Date.now();
  if (isOwnEcho({ updatedAt, seq: seq ?? null })) return; // پژواک ذخیرهٔ خودمان
  void refreshFromCloud({ updatedAt, seq: seq ?? null });
}

/** آیا این سیگنال همان نسخه‌ای است که این دستگاه خودش دارد؟ */
function isOwnEcho(signal: { updatedAt: string | null; seq: number | null }): boolean {
  if (signal.seq != null && syncCursor !== null && signal.seq <= syncCursor) return true;
  return !!signal.updatedAt && signal.updatedAt === lastCloudUpdatedAt;
}

/** آیا داده‌ی ابری این نشست خوانده شده (یا تلاش اول تمام شده) — برای تور شروع کار */
export function isCloudHydrated() {
  return cloudHydrated;
}
const pendingPush: Record<string, unknown> = {};
let flushChain: Promise<void> = Promise.resolve();
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * چند تغییر پشت سر هم (تایپ در فاکتور، اسکن چند بارکد) با یک بار نوشتن ذخیره شوند.
 * هر نوشتن روی user_data ستون‌های JSON بزرگ را کامل بازنویسی می‌کند و سهمیهٔ Disk IO
 * سوپابیس را مصرف می‌کند. داده همان لحظه در حافظهٔ دستگاه با نشانهٔ dirty ذخیره است و
 * با پنهان شدن/بستن برنامه فوراً فرستاده می‌شود، پس این تأخیر هیچ داده‌ای را به خطر
 * نمی‌اندازد. سقف انتظار: حتی با تایپ بی‌وقفه، حداکثر هر CLOUD_PUSH_MAX_WAIT_MS یک بار.
 */
export const CLOUD_PUSH_DEBOUNCE_MS = 1500;
/** فاصلهٔ بررسی تغییرات دستگاه‌های دیگر (میلی‌ثانیه) */
const POLL_TICK_MS = 4000;
const POLL_ACTIVE_MS = 8000; // کاربر مشغول کار است و سیگنال لحظه‌ای نداریم
const POLL_IDLE_MS = 40_000; // برنامه باز است ولی کسی با آن کار نمی‌کند
const POLL_REALTIME_OK_MS = 120_000; // سیگنال لحظه‌ای سالم است؛ فقط پشتیبان
const POLL_ACTIVE_WINDOW_MS = 3 * 60_000;
export const CLOUD_PUSH_MAX_WAIT_MS = 8000;
let pushQueuedSince = 0;

function scheduleDebouncedPush() {
  const now = Date.now();
  if (!pushQueuedSince || now < pushQueuedSince) pushQueuedSince = now;
  const remaining = pushQueuedSince + CLOUD_PUSH_MAX_WAIT_MS - now;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flushCloudPush, Math.max(0, Math.min(CLOUD_PUSH_DEBOUNCE_MS, remaining)));
}
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 5000;

function readDirtySet(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(scopedKey(CLOUD_DIRTY_KEY));
    const arr = raw ? (JSON.parse(raw) as string[]) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function writeDirtySet(set: Set<string>) {
  if (typeof window === "undefined") return;
  try {
    if (set.size === 0) localStorage.removeItem(scopedKey(CLOUD_DIRTY_KEY));
    else localStorage.setItem(scopedKey(CLOUD_DIRTY_KEY), JSON.stringify([...set]));
  } catch {}
}

// ─── ردیف‌های همگام‌نشده (برای ارسال «فقط تغییرات») ────────────────────────
type DirtyRows = Record<string, string[] | "*">;

function readDirtyRows(): DirtyRows {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(scopedKey(DIRTY_ROWS_KEY));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: DirtyRows = {};
    for (const [field, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === "*") out[field] = "*";
      else if (Array.isArray(v)) out[field] = v.filter((x): x is string => typeof x === "string");
    }
    return out;
  } catch {
    return {};
  }
}

function writeDirtyRows(map: DirtyRows) {
  if (typeof window === "undefined") return;
  const key = scopedKey(DIRTY_ROWS_KEY);
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // نتوانستیم فهرست ردیف‌ها را نگه داریم: نبودنش یعنی «کل ستون» — امن ولی سنگین‌تر
    try {
      localStorage.removeItem(key);
    } catch {
      /* noop */
    }
  }
}

function addDirtyRows(field: string, ids: readonly string[] | "*") {
  const map = readDirtyRows();
  const cur = map[field];
  if (cur === "*") return;
  if (ids === "*") map[field] = "*";
  else {
    // ستونی که از قبل dirty بوده ولی فهرست ردیف ندارد «کل ستون» است؛ باریکش نکن
    if (cur === undefined && readDirtySet().has(field)) return;
    if (ids.length === 0) return;
    map[field] = [...new Set([...(cur ?? []), ...ids])];
  }
  writeDirtyRows(map);
}

function clearDirtyRows(fields: readonly string[]) {
  const map = readDirtyRows();
  let changed = false;
  for (const f of fields) {
    if (f in map) {
      delete map[f];
      changed = true;
    }
  }
  if (changed) writeDirtyRows(map);
}

function readTombDirty(): TombstoneMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(scopedKey(TOMB_DIRTY_KEY));
    return mergeTombstoneMaps(raw ? JSON.parse(raw) : null);
  } catch {
    return {};
  }
}

function writeTombDirty(map: TombstoneMap) {
  if (typeof window === "undefined") return;
  try {
    const compact = compactTombstones(map);
    if (!compact) localStorage.removeItem(scopedKey(TOMB_DIRTY_KEY));
    else localStorage.setItem(scopedKey(TOMB_DIRTY_KEY), JSON.stringify(compact));
  } catch {
    /* در بدترین حالت کل فهرست حذف‌ها دوباره فرستاده می‌شود */
  }
}

// ─── نسخهٔ سرور (cursor) ────────────────────────────────────────────────────
/**
 * null یعنی همگام‌سازی «فقط تغییرات» فعال نیست (مهاجرت اجرا نشده، یا این نشست به
 * روش قبلی برگشته) و همان روش کل‌ردیف استفاده می‌شود.
 */
let syncCursor: number | null = null;
/** در این نشست RPCها خطا داده‌اند؛ تا ورود بعدی فقط روش قبلی */
let deltaDisabled = false;
/** هر چند وقت یک بار با شروع برنامه کل داده دوباره خوانده و تطبیق داده می‌شود */
const FULL_RESYNC_MS = 12 * 3600_000;

function readPersistedSyncCursor(): { seq: number; fullAt: number } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(scopedKey(SYNC_CURSOR_KEY));
    const parsed = raw ? (JSON.parse(raw) as { seq?: unknown; fullAt?: unknown }) : null;
    const seq = Number(parsed?.seq);
    const fullAt = Number(parsed?.fullAt);
    if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isFinite(fullAt)) return null;
    return { seq, fullAt };
  } catch {
    return null;
  }
}

function forgetPersistedSyncCursor() {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(scopedKey(SYNC_CURSOR_KEY));
  } catch {
    /* noop */
  }
}

function setSyncCursor(seq: number | null, opts?: { fullReadNow?: boolean }) {
  syncCursor = seq;
  if (typeof window === "undefined") return;
  // اگر بخشی از داده فقط در حافظهٔ برنامه است (دیسک پر)، نسخه را روی دیسک نگه نمی‌داریم
  if (seq === null || memoryOverlay.size > 0) {
    forgetPersistedSyncCursor();
    return;
  }
  try {
    const fullAt = opts?.fullReadNow ? Date.now() : (readPersistedSyncCursor()?.fullAt ?? 0);
    localStorage.setItem(scopedKey(SYNC_CURSOR_KEY), JSON.stringify({ seq, fullAt }));
  } catch {
    forgetPersistedSyncCursor();
  }
}

function readTombstones(): TombstoneMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(scopedKey(TOMBSTONE_KEY));
    const parsed = raw ? (JSON.parse(raw) as TombstoneMap) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeTombstones(map: TombstoneMap) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(scopedKey(TOMBSTONE_KEY), JSON.stringify(map));
  } catch {}
}

function tombstoneMapsEqual(a: TombstoneMap, b: TombstoneMap): boolean {
  try {
    return (
      JSON.stringify(compactTombstones(a) ?? {}) === JSON.stringify(compactTombstones(b) ?? {})
    );
  } catch {
    return false;
  }
}

/** حذف یک دستگاه را در تنظیمات ابری هم می‌نویسد تا گوشی/مرورگر دیگر همان حذف را ببیند. */
function persistTombstones(map: TombstoneMap) {
  const compact = compactTombstones(map) ?? {};
  // حذف‌های تازه جدا نگه داشته می‌شوند تا فقط همان‌ها به سرور بروند، نه کل فهرست
  const before = readTombstones();
  const added: TombstoneMap = {};
  for (const [field, ids] of Object.entries(compact)) {
    const had = new Set(before[field] || []);
    const fresh = ids.filter((id) => !had.has(id));
    if (fresh.length) added[field] = fresh;
  }
  if (Object.keys(added).length) writeTombDirty(mergeTombstoneMaps(readTombDirty(), added));
  writeTombstones(compact);
  if (typeof window === "undefined") return;
  const s = read<AppSettings>(SETTINGS_KEY, DEFAULT_SETTINGS);
  const prev = s.catalogTombstones ?? {};
  if (tombstoneMapsEqual(prev, compact)) return;
  const next: AppSettings = compactTombstones(compact)
    ? { ...s, catalogTombstones: compact }
    : { ...s, catalogTombstones: undefined };
  writeLocalOnly(SETTINGS_KEY, next);
  scheduleCloudPush(SETTINGS_KEY, next);
}

function tombstoneSet(field: string): Set<string> {
  return new Set(readTombstones()[field] || []);
}

function nestedLedgerOptions(field: string): NestedLedgerOptions | undefined {
  const key = NESTED_LEDGERS[field];
  if (!key) return undefined;
  return { key, tombstoned: tombstoneSet(`${field}.${key}`) };
}

/** شناسهٔ اقلام دفتر داخلی که در prev بوده‌اند و در next (همان ردیف) نیستند */
function removedNestedIds(field: string, prev: unknown, next: unknown): string[] {
  const key = NESTED_LEDGERS[field];
  if (!key || !Array.isArray(prev) || !Array.isArray(next)) return [];
  const nextById = new Map<string, unknown>();
  for (const row of next) {
    const id = catalogRowId(row);
    if (id) nextById.set(id, row);
  }
  const removed: string[] = [];
  for (const row of prev) {
    const n = nextById.get(catalogRowId(row));
    if (!n) continue; // خود ردیف حذف شده؛ tombstone ردیف کافی است
    const before = (row as Record<string, unknown>)[key];
    const after = (n as Record<string, unknown>)[key];
    if (before === after || !Array.isArray(before) || !Array.isArray(after)) continue;
    const still = new Set(after.map(catalogRowId));
    for (const item of before) {
      const id = catalogRowId(item);
      if (id && !still.has(id)) removed.push(id);
    }
  }
  return removed;
}

function rememberRemovedIds(field: string, prev: unknown, next: unknown) {
  const idsOf = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.map(catalogRowId).filter(Boolean);
    return extractOpenInvoices(value).map(catalogRowId).filter(Boolean);
  };
  const prevIds = idsOf(prev);
  const nextIds = idsOf(next);
  const nestedRemoved = removedNestedIds(field, prev, next);
  if (nestedRemoved.length) {
    const nestedKey = `${field}.${NESTED_LEDGERS[field]}`;
    const map = readTombstones();
    map[nestedKey] = [...new Set([...(map[nestedKey] || []), ...nestedRemoved])];
    persistTombstones(map);
  }
  if (prevIds.length === 0 && nextIds.length === 0) return;
  const nextSet = new Set(nextIds);
  const removed: string[] = [];
  for (const id of prevIds) {
    if (id && !nextSet.has(id)) removed.push(id);
  }
  if (removed.length === 0 && nextIds.length === 0) return;
  const map = readTombstones();
  const cur = new Set(map[field] || []);
  for (const id of removed) cur.add(id);
  for (const id of nextIds) cur.delete(id);
  if (cur.size === 0) delete map[field];
  else map[field] = [...cur];
  persistTombstones(map);
}

function readIdSet(key: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(scopedKey(key));
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(
      Array.isArray(arr) ? arr.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function addIdToSet(key: string, id: string, cap = 2000) {
  if (!id || typeof window === "undefined") return;
  const set = readIdSet(key);
  set.add(id);
  let arr = [...set];
  if (arr.length > cap) arr = arr.slice(arr.length - cap);
  try {
    localStorage.setItem(scopedKey(key), JSON.stringify(arr));
  } catch {}
}

function markDirty(fields: string[]) {
  const set = readDirtySet();
  for (const f of fields) set.add(f);
  writeDirtySet(set);
}

function clearDirty(fields: string[]) {
  const set = readDirtySet();
  for (const f of fields) set.delete(f);
  writeDirtySet(set);
  clearDirtyRows(fields);
  if (fields.includes("settings")) writeTombDirty({});
}

// ─── وضعیت همگام‌سازی (برای نمایش به کاربر — خطای ذخیره هرگز بی‌صدا نماند) ──
export type SyncState = {
  /** تعداد بخش‌هایی که تغییرشان هنوز روی سرور ذخیره نشده */
  pending: number;
  /** آخرین تلاش ذخیره ناموفق بوده و در حال تلاش مجدد هستیم */
  failed: boolean;
  /** پیام خطای آخرین شکست (برای لاگ/نمایش) */
  lastError?: string;
  /** زمان آخرین ذخیره‌ی موفق روی سرور */
  lastOkAt?: number;
  /** حافظهٔ این دستگاه پر است؛ تغییرات فقط تا بستن برنامه در حافظه و روی سرور می‌مانند */
  localStorageFull?: boolean;
};

let syncState: SyncState = { pending: 0, failed: false };

function publishSyncState(patch: Partial<SyncState>) {
  syncState = { ...syncState, ...patch };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("store-sync", { detail: syncState }));
  }
}

export function getSyncState(): SyncState {
  return syncState;
}

/** هوک نمایش وضعیت همگام‌سازی (نوار هشدار بالای صفحه) */
export function useSyncState(): SyncState {
  const [s, setS] = useState<SyncState>(() => ({
    ...syncState,
    // تغییرات همگام‌نشده‌ی جامانده از نشست قبلی هم باید شمرده شوند
    pending: syncState.pending || readDirtySet().size,
  }));
  useEffect(() => {
    const onSync = (e: Event) => setS({ ...(e as CustomEvent<SyncState>).detail });
    window.addEventListener("store-sync", onSync);
    return () => window.removeEventListener("store-sync", onSync);
  }, []);
  return s;
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (cloudUserId && Object.keys(pendingPush).length > 0) {
      flushCloudPush();
    }
  }, retryDelay);
  // Exponential backoff, capped at 5 minutes
  retryDelay = Math.min(retryDelay * 2, 5 * 60 * 1000);
}

function scheduleCloudPush(key: string, value: unknown) {
  const field = CLOUD_FIELDS[key];
  if (!field) return;
  if (!cloudUserId) {
    // هنوز کاربر/همگام‌سازی آماده نیست (مثلاً درست بعد از باز شدن برنامه و پیش از
    // پایان hydrate). نشانه‌ی «تغییر همگام‌نشده» را همین‌جا ثبت می‌کنیم تا این
    // نوشتن در اولین hydrate بعدی از localStorage خوانده و به سرور فرستاده شود.
    markDirty([field]);
    return;
  }
  pendingPush[field] = value;
  // Persist dirty marker immediately so a page reload before the debounced
  // flush still knows this field has unsynced local changes.
  markDirty([field]);
  publishSyncState({ pending: readDirtySet().size });
  scheduleDebouncedPush();
}

function localValueForCloudField(field: string): unknown {
  if (field in pendingPush) return pendingPush[field];
  const localKey = FIELD_TO_LOCAL_KEY[field];
  if (!localKey) return null;
  try {
    return readLocalJson(localKey).value;
  } catch {
    return null;
  }
}

/** آیا تغییری روی همین دستگاه هست که هنوز روی سرور ننشسته؟ */
export function hasUnsyncedChanges(): boolean {
  return Object.keys(pendingPush).length > 0 || readDirtySet().size > 0;
}

/**
 * پیش از خروج از حساب: صف ذخیره همین حالا فرستاده می‌شود (بدون منتظر ماندن برای
 * تایمر تجمیع ذخیره) و تا timeoutMs صبر می‌کنیم. true یعنی همه چیز روی سرور است.
 */
export async function flushPendingCloudWrites(timeoutMs = 8000): Promise<boolean> {
  if (cloudUserId && cloudHydrated && Object.keys(pendingPush).length > 0) {
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    await Promise.race([
      flushCloudPush(),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }
  return !hasUnsyncedChanges();
}

function clearSettingsDirtyKeys() {
  try {
    localStorage.removeItem(scopedKey(SETTINGS_DIRTY_KEYS_KEY));
  } catch {
    /* noop */
  }
}

function adoptCloudField(field: string, cloudValue: unknown) {
  const localKey = FIELD_TO_LOCAL_KEY[field];
  if (localKey && cloudValue != null) writeLocalOnly(localKey, cloudValue);
  delete pendingPush[field];
  clearDirty([field]);
}

/**
 * قبل از upsert: اگر کاتالوگ محلی خراب است و نسخهٔ زندهٔ ابر سالم/غنی‌تر است،
 * همان فیلد را از صف حذف می‌کنیم تا فحاشی دوباره روی سوپابیس نرود.
 */
async function dropVandalizedCatalogPushes(
  userId: string,
  fieldsToPush: Record<string, unknown>,
): Promise<void> {
  const protectedInPush = Object.keys(fieldsToPush).filter(isProtectedCatalogField);
  if (protectedInPush.length === 0) return;
  // نسخهٔ ابر فقط وقتی لازم است که خودِ دادهٔ محلی مشکوک باشد (تمام شاخه‌های پایین با
  // دادهٔ محلیِ سالم هیچ کاری نمی‌کنند). قبلاً قبل از «هر» ذخیره کل کالاها و فاکتورها
  // دانلود می‌شد: دو برابر ترافیک و یک نقطهٔ شکست اضافه روی اینترنت کند.
  const suspicious = protectedInPush.some((field) => {
    const localVal = fieldsToPush[field];
    return (
      catalogLooksVandalized(localVal, field) ||
      ((field === "products" || field === "invoices") && catalogHasVandalPrice(localVal, field))
    );
  });
  if (!suspicious) return;

  const selectFields = new Set(protectedInPush);
  if (selectFields.has("invoices") || selectFields.has("products")) {
    selectFields.add("products");
    selectFields.add("invoices");
  }

  let live: Record<string, unknown> | null = null;
  let liveOk = false;
  try {
    const { data, error } = await supabase
      .from("user_data")
      .select([...selectFields].join(","))
      .eq("user_id", userId)
      .maybeSingle();
    if (!error) {
      live = (data ?? null) as Record<string, unknown> | null;
      liveOk = true;
    }
  } catch {
    liveOk = false;
  }
  // در فاصلهٔ خواندن شبکه کاربر عوض شده: هیچ چیز در حافظه/صف کاربر جدید ننویس.
  if (cloudUserId !== userId || getStorageScope() !== userId) return;

  for (const field of protectedInPush) {
    const localVal = fieldsToPush[field];
    if (liveOk) {
      const cloudVal = live?.[field];
      if (field === "products") {
        if (!catalogHasVandalPrice(localVal, "products")) continue;
        const merged = mergeProductPricesFromCloud(localVal, cloudVal);
        fieldsToPush[field] = merged;
        writeLocalOnly(PRODUCTS_KEY, merged);
        pendingPush.products = merged;
        addDirtyRows("products", "*");
        continue;
      }
      if (field === "invoices") {
        if (!catalogHasVandalPrice(localVal, "invoices")) continue;
        const cloudProducts = mergeProductPricesFromCloud(
          localValueForCloudField("products"),
          live?.products,
        );
        const merged = mergeInvoicePricesFromCloud(localVal, cloudVal, cloudProducts);
        fieldsToPush[field] = merged;
        writeLocalOnly(HISTORY_KEY, merged);
        pendingPush.invoices = merged;
        addDirtyRows("invoices", "*");
        continue;
      }
      if (preferCloudValue(localVal, cloudVal, field)) {
        const merged = unionMergeById(
          localVal,
          cloudVal,
          tombstoneSet(field),
          nestedLedgerOptions(field),
        );
        fieldsToPush[field] = merged;
        adoptCloudField(field, merged);
      }
      continue;
    }
    // نتوانستیم ابر را بخوانیم: کاتالوگ فحاشی‌شده را هرگز بالا نفرست.
    if (catalogLooksVandalized(localVal, field)) {
      delete fieldsToPush[field];
    }
  }
}

function isCloudPermissionError(
  error: { code?: string; message?: string; status?: number } | null | undefined,
): boolean {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  return (
    error.status === 403 ||
    code === "42501" ||
    code === "PGRST301" ||
    msg.includes("permission denied") ||
    msg.includes("row-level security")
  );
}

async function flushCloudPush() {
  flushChain = flushChain
    .then(() => runFlushCloudPush())
    .catch((err) => {
      console.error("[store] flush chain", err);
    });
  return flushChain;
}

async function runFlushCloudPush() {
  pushTimer = null;
  pushQueuedSince = 0;
  let guard = 0;
  while (guard++ < 8) {
    if (!cloudUserId) return;
    if (isCapacitorOfflineReadOnly()) return;
    if (
      !canFlushCloudPush({
        cloudUserId,
        cloudHydrated,
        storageScope: getStorageScope(),
      })
    ) {
      return;
    }
    const fieldsToPush = { ...pendingPush };
    const userId = cloudUserId;
    await dropVandalizedCatalogPushes(userId, fieldsToPush);
    if (cloudUserId !== userId || getStorageScope() !== userId) return;
    const fieldNames = Object.keys(fieldsToPush);
    if (fieldNames.length === 0) {
      publishSyncState({
        pending: readDirtySet().size,
        failed: false,
        lastError: undefined,
      });
      return;
    }
    try {
      if (syncCursor !== null && !deltaDisabled) {
        // فقط ردیف‌های تغییرکرده فرستاده می‌شوند؛ سرور آن‌ها را ردیف‌به‌ردیف ادغام می‌کند
        const outcome = await pushDelta(userId, fieldsToPush);
        if (cloudUserId !== userId || getStorageScope() !== userId) return;
        if (outcome === "done") {
          if (Object.keys(pendingPush).length === 0) return;
          continue;
        }
        // "legacy": توابع سرور در دسترس نیستند — همین تغییرات با روش قبلی ذخیره می‌شوند
      }
      const result = await compareAndSwapUserData(userId, fieldsToPush);
      if (cloudUserId !== userId || getStorageScope() !== userId) return;
      if (result.kind === "conflict") {
        // دستگاه دیگری از آخرین خواندن ما چیزی ذخیره کرده. هرگز روی آن نمی‌نویسیم:
        // نسخهٔ تازهٔ سرور را می‌خوانیم، با حافظهٔ محلی ادغام می‌کنیم و دوباره می‌فرستیم.
        await mergeLatestServerRow(userId);
        continue;
      }
      lastLocalPushAt = Date.now();
      lastCloudUpdatedAt = result.updatedAt;
      const confirmed: string[] = [];
      for (const f of fieldNames) {
        if (result.skipped.includes(f)) {
          // ستون روی سرور نیست: ذخیره نشده؛ نشانهٔ dirty می‌ماند تا بعد از migrate برود.
          markDirty([f]);
          continue;
        }
        if (pendingPush[f] === fieldsToPush[f]) {
          delete pendingPush[f];
          confirmed.push(f);
        } else {
          // upsert قدیمی ممکن است پیش‌نویس را برگردانده باشد — دوباره بفرست
          markDirty([f]);
        }
      }
      clearDirty(confirmed);
      // همان نسخه‌ای که کلیدهای تغییرکرده را داشت روی سرور نشست
      if (confirmed.includes("settings")) clearSettingsDirtyKeys();
      retryDelay = 5000;
      publishSyncState({
        pending: readDirtySet().size,
        failed: result.skipped.length > 0,
        lastError: result.skipped.length
          ? `missing columns on server: ${result.skipped.join(", ")}`
          : undefined,
        lastOkAt: Date.now(),
      });
      if (result.skipped.length) {
        for (const f of result.skipped) delete pendingPush[f];
      }
      if (Object.keys(pendingPush).length === 0) return;
    } catch (e) {
      console.error("[store] cloud push failed", { fields: fieldNames, error: e });
      // کاربر در حین آپلود عوض شده (خروج یا ورود مستقیم با اکانت دیگر): دادهٔ کاربر
      // قبلی هرگز به صف کاربر فعلی برنمی‌گردد. نشانهٔ dirty در حافظهٔ خودش باقی است.
      if (cloudUserId !== userId || getStorageScope() !== userId) return;
      for (const f of fieldNames) {
        if (!(f in pendingPush)) pendingPush[f] = fieldsToPush[f];
      }
      publishSyncState({
        pending: readDirtySet().size,
        failed: true,
        lastError: (e as { message?: string })?.message || String(e),
      });
      scheduleRetry();
      return;
    }
  }
  // چند بار پشت سر هم دستگاه دیگری زودتر ذخیره کرد؛ کمی بعد دوباره.
  if (Object.keys(pendingPush).length > 0) scheduleRetry();
}

// ─── همگام‌سازی «فقط تغییرات» ────────────────────────────────────────────────
// به‌جای فرستادن کل آرایهٔ کالاها/فاکتورها با هر تغییر (چند مگابایت برای فروشگاه
// پرکار؛ روی اینترنت کند به مقصد نمی‌رسید)، فقط ردیف‌های عوض‌شده با تابع سرور
// kamix_sync_push فرستاده و با kamix_sync_pull فقط ردیف‌های عوض‌شدهٔ دستگاه‌های دیگر
// گرفته می‌شود. اگر این توابع روی سرور نباشند یا خطا بدهند، همان روش قبلی
// (compare-and-swap روی کل ستون) بدون هیچ تفاوتی برای کاربر ادامه پیدا می‌کند.

type SyncRpcError = { code?: string; message?: string; status?: number };

/** خطاهای SQL گذرا پشت سر هم — بعد از چند بار، روش قبلی امتحان می‌شود */
let deltaTransientSqlFailures = 0;

function disableDeltaSync(reason: string, error?: unknown) {
  if (!deltaDisabled) console.warn(`[store] delta sync off for this session: ${reason}`, error ?? "");
  deltaDisabled = true;
  setSyncCursor(null);
}

/** آیا این خطا یعنی «توابع سرور قابل استفاده نیستند» (نه قطعی شبکه)؟ */
function isSyncRpcUnavailable(error: SyncRpcError): boolean {
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  if (code === "PGRST202" || code === "42883" || msg.includes("could not find the function")) {
    return true;
  }
  if (msg.includes("permission denied for")) return true;
  if (code === "42501") return false; // نشست/دسترسی — گذرا
  if (/^PGRST[12]/.test(code)) return true;
  if (/^[0-9A-Z]{5}$/.test(code)) {
    // اتصال (08)، کمبود منابع (53)، لغو/مهلت (57) و بن‌بست (40) گذرا هستند
    if (/^(08|53|57|40)/.test(code)) {
      deltaTransientSqlFailures += 1;
      return deltaTransientSqlFailures >= 3;
    }
    return true; // هر خطای دیگر SQL: ناسازگاری توابع سرور
  }
  return false;
}

/**
 * نتیجه: شیء پاسخ، یا null یعنی «با روش قبلی ادامه بده».
 * خطای شبکه/نشست پرتاب می‌شود تا مثل قبل بعداً دوباره تلاش شود.
 */
async function callSyncRpc(
  name: "kamix_sync_push" | "kamix_sync_pull",
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const client = supabase as unknown as {
    rpc?: (
      fn: string,
      args: Record<string, unknown>,
    ) => PromiseLike<{ data: unknown; error: SyncRpcError | null }>;
  };
  if (typeof client.rpc !== "function") {
    disableDeltaSync("client has no rpc");
    return null;
  }
  let refreshed = false;
  for (;;) {
    const { data, error } = await client.rpc(name, args);
    if (!error) {
      if (data && typeof data === "object" && !Array.isArray(data)) {
        deltaTransientSqlFailures = 0;
        return data as Record<string, unknown>;
      }
      disableDeltaSync(`${name} returned an unexpected value`);
      return null;
    }
    const unavailable = isSyncRpcUnavailable(error);
    if (isCloudPermissionError(error) && !refreshed && !unavailable) {
      refreshed = true;
      const { error: refreshError } = await supabase.auth.refreshSession();
      if (!refreshError) continue;
    }
    if (unavailable) {
      disableDeltaSync(`${name} failed`, error);
      return null;
    }
    throw error;
  }
}

type DeltaPushPlan = {
  payload: Record<string, unknown>;
  /** برای هر ستون آرایه‌ای: ردیف‌هایی که فرستاده شد (شناسه → همان نسخه) یا «*» */
  sentRows: Record<string, Map<string, unknown> | "*">;
  empty: boolean;
};

function planDeltaPush(fieldsToPush: Record<string, unknown>): DeltaPushPlan {
  const dirtyRows = readDirtyRows();
  const rowsOut: Record<string, unknown[]> = {};
  const sentRows: DeltaPushPlan["sentRows"] = {};
  const payload: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(fieldsToPush)) {
    if (field === "settings" || field === "current_invoice") continue;
    const arr = Array.isArray(value) ? value : [];
    const want = dirtyRows[field] ?? "*";
    if (want === "*") {
      sentRows[field] = "*";
      if (arr.length) rowsOut[field] = arr;
      continue;
    }
    const ids = new Set(want);
    const sent = new Map<string, unknown>();
    for (const row of arr) {
      const id = catalogRowId(row);
      if (id && ids.has(id) && !sent.has(id)) sent.set(id, row);
    }
    sentRows[field] = sent;
    if (sent.size) rowsOut[field] = [...sent.values()];
  }
  if (Object.keys(rowsOut).length) payload.rows = rowsOut;

  const board = fieldsToPush.current_invoice;
  if (board && typeof board === "object" && !Array.isArray(board)) payload.current_invoice = board;

  if ("settings" in fieldsToPush) {
    const raw = fieldsToPush.settings;
    const local = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<
      string,
      unknown
    >;
    const keys = readIdSet(SETTINGS_DIRTY_KEYS_KEY);
    keys.delete("catalogTombstones");
    const tombDirty = readTombDirty();
    // دلیل dirty بودن معلوم نیست (مثلاً نشانهٔ جامانده از نسخهٔ قبلی برنامه): همه چیز
    const everything =
      dirtyRows.settings === "*" || (keys.size === 0 && Object.keys(tombDirty).length === 0);
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    if (everything) {
      for (const [k, v] of Object.entries(local)) {
        if (k !== "catalogTombstones" && v !== undefined) set[k] = v;
      }
    } else {
      for (const k of keys) {
        if (k in local && local[k] !== undefined) set[k] = local[k];
        else unset.push(k);
      }
    }
    const tombstones = everything ? mergeTombstoneMaps(local.catalogTombstones) : tombDirty;
    if (Object.keys(set).length || unset.length || Object.keys(tombstones).length) {
      payload.settings = { set, unset, tombstones };
    }
  }
  return { payload, sentRows, empty: Object.keys(payload).length === 0 };
}

/**
 * ارسال ردیف‌های تغییرکرده. "done": همه چیز روی سرور نشست (یا چیزی برای فرستادن
 * نبود). "legacy": توابع سرور در دسترس نیستند؛ فراخواننده با روش قبلی ذخیره می‌کند.
 * خطای شبکه پرتاب می‌شود (تلاش مجدد با همان منطق قبلی).
 */
async function pushDelta(
  userId: string,
  fieldsToPush: Record<string, unknown>,
): Promise<"done" | "legacy"> {
  const plan = planDeltaPush(fieldsToPush);
  const cursorAtSend = syncCursor;
  let result: Record<string, unknown> | null = null;
  const sentAt = Date.now();
  if (!plan.empty) {
    result = await callSyncRpc("kamix_sync_push", { p: plan.payload });
    if (!result) return "legacy";
    if (cloudUserId !== userId || getStorageScope() !== userId) return "done";
    const seq = Number(result.seq);
    if (!Number.isSafeInteger(seq) || typeof result.updated_at !== "string") {
      disableDeltaSync("kamix_sync_push returned an unexpected value");
      return "legacy";
    }
    lastLocalPushAt = Date.now();
    lastCloudUpdatedAt = result.updated_at;
    if (result.noop !== true) noteServerClock(result.updated_at, "", sentAt, Date.now());
    const prevSeq = result.prev_seq == null ? null : Number(result.prev_seq);
    if (syncCursor !== null && syncCursor === cursorAtSend && prevSeq === cursorAtSend) {
      // سرور درست روی همان نسخه‌ای بود که این دستگاه داشت: حالا نسخهٔ جدید را هم کامل دارد
      setSyncCursor(seq);
    } else if (syncCursor !== null && seq > syncCursor) {
      // دستگاه دیگری در این فاصله ذخیره کرده: تغییراتش را بگیر (نسخه جلو نمی‌رود)
      void refreshFromCloud();
    }
  }

  const confirmed: string[] = [];
  for (const field of Object.keys(fieldsToPush)) {
    if (pendingPush[field] === fieldsToPush[field]) {
      delete pendingPush[field];
      confirmed.push(field);
      continue;
    }
    // در مدت ارسال دوباره عوض شده: dirty می‌ماند؛ فقط ردیف‌هایی که همان نسخه‌شان روی
    // سرور نشست از فهرست ارسال برداشته می‌شوند.
    markDirty([field]);
    const sent = plan.sentRows[field];
    if (sent && sent !== "*") forgetSentDirtyRows(field, sent);
  }
  clearDirty(confirmed);
  if (confirmed.includes("settings")) clearSettingsDirtyKeys();
  retryDelay = 5000;
  publishSyncState({
    pending: readDirtySet().size,
    failed: false,
    lastError: undefined,
    lastOkAt: Date.now(),
  });
  return "done";
}

function forgetSentDirtyRows(field: string, sent: ReadonlyMap<string, unknown>) {
  const map = readDirtyRows();
  const cur = map[field];
  if (!Array.isArray(cur)) return;
  const now = localValueForCloudField(field);
  const nowById = new Map<string, unknown>();
  for (const row of Array.isArray(now) ? now : []) {
    const id = catalogRowId(row);
    if (id && !nowById.has(id)) nowById.set(id, row);
  }
  map[field] = cur.filter((id) => {
    if (!sent.has(id)) return true; // بعد از ارسال اضافه شده
    if (!nowById.has(id)) return false; // دیگر روی این دستگاه نیست (حذف با tombstone می‌رود)
    return catalogArraysDiffer(nowById.get(id), sent.get(id)); // دوباره ویرایش شده؟
  });
  writeDirtyRows(map);
}

type CasResult = { kind: "ok"; updatedAt: string; skipped: string[] } | { kind: "conflict" };

function isDuplicateKeyError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === "23505" || /duplicate key/i.test(String(error.message || ""));
}

/**
 * ذخیرهٔ شرطی (compare-and-swap): فقط وقتی سرور هنوز همان نسخه‌ای است که آخرین بار
 * خوانده/نوشته‌ایم (updated_at برابر). اگر دستگاه دیگری در این فاصله نوشته باشد،
 * هیچ ردیفی عوض نمی‌شود و «conflict» برمی‌گردد. قبلاً upsert کور آرایهٔ کامل
 * دستگاه دیگر را بازنویسی می‌کرد و ردیف‌های تازه‌اش از سرور پاک می‌شد.
 */
async function compareAndSwapUserData(
  userId: string,
  fields: Record<string, unknown>,
): Promise<CasResult> {
  let payload: Record<string, unknown> = { ...fields };
  const skipped: string[] = [];
  let refreshed = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const base = lastCloudUpdatedAt;
    const sentAt = Date.now();
    // اگر تریگر سرور نصب نباشد همین مقدار ذخیره می‌شود و باز هم با هر نوشتن عوض می‌شود.
    const stamp = new Date(sentAt).toISOString();
    const run = () =>
      base
        ? supabase
            .from("user_data")
            .update({ ...payload, updated_at: stamp } as never)
            .eq("user_id", userId)
            .eq("updated_at", base)
            .select("updated_at")
        : supabase
            .from("user_data")
            .insert({ ...payload, user_id: userId, updated_at: stamp } as never)
            .select("updated_at");
    let { data, error } = await run();
    if (isCloudPermissionError(error) && !refreshed) {
      refreshed = true;
      const { error: refreshError } = await supabase.auth.refreshSession();
      if (!refreshError) ({ data, error } = await run());
    }
    if (error) {
      const col = missingUserDataColumnFromError(error.message);
      if (col && col in payload) {
        payload = stripMissingUserDataColumn(payload, col);
        skipped.push(col);
        continue;
      }
      if (!base && isDuplicateKeyError(error)) return { kind: "conflict" };
      throw error;
    }
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as { updated_at?: string }[];
    if (rows.length === 0) return { kind: "conflict" };
    const serverAt = typeof rows[0].updated_at === "string" ? rows[0].updated_at : stamp;
    noteServerClock(serverAt, stamp, sentAt, Date.now());
    return { kind: "ok", updatedAt: serverAt, skipped };
  }
  throw new Error("user_data save failed: too many missing columns");
}

/** نسخهٔ کامل سرور را می‌خواند و با حافظهٔ محلی ادغام می‌کند (بدون حذف هیچ ردیف). */
async function mergeLatestServerRow(userId: string): Promise<void> {
  const { data, error } = await supabase
    .from("user_data")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (cloudUserId !== userId || getStorageScope() !== userId) return;
  if (!data) {
    // ردیفی نیست (یا دیده نمی‌شود): تلاش بعدی insert است که روی هیچ داده‌ای نمی‌نویسد.
    lastCloudUpdatedAt = null;
    return;
  }
  applyCloudRow(data as Record<string, unknown>);
  lastCloudUpdatedAt = typeof data.updated_at === "string" ? data.updated_at : null;
  if (isCapacitor()) rememberCloudRead(userId);
}

let lastRealtimeSignalAt = 0;

let lastCloudUpdatedAt: string | null = null;
let lastLocalPushAt = 0;
let hydrateRetryDelay = 2000;
let hydrateInFlight: Promise<void> | null = null;

function setDirtyRows(field: string, ids: readonly string[] | "*") {
  const map = readDirtyRows();
  map[field] = ids === "*" ? "*" : [...new Set(ids)];
  writeDirtyRows(map);
}

/** شناسه‌های حذف‌شده‌ای که این دستگاه دارد و نسخهٔ ابر ندارد */
function tombstonesMissingFromCloud(local: TombstoneMap, cloud: unknown): TombstoneMap {
  const onCloud = mergeTombstoneMaps(cloud);
  const out: TombstoneMap = {};
  for (const [field, ids] of Object.entries(local)) {
    const have = new Set(onCloud[field] || []);
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) out[field] = missing;
  }
  return out;
}

/** تنظیمات کامل ابر (همراه فهرست حذف‌ها) — دریافت کامل ردیف */
function applyCloudSettingsWhole(cloudSettings: unknown) {
  // اول حذف‌های همه‌ی دستگاه‌ها را یکی می‌کنیم، بعد آرایه‌ها را ادغام می‌کنیم
  // تا کالای حذف‌شده روی گوشی دیگر دوباره ظاهر نشود.
  // ابر مرجع است؛ فقط کلیدهایی که همین دستگاه عوض کرده و هنوز تأیید نشده‌اند محلی می‌مانند.
  const mergedSettings = mergeSettingsFromCloud(
    localValueForCloudField("settings"),
    cloudSettings,
    readIdSet(SETTINGS_DIRTY_KEYS_KEY),
  );
  const ts = mergeTombstoneMaps(readTombstones(), mergedSettings.catalogTombstones);
  const compact = compactTombstones(ts);
  writeTombstones(compact ?? {});
  if (compact) mergedSettings.catalogTombstones = compact;
  else delete mergedSettings.catalogTombstones;
  writeLocalOnly(SETTINGS_KEY, mergedSettings);
  if (catalogArraysDiffer(mergedSettings, cloudSettings)) {
    // دقیقاً همان چیزهایی که ابر ندارد برای ارسال «فقط تغییرات» ثبت می‌شود
    for (const k of changedSettingKeys(cloudSettings, mergedSettings)) {
      addIdToSet(SETTINGS_DIRTY_KEYS_KEY, k);
    }
    writeTombDirty(
      tombstonesMissingFromCloud(
        compact ?? {},
        (cloudSettings as { catalogTombstones?: unknown } | null)?.catalogTombstones,
      ),
    );
    pendingPush.settings = mergedSettings;
    markDirty(["settings"]);
  } else {
    delete pendingPush.settings;
    clearDirty(["settings"]);
    clearSettingsDirtyKeys(); // ابر همین مقدارها را دارد؛ چیزی ذخیره‌نشده نمانده
  }
}

/** فاکتورهای باز (پیش‌نویس) — همیشه کامل می‌آید */
function applyCloudBoard(cloudValue: unknown, cloudInvoices?: unknown) {
  const localBoard = localValueForCloudField("current_invoice");
  const registered = new Set<string>([
    ...historyIds(localValueForCloudField("invoices")),
    ...historyIds(cloudInvoices),
    ...tombstoneSet("current_invoice"),
    ...readIdSet(CLOSED_OPEN_IDS_KEY),
  ]);
  const merged = mergeOpenInvoiceBoard(localBoard, cloudValue, registered);
  const toWrite =
    merged.open.length === 0
      ? (() => {
          const fresh = emptyInvoice();
          return { open: [fresh], activeId: fresh.id };
        })()
      : merged;
  writeLocalOnly(INVOICE_KEY, toWrite);
  // «کدام تب فعال است» مال همین دستگاه است؛ هر دستگاه تب خودش را باز دارد. قبلاً همین
  // تفاوت «تغییر» حساب می‌شد: دو دستگاه با دو تب فعال متفاوت، بعد از هر دریافت دوباره
  // کل تب‌ها را آپلود می‌کردند و هیچ‌وقت آرام نمی‌گرفتند. فقط تفاوت خود فاکتورهای باز مهم است.
  if (catalogArraysDiffer(toWrite.open, extractOpenInvoices(cloudValue))) {
    pendingPush.current_invoice = toWrite;
    markDirty(["current_invoice"]);
  }
}

/** یک ستون آرایه‌ای کامل از ابر — ادغام شناسه‌به‌شناسه، بدون حذف هیچ ردیف */
function applyCloudArrayWhole(field: string, key: string, cloudValue: unknown) {
  const localVal = localValueForCloudField(field);
  const cloudArr = Array.isArray(cloudValue) ? cloudValue : [];
  const tombstoned = tombstoneSet(field);
  const nested = nestedLedgerOptions(field);
  const merged = unionMergeById(localVal, cloudArr, tombstoned, nested);
  writeLocalOnly(key, merged);
  // سرور ردیف‌های حذف‌شده را نگه می‌دارد (حذف نرم). فقط وقتی آپلود لازم است که
  // این دستگاه چیزی دارد که سرور ندارد؛ نه برای «پاک کردن» ردیف حذف‌شده — آن آپلود
  // روی سرور بی‌اثر است و فقط دستگاه‌های دیگر را به رفت‌وبرگشت بی‌پایان می‌انداخت.
  const cloudVisible = withoutTombstonedRows(cloudArr, tombstoned, nested);
  if (catalogArraysDiffer(merged, cloudVisible)) {
    pendingPush[field] = merged;
    setDirtyRows(field, rowIdsMissingOrDifferent(merged, cloudVisible) ?? "*");
    markDirty([field]);
  } else {
    delete pendingPush[field];
    clearDirty([field]);
  }
}

const ARRAY_FIELD_ORDER_BEFORE_BOARD = ["products", "categories", "invoices"] as const;
const ARRAY_FIELD_ORDER_AFTER_BOARD = [
  "customers",
  "students",
  "purchases",
  "expenses",
  "reminders",
  "accounts",
  "account_txs",
  "production",
  "manual_ledger",
] as const;

function applyCloudRow(data: Record<string, unknown>) {
  applyCloudSettingsWhole(data.settings);
  for (const field of ARRAY_FIELD_ORDER_BEFORE_BOARD) {
    applyCloudArrayWhole(field, FIELD_TO_LOCAL_KEY[field], data[field]);
  }
  applyCloudBoard(data.current_invoice, data.invoices);
  for (const field of ARRAY_FIELD_ORDER_AFTER_BOARD) {
    applyCloudArrayWhole(field, FIELD_TO_LOCAL_KEY[field], data[field]);
  }
}

type DeltaEntry = { whole?: unknown; rows?: unknown };

function deltaEntry(value: unknown): DeltaEntry | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as DeltaEntry) : null;
}

/**
 * اعمال پاسخ kamix_sync_pull: فقط ردیف‌هایی که روی دستگاه‌های دیگر عوض شده‌اند.
 * همان قواعد ادغام دریافت کامل (applyCloudRow) استفاده می‌شود، فقط روی ردیف‌های رسیده.
 */
function applyCloudDelta(fields: Record<string, unknown>, tombDelta: unknown) {
  // ۱) حذف‌های دستگاه‌های دیگر
  const before = readTombstones();
  const after = compactTombstones(mergeTombstoneMaps(before, tombDelta)) ?? {};
  const tombChanged = !tombstoneMapsEqual(before, after);
  if (tombChanged) writeTombstones(after);

  // ۲) تنظیمات (بدون فهرست حذف‌ها؛ آن‌ها جدا در tombDelta می‌آیند)
  const settingsEntry = deltaEntry(fields.settings);
  if (settingsEntry && "whole" in settingsEntry) {
    const cloud = (deltaEntry(settingsEntry.whole) ?? {}) as Record<string, unknown>;
    const merged = mergeSettingsFromCloud(
      localValueForCloudField("settings"),
      { ...cloud, catalogTombstones: after },
      readIdSet(SETTINGS_DIRTY_KEYS_KEY),
    );
    if (Object.keys(after).length) merged.catalogTombstones = after;
    else delete merged.catalogTombstones;
    writeLocalOnly(SETTINGS_KEY, merged);
    const localWins = changedSettingKeys(cloud, merged);
    if (localWins.length || Object.keys(readTombDirty()).length) {
      for (const k of localWins) addIdToSet(SETTINGS_DIRTY_KEYS_KEY, k);
      pendingPush.settings = merged;
      markDirty(["settings"]);
    } else {
      delete pendingPush.settings;
      clearDirty(["settings"]);
      clearSettingsDirtyKeys();
    }
  } else if (tombChanged) {
    const cur = localValueForCloudField("settings");
    if (cur && typeof cur === "object" && !Array.isArray(cur)) {
      const next = { ...(cur as Record<string, unknown>), catalogTombstones: after };
      writeLocalOnly(SETTINGS_KEY, next);
      if ("settings" in pendingPush) pendingPush.settings = next;
    }
  }

  // ۳) آرایه‌ها
  const tombFields = new Set(
    Object.keys(mergeTombstoneMaps(tombDelta)).map((k) => k.split(".")[0]),
  );
  const applyField = (field: string) => {
    const key = FIELD_TO_LOCAL_KEY[field];
    const entry = deltaEntry(fields[field]);
    if (entry && "whole" in entry) {
      applyCloudArrayWhole(field, key, entry.whole);
      return;
    }
    const rows = entry && Array.isArray(entry.rows) ? entry.rows : null;
    // بدون ردیف تازه هم اگر حذفی برای این ستون رسیده، ردیف حذف‌شده از حافظه برداشته می‌شود
    if (!rows && !(tombChanged && tombFields.has(field))) return;
    const res = mergeRowsDelta(
      localValueForCloudField(field),
      rows ?? [],
      tombstoneSet(field),
      nestedLedgerOptions(field),
    );
    if (res.changed) writeLocalOnly(key, res.merged);
    if (res.upload.length) {
      // نسخهٔ این دستگاه جلوتر است (یا تراکنشی دارد که سرور ندارد): همان ردیف‌ها بالا می‌روند
      addDirtyRows(field, res.upload);
      pendingPush[field] = res.merged;
      markDirty([field]);
    } else if (res.changed && field in pendingPush) {
      pendingPush[field] = res.merged;
    }
  };
  for (const field of ARRAY_FIELD_ORDER_BEFORE_BOARD) applyField(field);
  const boardEntry = deltaEntry(fields.current_invoice);
  if (boardEntry && "whole" in boardEntry) applyCloudBoard(boardEntry.whole);
  for (const field of ARRAY_FIELD_ORDER_AFTER_BOARD) applyField(field);
}

/** شمارندهٔ «تغییر دستگاه دیگری اعمال شد» — برای سنجش سلامت سیگنال لحظه‌ای */
let remoteChangesApplied = 0;

function scheduleFlushAfterPull() {
  if (Object.keys(pendingPush).length === 0) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flushCloudPush, 600);
}

/**
 * دریافت «فقط تغییرات» از نسخهٔ syncCursor به بعد.
 * "ok": اعمال شد (یا چیزی عوض نشده بود). "full": سرور می‌گوید کل ردیف را بخوان.
 * "legacy": توابع سرور در دسترس نیستند.
 */
async function pullDelta(userId: string): Promise<"ok" | "full" | "legacy"> {
  const since = syncCursor;
  if (since === null || deltaDisabled) return "legacy";
  const data = await callSyncRpc("kamix_sync_pull", { p_since: since });
  if (cloudUserId !== userId || getStorageScope() !== userId) return "ok";
  if (!data) return "legacy";
  const seq = Number(data.seq);
  if (
    data.exists === false ||
    data.full === true ||
    !Number.isSafeInteger(seq) ||
    typeof data.updated_at !== "string"
  ) {
    return "full";
  }
  const fields = (deltaEntry(data.fields) ?? {}) as Record<string, unknown>;
  const touched =
    Object.keys(fields).length > 0 || Object.keys(mergeTombstoneMaps(data.tombstones)).length > 0;
  if (touched) {
    applyCloudDelta(fields, data.tombstones);
    remoteChangesApplied += 1;
  }
  // نسخه بعد از نوشتن داده جلو می‌رود: اگر برنامه همین وسط بسته شود، دفعهٔ بعد همین
  // تغییرات دوباره می‌آید (اعمال دوباره بی‌اثر است) و چیزی جا نمی‌ماند.
  if (syncCursor !== null) setSyncCursor(Math.max(syncCursor, seq));
  lastCloudUpdatedAt = data.updated_at;
  if (isCapacitor()) rememberCloudRead(userId);
  scheduleFlushAfterPull();
  return "ok";
}

async function pullUserData(
  userId: string,
  opts?: { refresh?: boolean; epoch?: number },
): Promise<void> {
  const epoch = opts?.epoch ?? hydrateEpoch;
  beginUserScope(userId);
  if (!opts?.refresh) cloudHydrated = false;
  // Restore any unsynced local changes from a previous session so they get
  // re-pushed and are never overwritten by cloud data below.
  const dirty = readDirtySet();
  for (const field of dirty) {
    const localKey = FIELD_TO_LOCAL_KEY[field];
    if (!localKey) continue;
    try {
      const local = readLocalJson(localKey);
      if (local.found) pendingPush[field] = local.value;
    } catch {}
  }
  try {
    // شروع برنامه: اگر این دستگاه نسخهٔ قبلی داده را کامل دارد، فقط تغییرات بعد از آن
    // گرفته می‌شود (چند صد بایت به‌جای کل ردیف). هر FULL_RESYNC_MS یک بار، یا اگر
    // سرور بگوید، کل ردیف دوباره خوانده و تطبیق داده می‌شود.
    if (!opts?.refresh && !deltaDisabled && syncCursor === null) {
      const saved = readPersistedSyncCursor();
      const age = saved ? Date.now() - saved.fullAt : Infinity;
      if (saved && age >= 0 && age < FULL_RESYNC_MS && memoryOverlay.size === 0) {
        syncCursor = saved.seq;
        let outcome: "ok" | "full" | "legacy" = "full";
        try {
          outcome = await pullDelta(userId);
        } catch (e) {
          console.warn("[store] delta hydrate failed; reading the whole row", e);
        }
        if (
          shouldAbortHydrate({
            requestedUserId: userId,
            cloudUserId,
            storageScope: getStorageScope(),
            epoch,
            currentEpoch: hydrateEpoch,
          })
        ) {
          return;
        }
        if (outcome === "ok") {
          markCloudHydrated();
          publishSyncState({ pending: readDirtySet().size, failed: false, lastError: undefined });
          return; // بلوک finally صف را flush می‌کند
        }
        syncCursor = null;
      }
    }
    const { data, error } = await supabase
      .from("user_data")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (
      shouldAbortHydrate({
        requestedUserId: userId,
        cloudUserId,
        storageScope: getStorageScope(),
        epoch,
        currentEpoch: hydrateEpoch,
      })
    ) {
      return;
    }
    if (!data) {
      // اولین دستگاه این کاربر: هر چیزی که به‌صورت محلی وجود دارد باید بالا برود.
      // به‌جای insert دستی (که قبلاً فقط ۵ فیلد را می‌فرستاد و مشتریان/هزینه‌ها/
      // خریدها/... را جا می‌انداخت) همه‌ی فیلدها را در صف push می‌گذاریم تا از
      // همان مسیر upsert معمولی — با همه‌ی fallbackهای ستون‌های قدیمی — ذخیره شوند.
      for (const [localKey, field] of Object.entries(CLOUD_FIELDS)) {
        try {
          const local = readLocalJson(localKey);
          if (!local.found) continue;
          pendingPush[field] = local.value;
          setDirtyRows(field, "*");
          markDirty([field]);
        } catch {
          /* مقدار خراب — نادیده */
        }
      }
      lastCloudUpdatedAt = null;
      setSyncCursor(null);
      markCloudHydrated();
      if (isCapacitor()) rememberCloudRead(userId);
      return; // بلوک finally صف را flush می‌کند
    }
    // بازنویسی کش محلی از ابر. فیلدهای dirty (ویرایش آفلاین، از جمله حذف فاکتور)
    // حفظ می‌شوند. فقط اگر محلی فحاشی باشد نسخهٔ سالم ابر جایگزین می‌شود.
    // نکته‌ی مهم: مجموعه‌ی dirty دوباره و همین‌الان خوانده می‌شود، چون ممکن است
    // کاربر در فاصله‌ی خواندن از سرور (چند صد میلی‌ثانیه) چیزی ثبت کرده باشد؛
    // با تکیه بر snapshot قدیمی، آن ثبت با داده‌ی سرور بازنویسی می‌شد و کاربر
    // «ناپدید شدن» آن را می‌دید.
    // هرگز آرایهٔ محلی را کامل با ابر عوض نکن — ادغام شناسه‌به‌شناسه.
    // اگر ابر قدیمی‌تر باشد (مثل بعد از حمله یا خطای ذخیره)، کالای جدید محلی می‌ماند
    // و دوباره به ابر فرستاده می‌شود. حذف عمدی همین دستگاه با tombstone حفظ می‌شود.
    if (
      shouldAbortHydrate({
        requestedUserId: userId,
        cloudUserId,
        storageScope: getStorageScope(),
        epoch,
        currentEpoch: hydrateEpoch,
      })
    ) {
      return;
    }
    applyCloudRow(data as Record<string, unknown>);
    lastCloudUpdatedAt = typeof data.updated_at === "string" ? data.updated_at : lastCloudUpdatedAt;
    // ستون sync_seq فقط بعد از مهاجرت 20261115120000 وجود دارد؛ با آن، از این به بعد
    // فقط تغییرات رد و بدل می‌شود. بدون آن همان روش کل‌ردیف ادامه دارد.
    const serverSeq = (data as { sync_seq?: unknown }).sync_seq;
    setSyncCursor(
      !deltaDisabled && typeof serverSeq === "number" && Number.isSafeInteger(serverSeq)
        ? serverSeq
        : null,
      { fullReadNow: true },
    );
    if (opts?.refresh) remoteChangesApplied += 1;
    markCloudHydrated();
    if (!(Object.keys(pendingPush).length > 0)) {
      publishSyncState({ pending: readDirtySet().size, failed: false, lastError: undefined });
    }
    if (isCapacitor()) rememberCloudRead(userId);
  } catch (e) {
    console.error("[store] hydrate failed", e);
    publishSyncState({
      pending: readDirtySet().size,
      failed: true,
      lastError: (e as { message?: string })?.message || String(e),
    });
    // Read failed: stay locked so local state can never overwrite cloud data.
    // Pending edits keep their dirty markers and retry after a successful read.
    if (!opts?.refresh) {
      // اولین خواندن ناموفق: زود دوباره (۴، ۸، ۱۶، حداکثر ۳۰ ثانیه) تا دستگاه معطل نماند.
      hydrateRetryDelay = Math.min(30_000, hydrateRetryDelay * 2);
      setTimeout(() => {
        if (isCapacitorOfflineReadOnly()) return;
        if (cloudUserId === userId && !cloudHydrated) void hydrateFromCloud(userId);
      }, hydrateRetryDelay);
    }
  } finally {
    // Flush any restored offline edits back to the cloud.
    if (
      cloudHydrated &&
      Object.keys(pendingPush).length > 0 &&
      canFlushCloudPush({
        cloudUserId,
        cloudHydrated,
        storageScope: getStorageScope(),
      }) &&
      cloudUserId === userId
    ) {
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(flushCloudPush, 600);
    }
  }
}

export async function hydrateFromCloud(userId: string) {
  if (hydrateInFlight && cloudUserId === userId && getStorageScope() === userId) {
    return hydrateInFlight;
  }
  beginUserScope(userId);
  const epoch = hydrateEpoch;
  const run = pullUserData(userId, { epoch });
  hydrateInFlight = run;
  try {
    await run;
  } finally {
    if (hydrateInFlight === run) hydrateInFlight = null;
  }
}

/**
 * خواندن تغییرات دستگاه‌های دیگر وقتی برنامه باز است (تب دیگر / گوشی دیگر).
 * - با همگام‌سازی «فقط تغییرات»: یک درخواست کوچک که یا «چیزی عوض نشده» برمی‌گرداند
 *   یا همان ردیف‌های عوض‌شده را.
 * - روش قبلی: اگر updated_at عوض نشده باشد فقط یک ستون کوچک خوانده می‌شود.
 * درخواست‌های هم‌زمان یکی می‌شوند؛ اگر وسط کار درخواست تازه‌ای برسد، بلافاصله بعد از
 * تمام شدن یک دور دیگر اجرا می‌شود (قبلاً دور ریخته می‌شد).
 */
type RefreshSignal = { updatedAt: string | null; seq: number | null };
let refreshRunning: Promise<void> | null = null;
let refreshWanted = false;
let refreshForced = false;
let refreshSignal: RefreshSignal | null = null;
let lastPullAt = 0;

export async function refreshFromCloud(signal?: RefreshSignal): Promise<void> {
  if (!cloudUserId || !cloudHydrated) return;
  refreshWanted = true;
  if (signal) refreshSignal = signal;
  else refreshForced = true;
  return startRefreshLoop();
}

function startRefreshLoop(): Promise<void> {
  if (refreshRunning) return refreshRunning;
  const run: Promise<void> = (async () => {
    let rounds = 0;
    while (refreshWanted && rounds++ < 6) {
      refreshWanted = false;
      const userId: string | null = cloudUserId;
      if (!userId || !cloudHydrated) return;
      // ذخیرهٔ در جریانِ همین دستگاه اول تمام شود: پاسخش نسخهٔ سرور را جلو می‌برد و
      // سیگنالِ همان ذخیره (پژواک) دیگر دریافت بی‌دلیل راه نمی‌اندازد.
      if (hydrateInFlight) await hydrateInFlight.catch(() => {});
      await flushChain.catch(() => {});
      if (cloudUserId !== userId || !cloudHydrated) return;
      const forced = refreshForced;
      const sig = refreshSignal;
      refreshForced = false;
      refreshSignal = null;
      if (!forced && sig && isOwnEcho(sig)) continue;
      await refreshOnce(userId);
    }
  })().catch((e) => {
    console.warn("[store] refresh loop failed", e);
  });
  refreshRunning = run;
  // همیشه بعد از انتساب بالا اجرا می‌شود (حتی اگر حلقه بدون await تمام شده باشد)
  void run.finally(() => {
    if (refreshRunning === run) refreshRunning = null;
    // درخواستی که درست در لحظهٔ تمام شدن حلقه رسیده جا نماند
    if (refreshWanted && cloudUserId && cloudHydrated) setTimeout(() => void startRefreshLoop(), 250);
  });
  return run;
}

async function refreshOnce(userId: string): Promise<void> {
  lastPullAt = Date.now();
  try {
    let mustReadWholeRow = false;
    if (syncCursor !== null && !deltaDisabled) {
      const outcome = await pullDelta(userId);
      if (outcome === "ok" || cloudUserId !== userId) return;
      mustReadWholeRow = outcome === "full";
    }
    const legacy = (async () => {
      if (!mustReadWholeRow) {
        const { data, error } = await supabase
          .from("user_data")
          .select("updated_at")
          .eq("user_id", userId)
          .maybeSingle();
        if (error || !data) return;
        if (lastCloudUpdatedAt && data.updated_at === lastCloudUpdatedAt) return;
        if (cloudUserId !== userId) return;
      }
      await pullUserData(userId, { refresh: true });
    })();
    hydrateInFlight = legacy;
    try {
      await legacy;
    } finally {
      if (hydrateInFlight === legacy) hydrateInFlight = null;
    }
  } catch (e) {
    console.warn("[store] refresh failed", e);
  }
}

export function stopCloudSync() {
  stopRealtimeSync();
  hydrateEpoch += 1;
  cloudUserId = null;
  cloudHydrated = false;
  lastCloudUpdatedAt = null;
  syncCursor = null;
  deltaDisabled = false;
  clearInMemoryPush();
  // Do NOT clear the persisted dirty set here — it must survive sign-out /
  // reload so a subsequent sign-in can still resync offline edits.
}

function onReconnect() {
  if (!cloudUserId) return;
  if (isCapacitorOfflineReadOnly()) return;
  retryDelay = 5000;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (Object.keys(pendingPush).length > 0) {
    flushCloudPush();
  }
  ensureRealtimeSync();
  // اولین خواندن این نشست هنوز انجام نشده (اینترنت قطع بود): همین حالا، نه با تایمر
  if (!cloudHydrated) void hydrateFromCloud(cloudUserId);
  else void refreshFromCloud();
}

// Re-flush pending changes when the browser regains connectivity
if (typeof window !== "undefined") {
  window.addEventListener("online", onReconnect);
  window.addEventListener(ONLINE_CONFIRMED_EVENT, onReconnect);

  // بستن تب / رفتن اپ به پس‌زمینه: منتظر تایمر تجمیع ذخیره نمی‌مانیم و
  // همان لحظه تلاش می‌کنیم ذخیره کنیم. (اگر نرسد، نشانه‌ی dirty باقی می‌ماند و
  // اجرای بعدی برنامه دوباره می‌فرستد — پس در بدترین حالت هم چیزی گم نمی‌شود.)
  const flushNow = () => {
    if (!cloudUserId || Object.keys(pendingPush).length === 0) return;
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    void flushCloudPush();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushNow();
    else if (document.visibilityState === "visible") {
      ensureRealtimeSync();
      void refreshFromCloud();
    }
  });
  window.addEventListener("pagehide", flushNow);
  // برگشت از bfcache (دکمهٔ بازگشت مرورگر) و فوکوس پنجره: داده‌ی دستگاه‌های دیگر را بیاور
  window.addEventListener("pageshow", (e) => {
    if ((e as PageTransitionEvent).persisted) void refreshFromCloud();
  });
  window.addEventListener("focus", () => void refreshFromCloud());
  // ── بررسی دوره‌ای تغییرات دستگاه‌های دیگر ──
  // سیگنال لحظه‌ای (WebSocket مستقیم به supabase.co) روی خیلی از شبکه‌ها وصل نمی‌شود،
  // پس نباید به آن تکیه کرد: وقتی وصل و سالم نیست، تا کاربر با برنامه کار می‌کند هر
  // چند ثانیه یک درخواست خیلی کوچک («بعد از نسخهٔ n چه عوض شده؟») فرستاده می‌شود.
  // وقتی سیگنال سالم است این بررسی فقط پشتیبان است.
  let lastActivityAt = Date.now();
  let realtimeSuspectUntil = 0;
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };
  window.addEventListener("pointerdown", noteActivity, { passive: true });
  window.addEventListener("keydown", noteActivity, { passive: true });
  window.addEventListener("store-change", noteActivity);
  const pollEveryMs = (now: number): number => {
    if (isRealtimeSyncConnected() && now >= realtimeSuspectUntil) return POLL_REALTIME_OK_MS;
    return now - lastActivityAt < POLL_ACTIVE_WINDOW_MS ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  };
  window.setInterval(() => {
    if (!cloudUserId) return;
    if (isCapacitorOfflineReadOnly()) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    if (!cloudHydrated) return; // تلاش مجدد خواندن اول، تایمر خودش را دارد
    const now = Date.now();
    if (now - lastPullAt < pollEveryMs(now)) return;
    const seenBefore = remoteChangesApplied;
    const realtimeWasUp = isRealtimeSyncConnected();
    void refreshFromCloud().then(() => {
      // کانال «وصل» است ولی تغییر دستگاه دیگر را این بررسی پیدا کرد نه سیگنال:
      // سیگنال‌ها نمی‌رسند (مثلاً جدول سیگنال منتشر نشده). مدتی به آن اعتماد نکن.
      if (
        realtimeWasUp &&
        remoteChangesApplied !== seenBefore &&
        Date.now() - lastRealtimeSignalAt > 20_000
      ) {
        realtimeSuspectUntil = Date.now() + 10 * 60_000;
      }
    });
  }, POLL_TICK_MS);
}

// ─── React hook ──────────────────────────────────────────────────────────────

export function useStore<T>(key: string, fallback: T): [T, (v: T | ((p: T) => T)) => void] {
  const [state, setState] = useState<T>(() => read(key, fallback));
  useEffect(() => {
    const onChange = (e: Event) => {
      const currentKey = scopedKey(key);
      if (e instanceof StorageEvent) {
        if (e.key === STORAGE_SCOPE_KEY || e.key === currentKey || e.key === null) {
          setState(read(key, fallback));
        }
        return;
      }
      const detail = (
        e as CustomEvent<{
          key?: string;
          baseKey?: string;
          scopeChanged?: boolean;
          value?: unknown;
        }>
      ).detail;
      if (detail?.scopeChanged) {
        setState(read(key, fallback));
        return;
      }
      if (detail?.key === currentKey || detail?.baseKey === key) {
        // اگر مقدار تازه همراه رویداد آمده، مستقیم استفاده کن (بدون JSON.parse دوباره).
        // برای کامپوننتی که خودش نوشته، همان مرجع قبلی است و React رندر اضافه نمی‌کند.
        if (detail && "value" in detail) setState(detail.value as T);
        else setState(read(key, fallback));
      }
    };
    window.addEventListener("store-change", onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener("store-change", onChange);
      window.removeEventListener("storage", onChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const set = (v: T | ((p: T) => T)) => {
    setState((prev) => {
      const next = keepUndeletedRows(key, typeof v === "function" ? (v as (p: T) => T)(prev) : v);
      if (!write(key, next)) return prev;
      return next;
    });
  };
  return [state, set];
}

// ─── Products ────────────────────────────────────────────────────────────────

export const products = {
  useAll: () => useStore<Product[]>(PRODUCTS_KEY, []),
  getAll: () => read<Product[]>(PRODUCTS_KEY, []),
  save: (list: Product[]) => saveList(PRODUCTS_KEY, list),
  findByCode: (code: string) => findProductByCode(read<Product[]>(PRODUCTS_KEY, []), code),
  findById: (id: string) => read<Product[]>(PRODUCTS_KEY, []).find((p) => p.id === id),
  update: (updated: Product) => {
    const list = read<Product[]>(PRODUCTS_KEY, []);
    write(
      PRODUCTS_KEY,
      list.map((p) => (p.id === updated.id ? updated : p)),
    );
  },
  /**
   * ذخیرهٔ فرم ویرایش محصول بدون بازنویسی تغییرات هم‌زمان.
   * فرم ممکن است چند دقیقه باز بماند؛ در همین فاصله فروش/خرید/تولید (روی همین
   * دستگاه یا دستگاه دیگر) موجودی یا قیمت خرید را عوض کرده باشد. قبلاً ذخیرهٔ فرم
   * عدد کهنهٔ موجودی را برمی‌گرداند. حالا فقط فیلدهایی که کاربر در فرم واقعاً
   * عوض کرده اعمال می‌شوند و بقیه از نسخهٔ فعلی حافظه می‌آیند (ادغام سه‌طرفه).
   * اگر محصول در این فاصله حذف شده باشد، چیزی ذخیره نمی‌شود و false برمی‌گردد.
   */
  applyEdit: (edited: Product, original: Product): boolean => {
    const list = read<Product[]>(PRODUCTS_KEY, []);
    const current = list.find((p) => p.id === edited.id);
    if (!current) return false;
    const merged = mergeProductEdit(edited, original, current);
    return write(
      PRODUCTS_KEY,
      list.map((p) => (p.id === edited.id ? merged : p)),
    );
  },
  decreaseStock: (productId: string, qty: number) => {
    const list = read<Product[]>(PRODUCTS_KEY, []);
    write(
      PRODUCTS_KEY,
      list.map((p) =>
        p.id === productId && productTracksStock(p)
          ? { ...p, stock: Math.max(0, p.stock - qty) }
          : p,
      ),
    );
  },
  /** حذف صریح (دکمهٔ حذف کاربر). save دیگر هیچ محصولی را حذف نمی‌کند. */
  remove: (ids: readonly string[]) => {
    const drop = new Set(ids);
    return write(
      PRODUCTS_KEY,
      read<Product[]>(PRODUCTS_KEY, []).filter((p) => !drop.has(p.id)),
    );
  },
};

/**
 * ادغام سه‌طرفهٔ فرم ویرایش محصول: فیلدی که در فرم عوض نشده (edited == original)
 * از نسخهٔ فعلی (current) گرفته می‌شود تا تغییر هم‌زمان (مثلاً کم شدن موجودی با
 * فروش) گم نشود. فیلدی که کاربر عوض کرده، مقدار فرم را می‌گیرد.
 */
export function mergeProductEdit(edited: Product, original: Product, current: Product): Product {
  const out: Record<string, unknown> = { ...current };
  const e = edited as unknown as Record<string, unknown>;
  const o = original as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(e), ...Object.keys(o)])) {
    if (key === "id" || key === "updatedAt") continue;
    if (!catalogArraysDiffer(e[key], o[key])) continue; // کاربر دست نزده
    if (e[key] === undefined) delete out[key];
    else out[key] = e[key];
  }
  out.id = current.id;
  return out as Product;
}

// ─── Categories ──────────────────────────────────────────────────────────────

export const categories = {
  useAll: () => useStore<Category[]>(CATEGORIES_KEY, DEFAULT_CATEGORIES),
  getAll: () => {
    const stored = read<Category[] | null>(CATEGORIES_KEY, null);
    return stored ?? DEFAULT_CATEGORIES;
  },
  save: (list: Category[]) => saveList(CATEGORIES_KEY, list),
  /**
   * تغییر نام دسته‌بندی. دستهٔ هر محصول با «نام» ذخیره می‌شود، پس محصولاتِ همان
   * دسته هم به نام جدید منتقل می‌شوند؛ قبلاً با تغییر نام، محصولات نام قدیمی را
   * نگه می‌داشتند و از فیلتر دسته بیرون می‌افتادند.
   */
  rename: (id: string, newName: string): boolean => {
    const name = newName.trim();
    const list = categories.getAll();
    const target = list.find((c) => c.id === id);
    if (!name || !target) return false;
    const oldName = target.name;
    if (
      !write(
        CATEGORIES_KEY,
        list.map((c) => (c.id === id ? { ...c, name } : c)),
      )
    )
      return false;
    if (oldName !== name) {
      const prods = read<Product[]>(PRODUCTS_KEY, []);
      if (prods.some((p) => p.category === oldName)) {
        write(
          PRODUCTS_KEY,
          prods.map((p) => (p.category === oldName ? { ...p, category: name } : p)),
        );
      }
    }
    return true;
  },
  /** حذف صریح دسته‌بندی (دکمهٔ حذف کاربر) */
  remove: (id: string) =>
    write(
      CATEGORIES_KEY,
      categories.getAll().filter((c) => c.id !== id),
    ),
};

// ─── Invoice (multi-tab) ─────────────────────────────────────────────────────
// INVOICE_KEY now stores `{ open: Invoice[], activeId: string }`.
// Legacy data shape (single Invoice) is migrated on read.

type InvoiceBoard = { open: Invoice[]; activeId: string };

function normalizeBoard(raw: unknown): InvoiceBoard {
  if (raw && typeof raw === "object" && Array.isArray((raw as any).open)) {
    const b = raw as InvoiceBoard;
    if (b.open.length === 0) {
      const fresh = emptyInvoice();
      return { open: [fresh], activeId: fresh.id };
    }
    const activeId = b.open.some((i) => i.id === b.activeId) ? b.activeId : b.open[0].id;
    return { open: b.open, activeId };
  }
  // Legacy single invoice -> wrap
  if (raw && typeof raw === "object" && Array.isArray((raw as any).items)) {
    const inv = raw as Invoice;
    return { open: [inv], activeId: inv.id };
  }
  const fresh = emptyInvoice();
  return { open: [fresh], activeId: fresh.id };
}

function readBoard(): InvoiceBoard {
  const raw = read<unknown>(INVOICE_KEY, null as unknown);
  return normalizeBoard(raw);
}

function writeBoard(b: InvoiceBoard) {
  write(INVOICE_KEY, b);
}

function useBoard(): [
  InvoiceBoard,
  (v: InvoiceBoard | ((p: InvoiceBoard) => InvoiceBoard)) => void,
] {
  const [raw, setRaw] = useStore<unknown>(INVOICE_KEY, null);
  const board = normalizeBoard(raw);
  const set = (v: InvoiceBoard | ((p: InvoiceBoard) => InvoiceBoard)) => {
    setRaw((prev: unknown) => {
      const prevBoard = normalizeBoard(prev);
      return typeof v === "function" ? (v as (p: InvoiceBoard) => InvoiceBoard)(prevBoard) : v;
    });
  };
  return [board, set];
}

/**
 * وقتی یک فاکتور فروشِ ثبت‌شده در «تاریخچه» ویرایش می‌شود (مثلاً تعداد یک قلم از
 * ۴ به ۳ تغییر می‌کند، یا قلمی حذف/اضافه می‌شود)، موجودی انبار باید با این تغییر
 * هماهنگ شود؛ چون موجودی هنگام ثبت اولیه‌ی فاکتور یک‌بار کسر شده بود. اینجا فقط
 * اختلاف تعداد (جدید − قدیم) برای هر کالا محاسبه و از انبار کم/به انبار اضافه
 * می‌شود — نه کل مقدار از نو.
 */
function reconcileStockForInvoiceEdit(oldItems: InvoiceItem[], newItems: InvoiceItem[]) {
  const catalog = read<Product[]>(PRODUCTS_KEY, []);
  const oldDeltas = stockDeltasForSoldItems(oldItems, catalog);
  const newDeltas = stockDeltasForSoldItems(newItems, catalog);
  const ids = new Set([...oldDeltas.keys(), ...newDeltas.keys()]);
  if (ids.size === 0) return;
  let changed = false;
  const next = catalog.map((p) => {
    if (!productTracksStock(p)) return p;
    const delta = (newDeltas.get(p.id) || 0) - (oldDeltas.get(p.id) || 0);
    if (!delta) return p;
    changed = true;
    // delta مثبت یعنی فروش بیشتر شده → از انبار کم می‌شود
    return { ...p, stock: applyStockDelta(p.stock, -delta) };
  });
  if (changed) products.save(next);
}

/**
 * ویرایش فاکتور خرید: موجودی انبار باید با اختلاف تعداد (جدید − قدیم) زیاد/کم شود
 * چون هنگام ثبت اولیه، موجودی اضافه شده بود.
 */
function reconcileStockForPurchaseEdit(oldItems: PurchaseItem[], newItems: PurchaseItem[], added: Product[] = []) {
  const list = [...read<Product[]>(PRODUCTS_KEY, []), ...added];
  // اختلاف به واحد خود کالا (خرید گرمی برای کالای کیلوگرمی درست تبدیل می‌شود)
  const deltaByProduct = purchaseEditStockDeltas(oldItems, newItems, list);
  if (deltaByProduct.size === 0 && !added.length) return true;
  let changed = added.length > 0;
  const next = list.map((p) => {
    if (!productTracksStock(p)) return p;
    const delta = deltaByProduct.get(p.id);
    if (!delta) return p;
    changed = true;
    return { ...p, stock: applyStockDelta(p.stock, delta) };
  });
  return !changed || products.save(next);
}

export const invoice = {
  // Active (current) invoice — keeps legacy API surface
  useCurrent: (): [Invoice, (v: Invoice | ((p: Invoice) => Invoice)) => void] => {
    const [board, setBoard] = useBoard();
    const active = board.open.find((i) => i.id === board.activeId) ?? board.open[0];
    const set = (v: Invoice | ((p: Invoice) => Invoice)) => {
      setBoard((prev) => {
        const next =
          typeof v === "function"
            ? (v as (p: Invoice) => Invoice)(
                prev.open.find((i) => i.id === prev.activeId) ?? prev.open[0],
              )
            : v;
        if (
          read<Invoice[]>(HISTORY_KEY, []).some((h) => h.id === next.id) ||
          readIdSet(CLOSED_OPEN_IDS_KEY).has(next.id)
        ) {
          return prev;
        }
        return {
          activeId: next.id,
          open: prev.open.some((i) => i.id === next.id)
            ? prev.open.map((i) => (i.id === next.id ? next : i))
            : [...prev.open, next],
        };
      });
    };
    return [active, set];
  },
  getCurrent: (): Invoice => {
    const b = readBoard();
    return b.open.find((i) => i.id === b.activeId) ?? b.open[0];
  },
  save: (inv: Invoice) => {
    if (
      read<Invoice[]>(HISTORY_KEY, []).some((h) => h.id === inv.id) ||
      readIdSet(CLOSED_OPEN_IDS_KEY).has(inv.id)
    ) {
      return;
    }
    const b = readBoard();
    const open = b.open.some((i) => i.id === inv.id)
      ? b.open.map((i) => (i.id === inv.id ? inv : i))
      : [...b.open, inv];
    writeBoard({ open, activeId: inv.id });
  },

  // Tabs API
  useTabs: (): [
    InvoiceBoard,
    {
      openNew: () => void;
      switchTo: (id: string) => void;
      close: (id: string) => void;
    },
  ] => {
    const [board, setBoard] = useBoard();
    return [
      board,
      {
        openNew: () =>
          setBoard((prev) => {
            const fresh = emptyInvoice();
            return { open: [...prev.open, fresh], activeId: fresh.id };
          }),
        switchTo: (id: string) =>
          setBoard((prev) =>
            prev.open.some((i) => i.id === id) ? { ...prev, activeId: id } : prev,
          ),
        close: (id: string) =>
          setBoard((prev) => {
            const filtered = prev.open.filter((i) => i.id !== id);
            if (filtered.length === 0) {
              const fresh = emptyInvoice();
              return { open: [fresh], activeId: fresh.id };
            }
            const activeId = prev.activeId === id ? filtered[0].id : prev.activeId;
            return { open: filtered, activeId };
          }),
      },
    ];
  },

  useHistory: () => useStore<Invoice[]>(HISTORY_KEY, []),
  getHistory: () => read<Invoice[]>(HISTORY_KEY, []),
  archive: (inv: Invoice): Invoice => {
    if (!assertBusinessWriteAllowed()) return inv;
    const hist = read<Invoice[]>(HISTORY_KEY, []);
    // همین فاکتور قبلاً ثبت شده (دو بار زدن «ثبت»، یا تب باز همگام‌شده روی دستگاه دیگر):
    // دوباره ثبت نمی‌شود تا موجودی دو بار کم نشود و بدهی/یادآوری تکراری ساخته نشود.
    const already = inv.id ? hist.find((h) => h.id === inv.id) : undefined;
    if (already) {
      addIdToSet(CLOSED_OPEN_IDS_KEY, already.id);
      const board = readBoard();
      if (board.open.some((i) => i.id === already.id)) {
        const rest = board.open.filter((i) => i.id !== already.id);
        if (rest.length === 0) {
          const fresh = emptyInvoice();
          writeBoard({ open: [fresh], activeId: fresh.id });
        } else {
          writeBoard({ open: rest, activeId: rest[0].id });
        }
      }
      return already;
    }
    // تاریخ/ساعت فاکتور را در لحظه‌ی ثبت نهایی می‌زنیم، نه در لحظه‌ی باز شدن تب
    // هم روی آبجکت اصلی می‌نویسیم تا فراخوان‌های بعدی (مثل ثبت بدهی مشتری) هم
    // همین تاریخ را ببینند و بین «تاریخچه» و «دفتر بدهی مشتری» اختلاف نیفتد.
    const finalizedAt = Date.now();
    inv.createdAt = finalizedAt;
    // بازمحاسبه‌ی نهایی: مبلغ ثبت‌شده در تاریخچه همیشه با اقلام و تخفیف همان
    // لحظه می‌خواند، حتی اگر فراخوان یادش رفته باشد recalc را صدا بزند.
    const stamped: Invoice = recalc({
      ...inv,
      createdAt: finalizedAt,
      documentTitle: undefined,
    });
    // لاگ تولید باید قبل از کسر موجودی باشد تا «موجودی ازپیش‌تولیدشده» درست تشخیص داده شود.
    logProductionSales(stamped);
    // کسر موجودی در یک نوشتن اتمی — تا تعداد در «محصولات» و «انبار» یکی بماند
    // و اگر یک کالا چند ردیف داشته باشد، موجودی دوبار از روی دادهٔ کهنه کم نشود.
    if (inventoryTrackingEnabled()) {
      reconcileStockForInvoiceEdit([], stamped.items);
    }
    write(HISTORY_KEY, [stamped, ...hist]);
    addIdToSet(CLOSED_OPEN_IDS_KEY, stamped.id);
    if (stamped.accountId) syncInvoiceAccountTx(stamped);
    // Remove archived invoice from the open board (and ensure at least one tab remains)
    const b = readBoard();
    const filtered = b.open.filter((i) => i.id !== stamped.id);
    if (filtered.length === 0) {
      const fresh = emptyInvoice();
      writeBoard({ open: [fresh], activeId: fresh.id });
    } else {
      writeBoard({ open: filtered, activeId: filtered[0].id });
    }
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    void flushCloudPush();
    return stamped;
  },
  updateHistory: (updated: Invoice) => {
    const hist = read<Invoice[]>(HISTORY_KEY, []);
    const prev = hist.find((inv) => inv.id === updated.id);
    if (prev && inventoryTrackingEnabled()) reconcileStockForInvoiceEdit(prev.items, updated.items);
    // مثل archive: مبالغ همیشه از روی اقلام و تخفیفِ ویرایش‌شده بازمحاسبه می‌شوند
    const fixed = recalc(updated);
    const ok = write(
      HISTORY_KEY,
      hist.map((inv) => (inv.id === updated.id ? fixed : inv)),
    );
    // واریز به حساب/کارت همین فاکتور با مبلغ و تاریخ جدید هماهنگ می‌شود
    if (ok && prev && (prev.accountId || fixed.accountId)) syncInvoiceAccountTx(fixed);
  },
  /**
   * حذف فاکتور از تاریخچه. اگر opts.restock=true باشد، کالاهای همان فاکتور به
   * انبار برمی‌گردند (چون هنگام ثبت فاکتور از موجودی کسر شده بودند). این کار
   * اختیاری است تا کاربر بتواند بین «فاکتور اشتباه بوده» و «کالا واقعاً رفته»
   * تفاوت بگذارد.
   */
  deleteFromHistory: (id: string, opts?: { restock?: boolean }) => {
    const hist = read<Invoice[]>(HISTORY_KEY, []);
    const target = hist.find((inv) => inv.id === id);
    if (opts?.restock && target && inventoryTrackingEnabled()) {
      reconcileStockForInvoiceEdit(target.items, []);
    }
    const ok = write(
      HISTORY_KEY,
      hist.filter((inv) => inv.id !== id),
    );
    if (ok) removeInvoiceAccountTx(id);
  },
};

// ─── Purchase invoices ───────────────────────────────────────────────────────

function productFromPurchase(item: PurchaseItem, cats: Category[], stock: number): Product {
  return {
    id: cryptoId(),
    name: item.name.trim() || "کالای بدون نام",
    price: item.sellPrice && item.sellPrice > 0 ? item.sellPrice : Math.round(item.buyPrice * 1.3),
    category: item.category || cats[0]?.name || "",
    code: "",
    stock,
    buyPrice: item.buyPrice,
    unit: item.unit || COUNT_UNIT,
  };
}

export const purchases = {
  useAll: () => useStore<Purchase[]>(PURCHASES_KEY, []),
  getAll: () => read<Purchase[]>(PURCHASES_KEY, []),
  save: (list: Purchase[]) => saveList(PURCHASES_KEY, list),
  /**
   * ثبت نهایی فاکتور خرید:
   *  - برای کالاهای موجود: موجودی را اضافه و قیمت خرید را به‌روزرسانی می‌کند.
   *  - برای اقلامی که productId ندارند (کالای جدید تایپ‌شده): یک کالای جدید در انبار می‌سازد.
   * سپس فاکتور را در تاریخچه‌ی خرید ذخیره می‌کند.
   * اگر opts.keepCreatedAt=true باشد، تاریخ ورودی p.createdAt حفظ می‌شود (برای ثبت با تاریخ دلخواه)؛
   * در غیر این صورت (پیش‌فرض قبلی) تاریخ لحظه‌ی ثبت است.
   */
  archive: (p: Purchase, opts?: { keepCreatedAt?: boolean }) => {
    if (!assertBusinessWriteAllowed()) return null;
    const existing = read<Purchase[]>(PURCHASES_KEY, []).find(row => row.id === p.id);
    if (existing) return existing;
    const stamped: Purchase = { ...p, createdAt: opts?.keepCreatedAt ? p.createdAt : Date.now() };

    const list = read<Product[]>(PRODUCTS_KEY, []);
    const cats = read<Category[]>(CATEGORIES_KEY, DEFAULT_CATEGORIES);
    const nextProducts = [...list];
    const resolvedItems: PurchaseItem[] = [];

    for (const item of stamped.items) {
      const idx = item.productId ? nextProducts.findIndex((pr) => pr.id === item.productId) : -1;
      if (idx >= 0) {
        const prev = nextProducts[idx];
        // مقدار و قیمت به واحد خود کالا (مثلاً خرید ۵۰۰ گرم ← ۰٫۵ کیلوگرم موجودی)
        const qty = purchaseQtyInProductUnit(item, prev);
        const unitCost = purchaseUnitCostInProductUnit(item, prev);
        nextProducts[idx] = {
          ...prev,
          stock: productTracksStock(prev) ? applyStockDelta(prev.stock, qty) : prev.stock || 0,
          buyPrice: unitCost,
        };
        resolvedItems.push({ ...item, productId: prev.id, name: prev.name });
      } else {
        // کالای جدید — در انبار ساخته می‌شود تا از این پس در فروش هم قابل انتخاب باشد
        const newProduct = productFromPurchase(item, cats, roundQty(Math.max(0, item.quantity)));
        nextProducts.push(newProduct);
        resolvedItems.push({ ...item, productId: newProduct.id, name: newProduct.name });
      }
    }

    if (!products.save(nextProducts)) return null;
    let saved: Purchase = { ...stamped, items: resolvedItems };
    if (!saved.supplierCustomerId && (saved.supplierName?.trim() || saved.supplierPhone?.trim())) {
      // فقط تطبیق یکتا (شناسه/تلفن/نام کامل)؛ هم‌نامِ چندگانه وصل نمی‌شود
      const m = matchCustomer(
        supplierToCustomerInfo(saved.supplierName, saved.supplierPhone),
        buildCustomerIndex(read<Customer[]>(CUSTOMERS_KEY, [])),
      );
      if (m.kind === "phone" || m.kind === "name") {
        saved = { ...saved, supplierCustomerId: m.customer.id };
      }
    }
    const supplierId = customers.syncPurchaseCredit(saved);
    if (supplierId && saved.supplierCustomerId !== supplierId) {
      saved = { ...saved, supplierCustomerId: supplierId };
    }
    const hist = read<Purchase[]>(PURCHASES_KEY, []);
    write(PURCHASES_KEY, [saved, ...hist]);
    return saved;
  },
  useHistory: () => useStore<Purchase[]>(PURCHASES_KEY, []),
  getHistory: () => read<Purchase[]>(PURCHASES_KEY, []),
  /**
   * ویرایش فاکتور خرید از تاریخچه. اختلاف تعداد اقلام روی موجودی انبار اعمال
   * می‌شود تا «محصولات» و «انبار» با فاکتور ویرایش‌شده هم‌خوان بمانند.
   */
  updateHistory: (updated: Purchase, original?: Purchase) => {
    const hist = read<Purchase[]>(PURCHASES_KEY, []);
    const prev = hist.find((p) => p.id === updated.id);
    if (!prev || !assertBusinessWriteAllowed()) return null;
    if (original && JSON.stringify(original.items) !== JSON.stringify(prev.items)) return null;
    const cats = read<Category[]>(CATEGORIES_KEY, DEFAULT_CATEGORIES);
    const added: Product[] = [];
    const items = updated.items.map(item => {
      if (item.productId || !item.name.trim()) return item;
      const product = productFromPurchase(item, cats, 0);
      added.push(product);
      return { ...item, productId: product.id };
    });
    updated = { ...updated, items };
    if (!reconcileStockForPurchaseEdit(prev.items, items, added)) return null;
    const supplierId = customers.syncPurchaseCredit(updated);
    const saved =
      supplierId && updated.supplierCustomerId !== supplierId
        ? { ...updated, supplierCustomerId: supplierId }
        : updated;
    write(
      PURCHASES_KEY,
      hist.map((p) => (p.id === updated.id ? saved : p)),
    );
    return saved;
  },
  /**
   * حذف فاکتور خرید. پیش‌فرض (مثل قبل) موجودی انبار دست نمی‌خورد؛ با
   * opts.unstock=true مقدار همین خرید از موجودی کالاها کم می‌شود
   * (برای «فاکتور اشتباه ثبت شده بود»).
   */
  deleteFromHistory: (id: string, opts?: { unstock?: boolean }) => {
    if (opts?.unstock) {
      const target = read<Purchase[]>(PURCHASES_KEY, []).find((p) => p.id === id);
      if (target) reconcileStockForPurchaseEdit(target.items, []);
    }
    customers.clearPurchaseCredit(id);
    const hist = read<Purchase[]>(PURCHASES_KEY, []);
    write(
      PURCHASES_KEY,
      hist.filter((p) => p.id !== id),
    );
  },
};

// ─── Expenses (هزینه‌ها) ─────────────────────────────────────────────────────

export type Expense = {
  id: string;
  /** عنوان هزینه، مثلاً «اجاره مغازه» */
  title: string;
  amount: number;
  /** دسته‌بندی هزینه — از EXPENSE_CATEGORIES یا هر متن دلخواه */
  category: string;
  /** تاریخ ثبت/پرداخت هزینه (timestamp) */
  at: number;
  paymentMethod?: PaymentMethod;
  note?: string;
  /** هزینه‌ی تکرارشونده (مثل اجاره ماهانه) — تعداد روز دوره؛ خالی یعنی یک‌بار */
  recurringDays?: number;
  /**
   * حساب/کارتی که این هزینه از آن پرداخت شده است. اگر پر باشد، مبلغ هزینه
   * به‌صورت یک «برداشت» از موجودی همان حساب کم می‌شود و با ویرایش/حذف هزینه،
   * آن برداشت هم به‌روزرسانی یا حذف می‌شود.
   */
  accountId?: string;
  createdAt: number;
};

/**
 * دسته‌بندی هزینه کاملاً دست خود کاربر است؛ هیچ دسته‌ی از پیش تعیین‌شده‌ای وجود
 * ندارد. این آرایه فقط برای سازگاری با کدهای قدیمی خالی نگه داشته شده است.
 */
export const EXPENSE_CATEGORIES: readonly string[] = [];

/**
 * فهرست کامل دسته‌های هزینه: پیش‌فرض‌ها + دسته‌های سفارشی کاربر (در تنظیمات
 * ذخیره می‌شوند، پس مثل بقیه‌ی تنظیمات بین دستگاه‌ها همگام می‌شوند) + هر دسته‌ای
 * که در هزینه‌های موجود استفاده شده (تا داده‌ی قدیمی هیچ‌وقت بی‌دسته نشود).
 */
export function expenseCategoryList(list?: Expense[]): string[] {
  const custom = settings.get().expenseCategories ?? [];
  const used = (list ?? read<Expense[]>(EXPENSES_KEY, []))
    .map((e) => (e.category || "").trim())
    .filter(Boolean);
  return [...new Set([...custom, ...used])];
}

/** افزودن یک دسته‌ی هزینه‌ی سفارشی (تکراری/خالی نادیده گرفته می‌شود) */
export function addExpenseCategory(name: string): string[] {
  const clean = name.trim();
  if (!clean) return expenseCategoryList();
  const s = settings.get();
  const custom = s.expenseCategories ?? [];
  if (!custom.includes(clean)) {
    settings.save({ ...s, expenseCategories: [...custom, clean] });
  }
  return expenseCategoryList();
}

/**
 * حذف یک دسته‌ی سفارشی از فهرست. هزینه‌های ثبت‌شده با آن دسته دست نمی‌خورند
 * (دسته‌شان همان می‌ماند و در فهرست هم — چون استفاده شده — دیده می‌شود).
 * دسته‌های پیش‌فرض قابل حذف نیستند.
 */
export function removeExpenseCategory(name: string): string[] {
  const s = settings.get();
  const custom = s.expenseCategories ?? [];
  if (custom.includes(name)) {
    settings.save({ ...s, expenseCategories: custom.filter((c) => c !== name) });
  }
  return expenseCategoryList();
}

export function emptyExpense(): Expense {
  return {
    id: cryptoId(),
    title: "",
    amount: 0,
    category: "",
    at: Date.now(),
    paymentMethod: "cash",
    createdAt: Date.now(),
  };
}

/** سررسید بعدی یک هزینه‌ی تکرارشونده (اگر تکرارشونده نباشد null) */
export function expenseNextDue(e: Expense): number | null {
  if (!e.recurringDays || e.recurringDays <= 0) return null;
  const period = e.recurringDays * 86_400_000;
  let next = e.at + period;
  const now = Date.now();
  while (next < now - period) next += period;
  return next;
}

export function expensesInRange(list: Expense[], from: number, to: number): Expense[] {
  return list.filter((e) => e.at >= from && e.at <= to);
}

export function expensesTotal(list: Expense[]): number {
  return list.reduce((s, e) => s + (e.amount || 0), 0);
}

/** جمع هزینه‌ها به تفکیک دسته، مرتب‌شده از بیشترین به کمترین */
export function expensesByCategory(list: Expense[]): { category: string; total: number }[] {
  const map = new Map<string, number>();
  for (const e of list)
    map.set(e.category || "متفرقه", (map.get(e.category || "متفرقه") || 0) + (e.amount || 0));
  return [...map.entries()]
    .map(([category, total]) => ({ category, total }))
    .sort((a, b) => b.total - a.total);
}

export const expenses = {
  useAll: () => useStore<Expense[]>(EXPENSES_KEY, []),
  getAll: () => read<Expense[]>(EXPENSES_KEY, []),
  save: (list: Expense[]) => saveList(EXPENSES_KEY, list),
  add: (e: Expense) => {
    const list = read<Expense[]>(EXPENSES_KEY, []);
    const created = { ...e, id: e.id || cryptoId(), createdAt: e.createdAt || Date.now() };
    write(EXPENSES_KEY, [created, ...list]);
    syncExpenseAccountTx(created);
  },
  update: (updated: Expense) => {
    const list = read<Expense[]>(EXPENSES_KEY, []);
    write(
      EXPENSES_KEY,
      list.map((e) => (e.id === updated.id ? updated : e)),
    );
    syncExpenseAccountTx(updated);
  },
  remove: (id: string) => {
    const list = read<Expense[]>(EXPENSES_KEY, []);
    write(
      EXPENSES_KEY,
      list.filter((e) => e.id !== id),
    );
    removeExpenseAccountTx(id);
  },
};

/**
 * هزینه‌ای که از یک حساب/کارت پرداخت شده، باید از موجودی همان حساب کم شود.
 * برای هر هزینه حداکثر یک تراکنشِ «برداشت» با شناسه‌ی expenseId نگه داشته
 * می‌شود؛ با ویرایش هزینه همان تراکنش به‌روز و با تغییر حساب یا حذف هزینه،
 * تراکنش قبلی حذف می‌شود تا موجودی هیچ‌وقت دوبار کم/زیاد نشود.
 */
function syncExpenseAccountTx(e: Expense) {
  const txs = read<AccountTx[]>(ACCOUNT_TXS_KEY, []).filter((t) => t.expenseId !== e.id);
  if (e.accountId && e.amount > 0) {
    txs.unshift({
      id: cryptoId(),
      accountId: e.accountId,
      type: "withdraw",
      amount: e.amount,
      note: `هزینه: ${e.title || e.category || "بدون عنوان"}`,
      at: e.at,
      expenseId: e.id,
      createdAt: Date.now(),
    });
  }
  write(ACCOUNT_TXS_KEY, txs);
}

/** مبلغی از فاکتور فروش که همان لحظه واقعاً دریافت شده: نقد/کارت = کل، نسیه/چک = پرداخت نقدی */
export function invoiceReceivedNow(inv: Invoice): number {
  const t = invoiceTotals(inv);
  const method = inv.paymentMethod ?? "cash";
  return method === "credit" || method === "check" ? t.paid : t.total;
}

/**
 * فاکتور فروشی که حساب/کارت واریز دارد: حداکثر یک تراکنش «واریز» با invoiceId.
 * مثل هزینه‌ها: با ویرایش فاکتور همان واریز به‌روز و با حذف فاکتور یا برداشتن
 * حساب، حذف می‌شود تا موجودی حساب هیچ‌وقت دوبار زیاد نشود. اگر واریز فعلی
 * درست است، دست نمی‌خورد (بدون نوشتن اضافه).
 */
function syncInvoiceAccountTx(inv: Invoice) {
  const all = read<AccountTx[]>(ACCOUNT_TXS_KEY, []);
  const mine = all.filter((t) => t.invoiceId === inv.id);
  const amount = Math.max(0, Math.round(invoiceReceivedNow(inv)));
  const accountOk =
    !!inv.accountId && read<Account[]>(ACCOUNTS_KEY, []).some((a) => a.id === inv.accountId);
  const want = accountOk && amount > 0;
  const at = inv.createdAt || Date.now();
  if (
    want &&
    mine.length === 1 &&
    mine[0].accountId === inv.accountId &&
    mine[0].type === "deposit" &&
    mine[0].amount === amount &&
    mine[0].at === at
  ) {
    return;
  }
  if (!want && mine.length === 0) return;
  const txs = all.filter((t) => t.invoiceId !== inv.id);
  if (want) {
    txs.unshift({
      id: cryptoId(),
      accountId: inv.accountId!,
      type: "deposit",
      amount,
      note: `فاکتور فروش ${inv.id.toUpperCase()}`,
      at,
      invoiceId: inv.id,
      createdAt: Date.now(),
    });
  }
  write(ACCOUNT_TXS_KEY, txs);
}

function removeInvoiceAccountTx(invoiceId: string) {
  const txs = read<AccountTx[]>(ACCOUNT_TXS_KEY, []);
  const next = txs.filter((t) => t.invoiceId !== invoiceId);
  if (next.length !== txs.length) write(ACCOUNT_TXS_KEY, next);
}

function removeExpenseAccountTx(expenseId: string) {
  const txs = read<AccountTx[]>(ACCOUNT_TXS_KEY, []);
  const next = txs.filter((t) => t.expenseId !== expenseId);
  if (next.length !== txs.length) write(ACCOUNT_TXS_KEY, next);
}

// ─── Manual ledger (فروش/سود/یادداشت روزانه بدون فاکتور) ─────────────────────

export type ManualLedgerKind = "sales" | "profit" | "note";

export const MANUAL_LEDGER_LABEL: Record<ManualLedgerKind, string> = {
  sales: "فروش دستی",
  profit: "سود دستی",
  note: "یادداشت",
};

/**
 * ثبت دستی فروش، سود یا یادداشت روز — برای روزهایی که فاکتور صادر نمی‌شود
 * یا کاربر می‌خواهد مبلغ جداگانه‌ای کنار فاکتورها در گزارش ماهانه ببیند.
 */
export type ManualLedgerEntry = {
  id: string;
  kind: ManualLedgerKind;
  /** مبلغ به تومان؛ برای یادداشت متنی می‌تواند صفر باشد */
  amount: number;
  /** عنوان کوتاه، مثلاً «فروش بازار» یا «سود نقدی» */
  title: string;
  note?: string;
  /** زمان این ثبت (معمولاً همان روز شمسی انتخاب‌شده) */
  at: number;
  source?: "manual" | "assistant";
  createdAt: number;
};

export function emptyManualLedger(kind: ManualLedgerKind = "sales"): ManualLedgerEntry {
  return {
    id: cryptoId(),
    kind,
    amount: 0,
    title: "",
    at: Date.now(),
    source: "manual",
    createdAt: Date.now(),
  };
}

export function manualLedgerInRange(
  list: ManualLedgerEntry[],
  from: number,
  to: number,
): ManualLedgerEntry[] {
  return list.filter((e) => e.at >= from && e.at <= to);
}

export function manualLedgerTotals(list: ManualLedgerEntry[]): {
  sales: number;
  profit: number;
  notes: number;
  count: number;
} {
  let sales = 0;
  let profit = 0;
  let notes = 0;
  for (const e of list) {
    const n = e.amount || 0;
    if (e.kind === "sales") sales += n;
    else if (e.kind === "profit") profit += n;
    else notes += n;
  }
  return { sales, profit, notes, count: list.length };
}

export const manualLedger = {
  useAll: () => useStore<ManualLedgerEntry[]>(MANUAL_LEDGER_KEY, []),
  getAll: () => read<ManualLedgerEntry[]>(MANUAL_LEDGER_KEY, []),
  save: (list: ManualLedgerEntry[]) => saveList(MANUAL_LEDGER_KEY, list),
  add: (e: ManualLedgerEntry) => {
    const list = read<ManualLedgerEntry[]>(MANUAL_LEDGER_KEY, []);
    const created: ManualLedgerEntry = {
      ...e,
      id: e.id || cryptoId(),
      createdAt: e.createdAt || Date.now(),
      title: (e.title || "").trim() || MANUAL_LEDGER_LABEL[e.kind],
      amount: Math.max(0, Math.round(e.amount || 0)),
    };
    write(MANUAL_LEDGER_KEY, [created, ...list]);
    return created;
  },
  update: (updated: ManualLedgerEntry) => {
    const list = read<ManualLedgerEntry[]>(MANUAL_LEDGER_KEY, []);
    write(
      MANUAL_LEDGER_KEY,
      list.map((e) =>
        e.id === updated.id ? { ...updated, title: (updated.title || "").trim() } : e,
      ),
    );
  },
  remove: (id: string) => {
    write(
      MANUAL_LEDGER_KEY,
      read<ManualLedgerEntry[]>(MANUAL_LEDGER_KEY, []).filter((e) => e.id !== id),
    );
  },
};

// ─── Reminders (یادآوری‌ها — پیگیری وظایف و مشتریان) ─────────────────────────

export type Reminder = {
  id: string;
  /** عنوان یادآوری، مثلاً «تماس با آقای رضایی» */
  title: string;
  note?: string;
  /** زمان سررسید یادآوری (timestamp) */
  dueAt: number;
  /** اتصال اختیاری به یک مشتری از لیست مشتریان */
  customerId?: string;
  /** نام مشتری در لحظه‌ی ثبت — حتی اگر بعداً مشتری حذف/ویرایش شود، عنوان یادآوری معتبر می‌ماند */
  customerName?: string;
  /** یادآوری تکرارشونده (مثل پیگیری هفتگی) — تعداد روز دوره؛ خالی یعنی یک‌بار */
  recurringDays?: number;
  done: boolean;
  doneAt?: number;
  createdAt: number;
};

export type ReminderStatus = "done" | "overdue" | "due-today" | "soon" | "upcoming";

/** وضعیت یک یادآوری بر اساس سررسید (نسبت به «امروز» به وقت تهران) */
export function reminderStatus(r: Reminder): ReminderStatus {
  if (r.done) return "done";
  const today = todayStartTs();
  const days = Math.floor((r.dueAt - today) / 86_400_000);
  if (days < 0) return "overdue";
  if (days === 0) return "due-today";
  if (days <= 3) return "soon";
  return "upcoming";
}

/** لیست یادآوری‌های فعال (انجام‌نشده)، مرتب‌شده بر اساس فوریت سررسید */
export function activeReminders(list: Reminder[]): Reminder[] {
  return list.filter((r) => !r.done).sort((a, b) => a.dueAt - b.dueAt);
}

/** تعداد یادآوری‌های امروز یا عقب‌افتاده — برای نشان (badge) در نوار پایین */
export function dueReminderCount(list: Reminder[]): number {
  return list.filter(
    (r) => !r.done && (reminderStatus(r) === "overdue" || reminderStatus(r) === "due-today"),
  ).length;
}

/**
 * شناسهٔ ثابت نوبت بعدیِ یک یادآوری تکرارشونده (FNV-1a روی شناسهٔ نوبت فعلی).
 * دو دستگاهی که همان نوبت را «انجام شد» بزنند، همان یک نوبت بعدی را می‌سازند.
 */
function recurringSuccessorId(id: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `rr-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export const reminders = {
  useAll: () => useStore<Reminder[]>(REMINDERS_KEY, []),
  getAll: () => read<Reminder[]>(REMINDERS_KEY, []),
  save: (list: Reminder[]) => saveList(REMINDERS_KEY, list),

  add: (r: Omit<Reminder, "id" | "createdAt" | "done" | "doneAt">) => {
    const created: Reminder = {
      ...r,
      id: cryptoId(),
      createdAt: Date.now(),
      done: false,
      dueAt: dueAtReadyToNotify(r.dueAt),
    };
    write(REMINDERS_KEY, [created, ...read<Reminder[]>(REMINDERS_KEY, [])]);
    return created;
  },

  /**
   * ویرایش مشخصات یادآوری (عنوان، زمان، یادداشت، …). نسخهٔ ورودی ممکن است کهنه باشد
   * (فرم ویرایش یا پنجرهٔ هشدار از قبل باز بوده و در همین فاصله یادآوری از نوتیف گوشی،
   * دستگاه دیگر یا همین صفحه «انجام شد» خورده). وضعیت انجام‌شدن فقط با markDone/markUndone
   * عوض می‌شود؛ قبلاً همین ویرایش کهنه یادآوری انجام‌شده را دوباره باز می‌کرد.
   */
  update: (updated: Reminder) => {
    const list = read<Reminder[]>(REMINDERS_KEY, []);
    const prev = list.find((r) => r.id === updated.id);
    if (!prev) return;
    const dueAt = prev.dueAt !== updated.dueAt ? dueAtReadyToNotify(updated.dueAt) : updated.dueAt;
    const next: Reminder = { ...updated, dueAt, done: prev.done, doneAt: prev.doneAt };
    write(
      REMINDERS_KEY,
      list.map((r) => (r.id === updated.id ? next : r)),
    );
  },

  /**
   * «بعداً یادآوری کن»: از نسخهٔ فعلی حافظه (نه نسخهٔ لحظهٔ باز شدن پنجره).
   * یادآوری انجام‌شده یا حذف‌شده دوباره باز نمی‌شود.
   */
  snooze: (id: string, minutes: number): boolean => {
    const current = read<Reminder[]>(REMINDERS_KEY, []).find((r) => r.id === id);
    if (!current || current.done) return false;
    reminders.update({ ...current, dueAt: Date.now() + Math.max(1, minutes) * 60_000 });
    return true;
  },

  remove: (id: string) => {
    const list = read<Reminder[]>(REMINDERS_KEY, []);
    write(
      REMINDERS_KEY,
      list.filter((r) => r.id !== id),
    );
  },

  /**
   * انجام‌شده علامت بزن؛ اگر تکرارشونده باشد، یادآوری بعدی خودکار ساخته می‌شود.
   * تکرار امن است: یادآوری‌ای که از قبل انجام شده دست نمی‌خورد (قبلاً هر تیک دوباره —
   * از نوتیف گوشی، دستگاه دیگر یا «برگرداندن و دوباره انجام» — یک یادآوری تکراریِ تازه
   * می‌ساخت که بعد از انجام دادن اصلی، باز هم نمایش داده می‌شد).
   * خروجی true یعنی یادآوری الان در حالت «انجام‌شده» است.
   */
  markDone: (id: string): boolean => {
    const list = read<Reminder[]>(REMINDERS_KEY, []);
    const target = list.find((r) => r.id === id);
    if (!target) return false;
    if (target.done) return true;
    const now = Date.now();
    const next = list.map((r) => (r.id === id ? { ...r, done: true, doneAt: now } : r));
    if (target.recurringDays && target.recurringDays > 0) {
      // شناسهٔ نوبت بعدی از شناسهٔ همین یادآوری ساخته می‌شود تا روی همهٔ دستگاه‌ها یکی
      // باشد و هرگز دو بار ساخته نشود؛ اگر کاربر آن را حذف کرده باشد دوباره ساخته نمی‌شود.
      const successorId = recurringSuccessorId(target.id);
      const exists =
        list.some((r) => r.id === successorId) ||
        tombstoneSet(CLOUD_FIELDS[REMINDERS_KEY]).has(successorId);
      if (!exists) {
        const period = target.recurringDays * 86_400_000;
        let nextDue = target.dueAt + period;
        while (nextDue < now) nextDue += period;
        const successor: Reminder & { updatedAt?: unknown } = {
          ...target,
          id: successorId,
          dueAt: nextDue,
          done: false,
          doneAt: undefined,
          createdAt: now,
        };
        // مهر ویرایش یادآوری قبلی به نوبت بعدی منتقل نشود؛ write مهر تازه می‌زند
        delete successor.updatedAt;
        next.unshift(successor);
      }
    }
    return write(REMINDERS_KEY, next);
  },

  /** برگرداندن یک یادآوری انجام‌شده به حالت فعال */
  markUndone: (id: string) => {
    const list = read<Reminder[]>(REMINDERS_KEY, []);
    write(
      REMINDERS_KEY,
      list.map((r) => (r.id === id ? { ...r, done: false, doneAt: undefined } : r)),
    );
  },
};

// ─── Accounts (حساب‌ها و کارت‌ها — صندوق، بانک، واریز/برداشت) ────────────────

export type Account = {
  id: string;
  /** نام حساب/کارت، مثلاً «کارت ملی بانک» یا «صندوق فروشگاه» */
  name: string;
  /** شماره کارت (اختیاری) — ۱۶ رقم */
  cardNumber?: string;
  /** شماره شبا (اختیاری) — IR + ۲۴ رقم */
  iban?: string;
  /** نام صاحب حساب — روی کارت نمایش داده می‌شود و برای ارسال به مشتری استفاده می‌شود */
  holderName?: string;
  /** نام بانک — اگر خالی باشد از روی شماره کارت تشخیص داده می‌شود */
  bankName?: string;
  /**
   * رنگ کارت انتخاب‌شده توسط کاربر.
   * شناسه پالت (mint, sky, …) یا کد هگز مثل `#22D3EE`.
   */
  cardColor?: string;
  /** موجودی اولیه هنگام تعریف حساب */
  openingBalance: number;
  createdAt: number;
};

export type AccountTx = {
  id: string;
  accountId: string;
  type: "deposit" | "withdraw";
  amount: number;
  note?: string;
  at: number;
  /** اگر این تراکنش خودکار از یک هزینه ساخته شده باشد، شناسه‌ی آن هزینه */
  expenseId?: string;
  /** اگر این واریز خودکار از یک فاکتور فروش ساخته شده باشد، شناسه‌ی آن فاکتور */
  invoiceId?: string;
  createdAt: number;
};

/** موجودی فعلی یک حساب = موجودی اولیه + واریزها − برداشت‌ها */
export function accountBalance(account: Account, txs: AccountTx[]): number {
  return txs
    .filter((t) => t.accountId === account.id)
    .reduce(
      (sum, t) => sum + (t.type === "deposit" ? t.amount : -t.amount),
      account.openingBalance,
    );
}

/** نمایش پوشیده‌ی شماره کارت، مثلاً «•••• •••• •••• ۱۲۳۴» */
export function maskCardNumber(cardNumber: string): string {
  const digits = cardNumber.replace(/\D/g, "");
  if (digits.length < 4) return cardNumber;
  const last4 = digits.slice(-4);
  return `•••• •••• •••• ${formatNumber(last4)}`;
}

export const accounts = {
  useAll: () => useStore<Account[]>(ACCOUNTS_KEY, []),
  getAll: () => read<Account[]>(ACCOUNTS_KEY, []),

  add: (a: Omit<Account, "id" | "createdAt">): Account => {
    const created: Account = { ...a, id: cryptoId(), createdAt: Date.now() };
    write(ACCOUNTS_KEY, [created, ...read<Account[]>(ACCOUNTS_KEY, [])]);
    return created;
  },

  update: (updated: Account) => {
    const list = read<Account[]>(ACCOUNTS_KEY, []);
    write(
      ACCOUNTS_KEY,
      list.map((a) => (a.id === updated.id ? updated : a)),
    );
  },

  /** حذف حساب همراه با تمام تراکنش‌های مربوط به آن */
  remove: (id: string) => {
    write(
      ACCOUNTS_KEY,
      read<Account[]>(ACCOUNTS_KEY, []).filter((a) => a.id !== id),
    );
    write(
      ACCOUNT_TXS_KEY,
      read<AccountTx[]>(ACCOUNT_TXS_KEY, []).filter((t) => t.accountId !== id),
    );
  },
};

export const accountTxs = {
  useAll: () => useStore<AccountTx[]>(ACCOUNT_TXS_KEY, []),
  getAll: () => read<AccountTx[]>(ACCOUNT_TXS_KEY, []),

  add: (t: Omit<AccountTx, "id" | "createdAt">): AccountTx => {
    const created: AccountTx = { ...t, id: cryptoId(), createdAt: Date.now() };
    write(ACCOUNT_TXS_KEY, [created, ...read<AccountTx[]>(ACCOUNT_TXS_KEY, [])]);
    return created;
  },

  update: (updated: AccountTx) => {
    const list = read<AccountTx[]>(ACCOUNT_TXS_KEY, []);
    write(
      ACCOUNT_TXS_KEY,
      list.map((t) => (t.id === updated.id ? updated : t)),
    );
  },

  remove: (id: string) => {
    write(
      ACCOUNT_TXS_KEY,
      read<AccountTx[]>(ACCOUNT_TXS_KEY, []).filter((t) => t.id !== id),
    );
  },
};

function logProductionSales(inv: Invoice) {
  const catalog = read<Product[]>(PRODUCTS_KEY, []);
  const used = ingredientsUsedOnSale(inv.items, catalog);
  if (used.length === 0) return;
  const events: ProductionEvent[] = used.map((u) => ({
    id: cryptoId(),
    createdAt: inv.createdAt || Date.now(),
    kind: "sale",
    outputProductId: u.product.id,
    outputName: u.product.name,
    outputQty: u.qty,
    outputUnit: u.product.unit,
    invoiceId: inv.id,
    ingredients: u.ingredients,
  }));
  write(PRODUCTION_KEY, [...events, ...read<ProductionEvent[]>(PRODUCTION_KEY, [])]);
}

export const production = {
  useAll: () => useStore<ProductionEvent[]>(PRODUCTION_KEY, []),
  getAll: () => read<ProductionEvent[]>(PRODUCTION_KEY, []),
  save: (list: ProductionEvent[]) => saveList(PRODUCTION_KEY, list),

  /**
   * تولید دسته‌ای: مواد فرمول از انبار کم و موجودی محصول نهایی زیاد می‌شود.
   */
  produce: (productId: string, qty: number, note?: string): ProductionEvent | null => {
    if (qty <= 0) return null;
    const catalog = read<Product[]>(PRODUCTS_KEY, []);
    const product = catalog.find((p) => p.id === productId);
    if (!product) return null;
    const ingredients = expandRecipeForQty(product, qty, catalog);
    if (ingredients.length === 0) return null;
    const next = catalog.map((p) => {
      if (!productTracksStock(p)) return p;
      if (p.id === productId) return { ...p, stock: applyStockDelta(p.stock, qty) };
      const used = ingredients.find((u) => u.productId === p.id);
      if (!used) return p;
      return { ...p, stock: applyStockDelta(p.stock, -used.quantity) };
    });
    products.save(next);
    const event: ProductionEvent = {
      id: cryptoId(),
      createdAt: Date.now(),
      kind: "produce",
      outputProductId: productId,
      outputName: product.name,
      outputQty: qty,
      outputUnit: product.unit,
      ingredients,
      note,
    };
    write(PRODUCTION_KEY, [event, ...read<ProductionEvent[]>(PRODUCTION_KEY, [])]);
    return event;
  },

  remove: (id: string) => {
    write(
      PRODUCTION_KEY,
      read<ProductionEvent[]>(PRODUCTION_KEY, []).filter((e) => e.id !== id),
    );
  },
};

// ─── Settings ────────────────────────────────────────────────────────────────

export const settings = {
  useAll: () => useStore<AppSettings>(SETTINGS_KEY, DEFAULT_SETTINGS),
  get: () => read<AppSettings>(SETTINGS_KEY, DEFAULT_SETTINGS),
  save: (s: AppSettings) => write(SETTINGS_KEY, s),
};

// ─── Customers (debtors/creditors) ───────────────────────────────────────────

export const customers = {
  useAll: () => useStore<Customer[]>(CUSTOMERS_KEY, []),
  getAll: () => read<Customer[]>(CUSTOMERS_KEY, []),
  save: (list: Customer[]) => saveList(CUSTOMERS_KEY, list),

  add: (c: Omit<Customer, "id" | "createdAt" | "txs">): Customer => {
    const created: Customer = { ...c, id: cryptoId(), createdAt: Date.now(), txs: [] };
    write(CUSTOMERS_KEY, [created, ...read<Customer[]>(CUSTOMERS_KEY, [])]);
    return created;
  },

  /**
   * ویرایش مشخصات مشتری. نسخهٔ ورودی ممکن است کهنه باشد (فرم ویرایش باز بوده و
   * در همین فاصله تراکنشی از دستگاه دیگر یا ثبت فاکتور رسیده)، پس تراکنش‌هایی که
   * در حافظه هست و در نسخهٔ ورودی نیست نگه داشته می‌شوند. حذف تراکنش: removeTx.
   */
  update: (updated: Customer) => {
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    write(
      CUSTOMERS_KEY,
      list.map((c) =>
        c.id === updated.id
          ? (mergeNestedLedger(updated, c, {
              key: "txs",
              // تراکنشی که کاربر حذف کرده (یا با ویرایش فاکتور جایگزین شده) از فرم کهنه برنمی‌گردد
              tombstoned: tombstoneSet("customers.txs"),
            }) as Customer)
          : c,
      ),
    );
  },

  /**
   * «ذخیره در پرونده»: مقدارهای اطلاعات تکمیلی یک فاکتور در پروندهٔ مشتری
   * نوشته و سنجاق می‌شوند (فیلد هم‌عنوان به‌روز می‌شود، بقیه دست نمی‌خورند).
   */
  upsertFields: (customerId: string, fields: readonly InvoicePartyField[]) => {
    if (!fields.length) return;
    const norm = (s: string) => s.trim().replace(/\s+/g, " ").replace(/ي/g, "ی").replace(/ك/g, "ک");
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    write(
      CUSTOMERS_KEY,
      list.map((c) => {
        if (c.id !== customerId) return c;
        const cur = Array.isArray(c.fields) ? [...c.fields] : [];
        for (const f of fields) {
          const i = cur.findIndex((x) => norm(x.label) === norm(f.label));
          if (i >= 0) cur[i] = { ...cur[i], value: f.value, pinned: true };
          else
            cur.push({
              id: "f" + Math.random().toString(36).slice(2, 9),
              label: f.label,
              value: f.value,
              pinned: true,
            });
        }
        return { ...c, fields: cur };
      }),
    );
  },

  /** حذف صریح یک تراکنش بدهی/پرداخت (دکمهٔ حذف کاربر) */
  removeTx: (customerId: string, txId: string) => {
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    write(
      CUSTOMERS_KEY,
      list.map((c) =>
        c.id === customerId ? { ...c, txs: c.txs.filter((t) => t.id !== txId) } : c,
      ),
    );
  },

  remove: (id: string) => {
    write(
      CUSTOMERS_KEY,
      read<Customer[]>(CUSTOMERS_KEY, []).filter((c) => c.id !== id),
    );
  },

  /**
   * حذف کامل فهرست مشتریان (به‌همراه سوابق بدهی/پرداخت که داخل خود مشتری ذخیره
   * می‌شوند). هیچ داده‌ی دیگری — فاکتورها، هزینه‌ها، محصولات — دست نمی‌خورد.
   * فقط از مسیر دیالوگ تاییدِ صفحه‌ی مشتریان صدا زده می‌شود.
   */
  removeAll: () => {
    write(CUSTOMERS_KEY, [] as Customer[]);
  },

  addTx: (customerId: string, tx: Omit<CustomerTx, "id" | "at"> & { at?: number }) => {
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    write(
      CUSTOMERS_KEY,
      list.map((c) => {
        if (c.id !== customerId) return c;
        const updated: Customer = {
          ...c,
          txs: [{ ...tx, id: cryptoId(), at: tx.at ?? Date.now() }, ...c.txs],
        };
        // با تسویه کامل بدهی، موعد تسویه دیگر معنا ندارد
        if (customerBalance(updated) <= 0) updated.settlementDate = undefined;
        return updated;
      }),
    );
  },

  /**
   * یافتن مشتری بر اساس شناسه، تلفن یا نام کامل؛ اگر پیدا نشد، مشتری جدید ساخته می‌شود
   * (بدون ثبت هیچ تراکنش بدهی/پرداختی). برای این‌که هر فاکتوری — حتی نقدی —
   * که اطلاعات مشتری دارد، مشتری را در «مشتریان» ثبت/به‌روز کند.
   * اگر نه نام و نه تلفنی وجود نداشته باشد، null برمی‌گرداند.
   */
  findOrCreate: (info: CustomerInfo): Customer | null => {
    const name = [info.firstName, info.lastName].filter(Boolean).join(" ").trim();
    const phone = info.phone?.trim();
    if (!name && !phone && !info.customerId) return null;
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    const found = matchCustomerRecord(list, info);
    if (found) {
      // اگر مشتری قبلاً بدون شماره تلفن ثبت شده و الان شماره داده شده، تکمیلش می‌کنیم
      if (phone && !found.phone) {
        const updated = { ...found, phone };
        write(
          CUSTOMERS_KEY,
          list.map((c) => (c.id === found.id ? updated : c)),
        );
        return updated;
      }
      return found;
    }
    if (!name && !phone) return null;
    const created: Customer = {
      id: cryptoId(),
      firstName: info.firstName?.trim() || name || "مشتری",
      lastName: info.lastName?.trim() || undefined,
      phone: phone || undefined,
      createdAt: Date.now(),
      txs: [],
    };
    write(CUSTOMERS_KEY, [created, ...list]);
    return created;
  },

  /**
   * ثبت خودکار بدهی برای فاکتور نسیه. مشتری موجود (بر اساس تلفن یا نام) پیدا
   * می‌شود و در غیر این صورت ساخته می‌شود.
   */
  recordInvoiceDebt: (
    info: CustomerInfo,
    inv: Invoice,
    opts?: { amount?: number; note?: string },
  ): Customer | null => {
    const debtAmount = Math.max(0, Math.round(opts?.amount ?? inv.total));
    if (debtAmount <= 0) return customers.findOrCreate(info);
    // هر فاکتور حداکثر یک بدهی در دفتر مشتری دارد. اگر همین فاکتور دوباره ثبت شود
    // (دو بار زدن دکمه، یا ثبت همان تب باز روی دستگاه دیگر) بدهی دوم ساخته نمی‌شود؛
    // قبلاً بدهی تکراری باعث می‌شد مشتریِ تسویه‌شده دوباره بدهکار نمایش داده شود.
    const existing = inv.id ? customers.invoiceDebtOf(inv.id) : null;
    if (existing) return existing.customer;
    const target = customers.findOrCreate(info);
    if (!target) return null;
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    // شناسهٔ ثابت از روی فاکتور: اگر دو دستگاه هم‌زمان همان فاکتور را ثبت کنند،
    // در ادغام یکی می‌شوند نه دو بدهی. اگر این شناسه قبلاً حذف شده، شناسهٔ تازه.
    const stableId = inv.id ? `invdebt-${inv.id}` : "";
    const txId = stableId && !tombstoneSet("customers.txs").has(stableId) ? stableId : cryptoId();
    const tx: CustomerTx = {
      id: txId,
      type: "debt",
      amount: debtAmount,
      note: opts?.note ?? "فاکتور نسیه",
      at: inv.createdAt || Date.now(),
      invoiceId: inv.id,
    };
    write(
      CUSTOMERS_KEY,
      list.map((c) => (c.id === target.id ? { ...c, txs: [tx, ...c.txs] } : c)),
    );
    return { ...target, txs: [tx, ...target.txs] };
  },

  /** مشتری‌ای که بدهی ثبت‌شده‌ی این فاکتور در دفترش است، با مبلغ همان بدهی */
  invoiceDebtOf: (invoiceId: string): { customer: Customer; amount: number } | null => {
    for (const c of read<Customer[]>(CUSTOMERS_KEY, [])) {
      const own = c.txs.filter((t) => t.type === "debt" && t.invoiceId === invoiceId);
      if (own.length) return { customer: c, amount: own.reduce((s, t) => s + t.amount, 0) };
    }
    return null;
  },

  /**
   * ویرایش فاکتور فروش ثبت‌شده: بدهی همان فاکتور در دفتر مشتری با مبلغ جدید
   * (invoiceCustomerDebt) جایگزین می‌شود. فقط وقتی مبلغ بدهی واقعاً عوض شده کاری
   * انجام می‌شود. اگر فاکتور قبلاً بدهی داشته ولی کاربر آن تراکنش را دستی حذف
   * کرده، دوباره ساخته نمی‌شود. پرداخت‌های مشتری دست نمی‌خورند.
   * خروجی: شناسه‌ی مشتری‌ای که بدهی در دفترش است (اگر تازه وصل شده باشد).
   */
  syncInvoiceDebt: (prev: Invoice, next: Invoice): string | undefined => {
    const oldDebt = invoiceCustomerDebt(prev);
    const newDebt = invoiceCustomerDebt(next);
    if (oldDebt === newDebt) return undefined;
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    const isOwn = (t: CustomerTx) => t.type === "debt" && t.invoiceId === next.id;
    const holder = list.find((c) => c.txs.some(isOwn));
    if (holder) {
      const old = holder.txs.find(isOwn)!;
      const others = holder.txs.filter((t) => !isOwn(t));
      // شناسه‌ی تازه: تراکنش قبلی با tombstone حذف می‌شود تا دستگاه دیگر مبلغ کهنه را برنگرداند
      const txs =
        newDebt > 0
          ? [
              {
                ...old,
                id: cryptoId(),
                amount: newDebt,
                at: next.createdAt || old.at,
                note: next.paymentMethod === "check" ? "چک دریافتی" : "فاکتور نسیه",
              },
              ...others,
            ]
          : others;
      const updated: Customer = { ...holder, txs };
      if (customerBalance(updated) <= 0) updated.settlementDate = undefined;
      write(
        CUSTOMERS_KEY,
        list.map((c) => (c.id === holder.id ? updated : c)),
      );
      return holder.id;
    }
    if (oldDebt > 0 || newDebt <= 0 || !next.customer) return undefined;
    // فاکتور نقد/کارت که نسیه یا چک شد: بدهی تازه برای همان مشتری
    const linked = customers.recordInvoiceDebt(next.customer, next, {
      amount: newDebt,
      note: next.paymentMethod === "check" ? "چک دریافتی" : "فاکتور نسیه",
    });
    return linked?.id;
  },

  /** حذف فاکتور فروش: بدهی ثبت‌شده‌ی همان فاکتور از دفتر مشتری برداشته می‌شود */
  clearInvoiceDebt: (invoiceId: string) => {
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    let changed = false;
    const next = list.map((c) => {
      const txs = c.txs.filter((t) => !(t.type === "debt" && t.invoiceId === invoiceId));
      if (txs.length === c.txs.length) return c;
      changed = true;
      const updated: Customer = { ...c, txs };
      if (customerBalance(updated) <= 0) updated.settlementDate = undefined;
      return updated;
    });
    if (changed) write(CUSTOMERS_KEY, next);
  },

  /**
   * طلبکاری تامین‌کننده برای فاکتور خرید نسیه (مانده منفی = طلبکار از ما).
   * تراکنش قبلی همین فاکتور خرید جایگزین می‌شود تا ویرایش/حذف دوبل حساب نسازد.
   */
  recordPurchaseCredit: (
    info: CustomerInfo,
    purchase: Purchase,
    opts?: { amount?: number; note?: string },
  ): Customer | null => {
    const amount = Math.max(0, Math.round(opts?.amount ?? 0));
    if (amount <= 0) {
      customers.clearPurchaseCredit(purchase.id);
      return customers.findOrCreate(info);
    }
    const target = customers.findOrCreate(info);
    if (!target) return null;
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    const tx: CustomerTx = {
      id: cryptoId(),
      type: "payment",
      amount,
      note: opts?.note ?? "فاکتور خرید نسیه",
      at: purchase.createdAt || Date.now(),
      purchaseId: purchase.id,
    };
    write(
      CUSTOMERS_KEY,
      list.map((c) => {
        const without = c.txs.filter((t) => t.purchaseId !== purchase.id);
        if (c.id === target.id) return { ...c, txs: [tx, ...without] };
        if (without.length !== c.txs.length) return { ...c, txs: without };
        return c;
      }),
    );
    return { ...target, txs: [tx, ...target.txs.filter((t) => t.purchaseId !== purchase.id)] };
  },

  clearPurchaseCredit: (purchaseId: string) => {
    const list = read<Customer[]>(CUSTOMERS_KEY, []);
    let changed = false;
    const next = list.map((c) => {
      const txs = c.txs.filter((t) => t.purchaseId !== purchaseId);
      if (txs.length === c.txs.length) return c;
      changed = true;
      return { ...c, txs };
    });
    if (changed) write(CUSTOMERS_KEY, next);
  },

  /** همگام‌سازی طلب فاکتور خرید نسیه با دفتر مشتریان */
  syncPurchaseCredit: (purchase: Purchase): string | undefined => {
    const remaining = purchaseCreditRemaining(purchase);
    const info = supplierToCustomerInfo(
      purchase.supplierName,
      purchase.supplierPhone,
      purchase.supplierCustomerId,
    );
    if (remaining <= 0 || (!info.firstName && !info.phone)) {
      customers.clearPurchaseCredit(purchase.id);
      return purchase.supplierCustomerId;
    }
    const cust = customers.recordPurchaseCredit(info, purchase, {
      amount: remaining,
      note: "فاکتور خرید نسیه",
    });
    return cust?.id ?? purchase.supplierCustomerId;
  },
};

// ─── سلامت داده‌ها: اعمال اصلاح‌های تأییدشده توسط کاربر ────────────────────────

/** نسخهٔ قبل و بعد یک ردیف — برای «بازگردانی» همان اصلاح در همین نشست */
export type HealthUndoEntry =
  | { field: "products" | "invoices" | "purchases"; id: string; before: unknown; after: unknown }
  | { field: "categories"; id: string; addedName: string }
  | { field: "units"; addedName: string };

function sameIgnoringStamp(a: unknown, b: unknown): boolean {
  const strip = (v: unknown) => {
    if (!v || typeof v !== "object") return v;
    const { updatedAt: _u, ...rest } = v as Record<string, unknown>;
    return rest;
  };
  return !catalogArraysDiffer(strip(a), strip(b));
}

export const dataHealth = {
  /** همهٔ دادهٔ لازم برای بررسی (فقط خواندن) */
  snapshot: () => ({
    products: read<Product[]>(PRODUCTS_KEY, []),
    categories: categories.getAll(),
    units: getUnitDefs(),
    invoices: read<Invoice[]>(HISTORY_KEY, []),
    purchases: read<Purchase[]>(PURCHASES_KEY, []),
    customers: read<Customer[]>(CUSTOMERS_KEY, []),
  }),

  /**
   * فقط اصلاح‌هایی که کاربر انتخاب کرده اعمال می‌شوند. هر اصلاح یک ردیف مشخص را
   * عوض می‌کند (یا چیزی اضافه می‌کند) و نسخهٔ قبلی برای بازگردانی برمی‌گردد.
   * اصلاحی که شرطش دیگر برقرار نیست (مثلاً ردیف حذف شده) نادیده گرفته می‌شود.
   */
  apply: (fixes: readonly HealthFix[]): { applied: number; undo: HealthUndoEntry[] } => {
    if (!assertBusinessWriteAllowed()) return { applied: 0, undo: [] };
    const undo: HealthUndoEntry[] = [];
    let prods = read<Product[]>(PRODUCTS_KEY, []);
    let invs = read<Invoice[]>(HISTORY_KEY, []);
    let purs = read<Purchase[]>(PURCHASES_KEY, []);
    let prodsChanged = false;
    let invsChanged = false;
    let pursChanged = false;
    const custIds = new Set(read<Customer[]>(CUSTOMERS_KEY, []).map((c) => c.id));

    for (const fix of fixes) {
      if (fix.kind === "coerce-product-numbers") {
        prods = prods.map((p) => {
          if (p.id !== fix.productId) return p;
          const after = coerceProductNumbers(p);
          if (sameIgnoringStamp(after, p)) return p;
          undo.push({ field: "products", id: p.id, before: p, after });
          prodsChanged = true;
          return after;
        });
      } else if (fix.kind === "add-category") {
        const list = categories.getAll();
        if (!list.some((c) => c.name === fix.name)) {
          const id = cryptoId();
          write(CATEGORIES_KEY, [...list, { id, name: fix.name }]);
          undo.push({ field: "categories", id, addedName: fix.name });
        }
      } else if (fix.kind === "add-unit") {
        if (!getUnitDefs().some((u) => u.name === fix.name)) {
          addUnitDef({ name: fix.name, allowDecimal: true });
          undo.push({ field: "units", addedName: fix.name });
        }
      } else if (fix.kind === "recalc-invoice-total") {
        invs = invs.map((inv) => {
          if (inv.id !== fix.invoiceId) return inv;
          const after = { ...inv, total: invoiceTotals(inv).total };
          if (after.total === inv.total) return inv;
          undo.push({ field: "invoices", id: inv.id, before: inv, after });
          invsChanged = true;
          return after;
        });
      } else if (fix.kind === "recalc-purchase-total") {
        purs = purs.map((pu) => {
          if (pu.id !== fix.purchaseId) return pu;
          const after = { ...pu, total: purchaseTotals(pu).total };
          if (after.total === pu.total) return pu;
          undo.push({ field: "purchases", id: pu.id, before: pu, after });
          pursChanged = true;
          return after;
        });
      } else if (fix.kind === "link-invoice-customer") {
        if (!custIds.has(fix.customerId)) continue;
        invs = invs.map((inv) => {
          if (inv.id !== fix.invoiceId || inv.customer?.customerId) return inv;
          // فقط شناسه اضافه می‌شود؛ نام و تلفن چاپ‌شده روی فاکتور دست نمی‌خورد
          const after: Invoice = {
            ...inv,
            customer: { ...(inv.customer ?? {}), customerId: fix.customerId },
          };
          undo.push({ field: "invoices", id: inv.id, before: inv, after });
          invsChanged = true;
          return after;
        });
      } else if (fix.kind === "link-purchase-supplier") {
        if (!custIds.has(fix.customerId)) continue;
        purs = purs.map((pu) => {
          if (pu.id !== fix.purchaseId || pu.supplierCustomerId) return pu;
          const after: Purchase = { ...pu, supplierCustomerId: fix.customerId };
          undo.push({ field: "purchases", id: pu.id, before: pu, after });
          pursChanged = true;
          return after;
        });
      }
    }
    if (prodsChanged) write(PRODUCTS_KEY, prods);
    if (invsChanged) write(HISTORY_KEY, invs);
    if (pursChanged) write(PURCHASES_KEY, purs);
    return { applied: undo.length, undo };
  },

  /**
   * بازگردانی اصلاح‌های همین نشست. ردیفی که بعد از اصلاح دوباره عوض شده
   * (مثلاً فروش تازه یا ویرایش از دستگاه دیگر) دست نمی‌خورد تا آن تغییر گم نشود.
   * خروجی: تعداد ردیف‌های برگشته و ردشده.
   */
  undo: (entries: readonly HealthUndoEntry[]): { restored: number; skipped: number } => {
    if (!assertBusinessWriteAllowed()) return { restored: 0, skipped: entries.length };
    let restored = 0;
    let skipped = 0;
    const keyOf = { products: PRODUCTS_KEY, invoices: HISTORY_KEY, purchases: PURCHASES_KEY };
    for (const field of ["products", "invoices", "purchases"] as const) {
      const mine = entries.filter(
        (e): e is Extract<HealthUndoEntry, { before: unknown }> => e.field === field,
      );
      if (!mine.length) continue;
      const list = read<{ id: string }[]>(keyOf[field], []);
      let changed = false;
      const next = list.map((row) => {
        const e = mine.find((x) => x.id === row.id);
        if (!e) return row;
        if (!sameIgnoringStamp(row, e.after)) {
          skipped++;
          return row;
        }
        changed = true;
        restored++;
        return e.before as { id: string };
      });
      if (changed) write(keyOf[field], next);
    }
    for (const e of entries) {
      if (e.field === "categories") {
        categories.remove(e.id);
        restored++;
      } else if (e.field === "units") {
        removeUnitDef(e.addedName);
        restored++;
      }
    }
    return { restored, skipped };
  },
};

function matchCustomerRecord(list: Customer[], info: CustomerInfo): Customer | undefined {
  const m = matchCustomer(info, buildCustomerIndex(list));
  if (m.kind === "id" || m.kind === "phone" || m.kind === "name") return m.customer;
  if (m.kind === "ambiguous") {
    // صفحه‌ها پیش از ثبت، انتخاب صریح را از کاربر می‌خواهند (customerAmbiguity).
    // اگر فراخوانی قدیمی به اینجا برسد، رفتار قبلی حفظ می‌شود تا بدهی گم نشود.
    console.warn("[store] ambiguous customer match; caller should ask the user", {
      candidates: m.candidates.map((c) => c.id),
    });
    return m.candidates[0];
  }
  return undefined;
}

/**
 * پیش از ثبت فاکتور: اگر اطلاعات مشتریِ تایپ‌شده با چند مشتری ذخیره‌شده بخواند
 * (مثلاً دو «علی رضایی» بدون تلفن)، فهرست آن‌ها برمی‌گردد تا کاربر یکی را انتخاب کند.
 */
export function customerAmbiguity(info: CustomerInfo | undefined): Customer[] {
  if (!info || info.customerId) return [];
  const m = matchCustomer(info, buildCustomerIndex(read<Customer[]>(CUSTOMERS_KEY, [])));
  return m.kind === "ambiguous" ? m.candidates : [];
}

/** مانده نسیه فاکتور خرید — فقط وقتی روش پرداخت نسیه است */
export function purchaseCreditRemaining(p: Purchase): number {
  if (p.paymentMethod !== "credit") return 0;
  const total = purchaseTotals(p).total;
  const paid = Math.min(total, Math.max(0, Math.round(Number(p.paidAmount) || 0)));
  return Math.max(0, total - paid);
}

// ─── Students (کلاس‌ها، باشگاه، هنرجوها) ────────────────────────────────────

export type StudentPayment = {
  id: string;
  amount: number;
  at: number;
  /** تاریخ شروع دورهٔ پرداخت‌شده */
  periodStart: number;
  /** تاریخ سررسید بعدی پس از این پرداخت */
  nextDueAt: number;
  note?: string;
};

/** یک قسط از شهریهٔ اقساطی */
export type StudentInstallment = {
  id: string;
  /** مبلغ قسط (تومان) */
  amount: number;
  /** تاریخ سررسید قسط */
  dueAt: number;
  /** اگر پرداخت شده باشد، زمان پرداخت */
  paidAt?: number;
  /** مبلغ واقعاً پرداخت‌شده (ممکن است با amount فرق کند) */
  paidAmount?: number;
  note?: string;
};

export type Student = {
  id: string;
  firstName: string;
  lastName?: string;
  phone?: string;
  /** رشته/کلاس (مثلاً کاراته، بدنسازی) — اختیاری */
  discipline?: string;
  /** مبلغ شهریه در هر دوره (تومان) */
  fee: number;
  /** طول دوره بر حسب روز (مثلاً ۳۰ = ماهانه) */
  periodDays: number;
  /** تاریخ ثبت‌نام */
  startDate: number;
  /** تاریخ سررسید پرداخت بعدی */
  nextDueAt: number;
  active: boolean;
  note?: string;
  createdAt: number;
  payments: StudentPayment[];
  /** حالت اقساطی: اگر true باشد سررسید از روی اقساط محاسبه می‌شود */
  installmentMode?: boolean;
  /** لیست اقساط (فقط وقتی installmentMode فعال است معنا دارد) */
  installments?: StudentInstallment[];
};

function todayStartTs(): number {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return new Date(parts + "T00:00:00+03:30").getTime();
}

/** روزهای باقی‌مانده تا سررسید (منفی = گذشته) */
export function studentDaysToDue(s: Student): number {
  const today = todayStartTs();
  return Math.round((studentDueAt(s) - today) / 86_400_000);
}

/** لیست اقساط (همیشه آرایه) */
export function studentInstallments(s: Student): StudentInstallment[] {
  return s.installmentMode ? (s.installments ?? []) : [];
}

/** نزدیک‌ترین قسط پرداخت‌نشده */
export function nextUnpaidInstallment(s: Student): StudentInstallment | null {
  const open = studentInstallments(s)
    .filter((i) => !i.paidAt)
    .sort((a, b) => a.dueAt - b.dueAt);
  return open[0] ?? null;
}

/** سررسید مؤثر: در حالت اقساطی، سررسید نزدیک‌ترین قسط باز */
export function studentDueAt(s: Student): number {
  const next = nextUnpaidInstallment(s);
  return next ? next.dueAt : s.nextDueAt;
}

/** جمع مبلغ باقی‌ماندهٔ اقساط پرداخت‌نشده */
export function studentRemainingInstallments(s: Student): number {
  return studentInstallments(s)
    .filter((i) => !i.paidAt)
    .reduce((a, i) => a + i.amount, 0);
}

/** ساخت زمان‌بندی خودکار اقساط */
export function buildInstallmentPlan(opts: {
  total: number;
  count: number;
  firstDueAt: number;
  intervalDays: number;
}): StudentInstallment[] {
  const count = Math.max(1, Math.round(opts.count));
  const total = Math.max(0, Math.round(opts.total));
  const base = Math.floor(total / count);
  // باقی‌ماندهٔ تقسیم به قسط آخر اضافه می‌شود تا جمع دقیقاً برابر کل شود
  const rest = total - base * count;
  return Array.from({ length: count }, (_, i) => ({
    id: cryptoId(),
    amount: i === count - 1 ? base + rest : base,
    dueAt: opts.firstDueAt + i * opts.intervalDays * 86_400_000,
  }));
}

export type StudentStatus = "overdue" | "due-today" | "soon" | "ok";

export function studentStatus(s: Student): StudentStatus {
  if (!s.active) return "ok";
  const d = studentDaysToDue(s);
  if (d < 0) return "overdue";
  if (d === 0) return "due-today";
  if (d <= 3) return "soon";
  return "ok";
}

function keepPaidInstallments(stored: Student, next: Student): Student {
  if (!next.installments || !stored.installments) return next;
  const paid = new Map(stored.installments.filter((i) => i.paidAt).map((i) => [i.id, i]));
  if (paid.size === 0) return next;
  let changed = false;
  const installments = next.installments.map((i) => {
    const p = paid.get(i.id);
    if (!p || i.paidAt) return i;
    changed = true;
    return { ...i, paidAt: p.paidAt, paidAmount: p.paidAmount };
  });
  return changed ? { ...next, installments } : next;
}

export const students = {
  useAll: () => useStore<Student[]>(STUDENTS_KEY, []),
  getAll: () => read<Student[]>(STUDENTS_KEY, []),
  save: (list: Student[]) => saveList(STUDENTS_KEY, list),

  add: (
    s: Omit<Student, "id" | "createdAt" | "payments" | "nextDueAt" | "active"> & {
      nextDueAt?: number;
      active?: boolean;
    },
  ): Student => {
    const nextDueAt = s.nextDueAt ?? s.startDate + s.periodDays * 86_400_000;
    const created: Student = {
      ...s,
      id: cryptoId(),
      createdAt: Date.now(),
      active: s.active ?? true,
      nextDueAt,
      payments: [],
    };
    write(STUDENTS_KEY, [created, ...read<Student[]>(STUDENTS_KEY, [])]);
    return created;
  },

  /**
   * ویرایش هنرجو از فرم. فرم ممکن است کهنه باشد: پرداختی که در همین فاصله ثبت شده
   * و قسطی که پرداخت شده نباید با ذخیرهٔ فرم پاک شود (لغو پرداخت: unpayInstallment).
   */
  update: (updated: Student) => {
    const list = read<Student[]>(STUDENTS_KEY, []);
    write(
      STUDENTS_KEY,
      list.map((s) =>
        s.id === updated.id
          ? keepPaidInstallments(s, mergeNestedLedger(updated, s, { key: "payments" }) as Student)
          : s,
      ),
    );
  },

  remove: (id: string) => {
    write(
      STUDENTS_KEY,
      read<Student[]>(STUDENTS_KEY, []).filter((s) => s.id !== id),
    );
  },

  /** ثبت پرداخت و پیش‌بردن سررسید بعدی */
  recordPayment: (studentId: string, opts: { amount?: number; days?: number; note?: string }) => {
    const list = read<Student[]>(STUDENTS_KEY, []);
    const next = list.map((s) => {
      if (s.id !== studentId) return s;
      const amount = opts.amount ?? s.fee;
      const days = opts.days ?? s.periodDays;
      const today = todayStartTs();
      // اگر خیلی عقب افتاده، از امروز مبنا می‌گیریم تا سررسید بی‌نهایت عقب نماند
      const base = Math.max(s.nextDueAt, today);
      const nextDueAt = base + days * 86_400_000;
      const payment: StudentPayment = {
        id: cryptoId(),
        amount,
        at: Date.now(),
        periodStart: s.nextDueAt,
        nextDueAt,
        note: opts.note,
      };
      return { ...s, nextDueAt, payments: [payment, ...s.payments] };
    });
    write(STUDENTS_KEY, next);
  },

  /** پرداخت یک قسط مشخص */
  payInstallment: (
    studentId: string,
    installmentId: string,
    opts?: { amount?: number; note?: string },
  ) => {
    const list = read<Student[]>(STUDENTS_KEY, []);
    const next = list.map((s) => {
      if (s.id !== studentId) return s;
      const installments = (s.installments ?? []).map((i) =>
        i.id === installmentId && !i.paidAt
          ? {
              ...i,
              paidAt: Date.now(),
              paidAmount: opts?.amount ?? i.amount,
              note: opts?.note ?? i.note,
            }
          : i,
      );
      const target = installments.find((i) => i.id === installmentId);
      const updated: Student = { ...s, installments };
      const upcoming = nextUnpaidInstallment(updated);
      const payment: StudentPayment = {
        id: cryptoId(),
        amount: target?.paidAmount ?? 0,
        at: Date.now(),
        periodStart: target?.dueAt ?? Date.now(),
        nextDueAt: upcoming ? upcoming.dueAt : s.nextDueAt,
        note: opts?.note ?? "پرداخت قسط",
      };
      return {
        ...updated,
        nextDueAt: upcoming ? upcoming.dueAt : s.nextDueAt,
        payments: [payment, ...s.payments],
      };
    });
    write(STUDENTS_KEY, next);
  },

  /** لغو پرداخت یک قسط (اگر اشتباه ثبت شده باشد) */
  unpayInstallment: (studentId: string, installmentId: string) => {
    const list = read<Student[]>(STUDENTS_KEY, []);
    write(
      STUDENTS_KEY,
      list.map((s) => {
        if (s.id !== studentId) return s;
        const installments = (s.installments ?? []).map((i) =>
          i.id === installmentId ? { ...i, paidAt: undefined, paidAmount: undefined } : i,
        );
        const updated: Student = { ...s, installments };
        const upcoming = nextUnpaidInstallment(updated);
        return { ...updated, nextDueAt: upcoming ? upcoming.dueAt : s.nextDueAt };
      }),
    );
  },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function emptyInvoice(): Invoice {
  return { id: cryptoId(), createdAt: Date.now(), items: [], total: 0 };
}

/**
 * بازمحاسبه‌ی مبالغ فاکتور. منطق محاسبه در ‎@/lib/invoice-math‎ متمرکز است تا
 * صفحه، چاپ، PDF و اکسل همگی دقیقاً یک عدد را نشان بدهند.
 * هر تغییری در اقلام/تخفیف باید از این تابع رد شود.
 */
export function recalc(inv: Invoice): Invoice {
  const t = invoiceTotals(inv);
  // اگر تخفیف درصدی فعال است، «مبلغ تخفیف» نباید به‌عنوان یک مقدار مستقل ذخیره
  // شود؛ وگرنه با تغییر اقلام، عددِ کهنه روی فاکتور می‌ماند و دو منبع حقیقت
  // می‌سازد. مبلغ همیشه از درصد بازمحاسبه می‌شود.
  const pct = Math.max(0, Math.min(100, Number(inv.discountPercent) || 0));
  // مالیات فقط درصدی است؛ مبلغش همیشه از روی درصد و «جمع اقلام − تخفیف»
  // بازمحاسبه می‌شود (invoiceTotals) تا با تغییر اقلام، عدد کهنه باقی نماند.
  const taxPct = Math.max(0, Math.min(100, Number(inv.taxPercent) || 0));
  return {
    ...inv,
    subtotal: t.subtotal,
    discountPercent: pct > 0 ? pct : undefined,
    discountAmount: pct > 0 ? undefined : t.discount > 0 ? t.discount : undefined,
    taxPercent: taxPct > 0 ? taxPct : undefined,
    total: t.total,
  };
}

export function cryptoId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function addProductToInvoice(
  inv: Invoice,
  p: Product,
  opts?: { committedQty?: number },
): Invoice {
  return tryAddProductToInvoice(inv, p, opts).invoice;
}

export function tryAddProductToInvoice(
  inv: Invoice,
  p: Product,
  opts?: { committedQty?: number },
): { invoice: Invoice; result: StockAddResult } {
  const result = evaluateInvoiceStockAdd(p, inv, 1, opts);
  if (!result.ok) return { invoice: inv, result };
  return { invoice: applyAddProductToInvoice(inv, p, 1), result };
}

/**
 * افزودن محصول به فاکتور با مقدار و واحد مشخص (برای ثبت صوتی استفاده می‌شود).
 * اگر پیگیری موجودی این کالا فعال باشد و موجودی تمام / ناکافی باشد، فاکتور عوض نمی‌شود.
 */
export function addProductToInvoiceQty(
  inv: Invoice,
  p: Product,
  quantity: number,
  opts?: { unitPrice?: number; committedQty?: number },
): Invoice {
  return tryAddProductToInvoiceQty(inv, p, quantity, opts).invoice;
}

export function tryAddProductToInvoiceQty(
  inv: Invoice,
  p: Product,
  quantity: number,
  opts?: { unitPrice?: number; committedQty?: number },
): { invoice: Invoice; result: StockAddResult } {
  const qty = quantity > 0 ? quantity : 1;
  const result = evaluateInvoiceStockAdd(p, inv, qty, { committedQty: opts?.committedQty });
  if (!result.ok) return { invoice: inv, result };
  return { invoice: applyAddProductToInvoice(inv, p, qty, opts?.unitPrice), result };
}

function applyAddProductToInvoice(
  inv: Invoice,
  p: Product,
  quantity: number,
  unitPrice?: number,
): Invoice {
  const qty = quantity > 0 ? quantity : 1;
  const customPrice = unitPrice != null && unitPrice > 0 ? unitPrice : undefined;
  const existing = inv.items.find(
    (i) => i.productId === p.id && (customPrice == null || i.price === customPrice),
  );
  let items;
  if (existing) {
    items = inv.items.map((i) =>
      i.productId === existing.productId && i.price === existing.price
        ? customPrice != null
          ? { ...i, quantity: i.quantity + qty, price: customPrice }
          : applyAutoWholesale({ ...i, quantity: i.quantity + qty }, p)
        : i,
    );
  } else {
    const effectivePrice = customPrice ?? applyProductDiscount(p);
    const hasDiscount = customPrice == null && effectivePrice < p.price;
    items = [
      ...inv.items,
      {
        productId: p.id,
        name: p.name,
        price: effectivePrice,
        quantity: qty,
        buyPrice: p.buyPrice,
        unit: p.unit,
        discountPercent: hasDiscount
          ? Math.max(0, Math.min(100, Number(p.discountPercent) || 0))
          : undefined,
        originalPrice: hasDiscount ? p.price : undefined,
      },
    ];
    if (customPrice == null) {
      items = items.map((i) => (i.productId === p.id ? applyAutoWholesale(i, p) : i));
    }
  }
  return recalc({ ...inv, items });
}

/** ردیف فاکتور آزاد — بدون وابستگی به فهرست محصولات و موجودی انبار */
export function isManualInvoiceItem(item: InvoiceItem): boolean {
  return item.productId.startsWith("manual-");
}

export function addCustomInvoiceLine(
  inv: Invoice,
  line: { name: string; price: number; quantity: number; unit?: string },
): Invoice {
  const qty = line.quantity > 0 ? line.quantity : 1;
  const name = line.name.trim();
  if (!name) return inv;
  const unit = line.unit || COUNT_UNIT;
  const price = Math.max(0, Math.round(line.price || 0));
  const existing = inv.items.find(
    (i) =>
      isManualInvoiceItem(i) &&
      i.name === name &&
      i.price === price &&
      (i.unit || COUNT_UNIT) === unit,
  );
  const items = existing
    ? inv.items.map((i) => (i === existing ? { ...i, quantity: i.quantity + qty } : i))
    : [
        ...inv.items,
        {
          productId: `manual-${cryptoId()}`,
          name,
          price,
          quantity: qty,
          unit,
        },
      ];
  return recalc({ ...inv, items });
}

/**
 * قیمت موثر پس از اعمال درصد تخفیف محصول (در صورت وجود).
 * اگر تخفیفی نباشد، خود `price` برمی‌گردد.
 */
export function applyProductDiscount(p: Product): number {
  const d = Math.max(0, Math.min(100, Number(p.discountPercent) || 0));
  if (!d) return p.price;
  return Math.round((p.price * (100 - d)) / 100);
}

/**
 * اگر برای محصول قیمت عمده و حداقل تعداد تعریف شده باشد و تعداد ردیف به آن حد رسیده باشد
 * و قیمت فعلی همچنان قیمت تک‌فروشی (با/بدون تخفیف) باشد، قیمت را به عمده تبدیل می‌کند.
 * ویرایش دستی قیمت توسط کاربر حفظ می‌شود (فقط از قیمت پایه به عمده سوییچ می‌کند).
 */
export function applyAutoWholesale(item: InvoiceItem, p: Product): InvoiceItem {
  const wp = Number(p.wholesalePrice) || 0;
  const minQty = Number(p.wholesaleMinQty) || 0;
  if (!wp || !minQty) return item;
  const retail = applyProductDiscount(p);
  // Only auto-switch if current price is still the retail price (user hasn't manually customized)
  if (item.quantity >= minQty && item.price === retail) {
    return { ...item, price: wp };
  }
  return item;
}

/**
 * ساخت لینک عمومی صفحه فروشگاه برای یک کاربر مشخص.
 * شناسه فروشگاه همان شناسه کاربر (user id) است.
 */
export function storePublicUrl(userId: string): string {
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://kamixapp.ir";
  return `${origin}/store/${userId}`;
}

/** فرمت عدد با جداکننده هزارگان (ارقام فارسی) */
export function formatNumber(n: number | string): string {
  if (typeof n === "string") {
    // رشته‌ها (مثل «۰۹» یا شماره کارت) فقط رقم‌هایشان فارسی می‌شود تا صفرِ ابتدایی حفظ شود
    return n.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]!);
  }
  return new Intl.NumberFormat("fa-IR").format(n);
}

// ─── واحد نمایش مبالغ (تومان/ریال) ──────────────────────────────────────────
// همه‌ی مبالغ همیشه «به تومان» ذخیره می‌شوند؛ این تنظیم نمایش و ورودی را تغییر می‌دهد.
// ورود در واحد نمایش (ریال یا تومان) با fromDisplayAmount به تومان تبدیل می‌شود.

export type CurrencyUnit = "toman" | "rial";

let cachedCurrencyUnit: CurrencyUnit | null = null;
if (typeof window !== "undefined") {
  // با هر تغییر تنظیمات (یا تعویض کاربر) کش واحد نمایش باطل می‌شود
  window.addEventListener("store-change", () => {
    cachedCurrencyUnit = null;
  });
  window.addEventListener("storage", () => {
    cachedCurrencyUnit = null;
  });
}

export function getCurrencyUnit(): CurrencyUnit {
  if (cachedCurrencyUnit == null) {
    cachedCurrencyUnit = settings.get().currencyUnit === "rial" ? "rial" : "toman";
  }
  return cachedCurrencyUnit;
}

/** برچسب واحد نمایش («تومان» یا «ریال») */
export function currencyLabel(): string {
  return getCurrencyUnit() === "rial" ? "ریال" : "تومان";
}

/** عدد مبلغ (ذخیره‌شده به تومان) در واحد نمایش انتخابی — بدون برچسب */
export function formatAmount(n: number): string {
  return formatNumber(getCurrencyUnit() === "rial" ? n * 10 : n);
}

/** نمایش کامل مبلغ با برچسب واحد، بر اساس انتخاب کاربر در تنظیمات */
export function formatToman(n: number): string {
  return formatAmount(n) + " " + currencyLabel();
}

/**
 * مبلغ ذخیره‌شده (تومان) در واحد نمایش: عدد، حروف و برچسب واحد — هر سه از همان
 * یک عدد. «مبلغ به حروف» همه‌جا (چاپ، PDF، فیش، فاکتور خرید) باید از همین تابع
 * بیاید تا در حالت ریال، حروف ۱۰ برابر کوچک‌تر از عدد نشود.
 * wordsText: «حروف + واحد» آماده‌ی چاپ (برای مبلغ نامعتبر/خیلی بزرگ، رشته‌ی خالی).
 */
export function amountInDisplayUnit(
  toman: number,
  unit: CurrencyUnit = getCurrencyUnit(),
): { digits: string; words: string; label: string; wordsText: string } {
  const n = Number(toman) || 0;
  const display = unit === "rial" ? n * 10 : n;
  const label = unit === "rial" ? "ریال" : "تومان";
  const words = amountToPersianWords(display);
  return {
    digits: formatNumber(display),
    words,
    label,
    wordsText: words ? `${words} ${label}` : "",
  };
}

/**
 * مبلغ ذخیره‌شده (تومان) → عددی که کاربر در واحد نمایش می‌بیند/وارد می‌کند.
 * ریال = تومان × ۱۰. ورودی نامعتبر → ۰.
 */
export function toDisplayAmount(toman: number, unit: CurrencyUnit = getCurrencyUnit()): number {
  const n = Number(toman);
  if (!Number.isFinite(n) || n === 0) return 0;
  return unit === "rial" ? Math.round(n * 10) : Math.round(n);
}

/**
 * عدد تایپ‌شده در واحد نمایش → تومان برای ذخیره.
 * ریال ÷ ۱۰ (گرد به نزدیک‌ترین تومان). ورودی نامعتبر → ۰.
 */
export function fromDisplayAmount(display: number, unit: CurrencyUnit = getCurrencyUnit()): number {
  const n = Number(display);
  if (!Number.isFinite(n) || n === 0) return 0;
  return unit === "rial" ? Math.round(n / 10) : Math.round(n);
}

/** پارس ورودی مبلغ در واحد نمایش فعلی، خروجی همیشه تومان ذخیره‌ای است */
export function parseDisplayAmountInput(s: string, unit: CurrencyUnit = getCurrencyUnit()): number {
  return fromDisplayAmount(parseNumberInput(s), unit);
}

// ─── Jalali (Persian) date helpers ─────────────────────────────────────────
// Deterministic Gregorian↔Jalali conversion (jalaali-js algorithm by Behrang Noruzi Niya)
// Independent of the host ICU calendar so results are identical across browsers/OSes and
// always match the official Iranian Solar Hijri calendar.

function div(a: number, b: number): number {
  return ~~(a / b);
}

/** Convert Gregorian (gy, gm, gd) → Julian Day Number */
function g2d(gy: number, gm: number, gd: number): number {
  let d =
    div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
    div(153 * ((gm + 9) % 12) + 2, 5) +
    gd -
    34840408;
  d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  return d;
}

/** Is a given Jalali year a leap year (Khayyam-Borkowski algorithm)? */
function jalCal(jy: number): { leap: number; gy: number; march: number } {
  const breaks = [
    -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394,
    2456, 3178,
  ];
  const bl = breaks.length;
  const gy = jy + 621;
  let leapJ = -14;
  let jp = breaks[0];
  if (jy < jp || jy >= breaks[bl - 1]) throw new Error("Invalid Jalali year " + jy);
  let jump = 0;
  let jm: number;
  for (let i = 1; i < bl; i += 1) {
    jm = breaks[i];
    jump = jm - jp;
    if (jy < jm) break;
    leapJ = leapJ + div(jump, 33) * 8 + div(jump % 33, 4);
    jp = jm;
  }
  let n = jy - jp;
  leapJ = leapJ + div(n, 33) * 8 + div((n % 33) + 3, 4);
  if (jump % 33 === 4 && jump - n === 4) leapJ += 1;
  const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
  const march = 20 + leapJ - leapG;
  if (jump - n < 6) n = n - jump + div(jump + 4, 33) * 33;
  let leap = (((n + 1) % 33) - 1) % 4;
  if (leap === -1) leap = 4;
  return { leap, gy, march };
}

/** Convert Julian Day Number → Jalali (jy, jm, jd) */
function d2j(jdn: number): { jy: number; jm: number; jd: number } {
  const gy = d2g(jdn).gy;
  let jy = gy - 621;
  const r = jalCal(jy);
  const jdn1f = g2d(gy, 3, r.march);
  let k = jdn - jdn1f;
  if (k >= 0) {
    if (k <= 185) {
      const jm = 1 + div(k, 31);
      const jd = (k % 31) + 1;
      return { jy, jm, jd };
    }
    k -= 186;
  } else {
    jy -= 1;
    k += 179;
    if (r.leap === 1) k += 1;
  }
  const jm = 7 + div(k, 30);
  const jd = (k % 30) + 1;
  return { jy, jm, jd };
}

/** Convert Julian Day Number → Gregorian (gy, gm, gd) */
function d2g(jdn: number): { gy: number; gm: number; gd: number } {
  let j = 4 * jdn + 139361631;
  j = j + div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = div(j % 1461, 4) * 5 + 308;
  const gd = div(i % 153, 5) + 1;
  const gm = (div(i, 153) % 12) + 1;
  const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
  return { gy, gm, gd };
}

/** Extract Gregorian y/m/d/h/m in Asia/Tehran regardless of host timezone. */
function tehranParts(d: Date): {
  y: number;
  m: number;
  day: number;
  h: number;
  min: number;
  dow: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short",
  }).formatToParts(d);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let h = parseInt(map.hour, 10);
  if (h === 24) h = 0; // some ICU builds return "24" for midnight
  return {
    y: parseInt(map.year, 10),
    m: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    h,
    min: parseInt(map.minute, 10),
    dow: dowMap[map.weekday] ?? 0,
  };
}

const FA_DIGITS = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];
function toFa(s: string | number): string {
  return String(s).replace(/[0-9]/g, (d) => FA_DIGITS[+d]);
}
function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

export const JMONTHS_LONG = [
  "فروردین",
  "اردیبهشت",
  "خرداد",
  "تیر",
  "مرداد",
  "شهریور",
  "مهر",
  "آبان",
  "آذر",
  "دی",
  "بهمن",
  "اسفند",
];
const JMONTHS_SHORT = JMONTHS_LONG; // Persian months don't have a distinct short form
const WEEKDAYS_FA = ["یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه"];

export function toJalali(
  ts: number | string | Date,
): { jy: number; jm: number; jd: number; h: number; min: number; dow: number } | null {
  try {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return null;
    const g = tehranParts(d);
    if (!Number.isFinite(g.y) || !Number.isFinite(g.m) || !Number.isFinite(g.day)) return null;
    const jdn = g2d(g.y, g.m, g.day);
    const j = d2j(jdn);
    return { jy: j.jy, jm: j.jm, jd: j.jd, h: g.h, min: g.min, dow: g.dow };
  } catch {
    return null;
  }
}

export function formatJalaliDate(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${toFa(j.jy)}/${toFa(pad2(j.jm))}/${toFa(pad2(j.jd))}`;
}
export function formatJalaliDateTime(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${toFa(j.jy)}/${toFa(pad2(j.jm))}/${toFa(pad2(j.jd))}، ${toFa(pad2(j.h))}:${toFa(pad2(j.min))}`;
}
export function formatJalaliLong(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${WEEKDAYS_FA[j.dow]} ${toFa(j.jd)} ${JMONTHS_LONG[j.jm - 1]} ${toFa(j.jy)}، ساعت ${toFa(pad2(j.h))}:${toFa(pad2(j.min))}`;
}
export function formatJalaliShort(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${toFa(j.jd)} ${JMONTHS_SHORT[j.jm - 1]}`;
}

// Jalali → Julian Day Number (inverse of d2j)
function j2d(jy: number, jm: number, jd: number): number {
  const r = jalCal(jy);
  return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
}

/** تعداد روزهای یک ماه شمسی (برای ساخت لیست انتخابی روز در فرم‌ها) */
export function jalaliMonthLength(jy: number, jm: number): number {
  if (!Number.isFinite(jy) || !Number.isFinite(jm) || jm < 1 || jm > 12) {
    return 30;
  }
  try {
    const nextJy = jm === 12 ? jy + 1 : jy;
    const nextJm = jm === 12 ? 1 : jm + 1;
    const len = j2d(nextJy, nextJm, 1) - j2d(jy, jm, 1);
    return len > 0 && len <= 31 ? len : jm <= 6 ? 31 : jm <= 11 ? 30 : 29;
  } catch {
    return jm <= 6 ? 31 : jm <= 11 ? 30 : 29;
  }
}

/** Convert a Jalali date (interpreted in Asia/Tehran) to a UTC timestamp (ms). */
export function jalaliToTimestamp(jy: number, jm: number, jd: number, h = 0, min = 0): number {
  try {
    if (!Number.isFinite(jy) || !Number.isFinite(jm) || !Number.isFinite(jd)) return NaN;
    const g = d2g(j2d(jy, jm, jd));
    // Guess as if the wall-clock were UTC, then correct by Tehran's offset.
    const guess = Date.UTC(g.gy, g.gm - 1, g.gd, h, min, 0);
    const t = tehranParts(new Date(guess));
    const asUTCFromTehran = Date.UTC(t.y, t.m - 1, t.day, t.h, t.min, 0);
    const offset = asUTCFromTehran - guess; // Tehran ahead of UTC in ms
    return guess - offset;
  } catch {
    return NaN;
  }
}

/** تاریخ میلادی ISO مثل 2026-09-25 — نباید به‌عنوان شمسی پارس شود */
function looksLikeIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(s.trim());
  if (!m) return false;
  const y = +m[1];
  // سال میلادی رایج؛ سال شمسی ۱۳xx/۱۴xx با خط تیره را ISO نگیر
  return y >= 1800 && y <= 2200;
}

/** Parse strings like `1403/05/12` (Persian/Arabic digits OK) into Jalali parts. */
export function parseJalaliInput(s: string): { jy: number; jm: number; jd: number } | null {
  if (!s) return null;
  const en = s
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .trim();
  // ISO میلادی (YYYY-MM-DD) را شمسی نگیر — باعث کرش «Invalid Jalali year» می‌شد
  if (looksLikeIsoDate(en)) return null;
  const m = en.match(/^(\d{3,4})([.\-/])(\d{1,2})\2(\d{1,2})$/);
  if (!m) return null;
  const jy = +m[1],
    jm = +m[3],
    jd = +m[4];
  if (jm < 1 || jm > 12 || jd < 1 || jd > 31) return null;
  // سال شمسی این برنامه در بازه‌ی ۱۲۰۰–۱۷۰۰ است؛ ۲۰۲۶ میلادی را رد کن
  if (jy < 1200 || jy > 1700) return null;
  return { jy, jm, jd };
}

/** Parse `HH:MM` (Persian digits OK). Also accepts `HHMM`/`HMM` without a colon
 *  (useful on mobile numeric keypads that don't have a ':' key). Returns null on invalid input. */
export function parseTimeInput(s: string): { h: number; min: number } | null {
  if (!s) return null;
  const en = s
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .trim();
  const withColon = en.match(/^(\d{1,2}):(\d{1,2})$/);
  if (withColon) {
    const h = +withColon[1],
      min = +withColon[2];
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return { h, min };
  }
  // بدون «:» — مثلاً «1430» یا «930» (کیبورد عددی موبایل معمولاً کلید «:» ندارد)
  const digitsOnly = en.match(/^\d{3,4}$/);
  if (digitsOnly) {
    const raw = digitsOnly[0];
    const h = +raw.slice(0, raw.length - 2);
    const min = +raw.slice(-2);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return { h, min };
  }
  return null;
}

/** Get Jalali parts formatted as `YYYY/MM/DD` in Latin digits (for editing inputs). */
export function toJalaliInputDate(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${j.jy}/${pad2(j.jm)}/${pad2(j.jd)}`;
}
export function toJalaliInputTime(ts: number | string | Date): string {
  const j = toJalali(ts);
  if (!j) return "";
  return `${pad2(j.h)}:${pad2(j.min)}`;
}

/** تاریخ میلادی YYYY-MM-DD به وقت تهران */
export function isoDateFromTimestamp(ts: number | string | Date): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** تبدیل ورودی شمسی YYYY/MM/DD به ISO میلادی YYYY-MM-DD */
export function jalaliInputToIsoDate(s: string): string {
  const p = parseJalaliInput(s);
  if (!p) return "";
  const ts = jalaliToTimestamp(p.jy, p.jm, p.jd, 12, 0);
  if (!Number.isFinite(ts)) return "";
  return isoDateFromTimestamp(ts);
}

/** ISO میلادی یا شمسی → رشته‌ی ویرایش شمسی YYYY/MM/DD */
export function toJalaliInputFromDue(due?: string): string {
  if (!due) return "";
  const trimmed = due.trim();
  if (looksLikeIsoDate(trimmed)) return toJalaliInputDate(trimmed);
  const parsed = parseJalaliInput(trimmed);
  if (parsed) return `${parsed.jy}/${pad2(parsed.jm)}/${pad2(parsed.jd)}`;
  return toJalaliInputDate(due);
}

/** نمایش تاریخ سررسید چک به شمسی، چه ISO باشد چه شمسی ذخیره‌شده */
export function formatChequeDue(due?: string): string {
  if (!due) return "";
  const parsed = parseJalaliInput(due);
  if (parsed) return `${toFa(parsed.jy)}/${toFa(pad2(parsed.jm))}/${toFa(pad2(parsed.jd))}`;
  return formatJalaliDate(due);
}

/** نمایش رشته تاریخ شمسی YYYY/MM/DD (ارقام فارسی) — موعد تسویه مشتری و مشابه آن */
export function formatJalaliYmd(date?: string): string {
  return formatChequeDue(date);
}

/** timestamp سررسید چک برای یادآوری — ظهر به وقت تهران تا اختلاف روز پیش نیاید */
export function chequeDueTimestamp(due?: string): number | null {
  if (!due) return null;
  const parsed = parseJalaliInput(due);
  if (parsed) return jalaliToTimestamp(parsed.jy, parsed.jm, parsed.jd, 9, 0);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(due.trim());
  if (iso) {
    const d = new Date(`${iso[1]}-${iso[2]}-${iso[3]}T09:00:00+03:30`);
    return isNaN(d.getTime()) ? null : d.getTime();
  }
  const t = Date.parse(due);
  return Number.isFinite(t) ? t : null;
}

/**
 * تبدیل ورودی کاربر به عدد: ارقام فارسی/عربی را به انگلیسی تبدیل و
 * جداکننده‌ها را حذف می‌کند. اعشار (برای واحدهای وزنی) پشتیبانی می‌شود.
 */
export function parseNumberInput(s: string): number {
  if (!s) return 0;
  const fa = "۰۱۲۳۴۵۶۷۸۹";
  const ar = "٠١٢٣٤٥٦٧٨٩";
  let out = "";
  for (const ch of String(s)) {
    const fi = fa.indexOf(ch);
    const ai = ar.indexOf(ch);
    if (fi >= 0) out += String(fi);
    else if (ai >= 0) out += String(ai);
    else if ((ch >= "0" && ch <= "9") || ch === "." || ch === "/") out += ch === "/" ? "." : ch;
    // ، ٬ , و فاصله به‌عنوان جداکننده نادیده گرفته می‌شوند
  }
  const n = parseFloat(out);
  return Number.isFinite(n) ? n : 0;
}

/** نمایش زنده‌ی عدد با جداکننده هزارگان داخل input (ارقام فارسی) */
export function formatNumberInput(s: string): string {
  const n = parseNumberInput(s);
  if (!n) return s.trim() === "" ? "" : s;
  return formatNumber(n);
}

/** پیگیری موجودی انبار — پیش‌فرض روشن؛ فقط با خاموش‌کردن صریح در تنظیمات off می‌شود */
export function inventoryTrackingEnabled(s?: AppSettings): boolean {
  return (s ?? settings.get()).trackInventory !== false;
}

/**
 * آیا این محصول باید موجودی داشته باشد؟
 * هم تنظیم سراسری انبار و هم انتخاب خود محصول (خدمات / بدون موجودی) را می‌بیند.
 */
export function productTracksStock(p: Product, s?: AppSettings): boolean {
  if (!inventoryTrackingEnabled(s)) return false;
  return p.trackStock !== false;
}

export function stockStatus(p: Product): "ok" | "low" | "out" {
  if (!productTracksStock(p)) return "ok";
  if (p.stock <= 0) return "out";
  const threshold = p.lowStockThreshold ?? 5;
  if (p.stock <= threshold) return "low";
  return "ok";
}

/** برچسب کوتاه موجودی برای فهرست جستجو — فقط وقتی پیگیری موجودی فعال است */
export function productStockHint(p: Product): { label: string; tone: "out" | "low" | null } {
  if (!productTracksStock(p)) return { label: "", tone: null };
  const s = stockStatus(p);
  if (s === "out") return { label: "اتمام موجودی", tone: "out" };
  if (s === "low") return { label: `موجودی کم: ${formatNumber(p.stock)}`, tone: "low" };
  return { label: "", tone: null };
}

export type StockAddKind = "untracked" | "ok" | "low" | "last" | "out" | "insufficient";

export type StockAddResult = {
  /** اگر false باشد کالا به فاکتور اضافه / زیاد نمی‌شود */
  ok: boolean;
  kind: StockAddKind;
  /** سقف تعداد قابل ثبت روی فاکتور (موجودی آزاد + مقدار قبلاً کسرشده) */
  available: number;
  /** موجودی انبار پس از این تغییر */
  after: number;
  message: string;
};

/** جمع تعداد همین کالا روی فاکتور (ردیف‌های تکراری هم حساب می‌شوند) */
export function invoiceProductQty(
  inv: { items: { productId: string; quantity: number }[] },
  productId: string,
): number {
  return inv.items.reduce((s, i) => (i.productId === productId ? s + i.quantity : s), 0);
}

/**
 * آیا می‌توان تعداد این کالا روی فاکتور را به newQty رساند؟
 * فقط برای محصولاتی که پیگیری موجودی‌شان فعال است محدودیت دارد.
 * committedQty: تعدادی که از قبل از انبار کم شده (ویرایش فاکتور ثبت‌شده).
 */
export function evaluateInvoiceStockSet(
  p: Product,
  newQty: number,
  opts?: { committedQty?: number },
): StockAddResult {
  if (!productTracksStock(p)) {
    return {
      ok: true,
      kind: "untracked",
      available: Number.POSITIVE_INFINITY,
      after: p.stock || 0,
      message: "",
    };
  }
  const stock = Math.max(0, Number(p.stock) || 0);
  const committed = Math.max(0, opts?.committedQty ?? 0);
  const maxQty = stock + committed;
  const qty = Math.max(0, newQty);
  const unit = p.unit || "عدد";
  if (maxQty <= 0 && qty > 0) {
    return {
      ok: false,
      kind: "out",
      available: 0,
      after: 0,
      message: `موجودی «${p.name}» تمام شده است و نمی‌توان آن را به فاکتور اضافه کرد.`,
    };
  }
  if (qty > maxQty + 1e-9) {
    return {
      ok: false,
      kind: "insufficient",
      available: maxQty,
      after: maxQty,
      message: `موجودی «${p.name}» کافی نیست. فقط ${formatNumber(maxQty)} ${unit} قابل ثبت است.`,
    };
  }
  const after = Math.max(0, maxQty - qty);
  const threshold = p.lowStockThreshold ?? 5;
  if (after <= 0) {
    return {
      ok: true,
      kind: "last",
      available: maxQty,
      after: 0,
      message: `آخرین موجودی «${p.name}» استفاده شد. این کالا تمام شد.`,
    };
  }
  if (after <= threshold) {
    return {
      ok: true,
      kind: "low",
      available: maxQty,
      after,
      message: `هشدار: موجودی «${p.name}» کم است — ${formatNumber(after)} ${unit} باقی می‌ماند.`,
    };
  }
  return { ok: true, kind: "ok", available: maxQty, after, message: "" };
}

/** بررسی افزودن addQty عدد دیگر از این کالا به فاکتور جاری */
export function evaluateInvoiceStockAdd(
  p: Product,
  inv: { items: { productId: string; quantity: number }[] },
  addQty = 1,
  opts?: { committedQty?: number },
): StockAddResult {
  const already = invoiceProductQty(inv, p.id);
  const result = evaluateInvoiceStockSet(p, already + addQty, opts);
  if (result.ok) return result;
  const remaining = Math.max(0, result.available - already);
  if (remaining <= 0) {
    return {
      ...result,
      kind: "out",
      after: 0,
      message: `موجودی «${p.name}» تمام شده است و نمی‌توان آن را به فاکتور اضافه کرد.`,
    };
  }
  return result;
}

/** روزهای باقیمانده تا انقضا (منفی یعنی منقضی‌شده). اگر تاریخ انقضا ثبت نشده باشد null. */
export function daysToExpiry(p: Product, now = Date.now()): number | null {
  if (!p.expiryAt) return null;
  return Math.ceil((p.expiryAt - now) / 86400000);
}

/** وضعیت انقضا — فقط برای محصولاتی که کاربر تاریخ انقضا ثبت کرده است. */
export function expiryStatus(
  p: Product,
  soonDays = 30,
  now = Date.now(),
): "none" | "expired" | "soon" | "ok" {
  const d = daysToExpiry(p, now);
  if (d === null) return "none";
  if (d < 0) return "expired";
  if (d <= soonDays) return "soon";
  return "ok";
}
