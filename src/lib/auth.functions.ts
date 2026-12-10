/**
 * Server functions for auth, signup requests, admin approvals, and settings.
 * All admin-only operations execute with the service role and verify caller role.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { DEFAULT_PLANS, normalizePlans, type PlansConfig } from "@/lib/plans";
import {
  auditLog,
  clearRateLimit,
  clientIp,
  enforceRateLimit,
  isLockedOut,
  tryConsumeRateLimit,
} from "@/lib/rate-limit.server";
import {
  SIGNUP_RATE_MESSAGE,
  passwordResetRateCaps,
  signupRateCaps,
  trialRateCaps,
} from "@/lib/rate-limit-utils";
import {
  getTurnstileSiteKey,
  assertTurnstileToken,
  isTurnstileConfigured,
} from "@/lib/turnstile.server";
import {
  isAuthUserAlreadyRegistered,
  missingSignupColumnFromError,
  publicSignupCreateUserError,
  publicSignupProfileError,
  shouldRetrySignupWithoutOptionalColumns,
  shouldReuseExistingAuthUser,
  SIGNUP_RETRY_LATER,
  stripSignupColumn,
} from "@/lib/signup-errors";
import {
  mergeSettingsKeepBoth,
  unionMergeById,
} from "@/lib/catalog-integrity";
import { missingUserDataColumnFromError, stripMissingUserDataColumn } from "@/lib/user-data-schema";
import { settleQuery } from "@/lib/settle-query";
import { isImageBytes } from "@/lib/image-bytes";
import {
  mergeAdminUsers,
  persianSearchVariants,
  phoneFromAuthUser,
  postgrestQuotedIlike,
  sanitizeAdminSearch,
  syntheticProfileFromAuth,
  traceMatchesQuery,
  usernameCandidates,
  usernameFromAuthUser,
  upsertListedUser,
  type AccountTrace,
  type AdminListedUser,
  type AuthListUser,
} from "@/lib/admin-users";

const PLAN_DURATION_MS = {
  trial: 60 * 60 * 1000,
  "1month": 30 * 24 * 60 * 60 * 1000,
  "3month": 90 * 24 * 60 * 60 * 1000,
  "6month": 180 * 24 * 60 * 60 * 1000,
  "12month": 365 * 24 * 60 * 60 * 1000,
} as const;
type Plan = keyof typeof PLAN_DURATION_MS;
const VALID_PLANS: Plan[] = ["trial", "1month", "3month", "6month", "12month"];
const PAID_PLANS: Plan[] = ["1month", "3month", "6month", "12month"];

// Admin credentials live in server-only env vars (ADMIN_USERNAME, ADMIN_PASSWORD).
// We only retain the canonical email here as a non-secret identifier.
const ADMIN_EMAIL = "amirkamali@kamali.local";

// getPublicSettings روی هر بازدید صفحه‌ی معرفی/ثبت‌نام/تمدید صدا زده می‌شود؛ در
// روزهای وایرال یعنی هزاران کوئری تکراری روی همان یک ردیف app_settings. نتیجه ۶۰
// ثانیه در حافظه‌ی همان نمونه‌ی سرور کش می‌شود تا فشار روی دیتابیس (Compute/Egress)
// پایین بماند. هر تغییر ادمین در تنظیمات، کش را فوراً باطل می‌کند.
let publicSettingsCache: { at: number; value: PublicSettings } | null = null;
const PUBLIC_SETTINGS_TTL_MS = 60_000;
type PublicSettings = {
  card_number: string;
  card_holder: string;
  bank_name: string;
  plans: PlansConfig;
};
function invalidatePublicSettings() {
  publicSettingsCache = null;
}

function getAdminUsername(): string {
  return (process.env.ADMIN_USERNAME || "").trim();
}
function getAdminPassword(): string {
  return process.env.ADMIN_PASSWORD || "";
}
/**
 * مقایسه‌ی زمان‌ثابت واقعی.
 *
 * نسخه‌ی قبلی با `if (a.length !== b.length) return false` شروع می‌شد و در
 * نتیجه **طول رمز ادمین** را از طریق زمان پاسخ لو می‌داد. اینجا ابتدا هر دو
 * طرف SHA-256 می‌شوند تا همیشه دو رشته‌ی ۳۲ بایتی هم‌طول مقایسه شوند؛ طول
 * ورودی هیچ اثری روی زمان اجرا ندارد.
 */
async function ctEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let r = 0;
  for (let i = 0; i < va.length; i++) r |= va[i]! ^ vb[i]!;
  return r === 0;
}

/**
 * پشتیبان متن رسید (کد پیگیری + تاریخ و ساعت واریز) وقتی ستون receipt_note در
 * دیتابیس وجود ندارد و insert بدون آن انجام شده. متن در app_metadata کاربر
 * (غیرقابل‌ویرایش توسط خود کاربر) با کلید شناسه‌ی درخواست ذخیره می‌شود و پنل
 * مدیر از همان‌جا نمایش می‌دهد. هرگز throw نمی‌کند — ثبت درخواست نباید بشکند.
 */
/**
 * تنها مسیر نوشتن app_metadata کاربر (پرچم پرداخت، متن رسید پشتیبان).
 * عمداً فقط app_metadata را می‌پذیرد — رمز، ایمیل یا هیچ فیلد دیگری از اینجا
 * قابل تغییر نیست (scripts/test-signup-errors.mjs این را بررسی می‌کند).
 */
async function updateAuthAppMetadata(
  supabaseAdmin: any,
  userId: string,
  appMetadata: Record<string, unknown>,
): Promise<{ error: { message: string } | null }> {
  const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, {
    app_metadata: appMetadata,
  });
  return { error: error ?? null };
}

const RECEIPT_NOTES_KEY = "receipt_notes";
async function stashReceiptNote(supabaseAdmin: any, userId: string, requestId: string, note: string) {
  console.error("[receipt] receipt_note column missing — storing note on auth user", requestId);
  try {
    const { data } = await supabaseAdmin.auth.admin.getUserById(userId);
    const prev = data?.user?.app_metadata?.[RECEIPT_NOTES_KEY];
    const notes: Record<string, string> =
      prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev } : {};
    notes[requestId] = note.slice(0, 500);
    // فقط ۵ مورد آخر — توکن ورود کاربر نباید بی‌دلیل بزرگ شود
    const trimmed = Object.fromEntries(Object.entries(notes).slice(-5));
    const { error } = await updateAuthAppMetadata(supabaseAdmin, userId, {
      [RECEIPT_NOTES_KEY]: trimmed,
    });
    if (error) console.error("[receipt] stash failed", error.message);
  } catch (e) {
    console.error("[receipt] stash failed", e);
  }
}

function toEmail(username: string) {
  return `${username.trim().toLowerCase()}@kamali.local`;
}

// ─── اعتبارسنجی مشترک ورودی‌های عمومی ───────────────────────────────────────
// هر رشته‌ای که از اینترنت می‌آید سقف طول دارد. بدون سقف، یک مهاجم می‌تواند
// با فیلدهای چندمگابایتی هم دیتابیس را پر کند و هم هزینه‌ی egress بسازد.
const MAX_NAME = 60;
const MAX_PHONE = 20;
const MAX_NOTE = 500;
const MAX_PASSWORD = 200;

function cleanText(v: unknown, max: number): string {
  // حذف کاراکترهای کنترلی (C0 و DEL) — فاصله و خط تیره دست‌نخورده می‌مانند
  let out = "";
  for (const ch of String(v ?? "")) {
    const c = ch.codePointAt(0)!;
    if (c >= 32 && c !== 127) out += ch;
  }
  return out.trim().slice(0, max);
}

function requireName(v: unknown, field: string): string {
  const s = cleanText(v, MAX_NAME);
  if (!s) throw new Error(`${field} الزامی است.`);
  return s;
}

/**
 * سیاست رمز عبور: حداقل ۸ کاراکتر و ترکیبی از حروف و عدد.
 * (قبلاً فقط ۶ کاراکتر بدون هیچ شرطی — رمزهایی مثل «123456» مجاز بودند.)
 */
function validatePassword(p: unknown): string {
  const s = String(p ?? "");
  if (s.length < 8) throw new Error("رمز عبور باید حداقل ۸ کاراکتر باشد.");
  if (s.length > MAX_PASSWORD) throw new Error("رمز عبور بیش از حد طولانی است.");
  if (!/[a-zA-Z؀-ۿ]/.test(s) || !/\d/.test(s)) {
    throw new Error("رمز عبور باید هم حرف و هم عدد داشته باشد.");
  }
  return s;
}

/** رمز تصادفی ۳۲ بایتی — هرگز به مرورگر فرستاده نمی‌شود. */
function randomSecret(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * ورود سمت سرور با کلید عمومی (anon) — خروجی، نشست آماده برای کلاینت است.
 * کلاینت دیگر رمز ادمین را به Supabase نمی‌فرستد؛ فقط نشست را set می‌کند.
 */
async function serverSignIn(email: string, password: string) {
  const { createClient } = await import("@supabase/supabase-js");
  const { resolveSupabasePublishableKey, resolveSupabaseUrl } = await import(
    "@/integrations/supabase/public-config"
  );
  const url = resolveSupabaseUrl();
  const anon = resolveSupabasePublishableKey();
  if (!url || !anon) throw new Error("پیکربندی Supabase ناقص است.");
  const client = createClient(url, anon, {
    auth: { persistSession: false, autoRefreshToken: false, storage: undefined },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.session) throw new Error(error?.message || "ورود ناموفق بود.");
  return data.session;
}

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

/**
 * یافتن حساب auth ادمین.
 *
 * نسخه‌ی قبلی فقط `listUsers({ page: 1, perPage: 200 })` را می‌گشت. اگر تعداد
 * کاربران از ۲۰۰ بیشتر می‌شد (مثلاً با سیل ثبت‌نام خودکار) ممکن بود ادمین در
 * آن صفحه نباشد و مسیر «ساخت ادمین» اجرا شود که با خطای «ایمیل تکراری» ورود
 * ادمین را کاملاً از کار می‌انداخت. اینجا id از روی profiles خوانده می‌شود
 * (O(1)) و پیمایش فقط fallback است.
 */
async function findAdminAuthUser(supabaseAdmin: any, expectedUser: string) {
  const { data: prof } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("username", expectedUser.toLowerCase())
    .maybeSingle();
  if (prof?.id) {
    const { data } = await supabaseAdmin.auth.admin.getUserById(prof.id);
    if (data?.user?.email === ADMIN_EMAIL) return data.user;
  }
  for (let page = 1; page <= 20; page++) {
    const { data } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    const users = data?.users ?? [];
    const hit = users.find((u: any) => u.email === ADMIN_EMAIL);
    if (hit) return hit;
    if (users.length < 200) break;
  }
  return null;
}

async function getAuthUserByEmailSafe(supabaseAdmin: any, email: string): Promise<AuthListUser | null> {
  const fn = supabaseAdmin?.auth?.admin?.getUserByEmail;
  if (typeof fn !== "function") return null;
  try {
    const { data, error } = await supabaseAdmin.auth.admin.getUserByEmail(email);
    if (error || !data?.user) return null;
    return data.user as AuthListUser;
  } catch {
    return null;
  }
}

/** فقط خواندن صفحه‌به‌صفحه — هیچ UPDATE/DELETEای اینجا نیست. */
async function listAllPaged(
  supabaseAdmin: any,
  table: string,
  columns: string,
  orderBy?: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const pageSize = 1000;
  for (let page = 0; page < 100; page++) {
    const from = page * pageSize;
    let q = supabaseAdmin.from(table).select(columns).range(from, from + pageSize - 1);
    if (orderBy) q = q.order(orderBy, { ascending: false });
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

async function listAllAuthUsers(supabaseAdmin: any): Promise<AuthListUser[]> {
  const out: AuthListUser[] = [];
  const perPage = 1000;
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(error.message);
    const users = (data?.users ?? []) as AuthListUser[];
    out.push(...users);
    if (users.length < perPage) break;
  }
  return out;
}

const PROFILE_LIST_COLS =
  "id, username, first_name, last_name, plan, status, start_date, end_date, created_at";

async function listAllProfiles(supabaseAdmin: any): Promise<AdminListedUser[]> {
  return (await listAllPaged(supabaseAdmin, "profiles", PROFILE_LIST_COLS, "created_at")) as AdminListedUser[];
}

async function listAllUserDataIds(supabaseAdmin: any): Promise<string[]> {
  try {
    const rows = await listAllPaged(supabaseAdmin, "user_data", "user_id");
    return rows.map((r) => String(r.user_id ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}

async function listAllSignupRequests(supabaseAdmin: any): Promise<Record<string, unknown>[]> {
  return listAllPaged(supabaseAdmin, "signup_requests", "*", "created_at");
}

function phonesFromAuthUsers(users: AuthListUser[]): Record<string, string | null> {
  const map: Record<string, string | null> = {};
  for (const u of users) {
    const uname = usernameFromAuthUser(u);
    const phone = phoneFromAuthUser(u);
    if (uname) map[uname] = phone;
  }
  return map;
}

/** کاربر auth با این یوزرنیم — فقط برای ادامهٔ ثبت‌نام ناقص؛ رمز را دست نمی‌زند. */
async function findAuthUserByUsername(supabaseAdmin: any, username: string) {
  const email = toEmail(username);
  const want = username.toLowerCase();
  const direct = await getAuthUserByEmailSafe(supabaseAdmin, email);
  if (direct) return direct;
  if (typeof supabaseAdmin?.auth?.admin?.getUserByEmail === "function") return null;
  const users = await listAllAuthUsers(supabaseAdmin);
  return (
    users.find((u) => {
      const md = String(u.user_metadata?.username ?? "").toLowerCase();
      const em = String(u.email ?? "").toLowerCase();
      return md === want || em === email.toLowerCase();
    }) ?? null
  );
}

// یوزرنیم مبنای ایمیل داخلی ورود کاربر است (username@kamali.local)، بنابراین
// باید یک شناسه‌ی امن برای ایمیل باشد: فقط حروف/عدد انگلیسی و _ . - در وسط،
// بدون فاصله/@ و بدون حروف فارسی/یونیکد (تا ورود همیشه قابل‌اعتماد کار کند).
// در غیر این محدودیت فنی، کاربر می‌تواند هر یوزرنیمی که دوست دارد انتخاب کند —
// تنها محدودیت واقعی، تکراری نبودن آن است (پیام خطای اختصاصی جدا کنترل می‌شود).
const USERNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,38}[a-zA-Z0-9])?$/;
const USERNAME_HINT =
  "یوزرنیم باید ۲ تا ۴۰ کاراکتر انگلیسی باشد (حروف، عدد، نقطه، خط تیره یا زیرخط — بدون فاصله).";

async function loadPlansConfig(admin: any): Promise<PlansConfig> {
  const { data } = await admin.from("app_settings").select("plans").eq("id", 1).maybeSingle();
  return normalizePlans((data as any)?.plans);
}

// سقف روزانه‌ی فعال‌سازی خودکار ثبت‌نام. با متغیر محیطی قابل تغییر است.
function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
// (هنگام درخواست خوانده می‌شود، نه هنگام بارگذاری ماژول — env روی Worker دیرتر آماده می‌شود)
const autoActivateIpPerDay = () => envInt("AUTO_ACTIVATE_IP_PER_DAY", 3);
const autoActivateGlobalPerDay = () => envInt("AUTO_ACTIVATE_GLOBAL_PER_DAY", 40);

function planDurationMs(cfg: PlansConfig, plan: Plan): number {
  const minutes = cfg[plan]?.duration_minutes ?? DEFAULT_PLANS[plan].duration_minutes;
  return Math.max(1, Math.floor(minutes)) * 60 * 1000;
}

/**
 * تشخیص «ارسال دوباره‌ی همان ثبت‌نام». فقط وقتی نتیجه‌ی موفق برمی‌گرداند که:
 * پروفایل کمتر از ۱۵ دقیقه پیش ساخته شده، درخواست ثبت‌نام (غیر آزمایشی) آن هم
 * تازه است، و رمز ارسالی با رمز همان حساب می‌خواند (ورود سمت سرور). بنابراین
 * برای یوزرنیم‌های قدیمی هیچ رفتاری عوض نمی‌شود و اطلاعاتی بیش از صفحه‌ی ورود
 * لو نمی‌رود. رمز حساب هرگز تغییر نمی‌کند.
 */
const SIGNUP_REPLAY_WINDOW_MS = 15 * 60 * 1000;
async function signupReplayResult(
  supabaseAdmin: any,
  profile: { id: string; status?: string | null; created_at?: string | null },
  username: string,
  password: string,
): Promise<{ id: string; approved: boolean } | null> {
  try {
    const createdAt = new Date(String(profile.created_at ?? "")).getTime();
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > SIGNUP_REPLAY_WINDOW_MS) return null;
    if (profile.status !== "pending" && profile.status !== "active") return null;
    const since = new Date(Date.now() - SIGNUP_REPLAY_WINDOW_MS).toISOString();
    const { data: req } = await supabaseAdmin
      .from("signup_requests")
      .select("id, plan")
      .eq("username", username)
      .in("status", ["pending", "approved"])
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!req?.id || req.plan === "trial") return null;
    await serverSignIn(toEmail(username), password);
    return { id: req.id, approved: profile.status === "active" };
  } catch {
    return null;
  }
}

// ─── Public: submit signup request ───────────────────────────────────────────
// جریان جدید: کاربر همان ابتدا یوزرنیم و رمز عبور انتخاب می‌کند. حساب با وضعیت
// «در انتظار تایید» ساخته می‌شود و بلافاصله پس از تایید مدیر، ورود ممکن است —
// بدون هیچ مرحله «تنظیم رمز» اضافه.
export const submitSignupRequest = createServerFn({ method: "POST" })
  .inputValidator(
    (d: {
      first_name: string;
      last_name: string;
      username: string;
      password: string;
      plan: Plan;
      payment_confirmed: boolean;
      receipt_url?: string | null;
      /** جایگزین متنی رسید (کد پیگیری + تاریخ واریز) وقتی کاربر عکس آپلود نمی‌کند */
      receipt_note?: string | null;
      phone?: string;
      /** فیلد تله — باید خالی بماند. ربات‌ها معمولاً پرش می‌کنند. */
      website?: string | null;
      /** زمان شروع پر کردن فرم (Date.now سمت کلاینت) — فقط برای نسخه‌های قدیمی صفحه */
      form_started_at?: number | null;
      /** مدت پر کردن فرم به میلی‌ثانیه (مستقل از ساعت گوشی کاربر) */
      form_elapsed_ms?: number | null;
      /** توکن Cloudflare Turnstile — سرور با کلید محرمانه تایید می‌کند */
      turnstile_token?: string | null;
    }) => {
      // نشانه‌های ربات (فیلد تله و پر شدن فرم در کمتر از ۱٫۵ ثانیه) دیگر ثبت‌نام را
      // رد نمی‌کنند: autofill مرورگر گاهی فیلد تله را پر می‌کرد و ساعت اشتباه گوشی
      // کاربر را با پیام «کمی بعد تلاش کنید / صفحه را تازه کنید» برای همیشه گیر
      // می‌انداخت. حالا فقط «مشکوک» علامت می‌خورند: درخواست ثبت می‌شود ولی حساب
      // خودکار فعال نمی‌شود و منتظر تایید مدیر می‌ماند. کپچا و سقف نرخ مثل قبل
      // جلوی ربات را می‌گیرند.
      let suspicious = Boolean(String(d.website ?? "").trim());
      const elapsedRaw = d.form_elapsed_ms;
      if (elapsedRaw != null) {
        const elapsed = Number(elapsedRaw);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 1500) suspicious = true;
      } else if (d.form_started_at != null && d.form_started_at !== 0) {
        // نسخه‌ی قدیمی صفحه: فقط وقتی ساعت گوشی معقول است بررسی می‌شود
        const diff = Date.now() - Number(d.form_started_at);
        if (Number.isFinite(diff) && diff >= 0 && diff < 1500) suspicious = true;
      }
      const first_name = requireName(d.first_name, "نام");
      const last_name = requireName(d.last_name, "نام خانوادگی");
      if (!d.username?.trim() || !USERNAME_RE.test(d.username)) {
        throw new Error(USERNAME_HINT);
      }
      const password = validatePassword(d.password);
      if (!VALID_PLANS.includes(d.plan)) throw new Error("پلن نامعتبر است.");
      if (d.plan === "trial") throw new Error("برای نسخه تست از فرم اختصاصی استفاده کنید.");
      if (!d.payment_confirmed) throw new Error("لطفاً تایید کنید که پرداخت انجام شده است.");
      // یا عکس رسید، یا اطلاعات متنی واریز — یکی از این دو الزامی است
      const receipt_note = cleanText(d.receipt_note ?? "", MAX_NOTE);
      const receipt_url = d.receipt_url ? cleanText(d.receipt_url, 300) : null;
      if (!receipt_url && !receipt_note) {
        throw new Error("لطفاً عکس رسید پرداخت را آپلود کنید یا کد پیگیری و تاریخ واریز را بنویسید.");
      }
      return {
        first_name,
        last_name,
        username: d.username.trim().toLowerCase(),
        password,
        plan: d.plan,
        payment_confirmed: d.payment_confirmed,
        receipt_url,
        receipt_note,
        phone: cleanText(d.phone ?? "", MAX_PHONE),
        turnstile_token: d.turnstile_token ?? null,
        suspicious,
      };
    },
  )
  .handler(async ({ data }) => {
    // کلید idempotency از توکن + یوزرنیم ساخته می‌شود: اگر پاسخ قبلی در شبکه گم
    // شد و صفحه خودکار دوباره فرستاد، همان توکن دوباره «معتبر» شناخته می‌شود؛
    // ولی همان توکن برای یوزرنیم دیگری قابل استفاده‌ی دوباره نیست.
    await assertTurnstileToken(data.turnstile_token, `signup:${data.username}`);
    const supabaseAdmin = await admin();
    const username = data.username;
    const ip = clientIp();
    const caps = signupRateCaps(isTurnstileConfigured());
    const phone = data.phone?.trim() || null;

    // بررسی‌های فقط-خواندنی (پلن، یوزرنیم تکراری، درخواست‌های این شماره) هم‌زمان
    // با سقف نرخ شروع می‌شوند تا کاربر چند رفت‌وبرگشت پشت‌سرهم به دیتابیس را
    // منتظر نماند. نتیجه‌ی آن‌ها فقط **بعد از** عبور از سقف نرخ استفاده می‌شود؛
    // پس ترتیب امنیتی (اول سقف نرخ، بعد پاسخ دادن) دست‌نخورده است.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const checksP = Promise.all([
      loadPlansConfig(supabaseAdmin),
      supabaseAdmin
        .from("profiles")
        .select("id, status, created_at")
        .eq("username", username)
        .maybeSingle(),
      supabaseAdmin
        .from("signup_requests")
        .select("id, status")
        .eq("username", username)
        .in("status", ["pending", "approved"])
        .limit(1)
        .maybeSingle(),
      phone
        ? supabaseAdmin
            .from("signup_requests")
            .select("id", { count: "exact", head: true })
            .eq("phone", phone)
            .eq("status", "pending")
            .gte("created_at", since)
        : Promise.resolve(null),
    ]);
    // اگر سقف نرخ خطا بدهد، رد شدن این Promise نباید «unhandled» شود.
    checksP.catch(() => {});

    // دو لایه سقف: هر IP (شبکه‌های ایران اغلب CGNAT هستند پس سقف را کمی باز
    // می‌گذاریم) + سقف سراسری که جلوی سیل ۳۰۰تایی از IPهای مختلف را می‌گیرد.
    // اگر TURNSTILE_SECRET_KEY نباشد بررسی کپچا fail-open است؛ در آن حالت
    // سقف‌ها سخت‌تر می‌شوند تا همان سیل ثبت‌نام قبلی بدون کپچا تکرار نشود.
    await enforceRateLimit(
      supabaseAdmin,
      "signup-ip",
      ip,
      caps.ipMax,
      caps.ipWindow,
      SIGNUP_RATE_MESSAGE,
    );
    await enforceRateLimit(
      supabaseAdmin,
      "signup-global",
      "all",
      caps.globalMax,
      caps.globalWindow,
      SIGNUP_RATE_MESSAGE,
    );

    // یوزرنیم ادمین رزرو است — اما پیام خطا باید **دقیقاً** همان پیام «تکراری»
    // باشد. پیام اختصاصی قبلی («این یوزرنیم رزرو شده است») به هر مهاجم ناشناسی
    // اجازه می‌داد یوزرنیم ادمین را با آزمون‌وخطا پیدا کند.
    const TAKEN = "این یوزرنیم قبلاً ثبت شده است.";
    const adminUser = getAdminUsername().toLowerCase();
    if (adminUser && username === adminUser) throw new Error(TAKEN);

    let checks: Awaited<typeof checksP>;
    try {
      checks = await checksP;
    } catch {
      throw new Error(SIGNUP_RETRY_LATER);
    }
    const [plansCfg, profileRes, reqRes, phoneRes] = checks;

    // Enforce plan enabled flag (admins can disable plans for new signups)
    if (!plansCfg[data.plan]?.enabled) throw new Error("این پلن در حال حاضر غیرفعال است.");

    // Check username not already taken (profile or pending request)
    const existingProfile = profileRes.data;
    if (existingProfile) {
      // تلاش دوباره‌ی همان کاربر (پاسخ قبلی در شبکه گم شده بود): حسابی که همین
      // چند دقیقه پیش با همین یوزرنیم و **همین رمز** ساخته شده، یعنی درخواست
      // قبلاً ثبت شده — به‌جای «یوزرنیم تکراری» همان نتیجه‌ی موفق برمی‌گردد.
      const replay = await signupReplayResult(supabaseAdmin, existingProfile, username, data.password);
      if (replay) return replay;
      throw new Error(TAKEN);
    }

    const existingReq = reqRes.data;
    if (existingReq) {
      throw new Error(
        existingReq.status === "pending"
          ? "درخواست شما قبلاً ثبت شده و در انتظار تایید است."
          : "این یوزرنیم قبلاً تایید شده — لطفاً وارد شوید.",
      );
    }

    if (phoneRes && !phoneRes.error && (phoneRes.count ?? 0) >= 3) {
      throw new Error("با این شماره موبایل امروز چند حساب ساخته شده است. لطفاً فردا دوباره تلاش کنید یا با پشتیبانی تماس بگیرید.");
    }

    // Create the auth user up front with the chosen password
    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email: toEmail(username),
      password: data.password,
      email_confirm: true,
      // Store phone in user_metadata so it's always accessible without a schema change
      user_metadata: { username, first_name: data.first_name.trim(), last_name: data.last_name.trim(), phone },
      // پرچم «پرداخت هنوز توسط مدیر تایید نشده» — فقط در app_metadata که خود
      // کاربر نمی‌تواند تغییرش دهد. تا تایید مدیر، قابلیت‌های پولی (هوش مصنوعی)
      // برای این حساب بسته است؛ بقیه‌ی برنامه کامل در دسترس است.
      app_metadata: { payment_pending: true },
    });
    // حساب موجود را هرگز با رمز فرم جدید بازنویسی نکن — بعد از نفوذ، رمز کاربران
    // نباید خودکار عوض شود. اگر یوزرنیم تکراری است فقط همان پیام را بده.
    let userId = created?.user?.id as string | undefined;
    // فعال‌سازی خودکار فقط وقتی مجاز است که مطمئن باشیم رمز این حساب همان رمزی
    // است که کاربر الان وارد کرده — وگرنه پیام «با رمز خودتان وارد شوید» دروغ است.
    let passwordVerified = Boolean(userId);
    if (!userId) {
      if (shouldReuseExistingAuthUser(createErr?.message, Boolean(existingProfile))) {
        const leftover = await findAuthUserByUsername(supabaseAdmin, username);
        if (leftover?.id) {
          userId = leftover.id;
          // حساب نیمه‌کاره از تلاش قبلی: فقط اگر رمز فعلی با آن بخواند همان
          // شخص است و می‌توان فعالش کرد. رمز حساب هرگز عوض نمی‌شود.
          try {
            await serverSignIn(toEmail(username), data.password);
            passwordVerified = true;
          } catch {
            passwordVerified = false;
          }
        }
      }
      if (!userId) throw new Error(publicSignupCreateUserError(createErr?.message));
    }

    // پروفایل ابتدا pending ساخته می‌شود و فقط بعد از اینکه درخواست برای بررسی
    // پرداخت در پنل مدیر ثبت شد، فعال می‌شود — هیچ حساب فعالی بدون رکورد قابل
    // بررسی برای مدیر ساخته نمی‌شود.
    const { error: profileErr } = await supabaseAdmin.from("profiles").insert({
      id: userId,
      username,
      first_name: data.first_name.trim(),
      last_name: data.last_name.trim(),
      plan: data.plan,
      status: "pending",
    });
    if (profileErr && !isAuthUserAlreadyRegistered(profileErr.message)) {
      // حساب را پاک نکن — تلاش بعد همان کاربر را ادامه می‌دهد و رمز ثابت می‌ماند.
      throw new Error(publicSignupProfileError(profileErr.message));
    }

    // Try inserting with the optional columns; if one doesn't exist yet (migration
    // pending), fall back to inserting without them so registration never fails.
    const requestBase = {
      first_name: data.first_name.trim(),
      last_name: data.last_name.trim(),
      username,
      plan: data.plan,
      payment_confirmed: data.payment_confirmed,
      receipt_url: data.receipt_url ?? null,
      password_set: true,
    };

    // رمز کاربر **هرگز** ذخیره نمی‌شود. ستون temp_password حذف شده است: رمز را
    // خود کاربر انتخاب کرده و می‌داند؛ نگه‌داشتن متن ساده‌ی آن فقط یعنی هرکس به
    // پنل ادمین نفوذ کند رمز همه‌ی کاربران در انتظار را یکجا برمی‌دارد.
    const optional: Record<string, unknown> = {};
    if (phone) optional.phone = phone;
    if (data.receipt_note) optional.receipt_note = data.receipt_note;
    if (ip && ip !== "unknown") optional.client_ip = ip.slice(0, 80);

    const insertRequest = async () => {
      let payload: Record<string, unknown> = { ...requestBase, ...optional };
      let result = await supabaseAdmin.from("signup_requests").insert(payload as any).select("id").single();
      for (let attempt = 0; attempt < 6 && result.error; attempt++) {
        const missing = missingSignupColumnFromError(result.error.message);
        if (missing && missing in payload) {
          payload = stripSignupColumn(payload, missing);
        } else if (shouldRetrySignupWithoutOptionalColumns(result.error.message)) {
          payload = { first_name: requestBase.first_name, last_name: requestBase.last_name, username, plan: requestBase.plan };
        } else {
          break;
        }
        result = await supabaseAdmin.from("signup_requests").insert(payload as any).select("id").single();
      }
      return { result, savedNote: "receipt_note" in payload };
    };

    // نقش کاربر و رکورد درخواست به هم وابسته نیستند — هم‌زمان نوشته می‌شوند.
    // کوئری PostgREST Promise نیست — `.catch` روی insert وجود ندارد و ثبت‌نام را می‌خواباند.
    const [, { result, savedNote }] = await Promise.all([
      settleQuery(supabaseAdmin.from("user_roles").insert({ user_id: userId, role: "user" })),
      insertRequest(),
    ]);

    if (result.error) {
      const { data: existingRow } = await supabaseAdmin
        .from("signup_requests")
        .select("id")
        .eq("username", username)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      // درخواستی برای بررسی مدیر ثبت نشد — حساب pending می‌ماند تا مدیر دستی
      // رسیدگی کند (رد نمی‌کنیم و حساب را حذف نمی‌کنیم).
      return { id: existingRow?.id ?? userId, approved: false };
    }

    // ── فعال‌سازی فوری: کاربر بلافاصله با یوزرنیم و رمز خودش وارد می‌شود.
    // درخواست در پنل مدیر «در انتظار» می‌ماند تا پرداخت بررسی شود؛ اگر مدیر
    // آن را رد کند، حساب غیرفعال می‌شود (rejectSignupRequest).
    // فقط از pending به active — هیچ وضعیت دیگری (مثلاً rejected) بازنویسی نمی‌شود.
    // اگر ستون receipt_note در دیتابیس نبود، متن رسید (کد پیگیری، تاریخ و ساعت
    // واریز) بی‌صدا حذف می‌شد و مدیر چیزی نمی‌دید. حالا در app_metadata حساب
    // نگه داشته می‌شود و پنل مدیر از همان‌جا نمایش می‌دهد.
    if (data.receipt_note && !savedNote) {
      await stashReceiptNote(supabaseAdmin, userId, result.data.id, data.receipt_note);
    }
    // حساب نیمه‌کاره‌ی قبلی پرچم را از createUser نگرفته — قبل از فعال‌سازی اضافه شود.
    let flagOk = Boolean(created?.user?.id);
    if (!flagOk) {
      const { error: metaErr } = await updateAuthAppMetadata(supabaseAdmin, userId, {
        payment_pending: true,
      });
      if (metaErr) console.error("[signup] payment_pending flag failed", metaErr.message);
      else flagOk = true;
    }

    // سقف فعال‌سازی خودکار: فقط چند ثبت‌نام اول در روز (از هر IP و در کل سایت)
    // خودکار فعال می‌شوند. بقیه مثل قبل ثبت می‌شوند و منتظر تایید مدیر می‌مانند —
    // ساختن انبوه حساب با رسید جعلی دیگر حساب فعال تحویل نمی‌دهد.
    // سقف IP اول چک می‌شود تا یک IP پرکار سهمیه‌ی سراسری را نسوزاند.
    // درخواست مشکوک (فیلد تله / فرم خیلی سریع) فقط وقتی کپچا واقعاً فعال و تایید
    // شده باشد خودکار فعال می‌شود؛ وگرنه ثبت می‌شود و منتظر تایید مدیر می‌ماند.
    const canAutoActivate =
      passwordVerified &&
      flagOk &&
      (!data.suspicious || isTurnstileConfigured()) &&
      (await tryConsumeRateLimit(
        supabaseAdmin,
        "auto-activate-ip",
        ip,
        autoActivateIpPerDay(),
        86400,
      )) &&
      (await tryConsumeRateLimit(
        supabaseAdmin,
        "auto-activate-global",
        "all",
        autoActivateGlobalPerDay(),
        86400,
      ));

    let approved = false;
    if (canAutoActivate) {
      const start = new Date();
      const end = new Date(start.getTime() + planDurationMs(plansCfg, data.plan));
      const { data: activated, error: actErr } = await supabaseAdmin
        .from("profiles")
        .update({
          plan: data.plan,
          status: "active",
          start_date: start.toISOString(),
          end_date: end.toISOString(),
        })
        .eq("id", userId)
        .eq("status", "pending")
        .select("id");
      if (actErr) console.error("[signup] auto-activation failed", actErr.message);
      approved = !actErr && Array.isArray(activated) && activated.length > 0;
    }

    return { id: result.data.id, approved };
  });

// ─── Public: check request status (for set-password page) ────────────────────
export const checkRequestStatus = createServerFn({ method: "POST" })
  .inputValidator((d: { username: string }) => {
    if (!d.username?.trim() || !USERNAME_RE.test(d.username.trim())) {
      throw new Error("یوزرنیم الزامی است.");
    }
    return { username: d.username.trim().toLowerCase() };
  })
  .handler(async ({ data }) => {
    const supabaseAdmin = await admin();
    // این تابع نام و نام خانوادگی صاحب یوزرنیم را برمی‌گرداند (برای پیام
    // خوش‌آمد در صفحه‌ی تنظیم رمز). بدون سقف نرخ، می‌شد با پیمایش یوزرنیم‌ها
    // فهرست کاملی از نام واقعی کاربران استخراج کرد.
    await enforceRateLimit(supabaseAdmin, "check-status", clientIp(), 10, 3600);
    const { data: req } = await supabaseAdmin
      .from("signup_requests")
      .select("status, password_set, first_name, last_name, plan")
      .eq("username", data.username.trim().toLowerCase())
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!req) return { exists: false as const };
    return { exists: true as const, ...req };
  });

// ─── Public: set password after admin approval ───────────────────────────────
export const setPasswordAfterApproval = createServerFn({ method: "POST" })
  .inputValidator((d: { username: string; password: string; turnstile_token?: string | null }) => {
    if (!d.username?.trim() || !USERNAME_RE.test(d.username.trim())) {
      throw new Error("یوزرنیم الزامی است.");
    }
    return {
      username: d.username.trim().toLowerCase(),
      password: validatePassword(d.password),
      turnstile_token: d.turnstile_token ?? null,
    };
  })
  .handler(async ({ data }) => {
    await assertTurnstileToken(data.turnstile_token);
    const supabaseAdmin = await admin();
    const username = data.username;
    const setPassMax = isTurnstileConfigured() ? 10 : 4;
    await enforceRateLimit(supabaseAdmin, "set-password", clientIp(), setPassMax, 3600);

    const { data: req } = await supabaseAdmin
      .from("signup_requests")
      .select("id, status, password_set, first_name, last_name, plan")
      .eq("username", username)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!req) throw new Error("درخواست ثبت‌نام یافت نشد.");
    if (req.status === "pending") throw new Error("درخواست شما هنوز توسط مدیر تایید نشده است.");
    if (req.status === "rejected") throw new Error("درخواست شما توسط مدیر رد شده است.");
    if (req.password_set) throw new Error("رمز عبور قبلاً تنظیم شده — لطفاً وارد شوید.");

    const email = toEmail(username);
    const plan = req.plan as Plan;
    const plansCfg = await loadPlansConfig(supabaseAdmin);
    const startDate = new Date();
    const endDate = new Date(startDate.getTime() + planDurationMs(plansCfg, plan));

    // Create auth user
    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email,
      password: data.password,
      email_confirm: true,
      user_metadata: { username, first_name: req.first_name, last_name: req.last_name },
    });
    if (createErr || !created.user) throw new Error(publicSignupCreateUserError(createErr?.message));

    // Create profile
    const { error: profileErr } = await supabaseAdmin.from("profiles").insert({
      id: created.user.id,
      username,
      first_name: req.first_name,
      last_name: req.last_name,
      plan,
      status: "active",
      start_date: startDate.toISOString(),
      end_date: endDate.toISOString(),
    });
    if (profileErr) throw new Error(profileErr.message);

    await settleQuery(
      supabaseAdmin.from("user_roles").insert({ user_id: created.user.id, role: "user" }),
    );

    await supabaseAdmin
      .from("signup_requests")
      .update({ password_set: true })
      .eq("id", req.id);

    return { success: true, email };
  });

// ─── Admin login: validate credentials server-side and ensure account ────────
// The previous flow exposed the admin password to the browser bundle and let any
// anonymous caller invoke `ensureAdminAccount` to (re)create the admin user with
// the hardcoded credentials. Both issues are fixed here: credentials live only in
// server env vars, the comparison happens on the server, and the function only
// returns the admin email (the user-supplied password is reused for sign-in).
export const verifyAdminLogin = createServerFn({ method: "POST" })
  .inputValidator((d: { username: string; password: string }) => {
    if (!d?.username?.trim() || !d?.password) {
      throw new Error("یوزرنیم و رمز عبور لازم است.");
    }
    return { username: d.username.trim(), password: d.password };
  })
  .handler(async ({ data }) => {
    const expectedUser = getAdminUsername();
    const expectedPass = getAdminPassword();
    const supabaseAdmin = await admin();
    const ip = clientIp();
    const GENERIC = "یوزرنیم یا رمز عبور ادمین اشتباه است.";

    // ─── قفل پس از تلاش‌های ناموفق ───────────────────────────────────────────
    // این endpoint ناشناس است و مستقیماً رمز ادمین را می‌سنجد؛ بدون قفل، یک
    // اسکریپت می‌تواند بی‌نهایت رمز امتحان کند. دو سطح قفل داریم:
    //   • per-IP  : ۵ تلاش ناموفق در ۱۵ دقیقه
    //   • سراسری  : ۲۰ تلاش ناموفق در ۱۵ دقیقه (جلوی حمله‌ی توزیع‌شده از چند IP)
    const ipKey = ip;
    const GLOBAL = "all";
    if (
      (await isLockedOut(supabaseAdmin, "admin-login-fail", ipKey, 5, 900)) ||
      (await isLockedOut(supabaseAdmin, "admin-login-fail", GLOBAL, 20, 900))
    ) {
      await auditLog(supabaseAdmin, {
        actor_id: null,
        action: "admin_login_blocked",
        detail: { reason: "locked_out" },
      });
      throw new Error("به دلیل تلاش‌های ناموفق، ورود موقتاً قفل شده است. بعداً دوباره تلاش کنید.");
    }

    if (!expectedUser || !expectedPass) {
      // پیام عمومی — نبودِ پیکربندی نباید به مهاجم اطلاعاتی بدهد
      console.error("[admin-login] ADMIN_USERNAME/ADMIN_PASSWORD not configured");
      throw new Error(GENERIC);
    }

    // مقایسه‌ی زمان‌ثابت؛ هر دو طرف همیشه سنجیده می‌شوند تا زمان پاسخ
    // نشان ندهد کدام‌یک غلط بوده است.
    const [userOk, passOk] = await Promise.all([
      ctEqual(data.username.toLowerCase(), expectedUser.toLowerCase()),
      ctEqual(data.password, expectedPass),
    ]);
    if (!userOk || !passOk) {
      // شمارنده‌ی تلاش ناموفق فقط در همین شاخه بالا می‌رود
      await enforceRateLimit(supabaseAdmin, "admin-login-fail", ipKey, 5, 900, GENERIC).catch(() => {});
      await enforceRateLimit(supabaseAdmin, "admin-login-fail", GLOBAL, 20, 900, GENERIC).catch(() => {});
      await auditLog(supabaseAdmin, {
        actor_id: null,
        action: "admin_login_failed",
        detail: { username_matched: userOk },
      });
      throw new Error(GENERIC);
    }

    // ─── یافتن حساب ادمین ────────────────────────────────────────────────────
    // نسخه‌ی قبلی فقط صفحه‌ی اول ۲۰۰ کاربر را می‌گشت؛ با رشد تعداد کاربران
    // ممکن بود ادمین پیدا نشود و مسیر «ساخت ادمین» اجرا شود. اینجا از روی
    // profiles (که id ادمین را نگه می‌دارد) مستقیم پیدا می‌شود.
    const sessionPass = randomSecret();
    let adminUser = await findAdminAuthUser(supabaseAdmin, expectedUser);

    if (!adminUser) {
      const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
        email: ADMIN_EMAIL,
        password: sessionPass,
        email_confirm: true,
        user_metadata: { username: expectedUser },
      });
      if (error || !created.user) throw new Error(error?.message || "خطا در ساخت ادمین.");
      adminUser = created.user;
    } else {
      // ⚠️ رمز حساب Supabase عمداً **برابر ADMIN_PASSWORD نیست**.
      //
      // احراز هویت واقعی را GoTrue انجام می‌دهد و endpoint آن برای همه باز
      // است. اگر رمز حساب همان ADMIN_PASSWORD می‌بود، هرکس آن را می‌دانست
      // می‌توانست مستقیماً signInWithPassword بزند و قفل/سقف نرخ این تابع را
      // کامل دور بزند. به‌جای آن، در هر ورود موفق یک رمز تصادفی ۳۲ بایتی
      // روی حساب گذاشته می‌شود که هیچ‌کس (حتی مرورگر ادمین) آن را نمی‌بیند.
      const { error: pwErr } = await supabaseAdmin.auth.admin.updateUserById(adminUser.id, {
        password: sessionPass,
      });
      if (pwErr) throw new Error(pwErr.message);
    }
    const admin_ = adminUser;

    await clearRateLimit(supabaseAdmin, "admin-login-fail", ipKey);
    await auditLog(supabaseAdmin, {
      actor_id: admin_.id,
      action: "admin_login_success",
      detail: {},
    });

    await supabaseAdmin
      .from("profiles")
      .upsert(
        {
          id: admin_.id,
          username: expectedUser.toLowerCase(),
          first_name: "Amir",
          last_name: "Kamali",
          status: "active" as const,
        },
        { onConflict: "id" },
      );

    await supabaseAdmin
      .from("user_roles")
      .upsert({ user_id: admin_.id, role: "admin" }, { onConflict: "user_id,role" });

    // نشست آماده تحویل کلاینت — رمز هرگز از مرورگر به GoTrue نمی‌رود.
    const session = await serverSignIn(ADMIN_EMAIL, sessionPass);
    return {
      email: ADMIN_EMAIL,
      access_token: session.access_token,
      refresh_token: session.refresh_token,
    };
  });

// ─── Admin: approve a signup request ─────────────────────────────────────────
async function assertAdmin(supabase: any, userId: string) {
  const { data } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (!data) throw new Error("دسترسی ادمین لازم است.");
}

// حذف فایل رسید از استوریج + پاک‌کردن ستون receipt_url
// (بعد از تایید/رد درخواست فراخوانی می‌شود تا فضای هاست الکی پر نشود)
async function purgeReceipt(supabaseAdmin: any, requestId: string) {
  try {
    const { data: row } = await supabaseAdmin
      .from("signup_requests")
      .select("receipt_url")
      .eq("id", requestId)
      .maybeSingle();
    const path = row?.receipt_url as string | null | undefined;
    if (!path) return;
    const { error: rmErr } = await supabaseAdmin.storage.from("receipts").remove([path]);
    if (rmErr) console.warn("[purgeReceipt] storage remove failed:", path, rmErr.message);
    // ستون مسیر فایل پاک می‌شود ولی خود رکورد (و متن رسید) برای تاریخچه می‌ماند
    await supabaseAdmin
      .from("signup_requests")
      .update({ receipt_url: null })
      .eq("id", requestId);
  } catch (e) {
    // حذف رسید بحرانی نیست؛ اگر شکست خورد جریان تایید/رد را قطع نکن
    console.warn("[purgeReceipt] cleanup failed for request", requestId, e);
  }
}

// رمز موقت (که فقط برای پیامک خوش‌آمدگویی نگه داشته شده) پاک می‌شود.
// اگر مهاجرت هنوز اعمال نشده باشد، بی‌صدا رد می‌شود.
/**
 * ستون temp_password در مهاجرت ۲۰۲۶-۰۸-۲۷ حذف شد — رمز کاربر دیگر هرگز ذخیره
 * نمی‌شود. این تابع فقط برای سازگاری با فراخوانی‌های موجود باقی مانده و کاری
 * انجام نمی‌دهد. (حذف کامل نیاز به تغییر UI ادمین دارد؛ عمداً به بعد موکول شده.)
 */
async function clearTempPassword(_supabaseAdmin: unknown, _requestId: string) {
  // ponytail: no-op after temp_password removal; drop with the admin UI cleanup
}

/**
 * پاک‌کردن کلیدهای app_metadata (مثلاً پرچم «پرداخت تایید نشده»). فقط اگر کلید واقعاً وجود داشته باشد به‌روزرسانی انجام می‌شود، پس
 * برای کاربران قدیمی هیچ تغییری نمی‌دهد. خطا پرتاب می‌شود تا فراخوان تصمیم بگیرد.
 */
async function clearAuthMetaKeys(supabaseAdmin: any, userId: string, keys: string[]) {
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
  // حساب auth وجود ندارد (پروفایل قدیمی) — چیزی برای پاک کردن نیست؛ تایید نباید گیر کند.
  if (error && !/not.?found/i.test(String(error.message ?? ""))) throw new Error(error.message);
  if (!data?.user) return;
  const meta = (data.user.app_metadata ?? {}) as Record<string, unknown>;
  const present = keys.filter((k) => meta[k] != null);
  if (present.length === 0) return;
  const patch = Object.fromEntries(present.map((k) => [k, null]));
  const { error: upErr } = await updateAuthAppMetadata(supabaseAdmin, userId, patch);
  if (upErr) throw new Error(upErr.message);
}

export const approveSignupRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => {
    if (!d.id) throw new Error("شناسه درخواست لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: req, error: reqErr } = await supabaseAdmin
      .from("signup_requests")
      .select("id, username, plan, password_set, request_type, target_user_id")
      .eq("id", data.id)
      .maybeSingle();
    if (reqErr || !req) throw new Error(reqErr?.message || "درخواست یافت نشد.");

    if (req.request_type === "renewal") {
      const linked = await (supabaseAdmin as any).from("subscription_orders").select("id").eq("receipt_id", req.id).maybeSingle();
      if (linked.error && !["42P01","PGRST205"].includes(linked.error.code)) throw new Error("بررسی سفارش ممکن نشد.");
      if (linked.data) {
        const applied = await (supabaseAdmin as any).rpc("apply_subscription_order",{order_id:linked.data.id});
        if (applied.error) throw new Error("فعال‌سازی اشتراک کامل نشد.");
        const reviewed = await supabaseAdmin.from("signup_requests").update({status:"approved",reviewed_at:new Date().toISOString()}).eq("id",req.id);
        if (reviewed.error) throw new Error("ثبت تأیید رسید کامل نشد.");
        await purgeReceipt(supabaseAdmin, req.id);
        return {success:true};
      }
    }

    // تایید پرداخت = برداشتن پرچم «پرداخت تایید نشده» از حساب. قبل از تغییر
    // وضعیت درخواست انجام می‌شود تا اگر شکست خورد، مدیر بتواند دوباره بزند.
    if ((req as any).request_type !== "renewal") {
      const { data: owner } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("username", req.username)
        .maybeSingle();
      if (owner?.id) {
        await clearAuthMetaKeys(supabaseAdmin, owner.id, ["payment_pending"]);
      }
    }

    const { error } = await supabaseAdmin
      .from("signup_requests")
      .update({ status: "approved", reviewed_at: new Date().toISOString() })
      .eq("id", data.id);
    if (error) throw new Error(error.message);

    // ── جریان «تمدید طرح»: حساب از قبل وجود دارد؛ فقط پروفایل را تمدید کن
    if ((req as any).request_type === "renewal") {
      const targetId = (req as any).target_user_id as string | null;
      if (!targetId) throw new Error("شناسه کاربر مقصد در درخواست تمدید یافت نشد.");
      const plansCfg = await loadPlansConfig(supabaseAdmin);
      const plan = req.plan as Plan;
      // اگر هنوز از اشتراک قبلی زمان باقی مانده، مدت جدید روی همان باقی‌مانده
      // اضافه می‌شود (مثلاً ۱۵ روز مانده + ۱ ماه = ۴۵ روز).
      const { data: targetProfile } = await supabaseAdmin
        .from("profiles")
        .select("end_date, start_date")
        .eq("id", targetId)
        .maybeSingle();
      const now = Date.now();
      const prevEnd = (targetProfile as any)?.end_date
        ? new Date((targetProfile as any).end_date).getTime()
        : 0;
      const base = new Date(Math.max(now, isFinite(prevEnd) ? prevEnd : 0));
      const start = new Date(now);
      const end = new Date(base.getTime() + planDurationMs(plansCfg, plan));
      const { error: renErr } = await supabaseAdmin
        .from("profiles")
        .update({ plan, status: "active", start_date: start.toISOString(), end_date: end.toISOString() })
        .eq("id", targetId);
      if (renErr) throw new Error(renErr.message);
      await clearTempPassword(supabaseAdmin, data.id);
      await purgeReceipt(supabaseAdmin, data.id);
      return { success: true };
    }

    // جریان جدید: حساب از قبل (با رمز انتخابی کاربر) ساخته شده — همینجا فعال
    // می‌شود تا کاربر بلافاصله بتواند وارد شود. (درخواست‌های قدیمی بدون حساب،
    // مثل سابق از مسیر «تنظیم رمز» فعال می‌شوند.)
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id, status")
      .eq("username", req.username)
      .maybeSingle();

    if (profile && profile.status === "pending") {
      const plansCfg = await loadPlansConfig(supabaseAdmin);
      const plan = req.plan as Plan;
      const start = new Date();
      const end = new Date(start.getTime() + planDurationMs(plansCfg, plan));
      const { error: actErr } = await supabaseAdmin
        .from("profiles")
        .update({
          plan,
          status: "active",
          start_date: start.toISOString(),
          end_date: end.toISOString(),
        })
        .eq("id", profile.id);
      if (actErr) throw new Error(actErr.message);
    }

    // نکته: رمز موقت اینجا پاک نمی‌شود — تا ادمین بتواند از تب «درخواست‌ها» پیام
    // خوش‌آمدگویی را هم به‌صورت نیمه‌دستی (پیامک/واتساپ) بفرستد. با فراخوانی
    // adminClearSignupTempPassword (بعد از ارسال دستی) یا با رد یک درخواست پاک می‌شود.

    // رسید پس از تایید دیگر لازم نیست — از استوریج حذف شود
    await purgeReceipt(supabaseAdmin, data.id);

    await auditLog(supabaseAdmin, {
      actor_id: context.userId, action: "signup_approved", target: data.id,
      detail: { username: req.username, plan: req.plan },
    });
    return { success: true };
  });

export const rejectSignupRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => {
    if (!d.id) throw new Error("شناسه درخواست لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: req } = await supabaseAdmin
      .from("signup_requests")
      .select("id, username, status, request_type")
      .eq("id", data.id)
      .maybeSingle();

    const { error } = await supabaseAdmin
      .from("signup_requests")
      .update({ status: "rejected", reviewed_at: new Date().toISOString() })
      .eq("id", data.id);
    if (error) throw new Error(error.message);

    // اگر حساب این درخواست از قبل ساخته شده، رد هم بشود. ثبت‌نام‌های جدید
    // بلافاصله فعال می‌شوند و درخواستشان برای بررسی پرداخت «در انتظار» می‌ماند؛
    // رد چنین درخواستی (مثلاً رسید جعلی) حساب فعال را هم غیرفعال می‌کند.
    // درخواست تمدید هرگز حساب موجود را غیرفعال نمی‌کند.
    if (req?.username && (req as any).request_type !== "renewal") {
      const revocable: ("pending" | "active")[] =
        req.status === "pending" ? ["pending", "active"] : ["pending"];
      await supabaseAdmin
        .from("profiles")
        .update({ status: "rejected" })
        .eq("username", req.username)
        .in("status", revocable);
    }

    // رسید و رمز موقت پس از رد هم لازم نیستند
    await clearTempPassword(supabaseAdmin, data.id);
    await purgeReceipt(supabaseAdmin, data.id);

    await auditLog(supabaseAdmin, {
      actor_id: context.userId, action: "signup_rejected", target: data.id,
      detail: { username: req?.username ?? null },
    });
    return { success: true };
  });

export const updateCardSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { card_number: string; card_holder: string; bank_name: string }) => {
    if (!d.card_number?.trim()) throw new Error("شماره کارت لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("app_settings")
      .update({
        card_number: data.card_number.trim(),
        card_holder: data.card_holder.trim(),
        bank_name: data.bank_name.trim(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) throw new Error(error.message);
    invalidatePublicSettings();
    return { success: true };
  });

export const extendUserSubscription = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string; plan: Plan }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    if (!PAID_PLANS.includes(d.plan)) throw new Error("پلن نامعتبر است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const plansCfg = await loadPlansConfig(supabaseAdmin);
    const start = new Date();
    const end = new Date(start.getTime() + planDurationMs(plansCfg, data.plan));
    const patch = {
      plan: data.plan,
      status: "active" as const,
      start_date: start.toISOString(),
      end_date: end.toISOString(),
    };
    const { data: existing } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("id", data.user_id)
      .maybeSingle();
    if (!existing) {
      const { data: authData } = await supabaseAdmin.auth.admin.getUserById(data.user_id);
      const authUser = authData?.user as AuthListUser | undefined;
      if (!authUser?.id) throw new Error("کاربر یافت نشد.");
      const names = {
        first_name: typeof authUser.user_metadata?.first_name === "string"
          ? authUser.user_metadata.first_name
          : null,
        last_name: typeof authUser.user_metadata?.last_name === "string"
          ? authUser.user_metadata.last_name
          : null,
      };
      const { error: insErr } = await supabaseAdmin.from("profiles").insert({
        id: authUser.id,
        username: usernameFromAuthUser(authUser),
        first_name: names.first_name,
        last_name: names.last_name,
        ...patch,
      });
      if (insErr) throw new Error(insErr.message);
    } else {
      const { error } = await supabaseAdmin.from("profiles").update(patch).eq("id", data.user_id);
      if (error) throw new Error(error.message);
    }
    // تمدید دستی توسط مدیر یعنی پرداخت تایید شده — قفل قابلیت‌های پولی برداشته شود.
    await clearAuthMetaKeys(supabaseAdmin, data.user_id, ["payment_pending"]).catch((e) =>
      console.error("[extend] clearing payment_pending failed", e),
    );
    await auditLog(supabaseAdmin, {
      actor_id: context.userId, action: "subscription_extended", target: data.user_id,
      detail: { plan: data.plan },
    });
    return { success: true };
  });

async function requireAdminPassword(password: string): Promise<void> {
  const expected = getAdminPassword();
  if (!expected) throw new Error("پیکربندی ادمین ناقص است.");
  const ok = await ctEqual(String(password ?? ""), expected);
  if (!ok) throw new Error("رمز ادمین نادرست است.");
}

export const deleteUserAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string; confirm_username: string; admin_password: string }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    if (!d.confirm_username?.trim()) throw new Error("برای حذف، یوزرنیم کاربر را تایپ کنید.");
    if (!d.admin_password) throw new Error("رمز ادمین لازم است.");
    return {
      user_id: d.user_id,
      confirm_username: d.confirm_username.trim().toLowerCase(),
      admin_password: d.admin_password,
    };
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    if (data.user_id === context.userId) throw new Error("نمی‌توانید حساب خود را حذف کنید.");
    const supabaseAdmin = await admin();

    // حتی با نشست ادمین دزدیده‌شده، بدون رمز ادمین نمی‌توان کاربر را پاک کرد.
    await requireAdminPassword(data.admin_password);

    // سقف سخت: حداکثر ۳ حذف در ۳۰ دقیقه. در حادثه‌ی نفوذ، مهاجم همه‌ی کاربران
    // را در چند ثانیه پاک کرد؛ با این سقف حتی اگر وارد پنل شود نمی‌تواند سایت
    // را خالی کند.
    await enforceRateLimit(
      supabaseAdmin,
      "admin-delete",
      context.userId,
      3,
      1800,
      "حذف کاربران موقتاً قفل است (حداکثر ۳ حذف در ۳۰ دقیقه). کمی بعد دوباره تلاش کنید.",
    );

    const { data: target } = await supabaseAdmin
      .from("profiles")
      .select("id, username")
      .eq("id", data.user_id)
      .maybeSingle();
    if (!target) throw new Error("کاربر یافت نشد.");
    if ((target.username || "").toLowerCase() !== data.confirm_username) {
      throw new Error("یوزرنیم واردشده با این کاربر مطابقت ندارد.");
    }

    // هیچ ادمینی نمی‌تواند ادمین دیگری را حذف کند. در حادثه‌ی نفوذ، مهاجم با
    // همین مسیر کاربران را پاک کرد؛ حساب‌های ادمین باید فقط از کنسول Supabase
    // قابل حذف باشند.
    const { data: targetRole } = await supabaseAdmin
      .from("user_roles").select("role").eq("user_id", data.user_id).eq("role", "admin").maybeSingle();
    if (targetRole) throw new Error("حذف حساب ادمین از این مسیر مجاز نیست.");

    // آخرین وضعیت داده‌های کاربر پیش از حذف در user_data_backups نگه داشته
    // می‌شود (این جدول FK ندارد، پس با حذف حساب cascade نمی‌شود).
    const { data: live } = await supabaseAdmin
      .from("user_data").select("*").eq("user_id", data.user_id).maybeSingle();
    if (live) {
      await supabaseAdmin.from("user_data_backups")
        .insert({ user_id: data.user_id, snapshot: live }).then(() => {}, () => {});
    }

    await auditLog(supabaseAdmin, {
      actor_id: context.userId, action: "user_deleted", target: data.user_id,
      detail: { had_backup: !!live, username: target.username },
    });
    const { error } = await supabaseAdmin.auth.admin.deleteUser(data.user_id);
    if (error) throw new Error(error.message);
    return { success: true };
  });

// ─── Admin: update plan prices ───────────────────────────────────────────────
export const updatePlanPrices = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { price_1month: number; price_3month: number; price_6month: number; price_12month: number }) => {
    for (const v of [d.price_1month, d.price_3month, d.price_6month, d.price_12month]) {
      if (!Number.isFinite(v) || v < 0 || v > 1_000_000_000) throw new Error("قیمت نامعتبر است.");
    }
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("app_settings")
      .update({
        price_1month: data.price_1month,
        price_3month: data.price_3month,
        price_6month: data.price_6month,
        price_12month: data.price_12month,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) throw new Error(error.message);
    invalidatePublicSettings();
    return { success: true };
  });

// ─── Public: create a 1-hour trial account (no admin approval) ───────────────
export const createTrialAccount = createServerFn({ method: "POST" })
  .inputValidator(
    (d: {
      first_name: string;
      last_name: string;
      username: string;
      password: string;
      turnstile_token?: string | null;
    }) => {
    const first_name = requireName(d.first_name, "نام");
    const last_name = requireName(d.last_name, "نام خانوادگی");
    if (!d.username?.trim() || !USERNAME_RE.test(d.username)) {
      throw new Error(USERNAME_HINT);
    }
    return {
      first_name,
      last_name,
      username: d.username.trim().toLowerCase(),
      password: validatePassword(d.password),
      turnstile_token: d.turnstile_token ?? null,
    };
  })
  .handler(async ({ data }) => {
    await assertTurnstileToken(data.turnstile_token);
    const supabaseAdmin = await admin();
    const username = data.username;
    const trialCaps = trialRateCaps(isTurnstileConfigured());

    // ⚠️ این endpoint بدون تایید مدیر و بدون پرداخت، حساب واقعی می‌سازد.
    // سخت‌ترین سقف نرخ کل سامانه اینجاست. اگر کپچا پیکربندی نشده باشد سقف
    // سخت‌تر می‌شود (۱/روز·IP و ۶/ساعت سراسری).
    await enforceRateLimit(
      supabaseAdmin,
      "trial",
      clientIp(),
      trialCaps.ipMax,
      trialCaps.ipWindow,
    );
    await enforceRateLimit(
      supabaseAdmin,
      "trial-global",
      "all",
      trialCaps.globalMax,
      trialCaps.globalWindow,
    );

    const TAKEN = "این یوزرنیم قبلاً ثبت شده است.";
    const adminUser = getAdminUsername().toLowerCase();
    if (adminUser && username === adminUser) throw new Error(TAKEN);

    const plansCfg = await loadPlansConfig(supabaseAdmin);
    if (!plansCfg.trial?.enabled) throw new Error("نسخه تست در حال حاضر غیرفعال است.");

    const { data: existingProfile } = await supabaseAdmin
      .from("profiles").select("id").eq("username", username).maybeSingle();
    if (existingProfile) throw new Error("این یوزرنیم قبلاً ثبت شده است.");

    const { data: existingReq } = await supabaseAdmin
      .from("signup_requests").select("id").eq("username", username)
      .in("status", ["pending", "approved"]).maybeSingle();
    if (existingReq) throw new Error("این یوزرنیم قبلاً درخواست داده است.");

    const email = toEmail(username);
    const startDate = new Date();
    const endDate = new Date(startDate.getTime() + planDurationMs(plansCfg, "trial"));

    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email,
      password: data.password,
      email_confirm: true,
      user_metadata: { username, first_name: data.first_name, last_name: data.last_name, trial: true },
    });
    if (createErr || !created.user) throw new Error(publicSignupCreateUserError(createErr?.message));

    const { error: profileErr } = await supabaseAdmin.from("profiles").insert({
      id: created.user.id,
      username,
      first_name: data.first_name.trim(),
      last_name: data.last_name.trim(),
      plan: "trial",
      status: "active",
      start_date: startDate.toISOString(),
      end_date: endDate.toISOString(),
    });
    if (profileErr) {
      await settleQuery(supabaseAdmin.auth.admin.deleteUser(created.user.id));
      throw new Error(publicSignupProfileError(profileErr.message));
    }

    await settleQuery(
      supabaseAdmin.from("user_roles").insert({ user_id: created.user.id, role: "user" }),
    );

    // Track trial request for audit; mark password_set so it can't be re-approved later
    await supabaseAdmin.from("signup_requests").insert({
      first_name: data.first_name.trim(),
      last_name: data.last_name.trim(),
      username,
      plan: "trial",
      payment_confirmed: true,
      status: "approved",
      password_set: true,
      reviewed_at: new Date().toISOString(),
    });

    return { success: true, email };
  });

// ─── Admin: signed URL for receipt image ─────────────────────────────────────
export const getReceiptSignedUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { path: string }) => {
    const path = String(d?.path ?? "");
    // مسیر را خود سرور موقع آپلود ساخته: `<user>/<timestamp>-<rand>.<ext>`.
    // این الگو جلوی path traversal و خواندن اشیای دلخواه باکت را می‌گیرد.
    if (!/^[a-z0-9_.-]{1,60}\/[a-zA-Z0-9._-]{1,80}$/.test(path) || path.includes("..")) {
      throw new Error("مسیر فایل نامعتبر است.");
    }
    return { path };
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const supabaseAdmin = await admin();

    // ─── تایید اینکه فایل واقعاً تصویر است ────────────────────────────────
    // نوع محتوا (content-type) هنگام آپلود توسط خود کلاینت تعیین می‌شود، پس
    // قابل اعتماد نیست: یک ثبت‌نام‌کننده‌ی ناشناس می‌توانست HTML آپلود کند و
    // اگر مدیر لینک را در تب باز می‌کرد، آن صفحه روی دامنه‌ی استوریج اجرا
    // می‌شد. اینجا بایت‌های ابتدایی فایل (magic number) بررسی می‌شود.
    const { data: blob, error: dlErr } = await supabaseAdmin.storage
      .from("receipts")
      .download(data.path);
    if (dlErr || !blob) throw new Error(dlErr?.message || "رسید یافت نشد.");
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (!isImageBytes(head)) {
      await auditLog(supabaseAdmin, {
        actor_id: context.userId,
        action: "receipt_rejected_not_image",
        target: data.path,
      });
      throw new Error("این فایل تصویر معتبری نیست و نمایش داده نمی‌شود.");
    }

    const { data: signed, error } = await supabaseAdmin
      .storage
      .from("receipts")
      .createSignedUrl(data.path, 3600);
    if (error) throw new Error(error.message);
    return { url: signed.signedUrl };
  });


// ─── Admin: fetch signup requests enriched with phone from user_metadata ──────
// Works even before the phone column migration is applied — phone is always
// stored in auth user_metadata when a user registers.
/**
 * متن رسیدهایی که به‌خاطر نبودن ستون receipt_note در app_metadata کاربر ذخیره
 * شده‌اند (stashReceiptNote) را به ردیف درخواست برمی‌گرداند تا مدیر کد پیگیری و
 * تاریخ/ساعت واریز را ببیند. فقط ردیف‌های اخیر/در انتظار بررسی می‌شوند و اگر
 * ستون وجود دارد فقط ردیف‌هایی که نه عکس دارند نه متن (یعنی متنشان گم شده).
 * فقط‌خواندنی است و هیچ چیزی را تغییر نمی‌دهد؛ خطا نادیده گرفته می‌شود.
 */
async function fillStashedReceiptNotes(supabaseAdmin: any, requests: Record<string, unknown>[]) {
  try {
    const hasNoteColumn = requests.length > 0 && "receipt_note" in requests[0]!;
    const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const targets = requests
      .filter((r) => {
        if (r.receipt_note) return false;
        if (r.plan === "trial") return false;
        if (hasNoteColumn && r.receipt_url) return false;
        const created = new Date(String(r.created_at ?? "")).getTime();
        return r.status === "pending" || (Number.isFinite(created) && created >= since);
      })
      .slice(0, 40);
    if (targets.length === 0) return;

    const usernames = [
      ...new Set(
        targets
          .filter((r) => r.request_type !== "renewal")
          .map((r) => String(r.username ?? "").toLowerCase())
          .filter(Boolean),
      ),
    ];
    const idByUsername = new Map<string, string>();
    if (usernames.length > 0) {
      const { data: profs } = await supabaseAdmin
        .from("profiles")
        .select("id, username")
        .in("username", usernames);
      for (const p of (profs ?? []) as { id: string; username: string }[]) {
        idByUsername.set(String(p.username).toLowerCase(), p.id);
      }
    }
    const ownerOf = (r: Record<string, unknown>) =>
      r.request_type === "renewal"
        ? (r.target_user_id as string | null) || null
        : idByUsername.get(String(r.username ?? "").toLowerCase()) || null;

    const ownerIds = [...new Set(targets.map(ownerOf).filter(Boolean))] as string[];
    const notesByOwner = new Map<string, Record<string, unknown>>();
    await Promise.all(
      ownerIds.map(async (id) => {
        try {
          const { data } = await supabaseAdmin.auth.admin.getUserById(id);
          const notes = data?.user?.app_metadata?.[RECEIPT_NOTES_KEY];
          if (notes && typeof notes === "object") notesByOwner.set(id, notes);
        } catch {
          /* نمایش متن پشتیبان حیاتی نیست */
        }
      }),
    );
    for (const r of targets) {
      const owner = ownerOf(r);
      const note = owner ? notesByOwner.get(owner)?.[String(r.id)] : null;
      if (typeof note === "string" && note) r.receipt_note = note;
    }
  } catch (e) {
    console.error("[admin] fillStashedReceiptNotes failed", e);
  }
}

export const adminGetRequestsWithPhone = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const requests = await listAllSignupRequests(supabaseAdmin);
    await fillStashedReceiptNotes(supabaseAdmin, requests);

    return requests.map((r: Record<string, unknown>) => ({
      ...r,
      phone: (r.phone as string | null) || null,
    }));
  });

// ─── Admin: reset a user's password ─────────────────────────────────────────
export const adminResetUserPassword = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string; new_password: string; admin_password: string }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    if (!d.admin_password) throw new Error("رمز ادمین لازم است.");
    return {
      user_id: d.user_id,
      new_password: validatePassword(d.new_password),
      admin_password: d.admin_password,
    };
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    if (data.user_id === context.userId) throw new Error("نمی‌توانید رمز خود را از اینجا تغییر دهید.");
    await requireAdminPassword(data.admin_password);
    const supabaseAdmin = await admin();
    const { error } = await supabaseAdmin.auth.admin.updateUserById(data.user_id, {
      password: data.new_password,
    });
    if (error) throw new Error(error.message);
    await auditLog(supabaseAdmin, {
      actor_id: context.userId, action: "user_password_reset", target: data.user_id,
    });
    return { success: true };
  });

// ─── Admin: fetch phone map (username → phone) for all users ─────────────────
// ─── Admin: clear a signup request's temp password after using it ────────────
// بعد از اینکه ادمین پیام خوش‌آمدگویی را (خودکار یا دستی) فرستاد، رمز موقت را
// از دیتابیس پاک می‌کند تا برای مدت طولانی به‌صورت متن ساده نگه داشته نشود.
export const adminClearSignupTempPassword = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => {
    if (!d.id) throw new Error("شناسه درخواست لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await clearTempPassword(supabaseAdmin, data.id);
    return { success: true };
  });

export const adminGetUserPhones = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return phonesFromAuthUsers(await listAllAuthUsers(supabaseAdmin));
  });

function likeFragment(s: string): string {
  return sanitizeAdminSearch(s).replace(/\s+/g, "%").replace(/"/g, "");
}

function orIlike(column: string, values: string[]): string {
  const parts = [...new Set(values.map((v) => postgrestQuotedIlike(column, v)).filter(Boolean))].slice(0, 6);
  return parts.join(",");
}

async function lookupProfileByUsername(supabaseAdmin: any, username: string): Promise<AdminListedUser | null> {
  const { data } = await supabaseAdmin
    .from("profiles")
    .select(PROFILE_LIST_COLS)
    .eq("username", username)
    .maybeSingle();
  return (data as AdminListedUser | null) ?? null;
}

async function collectAccountTraces(
  supabaseAdmin: any,
  query: string,
): Promise<AccountTrace[]> {
  const traces: AccountTrace[] = [];
  const q = sanitizeAdminSearch(query);
  if (!q) return traces;

  const reqOr = [
    orIlike("username", usernameCandidates(q).concat([q])),
    orIlike("first_name", persianSearchVariants(q.split(" ")[0] || q)),
    orIlike("last_name", persianSearchVariants(q.split(" ").slice(-1)[0] || q)),
    orIlike("phone", [q]),
  ].filter(Boolean).join(",");
  const { data: reqRows } = reqOr
    ? await supabaseAdmin
        .from("signup_requests")
        .select("id, username, first_name, last_name, phone, status, plan, created_at, request_type")
        .or(reqOr)
        .order("created_at", { ascending: false })
        .limit(20)
    : { data: [] };
  for (const r of reqRows ?? []) {
    const row = r as {
      username?: string;
      first_name?: string;
      last_name?: string;
      phone?: string | null;
      status?: string;
      plan?: string;
      created_at?: string;
      request_type?: string;
    };
    if (!traceMatchesQuery(q, [row.username, row.first_name, row.last_name, row.phone])) continue;
    traces.push({
      source: "signup_requests",
      title: `درخواست ${row.request_type === "renewal" ? "تمدید" : "ثبت‌نام"}`,
      detail: `@${row.username || "—"} — ${row.first_name || ""} ${row.last_name || ""} — وضعیت ${row.status || "?"} — پلن ${row.plan || "?"}`.trim(),
      username: row.username ?? null,
      created_at: row.created_at ?? null,
    });
  }

  const resetOr = [
    orIlike("first_name", persianSearchVariants(q.split(" ")[0] || q)),
    orIlike("last_name", persianSearchVariants(q.split(" ").slice(-1)[0] || q)),
    orIlike("phone", [q]),
  ].filter(Boolean).join(",");
  const { data: resetRows } = resetOr
    ? await supabaseAdmin
        .from("password_reset_requests")
        .select("id, first_name, last_name, phone, status, created_at")
        .or(resetOr)
        .order("created_at", { ascending: false })
        .limit(20)
    : { data: [] };
  for (const r of resetRows ?? []) {
    const row = r as {
      first_name?: string;
      last_name?: string;
      phone?: string | null;
      status?: string;
      created_at?: string;
    };
    if (!traceMatchesQuery(q, [row.first_name, row.last_name, row.phone])) continue;
    traces.push({
      source: "password_reset",
      title: "درخواست بازیابی رمز",
      detail: `${row.first_name || ""} ${row.last_name || ""} — ${row.phone || "بدون شماره"} — ${row.status || "?"}`,
      created_at: row.created_at ?? null,
    });
  }

  const { data: dels } = await supabaseAdmin
    .from("admin_audit_log")
    .select("created_at, target, detail")
    .eq("action", "user_deleted")
    .order("created_at", { ascending: false })
    .limit(400);
  for (const row of dels ?? []) {
    const detail = (row as { detail?: Record<string, unknown> }).detail || {};
    const username = typeof detail.username === "string" ? detail.username : "";
    const target = (row as { target?: string | null }).target ?? null;
    if (!traceMatchesQuery(q, [username, target])) continue;
    traces.push({
      source: "audit_deleted",
      title: "حساب از پنل ادمین حذف شده",
      detail: username
        ? `@${username} حذف شده؛ اگر پشتیبان مانده باشد از تب بازیابی قابل دیدن است.`
        : "یک حساب با شناسهٔ منطبق حذف شده است.",
      user_id: target,
      username: username || null,
      created_at: (row as { created_at?: string }).created_at ?? null,
    });
    if (target) {
      const [{ data: live }, { count }] = await Promise.all([
        supabaseAdmin.from("user_data").select("user_id").eq("user_id", target).maybeSingle(),
        supabaseAdmin
          .from("user_data_backups")
          .select("id", { count: "exact", head: true })
          .eq("user_id", target),
      ]);
      if (live) {
        traces.push({
          source: "user_data",
          title: "دادهٔ زنده هنوز هست",
          detail: "ردیف user_data برای همین شناسه مانده؛ حساب ورود باید دوباره ساخته شود تا کاربر وارد شود.",
          user_id: target,
          username: username || null,
        });
      }
      if ((count ?? 0) > 0) {
        traces.push({
          source: "user_data_backups",
          title: "نسخهٔ پشتیبان موجود است",
          detail: `${count} نسخه در user_data_backups مانده است.`,
          user_id: target,
          username: username || null,
        });
      }
    }
  }

  return traces;
}

// ─── Admin: full user list (all profile pages + auth-only accounts) ──────────
// فقط SELECT. وضعیت اشتراک، دادهٔ کاربر و حساب ورود را تغییر/حذف نمی‌کند.
export const adminListAllUsers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.supabase, context.userId);
    const supabaseAdmin = await admin();
    const [profiles, authUsers, dataIds] = await Promise.all([
      listAllProfiles(supabaseAdmin),
      listAllAuthUsers(supabaseAdmin),
      listAllUserDataIds(supabaseAdmin),
    ]);
    return mergeAdminUsers(profiles, authUsers, dataIds);
  });

export type AdminLookupResult = {
  users: AdminListedUser[];
  phones: Record<string, string | null>;
  traces: AccountTrace[];
};

// اگر فهرست کامل به‌هر دلیل ناقص بود، جستجوی مستقیم یوزرنیم/نام حساب را پیدا می‌کند.
export const adminLookupUser = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { query: string }) => {
    const query = sanitizeAdminSearch(String(d?.query ?? ""));
    if (query.length < 2) throw new Error("عبارت جستجو خیلی کوتاه است.");
    return { query };
  })
  .handler(async ({ data, context }): Promise<AdminLookupResult> => {
    await assertAdmin(context.supabase, context.userId);
    const supabaseAdmin = await admin();
    const q = data.query;
    const uname = q.toLowerCase();
    const looksLikeUsername = /^[a-z0-9][a-z0-9._-]{0,39}$/.test(uname);
    let listed = mergeAdminUsers([], [], []);

    if (looksLikeUsername) {
      for (const candidate of usernameCandidates(uname)) {
        const byUsername = await lookupProfileByUsername(supabaseAdmin, candidate);
        if (byUsername) {
          listed = upsertListedUser(listed, { ...byUsername, missing_profile: false });
        }
        const authHit = await findAuthUserByUsername(supabaseAdmin, candidate);
        if (authHit?.id) {
          const { data: prof } = await supabaseAdmin
            .from("profiles")
            .select(PROFILE_LIST_COLS)
            .eq("id", authHit.id)
            .maybeSingle();
          listed = upsertListedUser(
            listed,
            prof
              ? { ...(prof as AdminListedUser), missing_profile: false }
              : syntheticProfileFromAuth(authHit),
            phoneFromAuthUser(authHit),
          );
        }
      }
    }

    const tokens = q.split(" ").filter(Boolean);
    const firstTok = tokens[0] || q;
    const lastTok = tokens[tokens.length - 1] || q;
    const nameParts = [
      orIlike("username", usernameCandidates(uname).concat([uname])),
      orIlike("first_name", persianSearchVariants(firstTok)),
      orIlike("last_name", persianSearchVariants(lastTok)),
    ].filter(Boolean);
    if (tokens.length >= 2) {
      for (const a of persianSearchVariants(tokens[0]!).slice(0, 2)) {
        for (const b of persianSearchVariants(tokens[tokens.length - 1]!).slice(0, 2)) {
          const aa = likeFragment(a);
          const bb = likeFragment(b);
          if (aa && bb) {
            nameParts.push(`and(first_name.ilike."%${aa}%",last_name.ilike."%${bb}%")`);
            nameParts.push(`and(first_name.ilike."%${bb}%",last_name.ilike."%${aa}%")`);
          }
        }
      }
    }
    const nameFilter = nameParts.filter(Boolean).join(",");
    if (nameFilter) {
      const { data: nameRows } = await supabaseAdmin
        .from("profiles")
        .select(PROFILE_LIST_COLS)
        .or(nameFilter)
        .limit(40);
      for (const row of (nameRows ?? []) as AdminListedUser[]) {
        listed = upsertListedUser(listed, { ...row, missing_profile: false });
      }
    }

    const reqFilter = [
      orIlike("username", usernameCandidates(uname).concat([uname])),
      orIlike("first_name", persianSearchVariants(firstTok)),
      orIlike("last_name", persianSearchVariants(lastTok)),
      orIlike("phone", [q]),
    ].filter(Boolean).join(",");
    const { data: reqRows } = reqFilter
      ? await supabaseAdmin
          .from("signup_requests")
          .select("username, first_name, last_name, phone")
          .or(reqFilter)
          .limit(20)
      : { data: [] as unknown[] };
    for (const r of reqRows ?? []) {
      const ru = String((r as { username?: string }).username ?? "").toLowerCase();
      if (!ru) continue;
      if (!listed.users.some((u) => u.username?.toLowerCase() === ru)) {
        const leftover = await findAuthUserByUsername(supabaseAdmin, ru);
        if (leftover?.id) {
          const { data: prof } = await supabaseAdmin
            .from("profiles")
            .select(PROFILE_LIST_COLS)
            .eq("id", leftover.id)
            .maybeSingle();
          listed = upsertListedUser(
            listed,
            prof
              ? { ...(prof as AdminListedUser), missing_profile: false }
              : syntheticProfileFromAuth(leftover),
            (r as { phone?: string | null }).phone || phoneFromAuthUser(leftover),
          );
        }
      }
      const phone = (r as { phone?: string | null }).phone;
      if (phone && !listed.phones[ru]) listed.phones[ru] = phone;
    }

    const traces = await collectAccountTraces(supabaseAdmin, q).catch((e: unknown) => {
      console.warn("[adminLookupUser] traces failed", e);
      return [] as AccountTrace[];
    });
    return { ...listed, traces };
  });

// ─── Admin: update full per-plan configuration (enabled/price/duration/discount) ──
export const updatePlanConfigs = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { plans: PlansConfig }) => {
    if (!d?.plans || typeof d.plans !== "object") throw new Error("داده‌های پلن نامعتبر است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const normalized = normalizePlans(data.plans);
    // Mirror paid-plan prices into legacy price_* columns so older readers stay in sync.
    const { error } = await supabaseAdmin
      .from("app_settings")
      .update({
        plans: normalized as any,
        price_1month: normalized["1month"].price,
        price_3month: normalized["3month"].price,
        price_6month: normalized["6month"].price,
        price_12month: normalized["12month"].price,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    if (error) throw new Error(error.message);
    invalidatePublicSettings();
    return { success: true };
  });

// ─── User: submit a renewal request (extends current account, no new signup) ──
export const submitRenewalRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: { plan: Plan; receipt_url?: string | null; receipt_note?: string | null; payment_confirmed: boolean }) => {
      if (!PAID_PLANS.includes(d.plan)) throw new Error("پلن نامعتبر است.");
      // یا عکس رسید، یا اطلاعات متنی واریز — یکی از این دو الزامی است
      if (!d.receipt_url && !d.receipt_note?.trim()) {
        throw new Error("لطفاً عکس رسید پرداخت را آپلود کنید یا کد پیگیری و تاریخ واریز را بنویسید.");
      }
      if (!d.payment_confirmed) throw new Error("لطفاً تایید کنید که پرداخت انجام شده است.");
      return d;
    },
  )
  .handler(async ({ data, context }) => {
    const supabaseAdmin = await admin();
    await enforceRateLimit(supabaseAdmin, "renewal", context.userId, 5, 3600);

    const plansCfg = await loadPlansConfig(supabaseAdmin);
    if (!plansCfg[data.plan]?.enabled) throw new Error("این پلن در حال حاضر غیرفعال است.");

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id, username, first_name, last_name")
      .eq("id", context.userId)
      .maybeSingle();
    if (!profile) throw new Error("پروفایل یافت نشد.");

    // اگر درخواست تمدید فعال (در انتظار) از قبل دارد، اجازه ارسال دوباره نده —
    // مگر اینکه همین چند دقیقه پیش با همین پلن ثبت شده باشد: یعنی صفحه بعد از
    // قطعی شبکه همان درخواست را دوباره فرستاده و باید همان نتیجه‌ی موفق را بگیرد.
    const { data: existing } = await supabaseAdmin
      .from("signup_requests")
      .select("id, plan, created_at")
      .eq("target_user_id", context.userId)
      .eq("request_type", "renewal")
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existing) {
      const age = Date.now() - new Date(String((existing as any).created_at ?? "")).getTime();
      if ((existing as any).plan === data.plan && Number.isFinite(age) && age >= 0 && age < 15 * 60 * 1000) {
        return { id: existing.id };
      }
      throw new Error("درخواست تمدید قبلی شما هنوز در انتظار بررسی است.");
    }

    const renewalBase = {
      first_name: profile.first_name || "",
      last_name: profile.last_name || "",
      username: profile.username,
      plan: data.plan,
      payment_confirmed: data.payment_confirmed,
      receipt_url: data.receipt_url ?? null,
      password_set: true,
      request_type: "renewal",
      target_user_id: context.userId,
    };
    const note = data.receipt_note?.trim().slice(0, 500);

    let result = await supabaseAdmin
      .from("signup_requests")
      .insert((note ? { ...renewalBase, receipt_note: note } : renewalBase) as any)
      .select("id")
      .single();

    // اگر ستون receipt_note هنوز مهاجرت نشده، بدون آن دوباره تلاش کن تا
    // درخواست تمدید کاربر هرگز به‌خاطر مهاجرت انجام‌نشده شکست نخورد.
    let noteMissing = false;
    if (note && /receipt_note/i.test(result.error?.message || "")) {
      noteMissing = true;
      result = await supabaseAdmin
        .from("signup_requests")
        .insert(renewalBase as any)
        .select("id")
        .single();
    }
    if (result.error) throw new Error(result.error.message);
    if (note && noteMissing) {
      await stashReceiptNote(supabaseAdmin, context.userId, result.data.id, note);
    }
    return { id: result.data.id };
  });

// ─── Public: payment + plans info for signup/renew pages ─────────────────────
// Returns only safe payment display fields and the active plans config.
// Used by anon and authenticated users so we can keep the underlying table
// locked down behind admin-only RLS.
export const getPublicSettings = createServerFn({ method: "GET" }).handler(async () => {
  if (publicSettingsCache && Date.now() - publicSettingsCache.at < PUBLIC_SETTINGS_TTL_MS) {
    return { ...publicSettingsCache.value, turnstile_site_key: getTurnstileSiteKey() };
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("app_settings")
    .select("card_number, card_holder, bank_name, plans")
    .eq("id", 1)
    .maybeSingle();
  const value: PublicSettings = {
    card_number: (data as any)?.card_number ?? "",
    card_holder: (data as any)?.card_holder ?? "",
    bank_name: (data as any)?.bank_name ?? "",
    plans: normalizePlans((data as any)?.plans),
  };
  publicSettingsCache = { at: Date.now(), value };
  return { ...value, turnstile_site_key: getTurnstileSiteKey() };
});

function normalizeIranPhone(p: string): string {
  return p.replace(/\s+/g, "").replace(/^\+98/, "0").replace(/^98/, "0");
}

// ─── Public: submit password recovery request ────────────────────────────────
// فقط نام، نام خانوادگی و شماره ثبت می‌شود تا ادمین در پنل ببیند.
// عوض کردن رمز از همین‌جا انجام نمی‌شود — ادمین از تب کاربران رمز را دستی تغییر می‌دهد.
export const submitPasswordResetRequest = createServerFn({ method: "POST" })
  .inputValidator(
    (d: {
      first_name: string;
      last_name: string;
      phone: string;
      turnstile_token?: string | null;
    }) => {
    const first_name = requireName(d.first_name, "نام");
    const last_name = requireName(d.last_name, "نام خانوادگی");
    const phone = normalizeIranPhone(d.phone || "");
    if (!/^09\d{9}$/.test(phone)) throw new Error("شماره موبایل را به‌صورت ۰۹xxxxxxxxx وارد کنید.");
    return { first_name, last_name, phone, turnstile_token: d.turnstile_token ?? null };
  })
  .handler(async ({ data }) => {
    await assertTurnstileToken(data.turnstile_token);
    const supabaseAdmin = await admin();
    const resetCaps = passwordResetRateCaps(isTurnstileConfigured());
    // بدون سقف، این فرم عمومی می‌تواند جدول را پر کند و پنل ادمین را
    // با درخواست‌های جعلی «بازیابی رمز» غرق کند.
    await enforceRateLimit(
      supabaseAdmin,
      "pwd-reset",
      clientIp(),
      resetCaps.ipMax,
      resetCaps.ipWindow,
    );

    const { data: recentRows } = await supabaseAdmin
      .from("password_reset_requests")
      .select("id")
      .eq("phone", data.phone)
      .eq("status", "pending")
      .gte("created_at", new Date(Date.now() - 30 * 60 * 1000).toISOString())
      .limit(1);
    const recent = recentRows?.[0];
    if (recent) {
      return { id: recent.id as string, alreadyPending: true };
    }

    const insert = await supabaseAdmin
      .from("password_reset_requests")
      .insert({
        first_name: data.first_name,
        last_name: data.last_name,
        phone: data.phone,
        status: "pending",
      })
      .select("id")
      .single();
    if (insert.error) throw new Error(insert.error.message);
    return { id: insert.data.id as string, alreadyPending: false };
  });

export type PasswordResetRequestRow = {
  id: string;
  first_name: string;
  last_name: string;
  phone: string;
  status: "pending" | "resolved" | "rejected";
  created_at: string;
  reviewed_at: string | null;
};

export const adminListPasswordResetRequests = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("password_reset_requests")
      .select("id, first_name, last_name, phone, status, created_at, reviewed_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    return (data ?? []) as PasswordResetRequestRow[];
  });

/** فقط وضعیت درخواست را «انجام شد» می‌کند — رمز را تغییر نمی‌دهد. */
export const adminAckPasswordReset = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => {
    if (!d.id) throw new Error("شناسه درخواست لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("password_reset_requests")
      .update({
        status: "resolved",
        reviewed_at: new Date().toISOString(),
        resolved_by: context.userId,
      })
      .eq("id", data.id);
    if (error) throw new Error(error.message);
    return { success: true };
  });

const USER_DATA_FIELDS = [
  "products",
  "categories",
  "invoices",
  "current_invoice",
  "settings",
  "customers",
  "students",
  "purchases",
  "expenses",
  "reminders",
  "accounts",
  "account_txs",
  "production",
  "manual_ledger",
] as const;

function mergeUserDataRows(
  live: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of USER_DATA_FIELDS) {
    const liveHas = !!live && Object.prototype.hasOwnProperty.call(live, field);
    const inHas = !!incoming && Object.prototype.hasOwnProperty.call(incoming, field);
    if (!liveHas && !inHas) continue;
    const a = live?.[field];
    const b = incoming?.[field];
    if (field === "settings") {
      payload[field] = mergeSettingsKeepBoth(a, b);
    } else if (field === "current_invoice") {
      payload[field] = b ?? a ?? null;
    } else {
      payload[field] = unionMergeById(a, b);
    }
  }
  return payload;
}

async function upsertUserDataFlexible(
  supabaseAdmin: { from: (t: string) => any },
  payload: Record<string, unknown>,
): Promise<void> {
  let current = { ...payload };
  for (let i = 0; i < 12; i++) {
    const { error } = await supabaseAdmin
      .from("user_data")
      .upsert(current as never, { onConflict: "user_id" });
    if (!error) return;
    const col = missingUserDataColumnFromError(error.message);
    if (!col || !(col in current)) throw new Error(error.message);
    current = stripMissingUserDataColumn(current, col);
  }
  throw new Error("ذخیره داده به‌خاطر ستون ناموجود ممکن نشد.");
}

function previewFromRow(row: Record<string, unknown> | null | undefined) {
  const products = Array.isArray(row?.products) ? (row!.products as { name?: unknown }[]) : [];
  const invoices = Array.isArray(row?.invoices) ? (row!.invoices as unknown[]) : [];
  return {
    product_count: products.length,
    invoice_count: invoices.length,
    sample_names: products
      .slice(0, 10)
      .map((p) => String(p?.name ?? "").trim())
      .filter(Boolean),
  };
}

export type UserDataBackupPreview = {
  id: string;
  created_at: string;
  product_count: number;
  invoice_count: number;
  sample_names: string[];
};

export const adminListUserDataBackups = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    return { user_id: d.user_id };
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    const supabaseAdmin = await admin();
    const [{ data: live }, { data: rows, error }] = await Promise.all([
      supabaseAdmin.from("user_data").select("*").eq("user_id", data.user_id).maybeSingle(),
      supabaseAdmin
        .from("user_data_backups")
        .select("id, created_at, snapshot")
        .eq("user_id", data.user_id)
        .order("created_at", { ascending: false })
        .limit(40),
    ]);
    if (error) throw new Error(error.message);
    const backups: UserDataBackupPreview[] = (rows ?? []).map((r: { id: string; created_at: string; snapshot: unknown }) => ({
      id: r.id,
      created_at: r.created_at,
      ...previewFromRow((r.snapshot || {}) as Record<string, unknown>),
    }));
    return {
      live: previewFromRow((live || {}) as Record<string, unknown>),
      backups,
    };
  });

export const adminRestoreUserDataBackup = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string; backup_id: string; admin_password: string }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    if (!d.backup_id) throw new Error("شناسه نسخه پشتیبان لازم است.");
    if (!d.admin_password) throw new Error("رمز ادمین لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    await requireAdminPassword(data.admin_password);
    const supabaseAdmin = await admin();
    await enforceRateLimit(
      supabaseAdmin,
      "admin-restore",
      context.userId,
      20,
      3600,
      "تعداد بازیابی در این ساعت به سقف رسیده است.",
    );

    const { data: backup, error: bErr } = await supabaseAdmin
      .from("user_data_backups")
      .select("id, user_id, snapshot, created_at")
      .eq("id", data.backup_id)
      .maybeSingle();
    if (bErr || !backup) throw new Error(bErr?.message || "نسخه پشتیبان یافت نشد.");
    if (backup.user_id !== data.user_id) throw new Error("این نسخه متعلق به این کاربر نیست.");

    const snap = (backup.snapshot || {}) as Record<string, unknown>;
    const { data: live } = await supabaseAdmin
      .from("user_data")
      .select("*")
      .eq("user_id", data.user_id)
      .maybeSingle();
    if (live) {
      await supabaseAdmin
        .from("user_data_backups")
        .insert({ user_id: data.user_id, snapshot: live })
        .then(() => {}, () => {});
    }

    const payload: Record<string, unknown> = {
      user_id: data.user_id,
      updated_at: new Date().toISOString(),
      ...mergeUserDataRows((live || {}) as Record<string, unknown>, snap),
    };

    await upsertUserDataFlexible(supabaseAdmin, payload);

    await auditLog(supabaseAdmin, {
      actor_id: context.userId,
      action: "user_data_restored",
      target: data.user_id,
      detail: { backup_id: data.backup_id, backup_at: backup.created_at },
    });
    return { success: true, restored_at: backup.created_at as string };
  });

export const adminMergeAllUserDataBackups = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { user_id: string; admin_password: string }) => {
    if (!d.user_id) throw new Error("شناسه کاربر لازم است.");
    if (!d.admin_password) throw new Error("رمز ادمین لازم است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    await assertAdmin(context.supabase, context.userId);
    await requireAdminPassword(data.admin_password);
    const supabaseAdmin = await admin();
    const { data: live } = await supabaseAdmin
      .from("user_data")
      .select("*")
      .eq("user_id", data.user_id)
      .maybeSingle();
    const { data: rows, error } = await supabaseAdmin
      .from("user_data_backups")
      .select("snapshot, created_at")
      .eq("user_id", data.user_id)
      .order("created_at", { ascending: true })
      .limit(80);
    if (error) throw new Error(error.message);

    if (live) {
      await supabaseAdmin
        .from("user_data_backups")
        .insert({ user_id: data.user_id, snapshot: live })
        .then(() => {}, () => {});
    }

    let merged: Record<string, unknown> = { ...(live || {}) };
    for (const row of rows ?? []) {
      merged = mergeUserDataRows(merged, (row.snapshot || {}) as Record<string, unknown>);
    }
    merged = mergeUserDataRows(merged, (live || {}) as Record<string, unknown>);

    const payload = {
      user_id: data.user_id,
      updated_at: new Date().toISOString(),
      ...merged,
    };
    await upsertUserDataFlexible(supabaseAdmin, payload);

    await auditLog(supabaseAdmin, {
      actor_id: context.userId,
      action: "user_data_union_restored",
      target: data.user_id,
      detail: { backups: (rows ?? []).length },
    });
    return {
      success: true,
      ...previewFromRow(merged),
    };
  });


export const openCheckoutAccount = createServerFn({ method: "POST" })
  .inputValidator((d: { phone: string; password: string; token: string }) => {
    if (!/^09\d{9}$/.test(d.phone)) throw new Error("شماره موبایل را بررسی کنید.");
    return { ...d, password: validatePassword(d.password) };
  })
  .handler(async ({ data }) => {
    const db = await admin();
    await assertTurnstileToken(data.token, "checkout:"+data.phone);
    const caps=signupRateCaps(isTurnstileConfigured());
    await enforceRateLimit(db,"checkout-signup",clientIp(),caps.ipMax,caps.ipWindow);
    await enforceRateLimit(db,"checkout-signup-global","all",caps.globalMax,caps.globalWindow);
    const email = toEmail(data.phone);
    const created = await db.auth.admin.createUser({ email, password: data.password, email_confirm: true,
      app_metadata: { checkout_account: true }, user_metadata: { username: data.phone, phone: data.phone } });
    if (created.error && !isAuthUserAlreadyRegistered(created.error.message)) throw new Error("ساخت حساب ممکن نشد. دوباره تلاش کنید.");
    let session;
    try { session = await serverSignIn(email, data.password); }
    catch { throw new Error("اگر حساب دارید، رمز همان حساب را وارد کنید یا از بازیابی رمز کمک بگیرید."); }
    let recovery: string | null = null;
    if (session.user.app_metadata.checkout_account) {
      const { error } = await db.from("profiles").upsert({ id: session.user.id, username: data.phone, status: "pending" },
        { onConflict: "id", ignoreDuplicates: true });
      if (error) throw new Error("تکمیل حساب ممکن نشد. دوباره تلاش کنید.");
      const code = crypto.randomUUID();
      const { createHash } = await import("node:crypto");
      const saved = await (db as any).from("checkout_recovery").insert({user_id: session.user.id,
        digest: createHash("sha256").update(code).digest("hex")});
      if (saved.error && saved.error.code !== "23505") throw new Error("ذخیره کد بازیابی ممکن نشد.");
      if (!saved.error) recovery = code;
    }
    return { access_token: session.access_token, refresh_token: session.refresh_token, recovery };
  });

export const recoverCheckoutAccount = createServerFn({ method: "POST" })
  .inputValidator((d: { code: string; password: string }) => {
    if (!/^[0-9a-f-]{36}$/i.test(d.code)) throw new Error("کد بازیابی معتبر نیست.");
    return { code: d.code.toLowerCase(), password: validatePassword(d.password) };
  })
  .handler(async ({data}) => {
    const db = await admin();
    await enforceRateLimit(db,"checkout-recovery",clientIp(),10,3600);
    const {createHash} = await import("node:crypto");
    const {data: row,error} = await (db as any).from("checkout_recovery").delete()
      .eq("digest",createHash("sha256").update(data.code).digest("hex")).select("user_id").maybeSingle();
    if (error || !row) throw new Error("کد بازیابی معتبر نیست یا قبلاً استفاده شده است.");
    const result = await db.auth.admin.updateUserById(row.user_id,{password:data.password});
    if (result.error) {
      // Restore only the consumed credential; never overwrite a newly issued recovery code.
      const restored = await (db as any).from("checkout_recovery").upsert({
        user_id:row.user_id, digest:createHash("sha256").update(data.code).digest("hex")
      }, {onConflict:"user_id", ignoreDuplicates:true});
      if(restored.error) throw new Error("تغییر رمز کامل نشد. با پشتیبانی تماس بگیرید.");
      throw new Error("تغییر رمز کامل نشد. دوباره تلاش کنید.");
    }
    return { ok: true };
  });
