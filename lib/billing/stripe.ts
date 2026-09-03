import Stripe from "stripe";
import { requireEnv } from "../env";
import { PLANS, type Plan, type PlanKey } from "./plans";

/**
 * The Stripe client, and the guard that stands in front of it.
 *
 * THE GUARD IS THE POINT OF THIS FILE. This account is shared with another
 * product that takes real money. A live key loaded by accident here would not
 * fail loudly - it would work, against real customers, real cards and real
 * invoices. So a key starting with sk_live_ is refused unless BOTH
 * VOZIO_ALLOW_LIVE_STRIPE=true and NODE_ENV=production are set, which is a
 * combination no local run or test script can reach by accident.
 *
 * Going live later is deliberate and reversible: set the live key in Netlify,
 * set VOZIO_ALLOW_LIVE_STRIPE=true there, and re-run the setup script in live
 * mode. Nothing else in the code changes.
 */

/**
 * Pinned rather than floating. The account's own default API version can be
 * changed from the Dashboard by anyone at any time, and a subscription webhook
 * that silently changes shape is the kind of bug that is found in an invoice
 * rather than in a log. 2026-08-26.dahlia is what stripe@22.6.0 ships against -
 * notably, `current_period_start/end` live on subscription ITEMS in this
 * version, not on the subscription (see lib/billing/subscription.ts).
 */
export const STRIPE_API_VERSION = "2026-08-26.dahlia";

export class LiveKeyRefused extends Error {}

/**
 * Throws if a live key is in play outside a deliberate production deploy.
 * Exported so scripts can call it before doing anything at all.
 */
export function assertTestModeUnlessExplicitlyLive(secretKey: string): void {
  const isLive = secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_");
  if (!isLive) return;

  const allowed =
    process.env.VOZIO_ALLOW_LIVE_STRIPE === "true" && process.env.NODE_ENV === "production";
  if (allowed) return;

  throw new LiveKeyRefused(
    "STRIPE_SECRET_KEY is a LIVE key. Refusing to run.\n" +
      "This account also runs another product, and a live key here bills real customers.\n" +
      "Use a test key (sk_test_...) for development.\n" +
      "Going live is deliberate: set VOZIO_ALLOW_LIVE_STRIPE=true AND NODE_ENV=production, " +
      "which only a real production deploy has."
  );
}

let cached: Stripe | null = null;

export function stripeClient(): Stripe {
  if (cached) return cached;
  const secretKey = requireEnv("STRIPE_SECRET_KEY");
  assertTestModeUnlessExplicitlyLive(secretKey);
  cached = new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
    // Shows up in Stripe's request logs, which is what you read at 2am when an
    // invoice looks wrong and you need to know which system made the call.
    appInfo: { name: "Vozio", url: "https://vozio.netlify.app" },
  });
  return cached;
}

/** True when the configured key is a test key. Drives the "test mode" banner. */
export function isTestMode(): boolean {
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}

/** Whether billing is configured at all. Every billing surface degrades on this. */
export function billingConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export type PlanPrices = { flat: string; overage: string };

/**
 * The two price ids a plan subscribes with, from env.
 *
 * Missing ids throw with the exact command that produces them, because the
 * failure otherwise surfaces as a Stripe error about a null price at the moment
 * a merchant clicks Subscribe.
 */
export function planPrices(plan: Plan | PlanKey): PlanPrices {
  const resolved = typeof plan === "string" ? PLANS[plan] : plan;
  const flat = process.env[resolved.priceEnv];
  const overage = process.env[resolved.overagePriceEnv];
  if (!flat || !overage) {
    throw new Error(
      `Missing Stripe price ids for the ${resolved.name} plan (${resolved.priceEnv}, ${resolved.overagePriceEnv}). ` +
        "Run: npm run setup:stripe"
    );
  }
  return { flat, overage };
}

/** Reverse lookup: which plan does this flat price id belong to? */
export function planKeyForPrice(priceId: string | null | undefined): PlanKey | null {
  if (!priceId) return null;
  for (const plan of Object.values(PLANS)) {
    if (process.env[plan.priceEnv] === priceId) return plan.key;
  }
  return null;
}

/** Where Stripe sends people back to. */
export function siteUrl(): string {
  const base = process.env.NEXT_PUBLIC_SITE_URL || process.env.BACKEND_BASE_URL || "http://localhost:3000";
  return base.replace(/\/$/, "");
}
