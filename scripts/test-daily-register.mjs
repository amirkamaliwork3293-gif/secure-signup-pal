import assert from "node:assert/strict";
import { dailyRegister } from "../src/lib/daily-register.ts";

const start = Date.parse("2026-03-21T00:00:00+03:30");
const bounds = Array.from({ length: 9 }, (_, i) => start + (i - 7) * 86400000);
const item = {
  productId: "p",
  name: "سیب",
  unit: "کیلوگرم",
  quantity: 2.5,
  price: 400,
  buyPrice: 200,
};
const sale = {
  id: "a",
  createdAt: start,
  items: [item],
  total: 42,
  customer: { phone: "۰۹۱۲۱۲۳۴۵۶۷" },
  paymentMethod: "check",
  paidAmount: 100,
  checkAmount: 500,
  discountPercent: 10,
  taxPercent: 10,
};
const history = [
  { ...sale, id: "y", createdAt: start - 1 },
  sale,
  { ...sale, id: "b", createdAt: bounds[8] - 1, customer: { phone: "+989121234567" } },
  { ...sale, id: "future", createdAt: bounds[8] },
];
const original = structuredClone(history);
const report = dailyRegister(
  history,
  [{ id: "p", buyPrice: 900 }],
  [
    { at: start, kind: "sales", amount: 100 },
    { at: start, kind: "profit", amount: 20 },
    { at: start - 1, kind: "sales", amount: 10 },
  ],
  [
    { at: start, amount: 50 },
    { at: start - 1, amount: 90 },
  ],
  bounds,
);
assert.deepEqual(history, original);
assert.equal(report.days[6].sales, 1000);
assert.equal(report.sales, 2080);
assert.equal(report.profit, 820);
assert.equal(report.spending, 50);
assert.equal(report.people.length, 1);
assert.equal(report.people[0].count, 2);
assert.equal(report.goods[0].quantity, 5);
assert.equal(report.goods[0].amount, 1800);
assert.deepEqual(
  [report.discount, report.tax, report.cash, report.checks, report.credit],
  [200, 180, 200, 1000, 780],
);
const legacy = dailyRegister(
  [
    {
      ...sale,
      customer: undefined,
      items: [
        { ...item, buyPrice: undefined },
        { ...item, productId: "other", buyPrice: undefined },
      ],
    },
  ],
  [{ id: "p", buyPrice: 300 }],
  [],
  [],
  bounds,
);
assert.deepEqual(
  [legacy.estimated, legacy.missing, legacy.profit, legacy.anonymous],
  [1, 1, 150, 1],
);
assert.equal(dailyRegister([], [], [], [], bounds).sales, 0);
console.log("Daily register OK");
