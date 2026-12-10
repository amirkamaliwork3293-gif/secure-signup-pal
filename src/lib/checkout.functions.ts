import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SubscriptionPlan } from "@/lib/supabase";

type Input = {
  id: string;
  plan: SubscriptionPlan;
  price: number;
  method: "online" | "manual";
  path?: string | null;
  note?: string | null;
};
export const placeOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: Input) => {
    if (
      !/^[\da-f-]{36}$/i.test(d.id) ||
      !["1month", "3month", "6month", "12month"].includes(d.plan)
    )
      throw new Error("سفارش نامعتبر است.");
    if (!["manual", "online"].includes(d.method)) throw new Error("روش پرداخت نامعتبر است.");
    return d;
  })
  .handler(async ({ data, context }) => {
    const { checkoutOrder, startGateway } = await import("./zibal.server");
    const order = await checkoutOrder(context.userId, data.plan, data.price, data.id);
    if (data.method === "online") return { track: await startGateway(order) };
    if (!data.path && !data.note?.trim()) throw new Error("رسید پرداخت لازم است.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const res = await (supabaseAdmin as any).rpc("attach_checkout_receipt", {
      order_id: order.id,
      owner_id: context.userId,
      receipt_path: data.path || null,
      note: data.note?.slice(0, 500) || null,
    });
    if (res.error) throw new Error("ثبت رسید ممکن نشد. وضعیت سفارش را بررسی کنید.");
    return { track: null };
  });

export const lookupCheckout = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await (supabaseAdmin as any)
      .from("subscription_orders")
      .select("id,track_id,paid_at,receipt_id,plan,amount_rial,signup_requests(status)")
      .eq("user_id", context.userId)
      .order("created_at", { ascending: false })
      .limit(5);
    if (error) throw new Error("دریافت وضعیت سفارش ممکن نشد.");
    return data as {
      id: string;
      track_id: number | null;
      paid_at: string | null;
      receipt_id: string | null;
      signup_requests: {status:string} | null;
      plan: SubscriptionPlan;
      amount_rial: number;
    }[];
  });

export const checkPayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { track: string }) => d)
  .handler(async ({ data, context }) => {
    const { verifyTrack } = await import("./zibal.server");
    return verifyTrack(data.track, context.userId);
  });
