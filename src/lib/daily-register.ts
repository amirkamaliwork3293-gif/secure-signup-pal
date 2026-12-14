import type { Invoice, Product, Expense, ManualLedgerEntry } from "./store";
import { discountFactor, invoiceTotals, lineTotal } from "./invoice-math.ts";
import { normalizePhoneDigits } from "./search.ts";

export function buyer(inv: Invoice) {
  const c = inv.customer;
  return (
    [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() ||
    c?.phone ||
    (c?.customerId ? "مشتری ثبت‌شده" : "بدون نام")
  );
}

export function dailyRegister(
  history: Invoice[],
  catalog: Product[],
  ledger: ManualLedgerEntry[],
  expenses: Expense[],
  bounds: number[],
) {
  const days = bounds.slice(0, -1).map((start) => ({ start, sales: 0 }));
  const last = days.length - 1;
  const bucket = (at: number) =>
    at >= bounds[0] && at < bounds[last + 1] ? days.findIndex((_, i) => at < bounds[i + 1]) : -1;
  const costs = new Map(catalog.map((p) => [p.id, p.buyPrice]));
  const goods = new Map<string, { name: string; unit: string; quantity: number; amount: number }>();
  const people = new Map<string, { name: string; count: number; amount: number }>();
  const receipts = [];
  let missing = 0,
    estimated = 0,
    known = 0,
    profit = 0,
    discount = 0,
    tax = 0,
    cash = 0,
    card = 0,
    checks = 0,
    credit = 0,
    unknown = 0,
    anonymous = 0;
  for (const inv of history) {
    const i = bucket(inv.createdAt);
    if (i < 0) continue;
    const t = invoiceTotals(inv);
    days[i].sales += t.total;
    if (i !== last) continue;
    receipts.push({ inv, total: t.total });
    discount += t.discount;
    tax += t.tax;
    if (inv.paymentMethod === "card") card += t.total;
    else if (inv.paymentMethod === "cash") cash += t.total;
    else if (inv.paymentMethod === "credit" || inv.paymentMethod === "check") {
      cash += t.paid;
      checks += t.checkAmount;
      credit += t.remaining;
    } else unknown += t.total;
    const c = inv.customer;
    const phone = normalizePhoneDigits(c?.phone);
    const id = c?.customerId ? "id:" + c.customerId : phone ? "phone:" + phone : null;
    if (id) {
      const person = people.get(id) ?? { name: buyer(inv), count: 0, amount: 0 };
      person.count++;
      person.amount += t.total;
      people.set(id, person);
    } else anonymous++;
    const factor = discountFactor(inv);
    for (const item of inv.items ?? []) {
      const cost = item.buyPrice ?? costs.get(item.productId);
      const amount = lineTotal(item) * factor;
      if (cost && cost > 0) {
        profit += amount - cost * item.quantity;
        known++;
        if (item.buyPrice == null) estimated++;
      } else missing++;
      const unit = item.unit || "عدد";
      const key = JSON.stringify([
        item.productId?.startsWith("manual-") || !item.productId ? item.name : item.productId,
        unit,
      ]);
      const row = goods.get(key) ?? { name: item.name, unit, quantity: 0, amount: 0 };
      row.amount += amount;
      row.quantity += item.quantity;
      goods.set(key, row);
    }
  }
  let manualSales = 0,
    manualProfit = 0;
  for (const entry of ledger) {
    const i = bucket(entry.at);
    if (i < 0) continue;
    if (entry.kind === "sales") {
      days[i].sales += entry.amount;
      if (i === last) manualSales += entry.amount;
    }
    if (i === last && entry.kind === "profit") manualProfit += entry.amount;
  }
  const bills = expenses.filter((e) => bucket(e.at) === last);
  const spending = bills.reduce((sum, e) => sum + e.amount, 0);
  const sales = days[last].sales;
  return {
    days,
    sales,
    manualSales,
    manualProfit,
    bills,
    spending,
    profit: Math.round(profit) + manualProfit,
    known,
    missing,
    estimated,
    discount,
    tax,
    cash,
    card,
    checks,
    credit,
    unknown,
    anonymous,
    receipts: receipts.sort((a, b) => b.inv.createdAt - a.inv.createdAt),
    goods: [...goods.values()].sort((a, b) => b.amount - a.amount),
    people: [...people.values()].sort((a, b) => b.amount - a.amount),
  };
}
