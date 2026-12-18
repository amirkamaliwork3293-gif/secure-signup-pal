import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { useState, useEffect } from "react";
import { supabase } from "@/lib/supabase";
import { openCheckoutAccount, getPublicSettings } from "@/lib/auth.functions";
import { checkoutPhone } from "@/lib/checkout-phone";
import { AccountBrand, AccountField, AccountProgress, SubscriptionHeader } from "@/components/SubscriptionHeader";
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
          "در KAMIX (کامیکس) ثبت‌نام کنید: حسابداری فروشگاهی، صدور فاکتور، انبار و اسکن بارکد روی موبایل. پس از تأیید پرداخت، اپ اندروید را دریافت کنید.",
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
    <main dir="rtl" className="subscription-page">
      <div className="subscription-frame">
        <SubscriptionHeader title="ثبت‌نام" />
        <form onSubmit={submit} className="subscription-panel space-y-4">
          <AccountBrand />
          <h2 className="subscription-title">ساخت حساب کاربری</h2>
          <div>
            <label htmlFor="signup-phone" className="mb-2 block font-semibold">
              شماره موبایل
            </label>
            <AccountField kind="phone" filled={!!phone.trim()}>
              <input
                id="signup-phone"
                type="tel"
                dir="ltr"
                autoComplete="username"
                required
                placeholder="0912 345 6789"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="signup-input"
              />
            </AccountField>
          </div>
          <div>
            <label htmlFor="signup-password" className="mb-2 block font-semibold">
              رمز عبور
            </label>
            <AccountField kind="password" filled={!!password}>
              <input
                id="signup-password"
                type={show ? "text" : "password"}
                autoComplete="new-password"
                dir="ltr"
                required
                minLength={8}
                value={password}
                aria-describedby="signup-password-hint"
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="signup-input"
              />
              <button
                type="button"
                aria-label={show ? "پنهان کردن رمز" : "نمایش رمز"}
                onClick={() => setShow(!show)}
              >
                {show ? <EyeOff size={19} /> : <Eye size={19} />}
              </button>
            </AccountField>
            <small id="signup-password-hint" className="mt-2 block text-muted-foreground">
              حداقل ۸ کاراکتر شامل حرف و عدد
            </small>
          </div>
          {siteKey && <TurnstileWidget siteKey={siteKey} onToken={setToken} resetSignal={reset} />}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <div className="account-submit">
            <button disabled={busy || Boolean(siteKey && !token)} className="subscription-action">
              {busy ? "در حال بررسی…" : "ادامه و انتخاب اشتراک"}
              <ArrowLeft size={18} />
            </button>
          </div>
          <AccountProgress first={!!phone.trim()} second={!!password} />
          <p className="account-footer">
            حساب دارید؟{" "}
            <Link to="/login" className="font-bold text-primary underline-offset-4 hover:underline">
              وارد شوید
            </Link>
          </p>
        </form>
      </div>
    </main>
  );
}
