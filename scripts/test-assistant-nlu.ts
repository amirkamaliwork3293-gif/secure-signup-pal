/**
 * تست محلی نیت‌های دستیار هوشمند — بدون شبکه.
 * اجرا: npx --yes tsx --tsconfig tsconfig.json scripts/test-assistant-nlu.ts
 * (alias @ از tsconfig خوانده می‌شود اگر tsx آن را بفهمد؛ در غیر این صورت vite-node)
 */

import assert from "node:assert/strict";
import { splitAssistantCommands, parseAssistantCommand, type AssistantContext } from "../src/lib/voice/assistant-nlu";
import type { Customer, Expense, Invoice, Product } from "../src/lib/store";
import { toJalali } from "../src/lib/store";

const now = Date.parse("2026-08-21T12:00:00+03:30");

const bread: Product = {
  id: "p-bread",
  name: "نون",
  price: 10000,
  buyPrice: 6000,
  category: "نان",
  code: "1",
  stock: 50,
};

const shirt: Product = {
  id: "p-shirt",
  name: "تیشرت مشکی",
  price: 45000,
  buyPrice: 20000,
  category: "پوشاک",
  code: "2",
  stock: 10,
};

const kamali: Customer = {
  id: "c-kamali",
  firstName: "امیر",
  lastName: "کمالی",
  createdAt: now - 86400000,
  txs: [{ id: "t1", type: "debt", amount: 150000, at: now - 86400000 }],
};

const shahriari: Customer = {
  id: "c-shahriari",
  firstName: "علی",
  lastName: "شهریاری",
  createdAt: now - 86400000,
  txs: [],
};

const todayInvoice: Invoice = {
  id: "inv-today",
  createdAt: now - 3600000,
  items: [{ productId: "p-shirt", name: "تیشرت مشکی", price: 45000, quantity: 2, buyPrice: 20000 }],
  total: 90000,
};

const monthExpense: Expense = {
  id: "e1",
  title: "اجاره",
  amount: 5_000_000,
  category: "اجاره",
  at: now - 86400000,
  createdAt: now - 86400000,
};

const ctx: AssistantContext = {
  products: [bread, shirt],
  customers: [kamali, shahriari],
  invoices: [todayInvoice],
  expenses: [monthExpense],
  now,
};

type Expect =
  | { kind: string; queryKind?: string; nameIncludes?: string; notKind?: string }
  | { kind: string; role?: string };

const cases: { input: string; expect: Expect }[] = [
  { input: "امروز چقدر سود داشتم", expect: { kind: "query", queryKind: "profit" } },
  { input: "این ماه چقدر سود کردم", expect: { kind: "query", queryKind: "profit" } },
  { input: "سود امروز", expect: { kind: "query", queryKind: "profit" } },
  { input: "فروش امروز", expect: { kind: "query", queryKind: "sales" } },
  { input: "این ماه چقدر فروختم", expect: { kind: "query", queryKind: "sales" } },
  { input: "چقدر فروش داشتم", expect: { kind: "query", queryKind: "sales" } },
  { input: "چقدر هزینه کردم", expect: { kind: "query", queryKind: "expenses" } },
  { input: "هزینه این ماه", expect: { kind: "query", queryKind: "expenses" } },
  { input: "پرسودترین کالای من چیه", expect: { kind: "query", queryKind: "most_profitable" } },
  { input: "بهترین مشتری من کیه", expect: { kind: "query", queryKind: "best_customers" } },
  { input: "چند تا بدهکار دارم", expect: { kind: "query", queryKind: "debtors" } },
  { input: "آقای کمالی چقدر بدهکاره", expect: { kind: "query", queryKind: "customer_status" } },
  { input: "آقای کمالی چقدر طلبکار است", expect: { kind: "query", queryKind: "customer_status" } },
  { input: "وضعیت حساب آقای کمالی", expect: { kind: "query", queryKind: "customer_status" } },
  { input: "گزارش امروز", expect: { kind: "query", queryKind: "snapshot" } },
  { input: "سود خالص این ماه", expect: { kind: "query", queryKind: "net_profit" } },
  { input: "چند تا فاکتور زدم امروز", expect: { kind: "query", queryKind: "invoice_count" } },
  { input: "هوا امروز خیلی خوبه", expect: { kind: "unknown" } },
  { input: "نون", expect: { kind: "invoice_item" } },
  { input: "۲ تا نون", expect: { kind: "invoice_item" } },
  { input: "فاکتور آقای کمالی چیه", expect: { kind: "open_invoice" } },
  { input: "الارم فردا ساعت ۱۰", expect: { kind: "reminder" } },
  { input: "دو تا نون", expect: { kind: "invoice_item" } },
  {
    input: "آقای شهریاری ۲۵۰ هزار تومان بدهکار است",
    expect: { kind: "customer_debt", role: "debtor" },
  },
  {
    input: "آقای شهریاری ۲۵۰ هزار تومان طلبکار است",
    expect: { kind: "customer_debt", role: "creditor" },
  },
  { input: "ماهانه ۴۵ میلیون هزینه اجاره خانه است", expect: { kind: "expense" } },
  { input: "تیشرت مشکی ویرایش قیمت ۴۵ هزار تومان", expect: { kind: "product_price_edit" } },
  {
    input: "۱۵۰ عدد پیراهن با قیمت ۲۰۰ هزار تومان اضافه شود",
    expect: { kind: "product_add" },
  },
  { input: "فاکتور آقای کمالی را باز کن", expect: { kind: "open_invoice" } },
  { input: "یادآوری پرداخت بدهی ساعت ۱۳:۳۰ تاریخ ۴/۴/۱۴۰۵", expect: { kind: "reminder" } },
  { input: "برنامه امروز را نشان بده", expect: { kind: "open_reminders" } },
  { input: "یادآوری های امروز را نشان بده", expect: { kind: "open_reminders" } },
  { input: "یادآوری های امروز", expect: { kind: "open_reminders" } },
  { input: "یادآوری های ۲۰ شهریور", expect: { kind: "open_reminders" } },
  { input: "برنامه ۲۰ شهریور", expect: { kind: "open_reminders" } },
  { input: "برنامه های ۲۰ شهریور را نشان بده", expect: { kind: "open_reminders" } },
  { input: "امروز صد میلیون فروش داشتم", expect: { kind: "manual_ledger" } },
  { input: "پنجاه میلیون سود کردم", expect: { kind: "manual_ledger" } },
  { input: "امروز ۱۰۰ میلیون فروش داشتم", expect: { kind: "manual_ledger" } },
  { input: "امروز صد میلیون داشتم", expect: { kind: "manual_ledger" } },
];

let failed = 0;
for (const c of cases) {
  const intent = parseAssistantCommand(c.input, ctx);
  const okKind = intent.kind === c.expect.kind;
  const okQuery =
    !c.expect.queryKind || (intent.kind === "query" && intent.queryKind === c.expect.queryKind);
  const okRole =
    !c.expect.role || (intent.kind === "customer_debt" && intent.role === c.expect.role);
  const pass = okKind && okQuery && okRole;
  if (!pass) {
    failed++;
    const extra =
      intent.kind === "query"
        ? ` queryKind=${intent.queryKind}`
        : intent.kind === "customer_debt"
          ? ` role=${intent.role}`
          : intent.kind === "unknown"
            ? ` reason=${intent.reason}`
            : "";
    console.error(
      `FAIL: «${c.input}» → ${intent.kind}${extra} (expected ${JSON.stringify(c.expect)})`,
    );
  } else {
    console.log(
      `ok: «${c.input}» → ${intent.kind}${intent.kind === "query" ? "/" + intent.queryKind : ""}`,
    );
  }
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log(`\nall ${cases.length} cases passed`);

const profit = parseAssistantCommand("امروز چقدر سود داشتم", ctx);
if (profit.kind !== "query" || !profit.answer.includes("سود")) {
  console.error("profit answer missing", profit);
  process.exit(1);
}
const status = parseAssistantCommand("آقای کمالی چقدر بدهکاره", ctx);
if (
  status.kind !== "query" ||
  !status.answer.includes("بدهکار") ||
  !status.answer.includes("کمالی")
) {
  console.error("customer_status answer missing", status);
  process.exit(1);
}
const chatter = parseAssistantCommand("هوا امروز خیلی خوبه", ctx);
if (chatter.kind !== "unknown" || /کالا/.test(chatter.reason)) {
  console.error("chatter should not look like a missing product", chatter);
  process.exit(1);
}
const spokenSales = parseAssistantCommand("امروز صد میلیون فروش داشتم", ctx);
if (
  spokenSales.kind !== "manual_ledger" ||
  spokenSales.entryKind !== "sales" ||
  spokenSales.amount !== 100_000_000
) {
  console.error("spoken sales ledger missing", spokenSales);
  process.exit(1);
}
const spokenProfit = parseAssistantCommand("پنجاه میلیون سود کردم", ctx);
if (
  spokenProfit.kind !== "manual_ledger" ||
  spokenProfit.entryKind !== "profit" ||
  spokenProfit.amount !== 50_000_000
) {
  console.error("spoken profit ledger missing", spokenProfit);
  process.exit(1);
}
const stillQuery = parseAssistantCommand("امروز چقدر فروش داشتم", ctx);
if (stillQuery.kind !== "query" || stillQuery.queryKind !== "sales") {
  console.error("sales question should stay a query", stillQuery);
  process.exit(1);
}

const sadra: Customer = {
  id: "c-sadra",
  firstName: "صدرا",
  lastName: "کمالی",
  createdAt: now - 86400000,
  txs: [{ id: "t-sadra", type: "debt", amount: 180000, at: now - 86400000 }],
};
const sadraCtx: AssistantContext = { ...ctx, customers: [sadra] };

const aliNew = parseAssistantCommand("علی کمالی ۳۰۰ هزار تومان بدهکار است", sadraCtx);
if (
  aliNew.kind !== "customer_debt" ||
  aliNew.role !== "debtor" ||
  aliNew.amount !== 300_000 ||
  aliNew.clearWinner ||
  aliNew.candidates.some((c) => c.customer.id === "c-sadra") ||
  !aliNew.customerName.includes("علی")
) {
  console.error("علی کمالی must be a new debtor, not صدرا", aliNew);
  process.exit(1);
}

const sadraHit = parseAssistantCommand("صدرا کمالی ۳۰۰ هزار تومان بدهکار است", sadraCtx);
if (
  sadraHit.kind !== "customer_debt" ||
  !sadraHit.clearWinner ||
  sadraHit.candidates[0]?.customer.id !== "c-sadra"
) {
  console.error("صدرا کمالی should match existing", sadraHit);
  process.exit(1);
}

const dueDebt = parseAssistantCommand("آقای رضایی ۳۰۰ هزار تومان بدهکار تا تاریخ ۳۰ مهر", ctx);
if (
  dueDebt.kind !== "customer_debt" ||
  dueDebt.role !== "debtor" ||
  dueDebt.amount !== 300_000 ||
  dueDebt.settlementDate !== "1405/07/30" ||
  dueDebt.customerName !== "رضایی"
) {
  console.error("settlement date / رضا debt missing", dueDebt);
  process.exit(1);
}

const duePhone = parseAssistantCommand(
  "آقای رضایی ۳۰۰ هزار تومان بدهکار تا تاریخ ۳۰ مهر با شماره تلفن ۰۹۱۲۱۲۳۴۵۶۷",
  ctx,
);
if (
  duePhone.kind !== "customer_debt" ||
  duePhone.phone !== "09121234567" ||
  duePhone.settlementDate !== "1405/07/30"
) {
  console.error("debt phone + due date missing", duePhone);
  process.exit(1);
}

const askAli = parseAssistantCommand("علی کمالی چقدر بدهکار است", sadraCtx);
if (askAli.kind !== "query" || askAli.queryKind !== "customer_status") {
  console.error("علی کمالی status should be a query", askAli);
  process.exit(1);
}
if (/صدرا/.test(askAli.answer) || /۱۸۰/.test(askAli.answer) || /180/.test(askAli.answer)) {
  console.error("should not answer صدرا's balance for علی", askAli.answer);
  process.exit(1);
}
if (!/پیدا نشد/.test(askAli.answer)) {
  console.error("علی کمالی should not be found among صدرا only", askAli.answer);
  process.exit(1);
}

const askSadra = parseAssistantCommand("صدرا کمالی چقدر بدهکار است", sadraCtx);
if (
  askSadra.kind !== "query" ||
  !askSadra.answer.includes("صدرا") ||
  !askSadra.answer.includes("بدهکار")
) {
  console.error("صدرا status missing", askSadra);
  process.exit(1);
}

const askCredit = parseAssistantCommand("آقای کمالی چقدر طلبکار است", ctx);
if (askCredit.kind !== "query" || askCredit.queryKind !== "customer_status") {
  console.error("طلبکار status should stay a query", askCredit);
  process.exit(1);
}

const bothKamaliCtx: AssistantContext = {
  ...ctx,
  customers: [sadra, { ...kamali, firstName: "امیر", lastName: "کمالی" }],
};
const lastNameOnly = parseAssistantCommand("کمالی ۳۰۰ هزار تومان بدهکار است", bothKamaliCtx);
if (lastNameOnly.kind !== "customer_debt" || lastNameOnly.clearWinner) {
  console.error("bare last name must not auto-pick a کمالی", lastNameOnly);
  process.exit(1);
}

function assertReminderClock(input: string, expect: { jd?: number; jm?: number; h: number; min: number }) {
  const intent = parseAssistantCommand(input, ctx);
  if (intent.kind !== "reminder") {
    console.error(`expected reminder for «${input}»`, intent);
    process.exit(1);
  }
  if (intent.timeDefaulted) {
    console.error(`time should be spoken in «${input}»`, intent);
    process.exit(1);
  }
  const j = toJalali(intent.dueAt);
  if (!j) {
    console.error(`no jalali for «${input}»`, intent.dueAt);
    process.exit(1);
  }
  if (j.h !== expect.h || j.min !== expect.min) {
    console.error(`clock mismatch «${input}» → ${j.h}:${j.min} expected ${expect.h}:${expect.min}`, intent);
    process.exit(1);
  }
  if (expect.jd !== undefined && j.jd !== expect.jd) {
    console.error(`day mismatch «${input}» → ${j.jd} expected ${expect.jd}`, j);
    process.exit(1);
  }
  if (expect.jm !== undefined && j.jm !== expect.jm) {
    console.error(`month mismatch «${input}» → ${j.jm} expected ${expect.jm}`, j);
    process.exit(1);
  }
  console.log(`ok clock: «${input}» → ${j.jy}/${j.jm}/${j.jd} ${j.h}:${String(j.min).padStart(2, "0")}`);
}

assertReminderClock("یادآوری پرداخت قبض برای ۱۶ شهریور ساعت ۲۲ و ۱۷ دقیقه", {
  jd: 16,
  jm: 6,
  h: 22,
  min: 17,
});
assertReminderClock("یادآوری پرداخت قبض برای ۱۶ شهریور ساعت بیست و دو و هفده دقیقه", {
  jd: 16,
  jm: 6,
  h: 22,
  min: 17,
});
assertReminderClock("یادآوری پرداخت بدهی ساعت ۱۳:۳۰ تاریخ ۴/۴/۱۴۰۵", { jd: 4, jm: 4, h: 13, min: 30 });
assertReminderClock("الارم فردا ساعت ۱۰ و ۵ دقیقه", { h: 10, min: 5 });
assertReminderClock("یادم باشه ساعت ده و ربع", { h: 10, min: 15 });
assertReminderClock("یادآوری ساعت ۸ شب و ۴۵ دقیقه", { h: 20, min: 45 });

function assertOpenReminders(input: string, expect: { jd?: number; jm?: number; today?: boolean }) {
  const intent = parseAssistantCommand(input, ctx);
  if (intent.kind !== "open_reminders") {
    console.error(`expected open_reminders for «${input}»`, intent);
    process.exit(1);
  }
  const j = toJalali(intent.at);
  if (!j) {
    console.error(`no jalali for «${input}»`, intent.at);
    process.exit(1);
  }
  if (expect.today) {
    const today = toJalali(now);
    if (!today || j.jy !== today.jy || j.jm !== today.jm || j.jd !== today.jd) {
      console.error(`today mismatch «${input}» → ${j.jy}/${j.jm}/${j.jd}`, today);
      process.exit(1);
    }
  }
  if (expect.jd !== undefined && j.jd !== expect.jd) {
    console.error(`day mismatch «${input}» → ${j.jd} expected ${expect.jd}`, j);
    process.exit(1);
  }
  if (expect.jm !== undefined && j.jm !== expect.jm) {
    console.error(`month mismatch «${input}» → ${j.jm} expected ${expect.jm}`, j);
    process.exit(1);
  }
  console.log(`ok open: «${input}» → ${j.jy}/${j.jm}/${j.jd}`);
}

assertOpenReminders("برنامه امروز", { today: true });
assertOpenReminders("یادآوری های امروز را نشان بده", { today: true });
assertOpenReminders("یادآوری های ۲۰ شهریور", { jd: 20, jm: 6 });
assertOpenReminders("برنامه ۲۰ شهریور", { jd: 20, jm: 6 });
assertOpenReminders("برنامه های بیست شهریور", { jd: 20, jm: 6 });

console.log("answer checks passed");


const separate = splitAssistantCommands("لطفا دو تا نون دستور بعدی برنامه امروز");
assert.deepEqual(separate.map(text => parseAssistantCommand(text, ctx).kind), ["invoice_item", "open_reminders"]);
assert.equal(parseAssistantCommand("دو تا نون اضافه نکن", ctx).kind, "unknown");
