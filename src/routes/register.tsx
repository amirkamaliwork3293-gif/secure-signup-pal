import { createFileRoute, Link } from "@tanstack/react-router";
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
  const [recovery, setRecovery] = useState("");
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
      if (result.recovery) setRecovery(result.recovery);
      else checkout();
    } catch (e) {
      setError(e instanceof Error ? e.message : "ساخت حساب ممکن نشد.");
      setToken("");
      setReset((v) => v + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main dir="rtl" className="min-h-screen bg-background px-4 py-12">
      <form
        onSubmit={submit}
        className="mx-auto max-w-md space-y-5 rounded-3xl border bg-card p-6 shadow-card"
      >
        <h1 className="text-xl font-bold">
          {recovery ? "کد بازیابی حساب شما" : "شروع کار با کامیکس"}
        </h1>
        {recovery ? (
          <>
            <p>این کد یک‌بارمصرف را برای بازیابی رمز در جای امن ذخیره کنید.</p>
            <code dir="ltr" className="block select-all break-all rounded-xl bg-muted p-3">
              {recovery}
            </code>
            <button type="button" className="rg-cta" onClick={checkout}>
              کد را ذخیره کردم؛ انتخاب روش پرداخت
            </button>
          </>
        ) : (
          <>
            <p className="text-sm leading-7">
              با خرید اشتراک به حسابداری کامیکس در وب و اندروید دسترسی دارید. پس از تأیید پرداخت
              آنلاین وارد برنامه می‌شوید و می‌توانید اپ را هم دانلود کنید.
            </p>
            <label className="block">
              شماره موبایل
              <input
                type="tel"
                dir="ltr"
                autoComplete="username"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="rg-input"
              />
            </label>
            <label className="block">
              رمز عبور
              <input
                type={show ? "text" : "password"}
                autoComplete="new-password"
                dir="ltr"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="rg-input"
              />
              <small>حداقل ۸ کاراکتر شامل حرف و عدد</small>
            </label>
            <button type="button" className="text-sm text-primary" onClick={() => setShow(!show)}>
              {show ? "پنهان کردن رمز" : "نمایش رمز"}
            </button>
            {siteKey && (
              <TurnstileWidget siteKey={siteKey} onToken={setToken} resetSignal={reset} />
            )}
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            <button disabled={busy || Boolean(siteKey && !token)} className="rg-cta">
              {busy ? "در حال بررسی…" : "ادامه و انتخاب روش پرداخت"}
            </button>
            <Link to="/login" className="block text-center text-primary">
              قبلاً حساب ساخته‌ام؛ ورود
            </Link>
          </>
        )}
      </form>
    </main>
  );
}
