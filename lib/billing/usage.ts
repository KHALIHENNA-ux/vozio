import type { SupabaseClient } from "@supabase/supabase-js";
import { METER_EVENT_NAME, OVERAGE_CENTS_PER_MINUTE } from "./plans";
import { stripeClient } from "./stripe";

/**
 * Minutes: how they are counted, and how they reach Stripe.
 *
 * THE BILLING RULE, in one place, because it is a promise made to a customer on
 * the pricing page:
 *   - A connected call bills ceil(seconds / 60), with a floor of one minute.
 *   - A call that never connected - no answer, voicemail, or our own failure -
 *     bills NOTHING. A merchant does not pay because a customer was out.
 *
 * Rounding up per call is how telephony has always billed and is what the
 * pricing page states plainly. The alternative (summing seconds across the
 * cycle) is cheaper for the merchant but produces an invoice nobody can check
 * against their call list.
 *
 * The same rule is written once more in SQL, in migration 0008's backfill.
 * If one changes, the other must.
 */

/** Call statuses that mean nobody was reached. Mirrors the Vapi webhook's mapping. */
const UNBILLABLE_STATUSES = ["no-answer", "failed"];

export function billableMinutes(status: string | null, durationSec: number | null): number {
  if (status && UNBILLABLE_STATUSES.includes(status)) return 0;
  if (!durationSec || durationSec <= 0) return 0;
  return Math.max(1, Math.ceil(durationSec / 60));
}

export type UsageWindow = { start: string; end: string };

/**
 * The window usage is counted over.
 *
 * Falls back to the calendar month when there is no subscription yet, so the
 * billing screen shows something true ("this month so far") rather than an
 * empty state, for a merchant on trial or not yet subscribed.
 */
export function usageWindow(subscription: {
  current_period_start: string | null;
  current_period_end: string | null;
} | null): UsageWindow & { source: "billing_period" | "calendar_month" } {
  if (subscription?.current_period_start && subscription?.current_period_end) {
    return {
      start: subscription.current_period_start,
      end: subscription.current_period_end,
      source: "billing_period",
    };
  }
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start: start.toISOString(), end: end.toISOString(), source: "calendar_month" };
}

export type UsageSummary = {
  minutesUsed: number;
  callsCounted: number;
  includedMinutes: number;
  overageMinutes: number;
  overageCents: number;
  percentUsed: number;
  window: UsageWindow & { source: "billing_period" | "calendar_month" };
};

/**
 * Usage for one merchant over one window, read from our own call rows.
 *
 * Deliberately not read back from Stripe: Stripe processes meter events
 * asynchronously and its own docs warn that summaries lag, so a dashboard built
 * on it would show a number that drifts behind the merchant's call list. Ours
 * is exact the moment a call ends. Stripe's copy is what bills; this is what
 * a merchant reads.
 */
export async function usageForMerchant(
  supabase: SupabaseClient,
  merchantId: string,
  subscription: {
    current_period_start: string | null;
    current_period_end: string | null;
    included_minutes: number | null;
    overage_cents_per_minute: number | null;
  } | null
): Promise<UsageSummary> {
  const window = usageWindow(subscription);

  const { data } = await supabase
    .from("calls")
    .select("billable_minutes")
    .eq("merchant_id", merchantId)
    .gte("created_at", window.start)
    .lt("created_at", window.end);

  const rows = (data ?? []) as Array<{ billable_minutes: number | null }>;
  const minutesUsed = rows.reduce((sum, row) => sum + (row.billable_minutes ?? 0), 0);

  const includedMinutes = subscription?.included_minutes ?? 0;
  const rate = subscription?.overage_cents_per_minute ?? OVERAGE_CENTS_PER_MINUTE;
  const overageMinutes = Math.max(0, minutesUsed - includedMinutes);

  return {
    minutesUsed,
    callsCounted: rows.length,
    includedMinutes,
    overageMinutes,
    overageCents: overageMinutes * rate,
    percentUsed: includedMinutes > 0 ? Math.round((minutesUsed / includedMinutes) * 100) : 0,
    window,
  };
}

/** Stripe only accepts meter events timestamped within the last 35 days. */
export const METER_BACKFILL_DAYS = 35;

export function withinMeterBackfillWindow(createdAt: string): boolean {
  const age = Date.now() - Date.parse(createdAt);
  return age >= 0 && age < METER_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
}

export type MeterResult =
  | { reported: true; identifier: string }
  | { reported: false; reason: string };

/**
 * Reports one call's minutes to Stripe, exactly once.
 *
 * Three independent guards against double billing, because this is the one
 * operation here that takes money:
 *   1. metered_at on the call row - the update is conditional on it being null.
 *   2. The Stripe idempotency key, set to the call id. Stripe's own docs name
 *      idempotency keys (not the identifier) as the way to avoid reporting the
 *      same usage twice on a retry.
 *   3. The meter event identifier, also the call id, which is what a Meter Event
 *      Adjustment needs if usage ever has to be cancelled.
 *
 * A zero-minute call is marked metered without calling Stripe at all: there is
 * nothing to report, and an event with value 0 is noise on an invoice.
 */
export async function reportCallUsage(
  supabase: SupabaseClient,
  call: {
    id: string;
    merchant_id: string | null;
    created_at: string | null;
    billable_minutes: number | null;
    metered_at: string | null;
  },
  stripeCustomerId: string
): Promise<MeterResult> {
  if (call.metered_at) return { reported: false, reason: "already metered" };

  const minutes = call.billable_minutes ?? 0;
  if (minutes <= 0) {
    await supabase
      .from("calls")
      .update({ metered_at: new Date().toISOString() })
      .eq("id", call.id)
      .is("metered_at", null);
    return { reported: false, reason: "nothing billable" };
  }

  const createdAt = call.created_at ?? new Date().toISOString();
  if (!withinMeterBackfillWindow(createdAt)) {
    // Stripe would reject it as timestamp_too_far_in_past. Marking it metered
    // stops the sweep retrying forever; the row keeps its minutes, so the call
    // still shows in the merchant's usage even though it was never billed.
    await supabase
      .from("calls")
      .update({ metered_at: new Date().toISOString() })
      .eq("id", call.id)
      .is("metered_at", null);
    return { reported: false, reason: `older than ${METER_BACKFILL_DAYS} days - outside Stripe's window` };
  }

  const stripe = stripeClient();
  await stripe.billing.meterEvents.create(
    {
      event_name: METER_EVENT_NAME,
      identifier: call.id,
      timestamp: Math.floor(Date.parse(createdAt) / 1000),
      payload: {
        stripe_customer_id: stripeCustomerId,
        value: String(minutes),
      },
    },
    { idempotencyKey: `call-usage-${call.id}` }
  );

  await supabase
    .from("calls")
    .update({ metered_at: new Date().toISOString(), meter_event_id: call.id })
    .eq("id", call.id)
    .is("metered_at", null);

  return { reported: true, identifier: call.id };
}
