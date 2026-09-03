"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase";
import { PLANS, TRIAL_DAYS, isPlanKey, type PlanKey } from "@/lib/billing/plans";
import { planPrices, siteUrl, stripeClient } from "@/lib/billing/stripe";
import { subscriptionForMerchant } from "@/lib/billing/subscription";

/**
 * Everything a merchant can do to their own billing.
 *
 * Server actions rather than /api routes, matching app/orders/actions.ts: the
 * merchant is resolved from the SESSION through RLS, never from a form field.
 * A merchant id in a form post would be an authorisation bug - anyone could
 * subscribe, or open a portal session for, somebody else's business.
 *
 * The one write these actions make to our own tables is the customer id stamped
 * on the subscriptions row, and that goes through the service-role client
 * because migration 0008 grants no write on that table to anyone signed in.
 * Everything else about the row is written by Stripe's webhook.
 */

function back(params: Record<string, string>): never {
  redirect(`/billing?${new URLSearchParams(params).toString()}`);
}

/** The signed-in merchant, resolved through RLS. Null when not signed in. */
async function currentMerchant(): Promise<{ id: string; name: string; email: string | null } | null> {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: merchants } = await supabase.from("merchants").select("id, name").limit(1);
  const merchant = merchants?.[0];
  if (!merchant) return null;
  return { id: merchant.id as string, name: merchant.name as string, email: user.email ?? null };
}

/**
 * Finds or creates the Stripe customer for a merchant.
 *
 * The merchant id goes into customer metadata so a webhook can always resolve
 * ownership from the Stripe object alone, and the row is stamped immediately so
 * a second checkout attempt reuses the same customer instead of creating a
 * duplicate that would split their invoice history in two.
 */
async function ensureCustomer(merchant: { id: string; name: string; email: string | null }): Promise<string> {
  const admin = supabaseAdmin();
  const { data: existing } = await admin
    .from("subscriptions")
    .select("stripe_customer_id")
    .eq("merchant_id", merchant.id)
    .maybeSingle();

  if (existing?.stripe_customer_id) return existing.stripe_customer_id as string;

  const stripe = stripeClient();
  const customer = await stripe.customers.create({
    name: merchant.name,
    email: merchant.email ?? undefined,
    metadata: { merchant_id: merchant.id },
  });

  await admin
    .from("subscriptions")
    .upsert(
      { merchant_id: merchant.id, stripe_customer_id: customer.id, updated_at: new Date().toISOString() },
      { onConflict: "merchant_id" }
    );

  return customer.id;
}

/**
 * Starts a Checkout Session for a plan.
 *
 * Two line items: the flat price and the plan's metered overage price. The
 * metered item carries NO quantity - Stripe rejects one on a metered price, and
 * its quantity comes from the meter events we report.
 *
 * A card IS collected despite the trial (payment_method_collection defaults to
 * 'always', set here explicitly so the intent is on the page rather than in a
 * default). The pricing page states the trade plainly: no charge for 14 days,
 * cancel anytime.
 */
export async function startCheckout(formData: FormData) {
  const planKey = String(formData.get("plan") ?? "");
  if (!isPlanKey(planKey)) back({ error: "Unknown plan." });

  const merchant = await currentMerchant();
  if (!merchant) redirect("/login");

  try {
    const stripe = stripeClient();
    const prices = planPrices(planKey as PlanKey);
    const customerId = await ensureCustomer(merchant);

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      // The merchant id, on the session itself. This is how the webhook binds a
      // completed checkout to a business - never by email.
      client_reference_id: merchant.id,
      line_items: [{ price: prices.flat, quantity: 1 }, { price: prices.overage }],
      subscription_data: {
        trial_period_days: TRIAL_DAYS,
        metadata: { merchant_id: merchant.id, plan_key: planKey },
      },
      payment_method_collection: "always",
      allow_promotion_codes: true,
      success_url: `${siteUrl()}/billing?ok=${encodeURIComponent("Subscription started. Your trial runs for " + TRIAL_DAYS + " days.")}`,
      cancel_url: `${siteUrl()}/billing?error=${encodeURIComponent("Checkout cancelled - nothing was charged.")}`,
    });

    if (!session.url) back({ error: "Stripe did not return a checkout URL." });
    redirect(session.url);
  } catch (err) {
    // redirect() throws a control-flow signal that must not be swallowed here.
    if (err && typeof err === "object" && "digest" in err) throw err;
    console.error("checkout failed", err);
    back({ error: `Could not start checkout: ${String(err).slice(0, 200)}` });
  }
}

/** Opens Stripe's hosted portal: cards, invoices, cancellation. */
export async function openPortal() {
  const merchant = await currentMerchant();
  if (!merchant) redirect("/login");

  try {
    const subscription = await subscriptionForMerchant(supabaseAdmin(), merchant.id);
    if (!subscription?.stripe_customer_id) {
      back({ error: "No billing account yet - choose a plan first." });
    }

    const stripe = stripeClient();
    const session = await stripe.billingPortal.sessions.create({
      customer: subscription!.stripe_customer_id!,
      return_url: `${siteUrl()}/billing`,
      ...(process.env.STRIPE_PORTAL_CONFIGURATION_ID
        ? { configuration: process.env.STRIPE_PORTAL_CONFIGURATION_ID }
        : {}),
    });
    redirect(session.url);
  } catch (err) {
    if (err && typeof err === "object" && "digest" in err) throw err;
    console.error("portal failed", err);
    back({ error: `Could not open the billing portal: ${String(err).slice(0, 200)}` });
  }
}

/**
 * Changes plan on an existing subscription.
 *
 * This exists because Stripe's own portal CANNOT do it for us: its documented
 * limitations say a subscription using usage-based billing or multiple products
 * can be cancelled but not updated in the portal, and ours is both. So the swap
 * happens here, on both items at once - flat price and metered price must always
 * belong to the same plan, or a merchant would be paying Growth's rate against
 * Starter's included bundle.
 *
 * During a trial the change is made WITHOUT proration and the trial end is held,
 * because Stripe otherwise ends the trial and invoices immediately - a customer
 * who upgrades on day 3 of 14 should not be charged on day 3.
 */
export async function changePlan(formData: FormData) {
  const planKey = String(formData.get("plan") ?? "");
  if (!isPlanKey(planKey)) back({ error: "Unknown plan." });

  const merchant = await currentMerchant();
  if (!merchant) redirect("/login");

  try {
    const admin = supabaseAdmin();
    const subscription = await subscriptionForMerchant(admin, merchant.id);

    // No live subscription to change - send them through checkout instead.
    if (!subscription?.stripe_subscription_id || !subscription.stripe_flat_item_id) {
      return startCheckout(formData);
    }
    if (subscription.plan_key === planKey) {
      back({ ok: `You are already on ${PLANS[planKey as PlanKey].name}.` });
    }

    const stripe = stripeClient();
    const prices = planPrices(planKey as PlanKey);
    const trialing = subscription.status === "trialing";

    const items: Array<{ id: string; price: string }> = [
      { id: subscription.stripe_flat_item_id, price: prices.flat },
    ];
    if (subscription.stripe_overage_item_id) {
      items.push({ id: subscription.stripe_overage_item_id, price: prices.overage });
    }

    await stripe.subscriptions.update(subscription.stripe_subscription_id, {
      items,
      proration_behavior: trialing ? "none" : "create_prorations",
      metadata: { merchant_id: merchant.id, plan_key: planKey },
      // Holding the trial end explicitly: without it, updating items during a
      // trial ends the trial and invoices immediately.
      ...(trialing && subscription.trial_end
        ? { trial_end: Math.floor(Date.parse(subscription.trial_end) / 1000) }
        : {}),
    });

    // The webhook writes the projection; this just makes the page truthful now
    // rather than whenever the event lands.
    revalidatePath("/billing");
    back({
      ok: trialing
        ? `Moved to ${PLANS[planKey as PlanKey].name}. Your trial dates are unchanged.`
        : `Moved to ${PLANS[planKey as PlanKey].name}. The difference is prorated on your next invoice.`,
    });
  } catch (err) {
    if (err && typeof err === "object" && "digest" in err) throw err;
    console.error("plan change failed", err);
    back({ error: `Could not change plan: ${String(err).slice(0, 200)}` });
  }
}
