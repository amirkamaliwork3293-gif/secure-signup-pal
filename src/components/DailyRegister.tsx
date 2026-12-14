import { useState, useMemo, useEffect } from "react";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  TrendingUp,
  Receipt,
  Users,
  Package,
} from "lucide-react";
import {
  invoice,
  products,
  manualLedger,
  expenses,
  formatNumber as fa,
  formatToman as money,
  formatJalaliLong,
  formatJalaliDate,
  toJalaliInputTime,
  toJalaliInputDate,
  parseJalaliInput,
  jalaliToTimestamp,
  toJalali,
  PAYMENT_LABEL,
} from "@/lib/store";
import { JalaliDateSelect } from "./JalaliPickers";
import { buyer, dailyRegister } from "@/lib/daily-register";

const panel = "rounded-3xl border bg-card p-4 shadow-sm";
const chip = "rounded-xl bg-muted px-3 py-2 font-medium hover:bg-accent disabled:opacity-40";
const day = 86400000;

// Sample at noon, then resolve each local midnight separately, including across Iranian year boundaries.
function midnight(at: number) {
  const j = toJalali(at)!;
  return jalaliToTimestamp(j.jy, j.jm, j.jd);
}
function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border/60 py-3 last:border-0">
      <span className="break-words [overflow-wrap:anywhere]">{label}</span>
      <b>{value}</b>
    </div>
  );
}

export default function DailyRegister() {
  const [history] = invoice.useHistory();
  const [catalog] = products.useAll();
  const [ledger] = manualLedger.useAll();
  const [costs] = expenses.useAll();
  const [today, setToday] = useState(() => midnight(Date.now()));
  const [selected, select] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [tab, setTab] = useState(0);
  useEffect(() => {
    const refresh = () => setToday(midnight(Date.now()));
    const timer = setInterval(refresh, 30000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const date = selected ?? today;
  const bounds = useMemo(
    () => Array.from({ length: 9 }, (_, i) => midnight(date + (i - 6.5) * day)),
    [date],
  );
  const r = useMemo(
    () => dailyRegister(history, catalog, ledger, costs, bounds),
    [history, catalog, ledger, costs, bounds],
  );
  const parsed = parseJalaliInput(draft);
  const target = parsed ? jalaliToTimestamp(parsed.jy, parsed.jm, parsed.jd) : NaN;
  const go = (ts: number) => {
    select(ts === today ? null : ts);
    setDraft("");
  };
  const previous = r.days[6].sales;
  const delta = previous ? ((r.sales - previous) * 100) / previous : null;
  const best = r.days.reduce((a, b) => (a.sales > b.sales ? a : b));
  const peak = Math.max(1, best.sales);
  const profitKnown = !!(r.known || r.manualProfit || (!r.missing && !r.manualSales));
  const labels = ["فاکتور", "کالا", "مشتری"];
  const numbers = [r.receipts.length, r.goods.length, r.people.length];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-muted/30 text-sm [overflow-wrap:anywhere]">
      <div className="sticky top-0 z-10 space-y-3 border-b bg-background p-3">
        <div className="flex items-center justify-between gap-1">
          <button className={chip} aria-label="روز قبل" onClick={() => go(bounds[6])}>
            <ChevronRight size={18} />
          </button>
          <button
            className="flex items-center gap-1 font-bold"
            aria-expanded={!!draft}
            onClick={() => setDraft(draft ? "" : toJalaliInputDate(date))}
          >
            <CalendarDays size={17} />
            {formatJalaliLong(date).split("،")[0]}
          </button>
          <button
            className={chip}
            aria-label="روز بعد"
            disabled={date >= today}
            onClick={() => go(bounds[8])}
          >
            <ChevronLeft size={18} />
          </button>
        </div>
        {draft ? (
          <>
            <JalaliDateSelect value={draft} yearsBack={30} yearsForward={0} onChange={setDraft} />
            <div className="flex justify-between">
              <button disabled={!(target <= today)} onClick={() => go(target)} className={chip}>
                {target > today ? "تاریخ آینده است" : "نمایش گزارش"}
              </button>
              <button onClick={() => setDraft("")}>انصراف</button>
            </div>
          </>
        ) : (
          <div className="flex justify-center gap-2 text-xs">
            {["امروز", "دیروز", "هفته قبل", "۳ هفته قبل"].map((label, i) => {
              const ts = midnight(today + (0.5 - [0, 1, 7, 21][i]) * day);
              return (
                <button
                  key={label}
                  aria-pressed={ts === date}
                  className="rounded-full bg-muted px-2.5 py-2 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => go(ts)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="space-y-4 p-3 pb-[calc(2rem+env(safe-area-inset-bottom))]">
        <section className="rounded-3xl bg-gradient-to-bl from-emerald-700 via-teal-900 to-slate-950 p-5 text-white shadow-lg">
          <div className="flex items-center gap-2 text-teal-100">
            <TrendingUp size={19} />
            فروش کل روز
          </div>
          <div className="my-2 text-2xl font-black">{money(r.sales)}</div>
          <p className="text-xs text-teal-100">
            {delta === null
              ? "فروش روز قبل صفر بود"
              : delta === 0
                ? "بدون تغییر نسبت به روز قبل"
                : (Math.abs(delta) < 0.1
                    ? "کمتر از ۰٫۱"
                    : fa(Math.round(Math.abs(delta) * 10) / 10)) +
                  "٪ " +
                  (delta > 0 ? "بیشتر" : "کمتر") +
                  " از روز قبل"}
          </p>
          <div className="mt-4 grid grid-cols-2 gap-3 border-t border-white/20 pt-4">
            <div>
              {r.missing ? "سود مشخص‌شده" : "سود فروش"}
              <b className="mt-1 block text-amber-200">
                {profitKnown ? money(r.profit) : "نامشخص"}
              </b>
            </div>
            <div>
              پس از هزینه‌ها
              <b className="mt-1 block">{profitKnown ? money(r.profit - r.spending) : "نامشخص"}</b>
            </div>
          </div>
          {!!r.missing && (
            <p className="mt-3 text-xs text-amber-100">
              {fa(r.missing)} ردیف بدون قیمت خرید در سود حساب نشده است.
            </p>
          )}
          {!!r.estimated && (
            <p className="mt-2 text-xs">{fa(r.estimated)} ردیف با قیمت خرید فعلی برآورد شده است.</p>
          )}
          {!!r.manualSales && (
            <p className="mt-2 text-xs">برای فروش دستی فقط سود ثبت‌شده در دفتر لحاظ می‌شود.</p>
          )}
        </section>
        {!r.receipts.length && (
          <p className="text-center text-muted-foreground">در این روز فاکتور فروشی ثبت نشده است.</p>
        )}
        <section className={panel}>
          <h3 className="font-bold">روند فروش در ۸ روز</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            برای دیدن گزارش هر روز، ستون آن را بزنید.
          </p>
          <div
            dir="ltr"
            className="mt-4 flex gap-1 bg-[linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] bg-[size:100%_32px]"
          >
            {r.days.map(({ start, sales }, i) => (
              <button
                key={start}
                onClick={() => go(start)}
                aria-label={formatJalaliDate(start) + "، " + money(sales)}
                title={money(sales)}
                className="group flex min-w-0 flex-1 flex-col items-center"
              >
                <div className="flex h-32 w-full items-end justify-center">
                  <div
                    className={
                      "w-3/5 rounded-t-lg group-hover:opacity-70 " +
                      (i === 7 ? "bg-gradient-to-t from-emerald-700 to-teal-400" : "bg-primary/35")
                    }
                    style={{ height: sales ? Math.max(3, (128 * sales) / peak) : 1 }}
                  />
                </div>
                <span className="w-full bg-card pt-2 text-[10px]">
                  {formatJalaliDate(start).slice(5)}
                </span>
              </button>
            ))}
          </div>
          {best.sales > 0 && (
            <div className="mt-3 flex flex-wrap justify-between gap-1 text-xs font-medium">
              <span>بیشترین فروش · {formatJalaliDate(best.start)}</span>
              <b>{money(best.sales)}</b>
            </div>
          )}
          <div className="mt-4 flex flex-wrap justify-between gap-1 rounded-xl bg-muted p-3 text-xs">
            <span>همین روز هفته قبل</span>
            <b>{money(r.days[0].sales)}</b>
          </div>
        </section>
        <section className={panel}>
          <div className="grid grid-cols-3 gap-1">
            {[Receipt, Package, Users].map((Icon, i) => (
              <button
                key={i}
                aria-pressed={tab === i}
                onClick={() => setTab(i)}
                className="flex flex-col items-center gap-1 rounded-2xl bg-muted py-3 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                <Icon size={18} />
                <b>
                  {fa(numbers[i])} {labels[i]}
                </b>
              </button>
            ))}
          </div>
          {tab === 0 && (
            <>
              {r.receipts.length > 0 && (
                <Row
                  label="میانگین فاکتور"
                  value={money(Math.round((r.sales - r.manualSales) / r.receipts.length))}
                />
              )}
              {r.receipts.map(({ inv, total }) => (
                <details key={inv.id} className="border-b py-3 last:border-0">
                  <summary className="cursor-pointer break-words">
                    {fa(toJalaliInputTime(inv.createdAt))} · {buyer(inv)} · <b>{money(total)}</b>
                  </summary>
                  <div className="mt-2 rounded-xl bg-muted p-3 text-xs">
                    {inv.paymentMethod ? PAYMENT_LABEL[inv.paymentMethod] : "روش نامشخص"}
                    {inv.items?.map((item, i) => (
                      <Row
                        key={i}
                        label={item.name}
                        value={
                          fa(item.quantity) + " " + (item.unit || "عدد") + " × " + money(item.price)
                        }
                      />
                    ))}
                  </div>
                </details>
              ))}
            </>
          )}
          {tab === 1 && (
            <>
              <p className="my-3 text-xs text-muted-foreground">
                به ترتیب فروش پس از تخفیف و پیش از مالیات
              </p>
              {r.goods.map((item, i) => (
                <Row
                  key={i}
                  label={item.name + " · " + fa(item.quantity) + " " + item.unit}
                  value={money(Math.round(item.amount))}
                />
              ))}
            </>
          )}
          {tab === 2 && (
            <>
              <p className="my-3 text-xs text-muted-foreground">
                بر اساس شناسه یا شماره تماس · {fa(r.anonymous)} فاکتور بدون شناسه و شماره
              </p>
              {r.people.map((person, i) => (
                <Row
                  key={i}
                  label={person.name + " · " + fa(person.count) + " فاکتور"}
                  value={money(person.amount)}
                />
              ))}
            </>
          )}
          {!numbers[tab] && (
            <p className="py-4 text-center text-muted-foreground">موردی برای نمایش نیست</p>
          )}
        </section>
        <section className={panel}>
          <h3 className="font-bold">تسویه در زمان صدور فاکتور</h3>
          <Row label="جمع دریافتی نقد و کارت" value={money(r.cash + r.card)} />
          <Row label="نقد و پیش‌پرداخت" value={money(r.cash)} />
          <Row label="کارت" value={money(r.card)} />
          <Row label="چک دریافتی" value={money(r.checks)} />
          <Row label="مانده نسیه" value={money(r.credit)} />
          {!!r.unknown && <Row label="روش نامشخص" value={money(r.unknown)} />}
          <p className="mt-2 text-xs text-muted-foreground">
            پرداخت‌های بعدی و وصول چک در این بخش محاسبه نمی‌شوند.
          </p>
        </section>
        <section className={panel}>
          <h3 className="font-bold">جزئیات حساب روز</h3>
          <Row label="جمع نهایی فاکتورها" value={money(r.sales - r.manualSales)} />
          <Row label="تخفیف کل فاکتورها" value={money(r.discount)} />
          <Row label="مالیات" value={money(r.tax)} />
          <Row label="فروش دستی" value={money(r.manualSales)} />
          <Row label="سود دستی" value={money(r.manualProfit)} />
          <Row label="جمع هزینه‌ها" value={money(r.spending)} />
          {r.bills.map((e) => (
            <Row key={e.id} label={e.title} value={money(e.amount)} />
          ))}
        </section>
      </div>
    </div>
  );
}
