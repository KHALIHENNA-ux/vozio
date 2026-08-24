import { supabaseAdmin, supabaseServer } from "./supabase";
import { resolvePhoneNumberId } from "./vapi";
import {
  isWithinCallingHours,
  loadCodConfirmContext,
  placeCodConfirmCall,
  type DiallableOrder,
} from "./flows/cod-confirm-runner";
import type { OrderItem } from "./flows/cod-confirm";

/**
 * Order operations a logged-in MERCHANT performs: adding orders by hand or by
 * CSV, and asking for a call to be placed.
 *
 * The machine equivalents live under /api/flows/cod-confirm/trigger and are
 * authenticated by the shared Vapi secret. This file is the other door into the
 * same engine, and the difference is only who is asking: here the identity comes
 * from a Supabase session, and RLS - not application code - decides which orders
 * that identity may see or touch.
 */

/** E.164, the only shape Vapi will dial. */
export const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Local numbers become E.164 with the merchant's country code.
 *
 * Merchants paste "06 12 34 56 78" off a Shopify order or a WhatsApp message;
 * refusing that outright would make manual entry unusable in the exact market
 * this product is for. The conversion is deliberately narrow (leading 0 or 00
 * only) and the caller shows the result back, so a number that gets rewritten
 * is visible rather than silently dialled.
 */
export function normalizePhone(raw: string, countryCode = process.env.DEFAULT_COUNTRY_CODE ?? "+212"): string {
  const cleaned = raw.replace(/[\s().-]/g, "");
  if (cleaned.startsWith("+")) return cleaned;
  if (cleaned.startsWith("00")) return `+${cleaned.slice(2)}`;
  if (cleaned.startsWith("0")) return `${countryCode}${cleaned.slice(1)}`;
  return cleaned;
}

/**
 * "2x tajine; mint tea x3; bread" -> [{name:"tajine",qty:2}, ...]
 *
 * The agent reads these back to the customer, so an unparseable entry becomes a
 * plain item with no quantity rather than being dropped: a missing line on a COD
 * confirmation is worse than a missing "2".
 */
export function parseItems(raw: string | null | undefined): OrderItem[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const leading = part.match(/^(\d+)\s*[x*]?\s+(.*)$/i);
      if (leading) return { name: leading[2].trim(), qty: Number(leading[1]) };
      const trailing = part.match(/^(.*?)\s*[x*]\s*(\d+)$/i);
      if (trailing) return { name: trailing[1].trim(), qty: Number(trailing[2]) };
      return { name: part };
    })
    .filter((item) => item.name.length > 0);
}

export type SessionMerchant = { userId: string; merchantId: string; agentId: string | null };

/**
 * The merchant behind the current session, resolved through RLS.
 *
 * Nothing here filters by merchant_id in application code: the select returns
 * the caller's merchants because the policy says so. If the policy were wrong,
 * that is a bug to see and fix, not one to paper over with a WHERE clause.
 */
export async function sessionMerchant(): Promise<SessionMerchant | null> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: merchants } = await supabase.from("merchants").select("id").limit(1);
  const merchantId = merchants?.[0]?.id;
  if (!merchantId) return null;

  const { data: agents } = await supabase
    .from("agents")
    .select("id")
    .eq("merchant_id", merchantId)
    .order("created_at", { ascending: true })
    .limit(1);

  return { userId: user.id, merchantId, agentId: agents?.[0]?.id ?? null };
}

export type TriggerResult = { status: number; body: Record<string, unknown> };

/**
 * Places a cod_confirm call for one existing order, on behalf of the session.
 *
 * The authorisation is the RLS read: if this session cannot select the order,
 * it does not exist as far as this function is concerned. Only after that does
 * the service-role client take over to do the dial bookkeeping, and the
 * merchant ids are compared once more before it does - a service-role write is
 * unconstrained by policy, so it must never be handed an id the session did not
 * prove it owns.
 */
export async function triggerCallFromSession(orderId: string): Promise<TriggerResult> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { status: 401, body: { error: "not signed in" } };

  const { data: order } = await supabase
    .from("orders_sync")
    .select(
      "id, merchant_id, external_order_id, customer_name, customer_phone, items, total_amount, currency, language_hint, status, attempts"
    )
    .eq("id", orderId)
    .maybeSingle();
  if (!order) return { status: 404, body: { error: "order not found" } };

  const { data: agent } = await supabase
    .from("agents")
    .select("id")
    .eq("merchant_id", order.merchant_id)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!agent) {
    return { status: 409, body: { error: "no agent is configured for this merchant" } };
  }

  const admin = supabaseAdmin();
  const loaded = await loadCodConfirmContext(admin, agent.id);
  if ("failure" in loaded) {
    return { status: loaded.failure.status, body: loaded.failure.body };
  }
  const ctx = loaded.ctx;

  if (ctx.merchantId !== order.merchant_id) {
    return { status: 403, body: { error: "that agent belongs to another merchant" } };
  }

  const hours = isWithinCallingHours(ctx.config);
  if (!hours.ok) {
    return {
      status: 409,
      body: {
        error: `outside the calling window - it is ${hours.localTime} in ${ctx.config.timezone}, calls run ${ctx.config.calling_hours.start}-${ctx.config.calling_hours.end}`,
      },
    };
  }

  try {
    ctx.phoneNumberId = await resolvePhoneNumberId(ctx.assistantId);
  } catch (err) {
    return { status: 502, body: { error: String(err).slice(0, 300) } };
  }

  const result = await placeCodConfirmCall(admin, order as DiallableOrder, ctx);
  if (result.status === "calling") return { status: 200, body: result };
  if (result.status === "skipped") return { status: 409, body: result };
  return { status: 502, body: result };
}
