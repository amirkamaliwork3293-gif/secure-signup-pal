import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useAuth } from "@/lib/AuthContext";
import { supabase, PLAN_LABEL, PLAN_DURATION_LABEL, type SubscriptionPlan } from "@/lib/supabase";
import { getPublicSettings } from "@/lib/auth.functions";
import { placeOrder, lookupCheckout, checkPayment } from "@/lib/checkout.functions";
import { createReceiptUploadUrl, receiptNote, uploadReceiptViaServer } from "@/lib/receipts.functions";
import {
  fileToBase64,
  friendlySubmitError,
  uploadReceiptResilient,
  withNetworkRetry,
} from "@/lib/resilient-request";
import { effectivePrice, isDiscountActive, DEFAULT_PLANS, type PlansConfig } from "@/lib/plans";
import { JalaliDateSelect, TimeSelect } from "@/components/JalaliPickers";
import { toJalaliInputDate } from "@/lib/store";
import { Download, Receipt, Loader2, Copy, Check, CreditCard, Upload, X, ArrowRight, RefreshCw } from "lucide-react";

export const Route = createFileRoute("/renew")({
  head: () => ({ meta: [{ title: "تمدید اشتراک | KAMIX" }] }),
  component: RenewPage,
});

const PAID: SubscriptionPlan[] = ["1month", "3month", "6month", "12month"];

function formatToman(n: number) {
  return new Intl.NumberFormat("fa-IR").format(n) + " تومان";
}

function RenewPage() {
  const { state, signOut, refreshProfile } = useAuth();
  const navigate = useNavigate();
  const submit = useServerFn(placeOrder);
  const [method,setMethod] = useState<"online"|"manual">("online");
  const orderKey = useRef<{key:string;id:string}|null>(null);
  const [orders,setOrders] = useState<Awaited<ReturnType<typeof lookupCheckout>>>([]);
  const [ready,setReady] = useState(false);
  const account = state.status === "authenticated" || state.status === "expired" ? state.profile?.id :
    state.status === "pending" ? state.username : "";
  useEffect(()=>{
    let live=true;
    orderKey.current=null;
    setOrders([]);
    if (account) void lookupCheckout().then(rows=>{if(live)setOrders(rows)}).catch(()=>{});
    return ()=>{live=false};
  },[account]);
  const signReceiptUpload = useServerFn(createReceiptUploadUrl);
  const uploadViaServer = useServerFn(uploadReceiptViaServer);
  const uploadedRef = useRef<{ file: File; path: string } | null>(null);
  const [plan, setPlan] = useState<SubscriptionPlan>("1month");
  const [paid, setPaid] = useState(false);
  const [card, setCard] = useState({ card_number: "", card_holder: "", bank_name: "" });
  const [plansCfg, setPlansCfg] = useState<PlansConfig>(DEFAULT_PLANS);
  const [copied, setCopied] = useState(false);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null);
  // جایگزین متنی رسید — برای کاربرانی که نمی‌توانند/نمی‌خواهند عکس آپلود کنند
  const [receiptRef, setReceiptRef] = useState("");
  const [receiptDate, setReceiptDate] = useState(() => toJalaliInputDate(Date.now()));
  const [receiptTime, setReceiptTime] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    getPublicSettings()
      .then((data) => {
        setCard({
          card_number: data.card_number || "",
          card_holder: data.card_holder || "",
          bank_name: data.bank_name || "",
        });
        setPlansCfg(data.plans);
        if(new URLSearchParams(location.search).get("payment")==="check") setError("تأیید پرداخت هنوز دریافت نشده است. ابتدا گزینهٔ پیگیری پرداخت را بزنید.");
        const requested = new URLSearchParams(location.search).get("plan") as SubscriptionPlan;
        setPlan(PAID.includes(requested) && data.plans[requested].enabled ? requested : PAID.find(p=>data.plans[p].enabled) || "1month");
        setReady(true);
      })
      .catch(() => {
        setError("قیمت پلن‌ها دریافت نشد. صفحه را تازه کنید.");
      });
  }, []);

  if (state.status === "loading") {
    return <div className="flex min-h-screen items-center justify-center bg-background"><Loader2 className="h-6 w-6 animate-spin" /></div>;
  }
  if (state.status === "offline-cached") return <p className="p-6 text-center">برای خرید یا تمدید، ابتدا به اینترنت وصل شوید.</p>;
  if (state.status === "rejected") return <p className="p-6 text-center">برای بررسی وضعیت این حساب با پشتیبانی تماس بگیرید.</p>;
  if (state.status === "unauthenticated") {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6 text-center">
        <p className="mb-4 text-sm text-muted-foreground">برای تمدید اشتراک ابتدا وارد شوید.</p>
        <Link to="/login" className="rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground">ورود به حساب</Link>
      </div>
    );
  }
  const profile: any =
    state.status === "authenticated" ? state.profile : (state as any).profile ?? null;
  const username = profile?.username ?? (state as any).username ?? "—";
  const endMs = profile?.end_date ? new Date(profile.end_date).getTime() : 0;
  const daysLeft = endMs ? Math.ceil((endMs - Date.now()) / 86_400_000) : 0;
  const isActive = state.status === "authenticated";
  const displayedPrice = effectivePrice(plansCfg[plan]);
  const visiblePlans = PAID.filter((p) => plansCfg[p]?.enabled);

  const copyCard = async () => {
    await navigator.clipboard.writeText(card.card_number.replace(/[^0-9]/g, ""));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  // عکس رسید همان لحظه‌ی انتخاب فشرده می‌شود (دقیقاً مثل صفحه‌ی ثبت‌نام) — خوانا
  // می‌ماند ولی حجم آپلود و مصرف پهنای‌باند چند برابر کمتر می‌شود.
  const onPickFile = async (f: File | null) => {
    if (!f) return;
    setError("");
    try {
      const { prepareImageUpload } = await import("@/lib/imageCompress");
      const prepared = await prepareImageUpload(f, "receipt");
      setReceiptFile(prepared);
      try {
        setReceiptPreview(URL.createObjectURL(prepared));
      } catch {
        setReceiptPreview(null);
      }
    } catch (e: any) {
      setReceiptFile(null);
      setReceiptPreview(null);
      if (fileRef.current) fileRef.current.value = "";
      setError(
        (e?.message || "این فایل قابل استفاده نیست.") +
          " می‌توانید به‌جای عکس، کد پیگیری و تاریخ واریز را در کادر پایین بنویسید.",
      );
    }
  };

  const handleSubmit = async () => {
    setError("");
    if (!visiblePlans.includes(plan)) { setError("لطفاً یکی از پلن‌های فعال را انتخاب کنید."); return; }
    if (!ready || loading) return;
    const price = displayedPrice;
    const key = [account,plan,price].join("/");
    if (orderKey.current?.key !== key) orderKey.current={key,id:crypto.randomUUID()};
    const id = orderKey.current.id;
    if (method === "online") {
      setLoading(true);
      try {
        const {track} = await submit({data:{id,plan,price,method}});
        if (!track) throw new Error("شناسه پرداخت دریافت نشد.");
        location.assign("https://gateway.zibal.ir/start/"+track);
      } catch(e) {setError(friendlySubmitError(e,"درگاه در دسترس نیست. می‌توانید کارت‌به‌کارت کنید."));setLoading(false);}
      return;
    }
    if (!receiptFile && receiptRef.trim() && !receiptTime.trim()) {
      setError("ساعت و دقیقه‌ی دقیق واریز را انتخاب کنید تا مدیر بتواند تراکنش را تطبیق دهد.");
      return;
    }
    const note = receiptNote(receiptRef, receiptDate, receiptTime);
    if (!receiptFile && !note) {
      setError("لطفاً عکس رسید پرداخت را آپلود کنید یا کد پیگیری، تاریخ و ساعت دقیق واریز را بنویسید.");
      return;
    }
    if (!paid) { setError("لطفاً تایید کنید که پرداخت انجام شده است."); return; }

    setLoading(true);
    try {
      let path: string | null = null;
      if (receiptFile) {
        // سرور فقط پسوندهای تصویری را می‌پذیرد (جلوگیری از میزبانی HTML روی
        // دامنه‌ی استوریج). هر پسوند ناشناخته به jpg نگاشت می‌شود تا آپلود
        // کاربران با فایل‌های غیرمعمول شکست نخورد.
        const ALLOWED_EXT = ["jpg", "jpeg", "png", "webp", "heic", "heif", "gif"];
        const rawExt = (receiptFile.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
        const ext = ALLOWED_EXT.includes(rawExt) ? rawExt : "jpg";
        const file = receiptFile;
        const owner = String(username || "user");
        if (uploadedRef.current?.file === file) {
          path = uploadedRef.current.path;
        } else {
          path = await uploadReceiptResilient({
            direct: async () => {
              const signed = await withNetworkRetry(() =>
                signReceiptUpload({ data: { username: owner, ext, kind: "renew" } }),
              );
              const { error: upErr } = await supabase.storage
                .from("receipts")
                .uploadToSignedUrl(signed.path, signed.token, file, {
                  // نوع محتوا همیشه تصویری تثبیت می‌شود تا هیچ فایلی به‌عنوان HTML
                  // از دامنه‌ی استوریج سرو نشود.
                  contentType: file.type?.startsWith("image/") ? file.type : "image/jpeg",
                  upsert: false,
                });
              if (upErr) throw new Error("خطا در آپلود رسید: " + upErr.message);
              return signed.path;
            },
            // مسیر جایگزین: از طریق سرور خود سایت (وقتی دامنه‌ی استوریج در دسترس نیست)
            viaServer: async () => {
              const base64 = await fileToBase64(file);
              const r = await uploadViaServer({ data: { username: owner, ext, kind: "renew", base64 } });
              return r.path;
            },
          });
          uploadedRef.current = { file, path };
        }
      }

      await withNetworkRetry(() =>
        submit({ data: { id, plan, price, method, path, note } }),
      );
      setDone(true);
    } catch (e: unknown) {
      setError(friendlySubmitError(e, "خطا در ارسال درخواست تمدید."));
    }
    setLoading(false);
  };

  if (done) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-8">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-center shadow-card">
          <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-green-500/10">
            <Check className="h-7 w-7 text-green-600" />
          </div>
          <h1 className="text-lg font-bold">رسید شما برای بررسی ثبت شد</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            پس از تایید مدیر، اشتراک شما با همین حساب فعال خواهد شد. تمام اطلاعات (محصولات، مشتری‌ها، فاکتورها و تنظیمات) شما حفظ شده است.
          </p>
          <div className="mt-5 grid grid-cols-2 gap-2">
            <button
              onClick={async () => {await refreshProfile(); await navigate({to:"/"});}}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground"
            >
              <RefreshCw className="h-4 w-4" />
              بررسی مجدد
            </button>
            <Link
              to="/invoices"
              className="inline-flex items-center justify-center rounded-xl border border-border bg-background px-5 py-2.5 text-sm font-medium hover:bg-accent"
            >
              بازگشت به برنامه
            </Link>
          </div>
          <button type="button" onClick={signOut} className="mt-3 w-full text-center text-xs text-muted-foreground hover:underline">
            خروج از حساب
          </button>
        </div>
      </div>
    );
  }

  return (
    <div dir="rtl" className="signup-shell flex min-h-screen flex-col items-center justify-center bg-background px-4 py-8">
      <div className="mb-5 flex flex-col items-center gap-2">
        <div className="grid h-12 w-12 place-items-center rounded-2xl bg-gradient-primary shadow-elegant">
          <Receipt className="h-6 w-6 text-primary-foreground" />
        </div>
        <div className="text-center">
          <h1 className="text-2xl font-extrabold">{state.status === "pending" ? "خرید اشتراک کامیکس" : "تمدید اشتراک"}</h1>
          <div className="text-xs text-muted-foreground">حساب فعلی شما — <span dir="ltr">{username}</span></div>
        </div>
      </div>

      <div className="w-full max-w-xl space-y-5 rounded-3xl border border-border bg-card p-4 shadow-xl shadow-indigo-950/10 sm:p-7">
        <div className="rounded-2xl bg-indigo-950 p-4 text-white">
          <p className="font-bold leading-7">با تأیید پرداخت، در وب یا اپ وارد حساب خود شوید.</p>
          <a href="/kamali-accounting.apk" download className="mt-2 inline-flex items-center gap-2 rounded-md py-1 font-semibold text-cyan-200 underline underline-offset-4">
            <Download size={18} /> دانلود مستقیم اپ اندروید
          </a>
        </div>
        {isActive && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs leading-6 text-emerald-700 dark:text-emerald-400">
            {daysLeft > 0 ? (
              <>
                اشتراک فعلی شما <strong>{daysLeft.toLocaleString("fa-IR")} روز</strong> دیگر اعتبار دارد. مدت پلن جدید
                <strong> به همین باقی‌مانده اضافه</strong> می‌شود.
              </>
            ) : (
              <>اشتراک شما فعال است؛ با تمدید، مدت جدید به اعتبار فعلی اضافه می‌شود.</>
            )}
          </div>
        )}

        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">انتخاب پلن جدید</label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {visiblePlans.map((p) => {
              const cfg = plansCfg[p];
              const orig = cfg.price;
              const final = effectivePrice(cfg, Date.now());
              const off = isDiscountActive(cfg, Date.now());
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPlan(p)}
                  className={`relative flex flex-col items-center gap-1 rounded-xl border p-2.5 text-xs ${
                    plan === p ? "border-primary bg-primary/5" : "border-border bg-background hover:bg-accent"
                  }`}
                >
                  <span className="font-semibold">{PLAN_LABEL[p]}</span>
                  <span className="text-[10px] opacity-80">{PLAN_DURATION_LABEL[p]}</span>
                  {off ? (
                    <span className="flex flex-col items-center leading-tight">
                      <span className="text-[10px] text-muted-foreground line-through">{formatToman(orig)}</span>
                      <span className="text-[10px] font-bold text-rose-600">{formatToman(final)}</span>
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-primary">{formatToman(orig)}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {orders.filter(o=>!o.paid_at).map(o=> <div key={o.id} className="rounded-xl border p-3 text-sm">
          {PLAN_LABEL[o.plan]} · {formatToman(o.amount_rial/10)} · {o.signup_requests?.status==="rejected" ? "رسید رد شده" : o.receipt_id ? "رسید در انتظار بررسی مدیر" : "پرداخت تکمیل نشده"}
          {o.track_id && <button type="button" disabled={loading} className="block text-primary" onClick={async()=>{
            setLoading(true);
            try {
              if(await checkPayment({data:{track:String(o.track_id)}})) location.assign("/?checkout=success");
              else {orderKey.current={key:[account,o.plan,o.amount_rial/10].join("/"),id:o.id};setPlan(o.plan);setMethod("manual");setError("هنوز پرداخت تأیید نشده است. اگر وجه از حساب شما کسر شده، قبل از پرداخت مجدد آن را پیگیری کنید.");}
            } catch {setError("پیگیری پرداخت ممکن نشد. دوباره تلاش کنید.");}
            finally {setLoading(false);}
          }}>پیگیری پرداخت</button>}
        </div>)}
        {ready && <p className="text-sm">پایان اشتراک پس از تأیید: {new Date(Math.max(Date.now(),endMs || 0)+plansCfg[plan].duration_minutes*60000).toLocaleDateString("fa-IR")}</p>}
        <fieldset className="grid gap-2"><legend className="mb-2 font-semibold">روش پرداخت</legend>
          {(["online","manual"] as const).map(m=><label key={m} className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 has-checked:border-primary has-checked:bg-primary/5">
            <input type="radio" name="payment" checked={method===m} onChange={()=>{setMethod(m);setError("");}}/>
            <span>{m==="online"?"درگاه پرداخت مستقیم":"کارت‌به‌کارت و ارسال رسید"}
              <small className="mt-1 block text-muted-foreground">{m==="online"?"فعال‌سازی خودکار پس از پرداخت":"فعال‌سازی پس از بررسی رسید توسط مدیر"}</small></span></label>)}
        </fieldset>
        {method === "manual" && <>
        <div className="rounded-2xl border border-dashed border-primary/40 bg-primary/5 p-4">
          <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-primary">
            <CreditCard className="h-4 w-4" />
            شماره کارت جهت واریز
          </div>
          <div className="flex items-center justify-between gap-2">
            <div dir="ltr" className="text-lg font-bold tracking-wider">{card.card_number || "—"}</div>
            <button type="button" onClick={copyCard} className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-background hover:bg-accent">
              {copied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
            </button>
          </div>
          {(card.card_holder || card.bank_name) && (
            <div className="mt-2 text-xs text-muted-foreground">
              {card.card_holder && <span>به نام {card.card_holder}</span>}
              {card.card_holder && card.bank_name && <span> — </span>}
              {card.bank_name && <span>{card.bank_name}</span>}
            </div>
          )}
        </div>

        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            عکس رسید پرداخت {!receiptNote(receiptRef, receiptDate, receiptTime) && <span className="text-destructive">*</span>}
          </label>
          {receiptPreview ? (
            <div className="relative rounded-xl border border-border bg-background p-2">
              <img src={receiptPreview} alt="رسید" className="mx-auto max-h-48 rounded-lg object-contain" />
              <button type="button" onClick={() => { setReceiptFile(null); setReceiptPreview(null); if (fileRef.current) fileRef.current.value = ""; }}
                className="absolute left-2 top-2 grid h-7 w-7 place-items-center rounded-lg bg-background/90 text-destructive">
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : receiptFile ? (
            <div className="relative flex items-center justify-between gap-2 rounded-xl border border-border bg-background p-3 text-xs">
              <span className="truncate text-muted-foreground">✅ فایل انتخاب شد: {receiptFile.name}</span>
              <button type="button" onClick={() => { setReceiptFile(null); setReceiptPreview(null); if (fileRef.current) fileRef.current.value = ""; }}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-destructive hover:bg-destructive/10">
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="receipt-pick flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed py-6 text-xs hover:border-primary hover:text-primary"
            >
              <span className="receipt-pick-shine" aria-hidden="true" />
              <span className="receipt-pick-icon" aria-hidden="true">
                <span className="receipt-pick-ring" />
                <span className="receipt-pick-ring receipt-pick-ring--2" />
                <Upload className="h-5 w-5" />
              </span>
              <span className="receipt-pick-label">برای انتخاب عکس رسید کلیک کنید</span>
              <span className="text-[10px] opacity-70">عکس به‌صورت خودکار فشرده می‌شود</span>
            </button>
          )}
          {/* accept عمداً محدود نشده — دقیقاً مثل صفحه‌ی ثبت‌نام (HEIC/PDF) */}
          <input
            ref={fileRef}
            type="file"
            className="hidden"
            onChange={(e) => void onPickFile(e.target.files?.[0] || null)}
          />
        </div>

        {/* جایگزین متنی رسید — دقیقاً مثل صفحه‌ی ثبت‌نام */}
        {!receiptFile && (
          <div className="space-y-2 rounded-xl border border-dashed border-border bg-muted/30 p-3">
            <div className="text-[11px] leading-6 text-muted-foreground">
              عکس رسید ندارید؟ به‌جای آن <strong>کد پیگیری تراکنش</strong> و{" "}
              <strong>تاریخ واریز</strong> و <strong>ساعت و دقیقه‌ی دقیق واریز</strong> را
              بنویسید تا مدیر بتواند تراکنش شما را دقیق تطبیق دهد و تایید کند.
            </div>
            <div className="space-y-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-muted-foreground">کد پیگیری/ارجاع تراکنش</label>
                <input
                  value={receiptRef}
                  onChange={(e) => setReceiptRef(e.target.value)}
                  placeholder="مثلاً: 123456789"
                  dir="ltr"
                  className="w-full rounded-xl border border-input bg-background px-3 py-2.5 text-sm outline-none focus:border-primary"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-muted-foreground">تاریخ واریز</label>
                <JalaliDateSelect value={receiptDate} onChange={setReceiptDate} />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-muted-foreground">ساعت و دقیقه واریز (الزامی)</label>
                <TimeSelect value={receiptTime} onChange={setReceiptTime} required />
              </div>
            </div>
          </div>
        )}

        <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-border bg-background px-3 py-2.5 text-sm">
          <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} className="h-4 w-4 accent-primary" />
          <span>پرداخت را انجام دادم ✅</span>
        </label>

        </>}
        {error && <div className="rounded-xl bg-destructive/10 px-3 py-2.5 text-xs text-destructive">{error}</div>}

        <button type="button" onClick={handleSubmit} disabled={loading || !ready || !visiblePlans.includes(plan)}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-60">
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}
          {method === "online" ? "پرداخت آنلاین " + formatToman(displayedPrice) : "ثبت رسید برای بررسی"}
          <ArrowRight className="h-4 w-4 rotate-180" />
        </button>

        <button type="button" onClick={signOut} className="w-full text-center text-xs text-muted-foreground hover:underline">
          خروج از حساب
        </button>
      </div>
    </div>
  );
}