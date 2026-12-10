import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { useState, useEffect } from "react";
import { supabase } from "@/lib/supabase";
import { openCheckoutAccount, getPublicSettings } from "@/lib/auth.functions";
import { checkoutPhone } from "@/lib/checkout-phone";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import { clientTurnstileSiteKey } from "@/lib/turnstile";

const REGISTER_URL = "https://kamixapp.ir/register";

export const Route = createFileRoute("/register")({
  validateSearch: (q: Record<string, unknown>): { plan?: string } =>
    typeof q.plan === "string" ? { plan: q.plan } : {},
  head: () => ({
    meta: [
      { title: "ثبت‌نام KAMIX (کامیکس) — حسابداری فروشگاهی رایگان" },
      {
        name: "description",
        content:
          "در KAMIX (کامیکس) ثبت‌نام کنید: حسابداری فروشگاهی، صدور فاکتور، انبار و اسکن بارکد روی موبایل. پس از ثبت‌نام، APK اندروید را دریافت کنید.",
      },
      {
        name: "keywords",
        content: "ثبت‌نام کامیکس, حسابداری کامیکس, اپلیکیشن حسابداری اندروید, فاکتور موبایل",
      },
      { property: "og:url", content: REGISTER_URL },
      { property: "og:title", content: "ثبت‌نام KAMIX (کامیکس) — حسابداری فروشگاهی رایگان" },
      {
        property: "og:description",
        content:
          "در KAMIX (کامیکس) ثبت‌نام کنید: حسابداری فروشگاهی، صدور فاکتور، انبار و اسکن بارکد روی موبایل.",
      },
      { property: "og:type", content: "website" },
    ],
    links: [{ rel: "canonical", href: REGISTER_URL }],
  }),
  headers: () => ({
    "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
    Vary: "Accept, Accept-Encoding",
  }),
  component: RegisterPage,
});

function RegisterPage() {
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [siteKey, setSiteKey] = useState(clientTurnstileSiteKey);
  const [token, setToken] = useState("");
  const [reset, setReset] = useState(0);
  const checkout = () => {
    const plan = new URLSearchParams(location.search).get("plan") || "";
    location.assign("/renew" + (/^(1|3|6|12)month$/.test(plan) ? "?plan=" + plan : ""));
  };
  useEffect(() => {
    void getPublicSettings()
      .then((s) => setSiteKey(s.turnstile_site_key || ""))
      .catch(() => {});
    void supabase.auth.getSession().then(({ data }) => {
      if (data.session) checkout();
    });
  }, []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await openCheckoutAccount({
        data: { phone: checkoutPhone(phone), password, token },
      });
      const saved = await supabase.auth.setSession({
        access_token: result.access_token,
        refresh_token: result.refresh_token,
      });
      if (saved.error) throw saved.error;
      checkout();
    } catch (e) {
      setError(e instanceof Error ? e.message : "ساخت حساب ممکن نشد.");
      setToken("");
      setReset((v) => v + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main dir="rtl" className="signup-shell grid min-h-svh place-items-center px-3 py-5 sm:px-6 sm:py-12">
      <div className="grid w-full max-w-4xl overflow-hidden rounded-[2rem] border border-border bg-card shadow-2xl shadow-indigo-950/10 md:grid-cols-2">
        <header className="signup-intro">
          <div className="relative z-10 flex items-center gap-3 font-bold">
            <img src="/favicon.png" width="40" height="40" alt="" className="rounded-xl" />
            حسابداری کامیکس
          </div>
          <h1 className="relative z-10 mt-6 text-2xl font-black leading-relaxed sm:text-3xl md:mt-12">
            بعد از ثبت‌نام، لینک دانلود مستقیم اپ اندروید را دریافت می‌کنید.
          </h1>
          <p className="relative z-10 mt-2 text-lg font-bold leading-relaxed text-cyan-100">
            با فعال‌سازی اشتراک، روی وب یا در اپ شروع کنید.
          </p>
          <div aria-hidden="true" className="signup-chart">
            {[28, 46, 37, 61, 54, 80, 71, 96].map(height => (
              <span key={height} style={{ height: height + "%" }} />
            ))}
          </div>
        </header>
        <form onSubmit={submit} className="min-w-0 space-y-5 px-4 py-6 sm:p-9 md:self-center">
          <h2 className="text-2xl font-extrabold">ساخت حساب کاربری</h2>
          <div>
            <label htmlFor="signup-phone" className="mb-2 block font-semibold">شماره موبایل</label>
            <input id="signup-phone" type="tel" dir="ltr" autoComplete="username" required
              placeholder="0912 345 6789" value={phone} onChange={(e) => setPhone(e.target.value)}
              className="signup-input" />
          </div>
          <div>
            <label htmlFor="signup-password" className="mb-2 block font-semibold">رمز عبور</label>
            <div className="relative">
              <input id="signup-password" type={show ? "text" : "password"} autoComplete="new-password"
                dir="ltr" required minLength={8} value={password} aria-describedby="signup-password-hint"
                onChange={(e) => setPassword(e.target.value)} className="signup-input pr-12" />
              <button type="button" aria-label={show ? "پنهان کردن رمز" : "نمایش رمز"}
                onClick={() => setShow(!show)} className="absolute inset-y-0 right-0 grid w-12 place-items-center rounded-xl text-muted-foreground">
                {show ? <EyeOff size={19} /> : <Eye size={19} />}
              </button>
            </div>
            <small id="signup-password-hint" className="mt-2 block text-muted-foreground">حداقل ۸ کاراکتر شامل حرف و عدد</small>
          </div>
          {siteKey && <TurnstileWidget siteKey={siteKey} onToken={setToken} resetSignal={reset} />}
          {error && <p role="alert" className="text-destructive">{error}</p>}
          <button disabled={busy || Boolean(siteKey && !token)}
            className="flex min-h-12 w-full items-center justify-center gap-3 rounded-xl bg-indigo-700 px-3 py-3 font-bold text-white hover:bg-indigo-800 disabled:opacity-60">
            {busy ? "در حال بررسی…" : "ادامه و انتخاب اشتراک"}
            <ArrowLeft size={18} />
          </button>
          <p className="text-center text-sm text-muted-foreground">حساب دارید؟{" "}
            <Link to="/login" className="font-bold text-primary underline-offset-4 hover:underline">وارد شوید</Link>
          </p>
        </form>
      </div>
    </main>
  );
}
