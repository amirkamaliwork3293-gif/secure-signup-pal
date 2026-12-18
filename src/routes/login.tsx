import { AccountBrand, AccountField, AccountProgress, SubscriptionHeader } from "@/components/SubscriptionHeader";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/lib/supabase";
import { verifyAdminLogin } from "@/lib/auth.functions";
import { LoginHelpDialog } from "@/components/LoginHelpDialog";
import { Eye, EyeOff, Loader2 } from "lucide-react";

import { checkoutPhone } from "@/lib/checkout-phone";

const LOGIN_URL = "https://kamixapp.ir/login";

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [
      { title: "ورود به KAMIX (کامیکس) — حسابداری فروشگاهی" },
      { name: "description", content: "وارد حساب KAMIX (کامیکس) شوید. سیستم حسابداری، فاکتور و انبار موبایل با اسکن بارکد." },
      { property: "og:url", content: LOGIN_URL },
      { property: "og:title", content: "ورود به KAMIX (کامیکس)" },
      { property: "og:description", content: "وارد حساب KAMIX (کامیکس) شوید. سیستم حسابداری، فاکتور و انبار موبایل." },
      { property: "og:type", content: "website" },
    ],
    links: [{ rel: "canonical", href: LOGIN_URL }],
  }),
  headers: () => ({
    "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
    Vary: "Accept, Accept-Encoding",
  }),
  component: LoginPage,
});

function toEmail(username: string) {
  return `${username.trim().toLowerCase()}@kamali.local`;
}

export function LoginPage({ adminMode = false }: { adminMode?: boolean } = {}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const navigate = useNavigate();
  const adminLogin = useServerFn(verifyAdminLogin);

  const handleSubmit = async () => {
    if (loading) return;
    setError("");
    const u = username.trim();
    if (!u || !password) {
      setError("یوزرنیم و رمز عبور را وارد کنید.");
      return;
    }

    setLoading(true);

    if (adminMode) {
      try {
        // رمز ادمین هرگز به Supabase فرستاده نمی‌شود. سرور اعتبارسنجی می‌کند
        // (با قفل پس از تلاش‌های ناموفق) و نشست آماده را برمی‌گرداند.
        // رمز حساب Supabase یک مقدار تصادفی است که در هر ورود عوض می‌شود، پس
        // کسی نمی‌تواند با دانستن ADMIN_PASSWORD مستقیماً signInWithPassword بزند.
        const res = await adminLogin({ data: { username: u, password } });
        const { error: err } = await supabase.auth.setSession({
          access_token: res.access_token,
          refresh_token: res.refresh_token,
        });
        if (err) {
          setError(err.message);
          setLoading(false);
          return;
        }
        navigate({ to: "/admin" });
      } catch (e: any) {
        setError(e?.message || "یوزرنیم یا رمز عبور ادمین اشتباه است.");
      }
      setLoading(false);
      return;
    }

    const connectionError = "ارتباط با سرویس ورود کامل نشد. چند لحظه بعد دوباره تلاش کنید.";
    try {
      const phone = checkoutPhone(u);
      const identifier = /^09\d{9}$/.test(phone) ? phone : u;
      let { error: err } = await supabase.auth.signInWithPassword({
        email: toEmail(identifier),
        password,
      });
      if (err?.message.includes("Invalid login") && identifier !== u) {
        // Older accounts may have a literal username that resembles a formatted phone number.
        ({ error: err } = await supabase.auth.signInWithPassword({ email: toEmail(u), password }));
      }
      if (err) {
        if (err.message.includes("Invalid login")) {
          setError("یوزرنیم یا رمز عبور اشتباه است.");
        } else {
          setError(
            err.name === "AuthRetryableFetchError" || /timeout|failed to fetch/i.test(err.message)
              ? connectionError
              : err.message,
          );
        }
        return;
      }
      await navigate({ to: "/" });
    } catch {
      setError(connectionError);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <main dir="rtl" className="subscription-page">
        <div className="subscription-frame">
          <SubscriptionHeader title={adminMode ? "ورود مدیر سیستم" : "ورود به حساب"} />
          <section className="subscription-panel space-y-4">
            <AccountBrand />
            <div>
              <h2 className="subscription-title">خوش برگشتید</h2>
              <p className="account-note">برای ورود، اطلاعات حساب خود را وارد کنید.</p>
            </div>
            <div>
              <label htmlFor="login-user">
                {adminMode ? "نام کاربری" : "شماره موبایل یا نام کاربری قبلی"}
              </label>
              <AccountField kind="user" filled={!!username.trim()}>
                <input
                  id="login-user"
                  className="signup-input"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
                  placeholder={adminMode ? "نام کاربری مدیر" : "شماره موبایل یا نام کاربری"}
                  dir="ltr"
                  autoComplete="username"
                />
              </AccountField>
            </div>
            <div>
              <div className="flex justify-between">
                <label htmlFor="login-password">رمز عبور</label>
                {!adminMode && <Link to="/forgot-password">فراموش کرده‌اید؟</Link>}
              </div>
              <AccountField kind="password" filled={!!password}>
                <input
                  id="login-password"
                  className="signup-input"
                  type={showPass ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
                  placeholder="••••••••"
                  dir="ltr"
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  aria-label={showPass ? "پنهان کردن رمز" : "نمایش رمز"}
                  onClick={() => setShowPass((v) => !v)}
                >
                  {showPass ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </AccountField>
            </div>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            <div className="account-submit">
              <button onClick={handleSubmit} disabled={loading} className="subscription-action">
                {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                ورود به سیستم
              </button>
            </div>
            <AccountProgress first={!!username.trim()} second={!!password} />
            {!adminMode && (
              <p className="account-footer">
                حساب ندارید؟ <Link to="/register">ثبت‌نام کنید</Link>
              </p>
            )}
          </section>
          <div className="text-center">
            <LoginHelpDialog />
          </div>
        </div>
      </main>
    </>
  );
}
