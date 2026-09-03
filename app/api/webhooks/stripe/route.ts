import type { NextRequest } from "next/server";
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/supabase";
import { requireEnv } from "@/lib/env";
import { stripeClient } from "@/lib/billing/stripe";
import { projectSubscription } from "@/lib/billing/subscription";

/**
 * Stripe events -> the subscriptions projection.
 *
 * Three rules run this handler, and all three come from Stripe's own warnings
 * about how deliveries behave:
 *
 * 1. IDEMPOTENCY. An endpoint can receive the same event more than once. The
 *    event id is inserted into billing_events FIRST; a duplicate loses that
 *    insert on the primary key and returns 200 having done nothing.
 *
 * 2. ORDER. Delivery order is not guaranteed, and Stripe explicitly says not to
 *    use `created` to sequence work. We still compare event timestamps, but only
 *    to REJECT a write that is older than the one already stored - so a delayed
 *    `updated` cannot resurrect a subscription that a later `deleted` ended.
 *
 * 3. IDENTITY BY ID, NEVER BY EMAIL. The merchant is found through
 *    client_reference_id on the Checkout Session, subscription metadata, or the
 *    stored stripe_customer_id. Matching on an email address would let anyone
 *    who can set an email on a Stripe object attach themselves to a merchant.
 *
 * The signature is verified against the RAW body. Next gives us that with
 * request.text(); calling request.json() first would reformat the bytes and
 * every verification would fail.
 *
 * This route is under /api, which proxy.ts deliberately excludes from the auth
 * matcher - a webhook carries no session and must never be redirected to /login.
 */

/** Events we act on. Anything else is acknowledged and ignored. */
const HANDLED = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.trial_will_end",
]);

type Admin = ReturnType<typeof supabaseAdmin>;

/** The merchant this event belongs to, or null if it cannot be established. */
async function resolveMerchantId(
  supabase: Admin,
  event: Stripe.Event
): Promise<string | null> {
  const object = event.data.object as unknown as Record<string, unknown>;

  // 1. Checkout stamps the merchant id on the session itself.
  const clientRef = object.client_reference_id;
  if (typeof clientRef === "string" && clientRef) return clientRef;

  // 2. Subscriptions and customers carry it in metadata, set at creation.
  const metadata = object.metadata as Record<string, string> | undefined;
  if (metadata?.merchant_id) return metadata.merchant_id;

  // 3. Otherwise look the customer up in our own projection.
  const customer = object.customer;
  const customerId = typeof customer === "string" ? customer : null;
  if (customerId) {
    const { data } = await supabase
      .from("subscriptions")
      .select("merchant_id")
      .eq("stripe_customer_id", customerId)
      .maybeSingle();
    if (data?.merchant_id) return data.merchant_id as string;
  }

  return null;
}

/**
 * Writes the projection, refusing to go backwards in time.
 *
 * The read-then-write is not a transaction, and does not need to be: Stripe
 * delivers to one endpoint at a time per event, and the worst case of a race is
 * that a stale event overwrites a fresher one for a few seconds until the next
 * event arrives. What matters is that the common case - a retry of an old
 * event, days later - cannot undo current state.
 */
async function writeSubscription(
  supabase: Admin,
  subscription: Stripe.Subscription,
  merchantId: string,
  eventAt: Date
): Promise<{ written: boolean; reason?: string }> {
  const { data: existing } = await supabase
    .from("subscriptions")
    .select("last_event_at")
    .eq("merchant_id", merchantId)
    .maybeSingle();

  if (existing?.last_event_at && Date.parse(existing.last_event_at) > eventAt.getTime()) {
    return { written: false, reason: "a newer event has already been applied" };
  }

  const row = projectSubscription(subscription, merchantId, eventAt);
  const { error } = await supabase.from("subscriptions").upsert(row, { onConflict: "merchant_id" });
  if (error) throw new Error(`subscription upsert failed: ${error.message}`);
  return { written: true };
}

export async function POST(request: NextRequest) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return Response.json({ error: "missing stripe-signature" }, { status: 400 });
  }

  // RAW body. Never request.json() before this.
  const payload = await request.text();

  let event: Stripe.Event;
  try {
    const stripe = stripeClient();
    // constructEventAsync rather than constructEvent: it works on the Node
    // runtime this deploys to AND on WebCrypto-only runtimes, so moving this
    // route to the edge later cannot break signature verification.
    event = await stripe.webhooks.constructEventAsync(
      payload,
      signature,
      requireEnv("STRIPE_WEBHOOK_SECRET")
    );
  } catch (err) {
    // 400, not 500: a bad signature is not a transient failure and must not be
    // retried. It also must not be logged with its payload.
    console.error("stripe webhook signature verification failed", String(err).slice(0, 200));
    return Response.json({ error: "invalid signature" }, { status: 400 });
  }

  const supabase = supabaseAdmin();
  const eventAt = new Date(event.created * 1000);

  // THE IDEMPOTENCY GATE. Insert first, work second.
  const { error: claimError } = await supabase.from("billing_events").insert({
    stripe_event_id: event.id,
    type: event.type,
    stripe_created: eventAt.toISOString(),
  });
  if (claimError) {
    // 23505 = unique violation = we have seen this event before.
    if (claimError.code === "23505") {
      return Response.json({ received: true, duplicate: true });
    }
    console.error("billing_events insert failed", claimError);
    // 500 so Stripe retries: if we cannot record the event we cannot promise to
    // process it exactly once, and dropping it silently is worse than a retry.
    return Response.json({ error: "could not record event" }, { status: 500 });
  }

  if (!HANDLED.has(event.type)) {
    await supabase
      .from("billing_events")
      .update({ handled_at: new Date().toISOString(), error: "ignored - not a handled type" })
      .eq("stripe_event_id", event.id);
    return Response.json({ received: true, ignored: event.type });
  }

  try {
    const merchantId = await resolveMerchantId(supabase, event);
    const stripe = stripeClient();
    let note: string | null = null;

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const subscriptionId =
          typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
        if (!merchantId || !subscriptionId) {
          note = "no merchant or subscription on the session";
          break;
        }
        // Re-fetched rather than trusted from the session: the session carries a
        // subscription id, not an expanded subscription with its items, and the
        // items are where the plan and the billing period live.
        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const result = await writeSubscription(supabase, subscription, merchantId, eventAt);
        note = result.reason ?? "subscription linked";
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        if (!merchantId) {
          note = "no merchant could be resolved";
          break;
        }
        const result = await writeSubscription(supabase, subscription, merchantId, eventAt);
        note = result.reason ?? `status ${subscription.status}`;
        break;
      }

      case "invoice.paid":
      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        // The invoice tells us payment health, but the subscription is the
        // authority on status and period, so re-read it rather than inferring.
        const subscriptionId = invoiceSubscriptionId(invoice);
        if (!merchantId || !subscriptionId) {
          note = "invoice not tied to a tracked subscription";
          break;
        }
        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const result = await writeSubscription(supabase, subscription, merchantId, eventAt);
        note = result.reason ?? `after ${event.type}: ${subscription.status}`;
        break;
      }

      case "customer.subscription.trial_will_end": {
        // Recorded, not acted on. The email that should go out here is Phase 4
        // polish; logging it means the trigger point already exists.
        note = "trial ending in 3 days - notification not implemented";
        break;
      }
    }

    await supabase
      .from("billing_events")
      .update({ handled_at: new Date().toISOString(), merchant_id: merchantId, error: note })
      .eq("stripe_event_id", event.id);

    return Response.json({ received: true });
  } catch (err) {
    const message = String(err).slice(0, 300);
    console.error(`stripe webhook ${event.type} failed`, message);
    await supabase
      .from("billing_events")
      .update({ error: message })
      .eq("stripe_event_id", event.id);
    // 500 so Stripe retries. handled_at stays null, and because the row already
    // exists the retry would hit the duplicate gate - so the row is deleted here
    // to let a retry actually re-run the work.
    await supabase.from("billing_events").delete().eq("stripe_event_id", event.id);
    return Response.json({ error: "handler failed" }, { status: 500 });
  }
}

/**
 * The subscription an invoice belongs to.
 *
 * Newer API versions moved this off the top level of the invoice and onto its
 * parent/lines, so both shapes are read. Returning null is a normal outcome for
 * a one-off invoice with no subscription at all.
 */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const loose = invoice as unknown as {
    subscription?: string | { id?: string } | null;
    parent?: { subscription_details?: { subscription?: string | { id?: string } | null } | null } | null;
  };

  const direct = loose.subscription;
  if (typeof direct === "string" && direct) return direct;
  if (direct && typeof direct === "object" && direct.id) return direct.id;

  const viaParent = loose.parent?.subscription_details?.subscription;
  if (typeof viaParent === "string" && viaParent) return viaParent;
  if (viaParent && typeof viaParent === "object" && viaParent.id) return viaParent.id;

  const line = invoice.lines?.data?.[0] as unknown as {
    subscription?: string | null;
    parent?: { subscription_item_details?: { subscription?: string | null } | null } | null;
  } | undefined;
  if (typeof line?.subscription === "string" && line.subscription) return line.subscription;
  const viaLineParent = line?.parent?.subscription_item_details?.subscription;
  if (typeof viaLineParent === "string" && viaLineParent) return viaLineParent;

  return null;
}
