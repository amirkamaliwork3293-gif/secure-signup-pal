/**
 * AuthContext — session + profile + subscription expiry awareness.
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { resolveSupabaseUrl } from "@/integrations/supabase/public-config";
import type { Session } from "@supabase/supabase-js";
import { supabase, type UserProfile } from "@/lib/supabase";
import {
  setStorageScope,
  hydrateFromCloud,
  stopCloudSync,
  beginUserScope,
  flushPendingCloudWrites,
} from "@/lib/store";
import { isCapacitor } from "@/lib/isWebView";
import { isCapacitorOfflineReadOnly } from "@/lib/online-status";
import { clearUserOfflineCache } from "@/lib/offline-cache";
import { ONLINE_CONFIRMED_EVENT } from "@/lib/online-status-core";
import {
  classifyUserAccess,
  clearStaySignedIn,
  hasStoredAuthSession,
  pickProfileForSession,
  readStaySignedIn,
  shouldKeepExistingSession,
  shouldRestoreDeviceSession,
  shouldSyncOnAuthEvent,
  writeStaySignedIn,
} from "@/lib/auth-session";
import { keepLiveAdminRole } from "@/lib/account-isolation";

type AuthState =
  | { status: "loading" }
  | { status: "unauthenticated" }
  | { status: "expired"; username: string; profile: UserProfile; session: Session }
  | { status: "offline-cached"; username: string; profile: UserProfile; userId: string }
  | { status: "pending"; username: string }
  | { status: "rejected"; username: string }
  | { status: "authenticated"; session: Session; profile: UserProfile; isAdmin: boolean };

type AuthContextValue = {
  state: AuthState;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  /**
   * نشست سرور این دستگاه باطل شده و فقط با ورود دوباره برمی‌گردد. تا آن موقع برنامه با
   * دادهٔ روی دستگاه کار می‌کند ولی هیچ چیز همگام نمی‌شود.
   */
  needsSignIn: boolean;
  /** رفتن به صفحهٔ ورود بدون پاک شدن دادهٔ (حتی ذخیره‌نشدهٔ) روی این دستگاه */
  signInAgain: () => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const UNSYNCED_SIGN_OUT_MESSAGE =
  "بعضی از تغییرات شما هنوز روی سرور ذخیره نشده‌اند (احتمالاً اینترنت قطع است).\n\n" +
  "اگر الان خارج شوید، این تغییرات روی همین دستگاه می‌مانند و دفعهٔ بعد که با همین حساب " +
  "وارد شوید ذخیره می‌شوند؛ ولی تا آن موقع روی دستگاه‌های دیگر دیده نمی‌شوند.\n\n" +
  "برای اطمینان: «انصراف» را بزنید، اینترنت را وصل کنید و چند ثانیه بعد دوباره خارج شوید.\n\n" +
  "با این حال خارج می‌شوید؟";

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}

// ── Offline profile cache ────────────────────────────────────────────────────
// Supabase stores the session token in localStorage, so getSession() works
// offline. The problem is the subsequent DB queries for profile and user_roles.
// We cache those after every successful load and fall back to cache when offline.

const profileCacheKey = (uid: string) => `auth_profile:${uid}`;

function saveProfileCache(uid: string, profile: UserProfile, isAdmin: boolean) {
  try {
    localStorage.setItem(profileCacheKey(uid), JSON.stringify({ profile, isAdmin }));
  } catch {}
}

function readProfileCache(uid: string): { profile: UserProfile; isAdmin: boolean } | null {
  try {
    const raw = localStorage.getItem(profileCacheKey(uid));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function toAuthState(session: Session, profile: UserProfile, isAdmin: boolean): AuthState {
  const kind = classifyUserAccess(profile, isAdmin);
  if (kind === "rejected") return { status: "rejected", username: profile.username };
  if (kind === "pending") return { status: "pending", username: profile.username };
  if (kind === "expired") {
    if (isAdmin) {
      return { status: "authenticated", session, profile, isAdmin: true };
    }
    try {
      if (!isCapacitorOfflineReadOnly()) {
        void supabase.from("profiles").update({ status: "expired" }).eq("id", session.user.id).lte("end_date", new Date().toISOString());
      }
    } catch {}
    return { status: "expired", username: profile.username, profile, session };
  }
  return { status: "authenticated", session, profile, isAdmin };
}

async function loadState(
  session: Session,
  prev?: { userId: string | null; isAdmin: boolean },
): Promise<AuthState> {
  beginUserScope(session.user.id);

  const skipNetwork = capacitorNetworkDown();
  if (!skipNetwork) {
    try {
      await Promise.race([
        hydrateFromCloud(session.user.id),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2800);
        }),
      ]);
    } catch {
      /* local store remains source of truth */
    }
  }

  let live: UserProfile | null = null;
  let liveIsAdmin = false;
  let roleQuerySucceeded = false;

  if (!skipNetwork) {
    try {
      const { data, error } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", session.user.id)
        .maybeSingle();

      if (!error && data) {
        live = data as UserProfile;
        try {
          const { data: roleRow, error: roleErr } = await supabase
            .from("user_roles")
            .select("role")
            .eq("user_id", session.user.id)
            .eq("role", "admin")
            .maybeSingle();
          if (!roleErr) {
            liveIsAdmin = !!roleRow;
            roleQuerySucceeded = true;
          }
        } catch {
          roleQuerySucceeded = false;
        }
        saveProfileCache(session.user.id, live, roleQuerySucceeded ? liveIsAdmin : false);
      }
    } catch {
      // شبکه/RLS — پایین‌تر از کش استفاده می‌شود. JWT معتبر را دور نمی‌اندازیم.
    }
  }

  const picked = pickProfileForSession({
    session: session.user,
    live,
    liveIsAdmin,
    cached: readProfileCache(session.user.id),
  });
  const isAdmin = keepLiveAdminRole({
    sameUser: Boolean(prev?.userId && prev.userId === session.user.id),
    previousIsAdmin: Boolean(prev?.isAdmin),
    roleQuerySucceeded,
    liveIsAdmin: picked.source === "live" ? liveIsAdmin : false,
  });
  writeStaySignedIn(session.user.id);
  return toAuthState(session, picked.profile, isAdmin);
}

function restoreDeviceAuth(): AuthState | null {
  const stayId = readStaySignedIn();
  if (!stayId) return null;
  const cached = readProfileCache(stayId);
  if (!cached || cached.profile.id !== stayId) return null;
  setStorageScope(stayId);
  const kind = classifyUserAccess(cached.profile, false);
  if (kind === "pending") return { status: "pending", username: cached.profile.username };
  if (kind === "rejected") return { status: "rejected", username: cached.profile.username };
  return {
    status: "offline-cached",
    username: cached.profile.username,
    profile: cached.profile,
    userId: stayId,
  };
}

function capacitorNetworkDown(): boolean {
  if (!isCapacitor()) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  return isCapacitorOfflineReadOnly();
}

function scopedUserId(state: AuthState): string | null {
  if (state.status === "authenticated" || state.status === "expired") return state.session.user.id;
  if (state.status === "offline-cached") return state.userId;
  return null;
}

function optimisticStateFromCache(session: Session): AuthState | null {
  const cached = readProfileCache(session.user.id);
  if (!cached || cached.profile.id !== session.user.id) return null;
  // نقش ادمین عمداً از کش نمی‌آید؛ localStorage قابل دستکاری است.
  return toAuthState(session, cached.profile, false);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // نکته‌ی مهم SEO: مقدار اولیه‌ی وضعیت عمداً "unauthenticated" است، نه "loading".
  // این کامپوننت هم روی سرور (SSR) و هم در اولین رندر کلاینت (پیش از اجرای
  // useEffect زیر) دقیقاً یک خروجی یکسان تولید می‌کند تا هیدریشن به‌هم نخورد.
  // نتیجه: صفحه‌ی اصلی برای گوگل‌بات و هر بازدیدکننده‌ای، همان لحظه‌ی اول،
  // محتوای واقعی صفحه‌ی معرفی (LandingPage) را نشان می‌دهد — نه یک اسپینر
  // خالی «در حال بررسی هویت...» که هیچ متنی برای ایندکس‌شدن نداشت.
  // برای کاربرانِ واقعاً واردشده، همین useEffect در چند صد میلی‌ثانیه‌ی اول
  // وضعیت را به authenticated اصلاح می‌کند؛ رفتار برنامه تغییری نمی‌کند.
  const [state, setState] = useState<AuthState>({ status: "unauthenticated" });
  const stateRef = useRef(state);
  stateRef.current = state;
  const explicitSignOutRef = useRef(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const syncSessionRef = useRef<((session: Session | null) => Promise<void>) | null>(null);

  const adoptNoSession = () => {
    if (explicitSignOutRef.current) {
      explicitSignOutRef.current = false;
      clearStaySignedIn();
      setStorageScope(null);
      setState({ status: "unauthenticated" });
      return;
    }
    const stayId = readStaySignedIn();
    if (
      shouldRestoreDeviceSession({
        hasLiveSession: false,
        explicitSignOut: false,
        stayUserId: stayId,
      })
    ) {
      const local = restoreDeviceAuth();
      if (local) {
        setNeedsSignIn(!hasStoredAuthSession(resolveSupabaseUrl()));
        setState(local);
        return;
      }
    }
    if (shouldKeepExistingSession("unauthenticated", stateRef.current.status, false, Boolean(stayId))) {
      return;
    }
    setStorageScope(null);
    setState({ status: "unauthenticated" });
  };

  const refreshProfile = async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) {
      adoptNoSession();
      return;
    }
    const cur = stateRef.current;
    const next = await loadState(session, {
      userId: scopedUserId(cur),
      isAdmin: cur.status === "authenticated" && cur.isAdmin,
    });
    if (shouldKeepExistingSession(next.status, stateRef.current.status, true, true)) {
      return;
    }
    setState(next);
  };

  useEffect(() => {
    let disposed = false;
    let revision = 0;

    const syncSession = async (session: Session | null) => {
      const currentRevision = ++revision;

      if (!session) {
        stopCloudSync();
        if (!disposed && currentRevision === revision) {
          adoptNoSession();
        }
        return;
      }

      // Avoid the loading flicker when the same user's session is re-emitted
      // (e.g. mobile WebView resumes after the native file picker closes —
      // Supabase fires SIGNED_IN again, which would otherwise unmount the
      // current page and discard the in-progress file selection / form state).
      const cur = stateRef.current;
      const sameUser =
        scopedUserId(cur) === session.user.id ||
        ((cur.status === "pending" || cur.status === "rejected") &&
          readProfileCache(session.user.id)?.profile.id === session.user.id);
      if (!disposed && currentRevision === revision && !sameUser) {
        const optimistic = optimisticStateFromCache(session);
        if (optimistic) {
          setStorageScope(session.user.id);
          setState(optimistic);
        } else {
          setState({ status: "loading" });
        }
      }

      const nextState = await loadState(session, {
        userId: scopedUserId(cur),
        isAdmin: cur.status === "authenticated" && cur.isAdmin,
      });
      if (!disposed && currentRevision === revision) {
        if (shouldKeepExistingSession(nextState.status, stateRef.current.status, true, true)) {
          return;
        }
        setState(nextState);
      }
    };

    syncSessionRef.current = syncSession;
    supabase.auth.getSession().then(({ data: { session } }) => {
      void syncSession(session);
    });

    let signedOutTimer: ReturnType<typeof setTimeout> | null = null;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      const cur = stateRef.current;
      const curId = scopedUserId(cur);
      if (event === "SIGNED_OUT") {
        if (signedOutTimer) clearTimeout(signedOutTimer);
        signedOutTimer = setTimeout(() => {
          signedOutTimer = null;
          void syncSession(null);
        }, 350);
        return;
      }
      if (signedOutTimer) {
        clearTimeout(signedOutTimer);
        signedOutTimer = null;
      }
      if (!shouldSyncOnAuthEvent(event, cur.status, curId, session?.user.id ?? null)) return;
      void syncSession(session);
    });

    const onOnline = () => {
      try {
        void supabase.auth.startAutoRefresh();
      } catch {
        /* noop */
      }
      void refreshProfile();
    };
    const onOffline = () => {
      try {
        void supabase.auth.stopAutoRefresh();
      } catch {
        /* noop */
      }
    };
    if (isCapacitor()) {
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      window.addEventListener(ONLINE_CONFIRMED_EVENT, onOnline);
      if (typeof navigator !== "undefined" && navigator.onLine === false) onOffline();
    }

    return () => {
      disposed = true;
      syncSessionRef.current = null;
      if (signedOutTimer) clearTimeout(signedOutTimer);
      subscription.unsubscribe();
      if (isCapacitor()) {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener(ONLINE_CONFIRMED_EVENT, onOnline);
      }
    };
  }, []);

  // ── برگشتن خودکار از حالت «فقط دادهٔ روی دستگاه» ──
  // وضعیت offline-cached یعنی برنامه باز است ولی نشست سرور نداریم؛ در این حالت
  // همگام‌سازی خاموش است. قبلاً (به‌جز هنگام وصل شدن اینترنت در اپ اندروید) هیچ چیز
  // دوباره نشست را امتحان نمی‌کرد: اگر هنگام باز شدن برنامه تازه‌سازی توکن یک بار جواب
  // نمی‌داد، آن دستگاه تا بارگذاری مجدد نه چیزی می‌فرستاد و نه چیزی می‌گرفت، بدون هیچ
  // پیامی. حالا تا برگشتن نشست، هر چند ثانیه و با هر برگشتن به برنامه دوباره تلاش می‌شود.
  const offlineCached = state.status === "offline-cached";
  useEffect(() => {
    if (!offlineCached) {
      setNeedsSignIn(false);
      return;
    }
    let cancelled = false;
    let busy = false;
    const attempt = async () => {
      if (cancelled || busy) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (capacitorNetworkDown()) return;
      busy = true;
      try {
        // اگر توکن منقضی شده باشد همین فراخوانی تازه‌سازی را هم امتحان می‌کند
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (cancelled) return;
        if (session) {
          setNeedsSignIn(false);
          await syncSessionRef.current?.(session);
          return;
        }
        // نشستی روی دستگاه نمانده (سرور آن را باطل کرده): فقط ورود دوباره کمک می‌کند
        setNeedsSignIn(!hasStoredAuthSession(resolveSupabaseUrl()));
      } catch {
        /* شبکه — دفعهٔ بعد */
      } finally {
        busy = false;
      }
    };
    const run = () => void attempt();
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    const first = window.setTimeout(run, 1500);
    const timer = window.setInterval(run, 20_000);
    window.addEventListener("online", run);
    window.addEventListener("focus", run);
    window.addEventListener(ONLINE_CONFIRMED_EVENT, run);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
      window.removeEventListener("online", run);
      window.removeEventListener("focus", run);
      window.removeEventListener(ONLINE_CONFIRMED_EVENT, run);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [offlineCached]);

  const signInAgain = () => {
    // دادهٔ این حساب (همراه تغییرات ذخیره‌نشده و نشانه‌هایشان) در حافظهٔ اسکوپ‌شدهٔ خودش
    // می‌ماند؛ ورود بعدی همین حساب آن‌ها را به سرور می‌فرستد.
    explicitSignOutRef.current = false;
    clearStaySignedIn();
    stopCloudSync();
    setStorageScope(null);
    setNeedsSignIn(false);
    setState({ status: "unauthenticated" });
  };

  const signOut = async () => {
    // قبلاً صف ذخیره بدون ارسال دور ریخته می‌شد و در اپ اندروید حافظهٔ محلی کاربر
    // (همراه تغییرات ذخیره‌نشده) پاک می‌شد: هر چه در چند ثانیهٔ آخر یا آفلاین ثبت
    // شده بود برای همیشه از بین می‌رفت. حالا اول ذخیره می‌کنیم.
    const synced = await flushPendingCloudWrites();
    if (!synced && typeof window !== "undefined" && !window.confirm(UNSYNCED_SIGN_OUT_MESSAGE)) {
      return;
    }
    explicitSignOutRef.current = true;
    clearStaySignedIn();
    const prev = stateRef.current;
    const prevId = scopedUserId(prev);
    stopCloudSync();
    await supabase.auth.signOut({ scope: "local" });
    // تغییرات ذخیره‌نشده روی همین دستگاه می‌مانند تا ورود بعدی همین حساب آن‌ها را بفرستد.
    if (isCapacitor() && prevId && synced) clearUserOfflineCache(prevId);
    setStorageScope(null);
    setState({ status: "unauthenticated" });
  };

  return (
    <AuthContext.Provider value={{ state, signOut, refreshProfile, needsSignIn, signInAgain }}>
      {children}
    </AuthContext.Provider>
  );
}
