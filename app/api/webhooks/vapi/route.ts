import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";
import { billableMinutes, reportCallUsage } from "@/lib/billing/usage";
import { billingConfigured } from "@/lib/billing/stripe";

/**
 * Vapi end-of-call reports, for both directions.
 *
 * For cod_confirm this is the FALLBACK half of the outcome writeback: the
 * record_order_outcome tool is authoritative and writes mid-call, so every
 * update here is conditional on the order still being 'calling'. A call that
 * ended after the tool fired must leave the recorded outcome untouched.
 */

/** calls.status - how the call itself went. */
function mapCallStatus(endedReason: string | undefined): string {
  if (!endedReason) return "completed";
  // Exact matches, not substrings. Vapi has provider-fault reasons like
  // "pipeline-error-eleven-labs-system-busy-and-requested-upgrade" that contain
  // "busy" — matching loosely would file our own outage as an unreachable
  // customer.
  if (isCustomerUnreachable(endedReason)) return "no-answer";
  if (isFault(endedReason)) return "failed";
  return "completed";
}

function isCustomerUnreachable(r: string): boolean {
  return (
    r === "voicemail" ||
    r === "customer-did-not-answer" ||
    r === "customer-busy" ||
    r.includes("no-answer")
  );
}

function isFault(r: string): boolean {
  return r.includes("error") || r.includes("failed") || r.startsWith("pipeline-");
}

/**
 * orders_sync.status - what the order should fall back to when the tool never
 * fired. Everything here stays retryable: collapsing an unreachable customer
 * into a decline is exactly the RTO loss the flow exists to prevent.
 */
function mapOrderFallback(endedReason: string | undefined): {
  status: string;
  reason: string;
} {
  const r = endedReason ?? "unknown";
  if (r === "voicemail") {
    return { status: "no_answer", reason: "voicemail - hung up without leaving a message" };
  }
  // Fault check comes BEFORE the unreachable check would have mattered anyway,
  // but both are exact now: a provider outage is our failure to fix, not a
  // customer who could not be reached, and the merchant must not see it as one.
  if (isFault(r)) {
    return { status: "failed", reason: r };
  }
  if (isCustomerUnreachable(r)) {
    return { status: "no_answer", reason: r };
  }
  // The customer answered but the call ended before an outcome was recorded -
  // undecided, not declined.
  return { status: "no_answer", reason: `${r} - no outcome recorded` };
}

/**
 * Reports one call's minutes to Stripe, swallowing every failure.
 *
 * Nothing here can break call logging. A missing subscription (a merchant on no
 * plan), an unconfigured Stripe, or a Stripe outage all end the same way: the
 * call row keeps its billable_minutes, metered_at stays null, and the catch-up
 * sweep reports it later - Stripe accepts meter events up to 35 days old.
 */
async function meterCall(
  supabase: ReturnType<typeof supabaseAdmin>,
  call: { id: string; merchant_id: string | null; created_at: string | null; billable_minutes: number | null; metered_at: string | null }
) {
  try {
    if (!billingConfigured() || !call.merchant_id) return;

    const { data: subscription } = await supabase
      .from("subscriptions")
      .select("stripe_customer_id")
      .eq("merchant_id", call.merchant_id)
      .maybeSingle();
    if (!subscription?.stripe_customer_id) return;

    const result = await reportCallUsage(supabase, call, subscription.stripe_customer_id);
    if (result.reported) {
      console.log(`usage: call=${call.id} minutes=${call.billable_minutes} reported`);
    }
  } catch (err) {
    console.error("usage reporting failed (call log is unaffected)", call.id, String(err).slice(0, 200));
  }
}

export async function POST(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const message = body?.message;
  if (!message?.type) {
    return Response.json({ error: "expected a Vapi server message" }, { status: 400 });
  }

  // We only record finished calls; acknowledge everything else so Vapi doesn't retry.
  if (message.type !== "end-of-call-report") {
    return Response.json({ received: true });
  }

  const call = message.call ?? {};
  const artifact = message.artifact ?? {};

  const startedAt = message.startedAt ?? call.startedAt;
  const endedAt = message.endedAt ?? call.endedAt;
  const durationSec =
    startedAt && endedAt
      ? Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000))
      : null;

  // Metadata resolution order matters. CreateCallDTO has no top-level metadata
  // (verified against api.vapi.ai/api-json), so an outbound flow puts its
  // order/agent/merchant ids on assistantOverrides.metadata - which comes back
  // here as call.assistantOverrides.metadata. Inbound calls have no overrides
  // and fall through to the assistant's own metadata, as in Phase 1.
  const metadata =
    call.assistantOverrides?.metadata ??
    message.assistant?.metadata ??
    call.assistant?.metadata ??
    {};

  const flow: string | null = metadata.flow ?? null;
  const orderId: string | null = metadata.order_id ?? null;
  const agentId = metadata.agent_id ?? process.env.VOZIO_AGENT_ID ?? null;
  const merchantId = metadata.merchant_id ?? process.env.VOZIO_MERCHANT_ID ?? null;
  const endedReason: string | undefined = message.endedReason ?? call.endedReason;
  const isOutbound = Boolean(flow) || call.type === "outboundPhoneCall";

  const row = {
    merchant_id: merchantId,
    agent_id: agentId,
    direction: isOutbound ? "out" : "in",
    flow,
    order_id: orderId,
    // On an outbound call the customer is the one we dialled, so from/to swap.
    from_number: isOutbound
      ? (message.phoneNumber?.number ?? call.phoneNumber?.number ?? null)
      : (message.customer?.number ?? call.customer?.number ?? null),
    to_number: isOutbound
      ? (message.customer?.number ?? call.customer?.number ?? null)
      : (message.phoneNumber?.number ?? call.phoneNumber?.number ?? null),
    status: mapCallStatus(endedReason),
    duration_sec: durationSec,
    // Priced here, once, from the same rule the pricing page states: a
    // connected call rounds up to the minute, an unanswered one is free.
    billable_minutes: billableMinutes(mapCallStatus(endedReason), durationSec),
    recording_url: artifact.recordingUrl ?? null,
    transcript: {
      text: artifact.transcript ?? null,
      messages: artifact.messages ?? [],
      ended_reason: endedReason ?? null,
      vapi_call_id: call.id ?? null,
    },
  };

  const supabase = supabaseAdmin();
  const { data: inserted, error } = await supabase
    .from("calls")
    .insert(row)
    .select("id, merchant_id, created_at, billable_minutes, metered_at")
    .single();
  if (error) {
    console.error("failed to log call", error);
    // 500 so Vapi retries - we don't want to silently drop call logs.
    return Response.json({ error: "failed to log call" }, { status: 500 });
  }

  // Usage, reported to Stripe. AFTER the call row is safely written, and
  // deliberately unable to fail the request: a billing outage must never cost us
  // a call log, and scripts/meter-usage.ts sweeps up anything missed.
  await meterCall(supabase, inserted);

  if (flow === "cod_confirm" && orderId) {
    const fallback = mapOrderFallback(endedReason);

    // Always link the call to the order, whatever the outcome was.
    await supabase
      .from("orders_sync")
      .update({ last_call_id: inserted.id, updated_at: new Date().toISOString() })
      .eq("id", orderId);

    // THE GUARD: only a still-'calling' order gets a fallback status. If
    // record_order_outcome already wrote confirmed/cancelled/callback_requested,
    // this matches zero rows and the real outcome survives.
    const { data: fellBack } = await supabase
      .from("orders_sync")
      .update({
        status: fallback.status,
        outcome_reason: fallback.reason,
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .eq("status", "calling")
      .select("id")
      .maybeSingle();

    console.log(
      fellBack
        ? `cod_confirm fallback: order=${orderId} -> ${fallback.status} (${fallback.reason})`
        : `cod_confirm: order=${orderId} outcome already recorded by tool, fallback skipped`
    );
  }

  return Response.json({ received: true });
}
