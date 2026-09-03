/**
 * Creates every Stripe object Vozio needs, idempotently, and prints the env
 * lines to paste into .env.local.
 *
 * Nothing is clicked in the Dashboard. That matters twice over: the test-mode
 * catalogue is reproducible, and going live later is this same script with a
 * live key rather than an afternoon of hand-configuration nobody can review.
 *
 *   npm run setup:stripe            # create or reuse, then print the env lines
 *   npm run setup:stripe -- --check # report what exists, create nothing
 *
 * SAFETY: refuses to run against a live key unless VOZIO_ALLOW_LIVE_STRIPE=true
 * and NODE_ENV=production, which no local run has. This account also carries
 * another product's real customers.
 *
 * What it makes:
 *   - one meter, vozio_call_minutes, summing the minutes we report
 *   - one product + one flat monthly price per plan
 *   - one METERED price per plan, graduated: the plan's included minutes at $0,
 *     everything above at $0.35. The included bundle therefore lives in Stripe,
 *     and Stripe computes overage. Our code never prices anything.
 *   - one Billing Portal configuration (payment method, invoices, cancel)
 *
 * Idempotency is by lookup_key on prices and by a metadata tag on products and
 * the meter, so re-running finds what exists instead of making a second copy.
 * Stripe prices are immutable: change a price in lib/billing/plans.ts and this
 * creates a NEW price with a new lookup key. Existing subscribers keep paying
 * what they signed up for until they are explicitly moved, which is correct.
 */
import Stripe from "stripe";
import { requireEnv } from "../lib/env";
import {
  METER_EVENT_NAME,
  OVERAGE_CENTS_PER_MINUTE,
  PLANS,
  PLAN_ORDER,
  type Plan,
} from "../lib/billing/plans";
import { STRIPE_API_VERSION, assertTestModeUnlessExplicitlyLive } from "../lib/billing/stripe";

const TAG = "vozio";
const checkOnly = process.argv.includes("--check");

/**
 * Version the lookup keys with the numbers they encode. Editing a price in the
 * catalogue then produces a different key, so this script creates a new price
 * rather than silently reusing one that charges the old amount.
 */
function flatLookupKey(plan: Plan): string {
  return `vozio_${plan.key}_flat_${plan.monthlyUsd}usd_v1`;
}
function overageLookupKey(plan: Plan): string {
  return `vozio_${plan.key}_overage_${plan.includedMinutes}incl_${OVERAGE_CENTS_PER_MINUTE}c_v1`;
}

async function findOrCreateMeter(stripe: Stripe) {
  const meters = await stripe.billing.meters.list({ limit: 100 });
  const existing = meters.data.find(
    (meter) => meter.event_name === METER_EVENT_NAME && meter.status === "active"
  );
  if (existing) {
    console.log(`meter          reuse   ${existing.id}  (${existing.event_name})`);
    return existing;
  }
  if (checkOnly) {
    console.log(`meter          MISSING (${METER_EVENT_NAME})`);
    return null;
  }

  const meter = await stripe.billing.meters.create({
    display_name: "Vozio call minutes",
    event_name: METER_EVENT_NAME,
    default_aggregation: { formula: "sum" },
    customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
    value_settings: { event_payload_key: "value" },
  });
  console.log(`meter          create  ${meter.id}  (${meter.event_name})`);
  return meter;
}

async function findOrCreateProduct(stripe: Stripe, plan: Plan) {
  const search = await stripe.products.search({
    query: `active:'true' AND metadata['${TAG}_plan']:'${plan.key}'`,
    limit: 1,
  });
  if (search.data[0]) {
    console.log(`product        reuse   ${search.data[0].id}  ${plan.name}`);
    return search.data[0];
  }
  if (checkOnly) {
    console.log(`product        MISSING ${plan.name}`);
    return null;
  }

  const product = await stripe.products.create({
    name: `Vozio ${plan.name}`,
    description: `${plan.blurb} ${plan.includedMinutes} minutes included each month.`,
    metadata: { [`${TAG}_plan`]: plan.key },
  });
  console.log(`product        create  ${product.id}  ${plan.name}`);
  return product;
}

async function findPriceByLookupKey(stripe: Stripe, lookupKey: string) {
  const prices = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1, active: true });
  return prices.data[0] ?? null;
}

async function findOrCreateFlatPrice(stripe: Stripe, plan: Plan, productId: string) {
  const lookupKey = flatLookupKey(plan);
  const existing = await findPriceByLookupKey(stripe, lookupKey);
  if (existing) {
    console.log(`price flat     reuse   ${existing.id}  ${plan.name} $${plan.monthlyUsd}/mo`);
    return existing;
  }
  if (checkOnly) {
    console.log(`price flat     MISSING ${plan.name} $${plan.monthlyUsd}/mo`);
    return null;
  }

  const price = await stripe.prices.create({
    product: productId,
    currency: "usd",
    unit_amount: plan.monthlyUsd * 100,
    recurring: { interval: "month" },
    lookup_key: lookupKey,
    // Required for the portal to allow any subscription change at all, and
    // required by Stripe Tax later. 'unspecified' would block both.
    tax_behavior: "exclusive",
    metadata: { [`${TAG}_plan`]: plan.key, [`${TAG}_kind`]: "flat" },
  });
  console.log(`price flat     create  ${price.id}  ${plan.name} $${plan.monthlyUsd}/mo`);
  return price;
}

/**
 * The metered price - where the included bundle actually lives.
 *
 * Graduated tiers: minutes up to the plan's bundle cost 0, everything after
 * costs $0.35. Because Stripe evaluates the tiers, the invoice reads "300
 * included, 337 used, 37 x $0.35" without our code doing any arithmetic, and a
 * bug in our metering can only ever report the wrong MINUTES - never the wrong
 * MONEY for a given number of minutes.
 */
async function findOrCreateOveragePrice(stripe: Stripe, plan: Plan, productId: string, meterId: string) {
  const lookupKey = overageLookupKey(plan);
  const existing = await findPriceByLookupKey(stripe, lookupKey);
  if (existing) {
    console.log(`price overage  reuse   ${existing.id}  ${plan.name} ${plan.includedMinutes} free then ${OVERAGE_CENTS_PER_MINUTE}c/min`);
    return existing;
  }
  if (checkOnly) {
    console.log(`price overage  MISSING ${plan.name}`);
    return null;
  }

  const price = await stripe.prices.create({
    product: productId,
    currency: "usd",
    recurring: { interval: "month", usage_type: "metered", meter: meterId },
    billing_scheme: "tiered",
    tiers_mode: "graduated",
    tiers: [
      { up_to: plan.includedMinutes, unit_amount: 0 },
      { up_to: "inf", unit_amount: OVERAGE_CENTS_PER_MINUTE },
    ],
    lookup_key: lookupKey,
    tax_behavior: "exclusive",
    metadata: { [`${TAG}_plan`]: plan.key, [`${TAG}_kind`]: "overage" },
  });
  console.log(`price overage  create  ${price.id}  ${plan.name} ${plan.includedMinutes} free then ${OVERAGE_CENTS_PER_MINUTE}c/min`);
  return price;
}

/**
 * The portal configuration.
 *
 * Deliberately WITHOUT subscription_update. Stripe's portal cannot update a
 * subscription that uses usage-based billing or multiple products, and ours is
 * both - so offering a plan-switch button there would render an option that
 * silently does nothing. Plan changes are handled by our own change-plan action
 * instead; the portal does what it is genuinely good at: cards, invoices, and
 * cancelling.
 */
async function findOrCreatePortalConfiguration(stripe: Stripe) {
  const configurations = await stripe.billingPortal.configurations.list({ limit: 100, active: true });
  const existing = configurations.data.find((c) => c.metadata?.[`${TAG}_config`] === "v1");
  if (existing) {
    console.log(`portal config  reuse   ${existing.id}`);
    return existing;
  }
  if (checkOnly) {
    console.log("portal config  MISSING");
    return null;
  }

  const configuration = await stripe.billingPortal.configurations.create({
    business_profile: { headline: "Vozio - manage your subscription" },
    features: {
      customer_update: { enabled: true, allowed_updates: ["email", "address", "tax_id"] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: {
        enabled: true,
        // At period end, never immediately: a merchant who cancels mid-cycle has
        // already paid for the month, and their number should keep answering
        // until it runs out.
        mode: "at_period_end",
        cancellation_reason: {
          enabled: true,
          options: ["too_expensive", "missing_features", "switched_service", "unused", "other"],
        },
      },
    },
    metadata: { [`${TAG}_config`]: "v1" },
  });
  console.log(`portal config  create  ${configuration.id}`);
  return configuration;
}

async function main() {
  const secretKey = requireEnv("STRIPE_SECRET_KEY");
  assertTestModeUnlessExplicitlyLive(secretKey);

  const mode = secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_") ? "TEST" : "LIVE";
  console.log(`Stripe mode: ${mode}  (api ${STRIPE_API_VERSION})`);
  if (checkOnly) console.log("--check: reporting only, creating nothing.\n");
  else console.log("");

  const stripe = new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion });

  const meter = await findOrCreateMeter(stripe);
  const env: string[] = [];

  for (const key of PLAN_ORDER) {
    const plan = PLANS[key];
    const product = await findOrCreateProduct(stripe, plan);
    if (!product) continue;

    const flat = await findOrCreateFlatPrice(stripe, plan, product.id);
    const overage = meter ? await findOrCreateOveragePrice(stripe, plan, product.id, meter.id) : null;

    if (flat) env.push(`${plan.priceEnv}=${flat.id}`);
    if (overage) env.push(`${plan.overagePriceEnv}=${overage.id}`);
    console.log("");
  }

  const portal = await findOrCreatePortalConfiguration(stripe);
  if (portal) env.push(`STRIPE_PORTAL_CONFIGURATION_ID=${portal.id}`);

  if (checkOnly) return;

  console.log("\n" + "=".repeat(72));
  console.log("PASTE THESE INTO .env.local  (and later into Netlify env vars)");
  console.log("=".repeat(72));
  console.log(env.join("\n"));
  console.log("=".repeat(72));
  console.log(
    "\nStill needed, from the Stripe Dashboard with TEST MODE ON:\n" +
      "  STRIPE_SECRET_KEY      Developers -> API keys -> Secret key (sk_test_...)\n" +
      "  STRIPE_WEBHOOK_SECRET  from `stripe listen` locally, or the endpoint you\n" +
      "                         create under Developers -> Webhooks for Netlify (whsec_...)\n"
  );
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
