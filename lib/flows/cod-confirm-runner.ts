import type { SupabaseClient } from "@supabase/supabase-js";
import { vapiFetch } from "../vapi";
import { canPlaceOutboundCall, planAllows } from "../billing/enforcement";
import { subscriptionForMerchant } from "../billing/subscription";
import {
  buildAssistantOverrides,
  withDefaults,
  type CodConfirmConfig,
  type OrderItem,
} from "./cod-confirm";

/**
 * The shared cod_confirm dial core.
 *
 * Two callers place these calls now: the machine trigger
 * (/api/flows/cod-confirm/trigger, authenticated by the shared Vapi secret) and
 * the dashboard's per-order Call button (authenticated by a merchant session).
 * The rules that keep a customer from being called twice - the diallable-status
 * list, the attempt cap, the calling window, and the atomic claim - live here so
 * there is exactly one copy of them. Two copies would drift, and the failure
 * mode of that drift is phoning a real customer who already said no.
 *
 * The machine route's request and response shapes are unchanged; it now imports
 * these instead of holding its own copy.
 */

/**
 * Statuses a call may be placed from. 'calling' is excluded so a live call is
 * never dialled twice; confirmed/cancelled are excluded so a decided order is
 * never re-asked. callback_requested is diallable because the customer asked to
 * be called back, and failed because the customer was never reached at all -
 * the attempt cap is what stops either from looping.
 */
export const DIALLABLE = ["pending", "no_answer", "callback_requested", "failed"];

export type DiallableOrder = {
  id: string;
  external_order_id: string;
  customer_name: string | null;
  customer_phone: string;
  items: OrderItem[] | null;
  total_amount: number | string | null;
  currency: string;
  language_hint: string | null;
  status: string;
  attempts: number;
};

export type CodConfirmContext = {
  agentId: string;
  merchantId: string;
  merchantName: string;
  /**
   * Why billing forbids dialling right now, or null when it does not.
   *
   * Resolved when the context loads rather than at the dial, so the dashboard
   * can render the reason next to a disabled Call button using exactly the
   * string the dial itself would refuse with.
   */
  billingBlock: string | null;
  config: CodConfirmConfig;
  backendBase: string;
  webhookSecret: string;
  assistantId: string;
  phoneNumberId: string | null;
};

export type ContextFailure = { status: number; body: Record<string, unknown> };

export function isWithinCallingHours(config: CodConfirmConfig) {
  // hourCycle h23 rather than hour12:false: the latter renders midnight as
  // "24:00" in some ICU builds, which would compare above any end time.
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date());
  const { start, end } = config.calling_hours;
  // Zero-padded HH:MM compares correctly as a string.
  return { ok: localTime >= start && localTime < end, localTime };
}

/**
 * Loads everything a dial needs for one agent: the merchant, the flow toggle,
 * the config, and the env the Vapi call itself requires. Returns a route-shaped
 * failure rather than throwing, because each of these is a distinct thing the
 * caller has to explain to a human.
 */
export async function loadCodConfirmContext(
  supabase: SupabaseClient,
  agentId: string
): Promise<{ ctx: CodConfirmContext } | { failure: ContextFailure }> {
  const { data: agent, error: agentError } = await supabase
    .from("agents")
    .select("id, merchant_id, name, merchants(name)")
    .eq("id", agentId)
    .maybeSingle();
  if (agentError || !agent) {
    return { failure: { status: 404, body: { error: `unknown agent ${agentId}` } } };
  }
  const merchant = agent.merchants as unknown as { name: string } | null;
  const merchantName = (merchant?.name ?? agent.name).replace(/\s*\(test\)$/, "");

  // The toggle. A disabled or absent flow row means this service is not sold to
  // this agent, so nothing is dialled.
  const { data: flow } = await supabase
    .from("flows")
    .select("enabled, config")
    .eq("agent_id", agentId)
    .eq("type", "cod_confirm")
    .maybeSingle();
  if (!flow?.enabled) {
    return {
      failure: {
        status: 409,
        body: { error: `cod_confirm is not enabled for agent ${agentId}` },
      },
    };
  }

  const backendBase = (process.env.BACKEND_BASE_URL ?? "").replace(/\/$/, "");
  const webhookSecret = process.env.VAPI_WEBHOOK_SECRET;
  const assistantId = process.env.VAPI_ASSISTANT_ID;
  if (!backendBase || !webhookSecret || !assistantId) {
    return {
      failure: {
        status: 500,
        body: {
          error: "BACKEND_BASE_URL, VAPI_WEBHOOK_SECRET and VAPI_ASSISTANT_ID must all be set",
        },
      },
    };
  }

  // BILLING. Two separate questions, and they fail differently:
  //   - plan entitlement: does this plan include cod_confirm at all? Applies
  //     whether or not enforcement is on - a Starter merchant does not get
  //     Growth's feature set because a flag is off.
  //   - payment standing: is the subscription paid up? Returns allowed:true
  //     whenever BILLING_ENFORCEMENT is off, which is the default.
  // Neither can touch inbound. This is the outbound dialler; inbound answering
  // has no gate anywhere in the codebase, by design.
  const subscription = await subscriptionForMerchant(supabase, agent.merchant_id);
  const entitlement = planAllows(subscription, "cod_confirm");
  const standing = canPlaceOutboundCall(subscription);
  const billingBlock = !entitlement.allowed
    ? entitlement.reason
    : !standing.allowed
      ? standing.reason
      : null;

  return {
    ctx: {
      agentId: agent.id,
      merchantId: agent.merchant_id,
      merchantName,
      billingBlock,
      config: withDefaults(flow.config as Partial<CodConfirmConfig>),
      backendBase,
      webhookSecret,
      assistantId,
      phoneNumberId: null,
    },
  };
}

/**
 * Why this order cannot be dialled right now, or null if it can.
 *
 * The dashboard renders this string next to a disabled Call button, and
 * placeCodConfirmCall() re-checks the same conditions before dialling: a page
 * rendered ten minutes ago must not be able to place a call the rules now
 * forbid.
 */
export function undiallableReason(
  order: Pick<DiallableOrder, "status" | "attempts" | "customer_phone">,
  config: CodConfirmConfig,
  billingBlock: string | null = null
): string | null {
  // Billing first: it is the reason least likely to be guessed from the row.
  if (billingBlock) return billingBlock;
  if (order.status === "calling") return "a call is in progress";
  if (!DIALLABLE.includes(order.status)) return `already ${order.status}`;
  if (order.attempts >= config.max_attempts) {
    return `attempt cap reached (${order.attempts}/${config.max_attempts})`;
  }
  if (!order.customer_phone) return "no phone number on this order";
  return null;
}

export type PlaceCallResult =
  | { external_order_id: string; order_id: string; status: "skipped"; reason: string }
  | {
      external_order_id: string;
      order_id: string;
      status: "calling";
      vapi_call_id: string;
      attempt: number;
    }
  | { external_order_id: string; order_id: string; status: "error"; error: string };

/**
 * Claims the order, dials it, and releases the claim if the dial fails.
 *
 * Must be called with a service-role client: it writes the 'calling' bookkeeping
 * that the merchant-facing policies do not cover. Authorisation that the caller
 * may touch this order happens BEFORE this point - the machine route by shared
 * secret, the dashboard route by reading the order through RLS first.
 */
export async function placeCodConfirmCall(
  supabase: SupabaseClient,
  order: DiallableOrder,
  ctx: CodConfirmContext
): Promise<PlaceCallResult> {
  const base = { external_order_id: order.external_order_id, order_id: order.id };

  const blocked = undiallableReason(order, ctx.config, ctx.billingBlock);
  if (blocked) return { ...base, status: "skipped", reason: blocked };

  const overrides = buildAssistantOverrides({
    order,
    merchantName: ctx.merchantName,
    agentId: ctx.agentId,
    merchantId: ctx.merchantId,
    config: ctx.config,
    backendBase: ctx.backendBase,
    webhookSecret: ctx.webhookSecret,
  });

  // Atomic claim. Two concurrent triggers both read 'pending', but Postgres
  // re-checks this WHERE clause after the first commits, so the second matches
  // zero rows and the customer is never called twice.
  const { data: claimed } = await supabase
    .from("orders_sync")
    .update({
      status: "calling",
      attempts: order.attempts + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("id", order.id)
    .in("status", DIALLABLE)
    .select()
    .maybeSingle();
  if (!claimed) {
    return { ...base, status: "skipped", reason: "another trigger claimed this order first" };
  }

  try {
    const call = await vapiFetch<{ id: string }>("/call", "POST", {
      assistantId: ctx.assistantId,
      phoneNumberId: ctx.phoneNumberId,
      customer: { number: order.customer_phone, name: order.customer_name ?? undefined },
      assistantOverrides: overrides,
    });
    await supabase
      .from("orders_sync")
      .update({ last_vapi_call_id: call.id, updated_at: new Date().toISOString() })
      .eq("id", order.id);
    return { ...base, status: "calling", vapi_call_id: call.id, attempt: claimed.attempts };
  } catch (err) {
    // The call never happened, so this must not burn a retry: release the claim
    // back to the status it was dialled from and give the attempt back.
    await supabase
      .from("orders_sync")
      .update({
        status: order.status,
        attempts: order.attempts,
        outcome_reason: `dial failed: ${String(err).slice(0, 200)}`,
        updated_at: new Date().toISOString(),
      })
      .eq("id", order.id)
      .eq("status", "calling");
    console.error("cod_confirm dial failed", order.external_order_id, err);
    return { ...base, status: "error", error: String(err).slice(0, 300) };
  }
}
