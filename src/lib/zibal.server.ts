import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { normalizePlans, effectivePrice } from "@/lib/plans";
import type { SubscriptionPlan } from "@/lib/supabase";
import { enforceRateLimit } from "@/lib/rate-limit.server";

// New migration tables are not in the generated Supabase client types yet.
const db = supabaseAdmin as any;
async function gateway(path: "request" | "verify" | "inquiry", body: Record<string, unknown>) {
  const merchant = process.env.ZIBAL_MERCHANT?.trim();
  if (!merchant) throw new Error("درگاه آماده نیست. می‌توانید کارت‌به‌کارت کنید.");
  const res = await fetch("https://gateway.zibal.ir/v1/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, merchant }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("ارتباط با زیبال برقرار نشد.");
  return res.json();
}

export async function checkoutOrder(
  userId: string,
  plan: SubscriptionPlan,
  price: number,
  id: string,
) {
  await enforceRateLimit(db, "checkout", userId, 30, 600);
  const settings = await db.from("app_settings").select("plans").eq("id", 1).single();
  if (settings.error) throw new Error("دریافت قیمت ممکن نشد.");
  const cfg = normalizePlans(settings.data.plans)[plan];
  if (
    !cfg?.enabled ||
    plan === "trial" ||
    effectivePrice(cfg) !== price ||
    !Number.isSafeInteger(price * 10) ||
    price <= 0
  )
    throw new Error("قیمت یا وضعیت پلن تغییر کرده است. صفحه را تازه کنید.");
  const reserved = await db.rpc("reserve_subscription_order", {
    request_id: id,
    owner_id: userId,
    chosen_plan: plan,
    price: price * 10,
    duration: cfg.duration_minutes,
  });
  if (reserved.error) throw new Error("ثبت سفارش ممکن نشد.");
  const result = await db
    .from("subscription_orders")
    .select("*")
    .eq("id", reserved.data)
    .eq("user_id", userId)
    .single();
  if (
    result.error ||
    result.data.plan !== plan ||
    result.data.amount_rial !== price * 10 ||
    result.data.paid_at
  )
    throw new Error("سفارش تغییر کرده یا قبلاً پرداخت شده است. صفحه را تازه کنید.");
  return result.data;
}

export async function startGateway(order: Awaited<ReturnType<typeof checkoutOrder>>) {
  if (order.receipt_id) throw new Error("رسید این سفارش برای بررسی ثبت شده است.");
  if (order.track_id) return String(order.track_id);
  const result = await gateway("request", {
    amount: order.amount_rial,
    orderId: order.id,
    callbackUrl: "https://kamixapp.ir/api/payment/zibal/return",
    description: "اشتراک کامیکس",
  });
  const track = Number(result.trackId);
  if (result.result !== 100 || !Number.isSafeInteger(track) || track <= 0)
    throw new Error("ایجاد پرداخت ممکن نشد. دوباره تلاش کنید یا کارت‌به‌کارت کنید.");
  const saved = await db
    .from("subscription_orders")
    .update({ track_id: track })
    .eq("id", order.id)
    .is("track_id", null)
    .select("track_id")
    .maybeSingle();
  if (saved.error) throw new Error("ثبت شناسه پرداخت ممکن نشد.");
  if (saved.data) return String(track);
  const existing = await db
    .from("subscription_orders")
    .select("track_id")
    .eq("id", order.id)
    .single();
  if (!existing.data?.track_id) throw new Error("ثبت سفارش کامل نشد.");
  return String(existing.data.track_id);
}

export async function verifyTrack(track: string, owner?: string) {
  if (!/^\d{1,16}$/.test(track)) return false;
  let query = db.from("subscription_orders").select("*").eq("track_id", track);
  if (owner) query = query.eq("user_id", owner);
  const { data: order, error } = await query.maybeSingle();
  if (error || !order) return false;
  if (order.paid_at) return true;
  let response = await gateway("verify", { trackId: track });
  if (response.result === 201) {
    response = await gateway("inquiry", { trackId: track });
    if (response.status !== 1) return false;
  }
  if (
    response.result !== 100 ||
    Number(response.amount) !== order.amount_rial ||
    response.orderId !== order.id
  )
    return false;
  const applied = await db.rpc("apply_subscription_order", { order_id: order.id });
  if (applied.error) throw new Error("ثبت پرداخت کامل نشد. از صفحه اشتراک دوباره پیگیری کنید.");
  return true;
}
