import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useAuth } from "@/lib/AuthContext";
import { ScanLine, Package, Receipt, History, Settings, LogOut, BarChart3, Users, WifiOff, CloudOff, UtensilsCrossed, GraduationCap, ListChecks, Wallet, Coins, Bell, LayoutGrid, LayoutTemplate, Boxes, X, DatabaseBackup, HelpCircle, Factory, CalendarX, Stethoscope } from "lucide-react";
import type { ReactNode } from "react";
import { settings, students as studentsStore, studentStatus, reminders as remindersStore, dueReminderCount, useSyncState, formatJalaliDateTime } from "@/lib/store";
import { useOnlineStatus } from "@/lib/online-status";
import { RegisterButton } from "./RegisterButton";
import { GlobalSearch } from "@/components/GlobalSearch";
import { UserMenu } from "@/components/UserMenu";
import { DueAlertsDialog } from "@/components/DueAlertsDialog";
import { SmartAssistant } from "@/components/SmartAssistant";
import { OnboardingTour } from "@/components/OnboardingTour";
import { ApkWelcomeDialog } from "@/components/ApkWelcomeDialog";
import { BackupReminderDialog } from "@/components/BackupReminderDialog";
import { useSubscriptionAccess } from "@/components/SubscriptionAccess";
import { isAppSession, isSubscriptionReadOnly } from "@/lib/subscription-access";
import {
  syncReminderNotifications,
  takeCompletedReminderIds,
  takeWidgetOpenRoute,
} from "@/lib/reminder-notifications";
import { useState, useEffect } from "react";

// «انجام شد» روی نوتیف گوشی که هنوز اعمال نشده — شناسه → زمان دریافت
const PENDING_REMINDER_DONE_KEY = "acc.pendingReminderDone.v1";
const PENDING_REMINDER_DONE_TTL_MS = 7 * 86_400_000;

function readPendingReminderDone(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PENDING_REMINDER_DONE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    const out: Record<string, number> = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, at] of Object.entries(parsed as Record<string, unknown>)) {
        if (id && typeof at === "number" && Number.isFinite(at)) out[id] = at;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingReminderDone(map: Record<string, number>) {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(PENDING_REMINDER_DONE_KEY);
    else localStorage.setItem(PENDING_REMINDER_DONE_KEY, JSON.stringify(map));
  } catch {
    /* noop */
  }
}

const nav = [
  { to: "/",          label: "فاکتور",   icon: Receipt,  settingKey: null },
  { to: "/invoices",  label: "فاکتورها", icon: ListChecks, settingKey: null },
  { to: "/scan",      label: "اسکن",     icon: ScanLine, settingKey: null },
  { to: "/products",  label: "محصولات",  icon: Package,  settingKey: null },
  { to: "/inventory", label: "انبار",    icon: Boxes,    settingKey: "trackInventory" },
  { to: "/menu",      label: "منو",      icon: UtensilsCrossed, settingKey: "showMenuFeature" },
  { to: "/customers", label: "مشتریان",  icon: Users,    settingKey: null },
  { to: "/expenses",  label: "هزینه‌ها", icon: Wallet,   settingKey: null },
  { to: "/reminders", label: "یادآوری",  icon: Bell,     settingKey: "showRemindersFeature" },
  { to: "/students",  label: "هنرجویان", icon: GraduationCap, settingKey: "showStudentsFeature" },
  { to: "/gold",      label: "طلا",      icon: Coins,    settingKey: "showGoldFeature" },
  { to: "/production", label: "تولید",    icon: Factory,  settingKey: "showProductionFeature" },
  { to: "/history",   label: "تاریخچه",  icon: History,  settingKey: null },
  { to: "/reports",   label: "گزارش",    icon: BarChart3, settingKey: null },
  { to: "/invoice-design", label: "طراح فاکتور", icon: LayoutTemplate, settingKey: null },
  { to: "/backup",    label: "پشتیبان‌گیری", icon: DatabaseBackup, settingKey: null },
  { to: "/data-health", label: "سلامت داده‌ها", icon: Stethoscope, settingKey: null },
  { to: "/settings",  label: "تنظیمات",  icon: Settings, settingKey: null },
] as const;

/** فقط پرکاربردترین بخش‌ها همیشه در نوار پایین دیده می‌شوند؛ بقیه داخل «بیشتر». */
const PRIMARY_PATHS = ["/", "/products", "/invoices", "/customers"] as const;
const WRITE_NAV_PATHS = new Set(["/scan", "/voice", "/voice-products", "/quick-add", "/production"]);

export function Layout({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const [appSettings] = settings.useAll();
  const shopName = appSettings.shopName || "کمالی";
  const visibleNav = nav.filter((item) => {
    if (item.settingKey === null) return true;
    // «یادآوری‌ها» به‌صورت پیش‌فرض فعال است — فقط با غیرفعال‌سازی صریح در تنظیمات پنهان می‌شود
    if (item.settingKey === "showRemindersFeature" || item.settingKey === "trackInventory") {
      return appSettings[item.settingKey] !== false;
    }
    return !!appSettings[item.settingKey];
  });
  const { state, signOut, needsSignIn, signInAgain } = useAuth();
  const { requireActive } = useSubscriptionAccess();
  const [studentsList] = studentsStore.useAll();
  const [remindersList] = remindersStore.useAll();
  const studentsDueCount = studentsList.filter((s) => {
    const st = studentStatus(s);
    return st === "overdue" || st === "due-today";
  }).length;
  const remindersDueCount = dueReminderCount(remindersList);
  const { isOnline, lastSyncedAt, isCapacitorApp } = useOnlineStatus();
  // وضعیت همگام‌سازی ابری — فقط وقتی واقعاً شکست خورده هشدار نشان داده می‌شود
  const sync = useSyncState();
  const loggedIn = isAppSession(state);
  const readOnly = isSubscriptionReadOnly(state);
  const syncFailed = sync.failed && sync.pending > 0 && loggedIn;
  const [moreOpen, setMoreOpen] = useState(false);
  const [tourReplay, setTourReplay] = useState(0);
  useEffect(() => { setMoreOpen(false); }, [pathname]);

  // نوتیفیکیشن سیستم‌عامل فقط روی APK (پل KamaliReminders). سایت no-op است.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const enabled = loggedIn && appSettings.showRemindersFeature !== false;
      syncReminderNotifications(enabled ? remindersList : [], enabled);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [loggedIn, remindersList, appSettings.showRemindersFeature]);

  // دکمهٔ «انجام شد» روی بنر گوشی — وقتی برنامه باز است یا باز می‌شود اعمال می‌شود.
  useEffect(() => {
    if (!loggedIn) return;
    const apply = () => {
      // شناسه‌ای که از پل گوشی برداشته شده ولی هنوز اعمال نشده (یادآوری هنوز از ابر
      // نرسیده یا ذخیره ممکن نبوده) گم نمی‌شود و در نوبت‌های بعد دوباره امتحان می‌شود.
      // قبلاً همین شناسه دور ریخته می‌شد و یادآوریِ «انجام شد» خورده دوباره نمایش داده می‌شد.
      const pending = readPendingReminderDone();
      const now = Date.now();
      let changed = false;
      for (const id of takeCompletedReminderIds()) {
        if (!(id in pending)) {
          pending[id] = now;
          changed = true;
        }
      }
      for (const [id, since] of Object.entries(pending)) {
        let ok = false;
        try {
          ok = remindersStore.markDone(id);
        } catch {
          ok = false;
        }
        if (ok || now - since > PENDING_REMINDER_DONE_TTL_MS) {
          delete pending[id];
          changed = true;
        }
      }
      if (changed) writePendingReminderDone(pending);
      // ویجت صفحهٔ اصلی (فقط APK جدید): ضربه روی ویجت → صفحهٔ یادآوری‌ها
      const route = takeWidgetOpenRoute();
      if (route) {
        try {
          void navigate({ to: route });
        } catch {
          /* نادیده */
        }
      }
    };
    apply();
    const poll = window.setInterval(apply, 2500);
    const onVis = () => {
      if (document.visibilityState === "visible") apply();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loggedIn, navigate]);

  return (
    <div
      className="min-h-[100svh] bg-background"
      style={{ paddingBottom: "calc(7rem + var(--safe-bottom))" }}
    >
      <header className="pt-safe sticky top-0 z-30 border-b border-border/60 bg-background/85 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {pathname === "/" && loggedIn && <RegisterButton />}
            <Link to="/" className="flex min-w-0 items-center gap-2">
              {(pathname !== "/" || !loggedIn) && (
                <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-primary text-primary-foreground shadow-elegant">
                  <Receipt className="h-5 w-5" />
                </div>
              )}
              <div className="min-w-0 leading-tight">
                <div className="truncate text-base font-bold kamali-brand">{shopName}</div>
                <div className="text-[11px] text-muted-foreground">KAMIX</div>
              </div>
            </Link>
          </div>
          <div className="flex items-center gap-1.5">
            {loggedIn && !readOnly && (
              <button
                type="button"
                onClick={() => setTourReplay((n) => n + 1)}
                className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent"
                title="راهنمای شروع کار"
                aria-label="راهنمای شروع کار"
              >
                <HelpCircle className="h-4 w-4" />
              </button>
            )}
            <GlobalSearch />
            <UserMenu />
            {state.status === "authenticated" && state.isAdmin && (
              <Link
                to="/admin"
                className="rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent"
              >
                پنل ادمین
              </Link>
            )}
            {loggedIn && (
              <button
                onClick={signOut}
                className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent"
                title="خروج"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Offline banner */}
      {!isOnline && (
        <div
          className="sticky z-20 flex items-center justify-center gap-2 bg-amber-500 px-4 py-2 text-xs font-semibold text-white"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          {isCapacitorApp ? (
            <span>
              آفلاین هستید — اطلاعات ممکن است قدیمی باشند
              {lastSyncedAt
                ? ` (آخرین به‌روزرسانی: ${formatJalaliDateTime(lastSyncedAt)})`
                : ""}
            </span>
          ) : (
            <span>آفلاین — داده‌ها روی دستگاه ذخیره می‌شوند و پس از اتصال همگام‌سازی خواهند شد</span>
          )}
        </div>
      )}

      {/* نشست سرور این دستگاه برقرار نیست: همگام‌سازی خاموش است و نباید بی‌صدا بماند */}
      {isOnline && state.status === "offline-cached" && needsSignIn && (
        <div
          className="sticky z-20 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-destructive px-4 py-2 text-xs font-semibold text-destructive-foreground"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <span className="flex items-center gap-2">
            <CloudOff className="h-3.5 w-3.5 shrink-0" />
            ارتباط این دستگاه با حساب قطع شده است؛ تغییرات روی سرور ذخیره نمی‌شود و اطلاعات
            دستگاه‌های دیگر به این دستگاه نمی‌رسد. اطلاعات همین دستگاه محفوظ می‌ماند.
          </span>
          <button
            type="button"
            onClick={signInAgain}
            className="rounded-md bg-background px-3 py-1 text-xs font-bold text-foreground"
          >
            ورود دوباره
          </button>
        </div>
      )}
      {isOnline && state.status === "offline-cached" && !needsSignIn && (
        <div
          className="sticky z-20 flex items-center justify-center gap-2 bg-amber-500 px-4 py-2 text-xs font-semibold text-white"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <CloudOff className="h-3.5 w-3.5 shrink-0" />
          در حال اتصال دوباره به حساب… تغییرات فعلاً روی همین دستگاه ذخیره می‌شوند و پس از
          اتصال، خودکار همگام می‌شوند.
        </div>
      )}

      {/* هشدار همگام‌نشدن با سرور — خطای ذخیره هرگز بی‌صدا نمی‌ماند */}
      {isOnline && syncFailed && (
        <div
          className="sticky z-20 flex items-center justify-center gap-2 bg-destructive px-4 py-2 text-xs font-semibold text-destructive-foreground"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <CloudOff className="h-3.5 w-3.5 shrink-0" />
          ذخیره‌ی آخرین تغییرات روی سرور ناموفق بود — روی این دستگاه محفوظ است و تلاش
          مجدد ادامه دارد. تا رفع مشکل، از این دستگاه خارج نشوید.
        </div>
      )}

      {loggedIn && sync.localStorageFull && (
        <div
          className="sticky z-20 flex items-center justify-center gap-2 bg-destructive px-4 py-2 text-xs font-semibold text-destructive-foreground"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <CloudOff className="h-3.5 w-3.5 shrink-0" />
          حافظهٔ این دستگاه پر است؛ تغییرات تازه فقط روی سرور ذخیره می‌شوند. تا رفع مشکل اینترنت را
          وصل نگه دارید و برنامه را نبندید (از «پشتیبان‌گیری» هم یک نسخه بگیرید).
        </div>
      )}

      {readOnly && (
        <div
          className="sticky z-20 flex items-center justify-center gap-2 bg-red-600 px-4 py-2 text-xs font-semibold text-white"
          style={{ top: "calc(57px + var(--safe-top))" }}
        >
          <CalendarX className="h-3.5 w-3.5 shrink-0" />
          اشتراک تمام شده — سوابق، چاپ و اکسل آزاد است؛ ثبت کار جدید پس از تمدید
        </div>
      )}

      <main className="mx-auto max-w-3xl px-4 py-5">{children}</main>

      {/* پاپ‌آپ سررسید یادآوری و موعد تسویه مشتریان بدهکار */}
      {loggedIn && (
        <DueAlertsDialog includeReminders={appSettings.showRemindersFeature !== false} />
      )}

      {/* دستیار هوشمند صوتی — دکمه‌ی شناور + شیت پایین (کاملاً محلی، بدون AI/API) */}
      {loggedIn && !readOnly && <SmartAssistant />}

      {/* دانلود اپ برای تازه‌ثبت‌نام در سایت — قبل از تور آموزش */}
      {loggedIn && !readOnly && <ApkWelcomeDialog />}
      {/* تور شروع کار — لایه‌ی spotlight روی UI موجود، بدون تغییر منطق صفحات */}
      {loggedIn && !readOnly && <OnboardingTour replayNonce={tourReplay} />}

      {loggedIn && <BackupReminderDialog />}

      {(() => {
        const badgeFor = (to: string) =>
          to === "/students" ? studentsDueCount : to === "/reminders" ? remindersDueCount : 0;
        const primary = visibleNav.filter((i) => (PRIMARY_PATHS as readonly string[]).includes(i.to));
        const overflow = visibleNav.filter((i) => !(PRIMARY_PATHS as readonly string[]).includes(i.to));
        const overflowBadge = overflow.reduce((s, i) => s + badgeFor(i.to), 0);
        const overflowActive = overflow.some((i) => i.to === pathname);
        return (
          <>
            {/* شیت «بیشتر» — بقیه‌ی بخش‌ها بدون شلوغ کردن نوار پایین */}
            {moreOpen && (
              <div
                className="fixed inset-0 z-40 bg-foreground/40 backdrop-blur-[2px]"
                onClick={() => setMoreOpen(false)}
              >
                <div
                  className="absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-border bg-card p-4 shadow-elegant"
                  style={{ paddingBottom: "calc(6.5rem + var(--safe-bottom))" }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-sm font-bold">بخش‌های دیگر</h2>
                    <button
                      onClick={() => setMoreOpen(false)}
                      className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-secondary"
                      aria-label="بستن"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="mx-auto grid max-w-3xl grid-cols-4 gap-2">
                    {overflow.map(({ to, label, icon: Icon }) => {
                      const active = pathname === to;
                      const badgeCount = badgeFor(to);
                      return (
                        <Link
                          key={to}
                          to={to}
                          onClick={(e) => {
                            if (WRITE_NAV_PATHS.has(to) && !requireActive()) {
                              e.preventDefault();
                              return;
                            }
                            setMoreOpen(false);
                          }}
                          className={`relative flex flex-col items-center gap-1.5 rounded-2xl border p-3 text-[11px] transition ${
                            active
                              ? "border-primary bg-primary/10 font-semibold text-primary"
                              : "border-border bg-background text-muted-foreground hover:bg-accent"
                          }`}
                        >
                          <Icon className="h-5 w-5" />
                          <span className="truncate">{label}</span>
                          {badgeCount > 0 && (
                            <span className="absolute right-1.5 top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-500 px-1 text-[9px] font-bold text-white">
                              {badgeCount}
                            </span>
                          )}
                        </Link>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <nav className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-border/60 bg-background/95 backdrop-blur">
              <div
                className="mx-auto grid max-w-3xl grid-cols-5"
                style={{ paddingLeft: "var(--safe-left)", paddingRight: "var(--safe-right)" }}
              >
                {primary.map(({ to, label, icon: Icon }) => {
                  const active = pathname === to;
                  return (
                    <Link
                      key={to}
                      to={to}
                      className={`relative flex flex-col items-center gap-1 py-2.5 text-[11px] transition-colors ${
                        active ? "text-primary" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className={`h-5 w-5 ${active ? "scale-110" : ""} transition-transform`} />
                      <span className={active ? "font-semibold" : ""}>{label}</span>
                    </Link>
                  );
                })}
                <button
                  onClick={() => setMoreOpen((v) => !v)}
                  className={`relative flex flex-col items-center gap-1 py-2.5 text-[11px] transition-colors ${
                    moreOpen || overflowActive ? "text-primary" : "text-muted-foreground hover:text-foreground"
                  }`}
                  aria-label="بخش‌های بیشتر"
                >
                  <LayoutGrid className={`h-5 w-5 ${moreOpen || overflowActive ? "scale-110" : ""} transition-transform`} />
                  <span className={moreOpen || overflowActive ? "font-semibold" : ""}>بیشتر</span>
                  {overflowBadge > 0 && (
                    <span className="absolute right-2 top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-500 px-1 text-[9px] font-bold text-white">
                      {overflowBadge}
                    </span>
                  )}
                </button>
              </div>
            </nav>
          </>
        );
      })()}
    </div>
  );
}
