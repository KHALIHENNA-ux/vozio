import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { OVERAGE_CENTS_PER_MINUTE, PLANS, isPlanKey, type PlanKey } from "./plans";
import { planKeyForPrice } from "./stripe";

/**
 * The subscription projection: reading it, and writing it from Stripe.
 *
 * One direction only. Stripe -> Supabase, via the webhook. Nothing in the
 * dashboard writes this row, and the RLS grants in migration 0008 make that
 * structural rather than a convention.
 */

export type SubscriptionRow = {
  merchant_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_flat_item_id: string | null;
  stripe_overage_item_id: string | null;
  plan_key: PlanKey | null;
  status: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  trial_end: string | null;
  included_minutes: number | null;
  overage_cents_per_minute: number | null;
  last_event_at: string | null;
};

export const SUBSCRIPTION_COLUMNS =
  "merchant_id, stripe_customer_id, stripe_subscription_id, stripe_flat_item_id, stripe_overage_item_id, " +
  "plan_key, status, current_period_start, current_period_end, cancel_at_period_end, trial_end, " +
  "included_minutes, overage_cents_per_minute, last_event_at";

/** Statuses where the service is paid for, or in a paid-for trial. */
const HEALTHY = ["trialing", "active"];

/** Statuses where payment has failed but the customer has not been given up on. */
const GRACE = ["past_due", "incomplete"];

/** Statuses where the relationship has ended. */
const DEAD = ["canceled", "incomplete_expired", "unpaid", "paused"];

export type Standing = "healthy" | "grace" | "dead" | "none";

export function standingOf(subscription: { status: string | null } | null): Standing {
  const status = subscription?.status;
  if (!status) return "none";
  if (HEALTHY.includes(status)) return "healthy";
  if (GRACE.includes(status)) return "grace";
  if (DEAD.includes(status)) return "dead";
  return "none";
}

export async function subscriptionForMerchant(
  supabase: SupabaseClient,
  merchantId: string
): Promise<SubscriptionRow | null> {
  const { data } = await supabase
    .from("subscriptions")
    .select(SUBSCRIPTION_COLUMNS)
    .eq("merchant_id", merchantId)
    .maybeSingle();
  return (data as SubscriptionRow | null) ?? null;
}

function toIso(seconds: number | null | undefined): string | null {
  return seconds ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Pulls the billing period off the subscription.
 *
 * As of API version 2026-08-26.dahlia, current_period_start/end are NOT on the
 * subscription - they live on each subscription ITEM. Verified against the
 * current API reference; reading subscription.current_period_end here would
 * silently store null and every usage window would fall back to the calendar
 * month, which is the kind of wrong that looks almost right.
 *
 * The flat item is the one asked, because it is the item that defines the plan's
 * cycle. Both items share a period in practice.
 */
export function periodFromSubscription(subscription: Stripe.Subscription): {
  start: string | null;
  end: string | null;
} {
  const items = subscription.items?.data ?? [];
  const flat = items.find((item) => item.price?.recurring?.usage_type !== "metered") ?? items[0];
  const withPeriod = flat as unknown as {
    current_period_start?: number | null;
    current_period_end?: number | null;
  } | undefined;
  return {
    start: toIso(withPeriod?.current_period_start),
    end: toIso(withPeriod?.current_period_end),
  };
}

export function itemsOf(subscription: Stripe.Subscription): {
  flatItemId: string | null;
  overageItemId: string | null;
  flatPriceId: string | null;
} {
  const items = subscription.items?.data ?? [];
  const flat = items.find((item) => item.price?.recurring?.usage_type !== "metered");
  const metered = items.find((item) => item.price?.recurring?.usage_type === "metered");
  return {
    flatItemId: flat?.id ?? null,
    overageItemId: metered?.id ?? null,
    flatPriceId: typeof flat?.price?.id === "string" ? flat.price.id : null,
  };
}

/**
 * Which plan a Stripe subscription represents.
 *
 * The price id is asked first because it is the fact; metadata is the fallback
 * for a subscription created before the env held that price id (or by hand in
 * the Dashboard). Neither is trusted from the client.
 */
export function planKeyOf(subscription: Stripe.Subscription): PlanKey | null {
  const { flatPriceId } = itemsOf(subscription);
  const byPrice = planKeyForPrice(flatPriceId);
  if (byPrice) return byPrice;
  const fromMetadata = subscription.metadata?.plan_key;
  return isPlanKey(fromMetadata) ? fromMetadata : null;
}

/**
 * Turns a Stripe subscription into the row we store.
 *
 * `eventAt` is the Stripe event's timestamp, and the caller uses it to refuse
 * writes older than what is already stored. Stripe does not guarantee delivery
 * order, and without that check a delayed `customer.subscription.updated` can
 * land after a `deleted` and bring a cancelled subscription back to life.
 */
export function projectSubscription(
  subscription: Stripe.Subscription,
  merchantId: string,
  eventAt: Date
): Record<string, unknown> {
  const plan = planKeyOf(subscription);
  const period = periodFromSubscription(subscription);
  const { flatItemId, overageItemId } = itemsOf(subscription);
  const customerId =
    typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id ?? null;

  return {
    merchant_id: merchantId,
    stripe_customer_id: customerId,
    stripe_subscription_id: subscription.id,
    stripe_flat_item_id: flatItemId,
    stripe_overage_item_id: overageItemId,
    plan_key: plan,
    status: subscription.status,
    current_period_start: period.start,
    current_period_end: period.end,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
    trial_end: toIso(subscription.trial_end),
    // Snapshotted from the catalogue at the time of the event, so an old period
    // still explains itself after the catalogue changes.
    included_minutes: plan ? PLANS[plan].includedMinutes : null,
    overage_cents_per_minute: OVERAGE_CENTS_PER_MINUTE,
    last_event_at: eventAt.toISOString(),
    updated_at: new Date().toISOString(),
  };
}
