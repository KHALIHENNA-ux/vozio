/**
 * The plan catalogue. Config, not scattered constants.
 *
 * What lives here: the names, prices, bundles and entitlements a human decides.
 * What does NOT live here: the arithmetic of overage. The included bundle is
 * expressed as a $0 first tier on each plan's metered Stripe price, so STRIPE
 * computes what is owed and the invoice explains itself ("100 included, 137
 * used, 37 x $0.35"). If that math lived in our code, a bug in it would be a
 * silent under- or over-charge that nobody notices for a month.
 *
 * Changing a price here does NOT change what existing subscribers pay. Stripe
 * prices are immutable; `npm run setup:stripe` creates new ones and prints the
 * new ids. Existing subscriptions keep the price they were created with until
 * they are explicitly moved, which is the correct behaviour - nobody's bill
 * changes because we edited a file.
 */

export type PlanKey = "starter" | "growth" | "scale";

/** Every flow the product knows about. A plan grants a subset. */
export const ALL_FLOWS = [
  "cod_confirm",
  "wismo",
  "inbound_faq",
  "appointment",
  "cart_recovery",
  "after_call_summary",
] as const;

export type FlowType = (typeof ALL_FLOWS)[number];

export type Plan = {
  key: PlanKey;
  name: string;
  /** One line under the name on the pricing page. */
  blurb: string;
  monthlyUsd: number;
  includedMinutes: number;
  /** Which flows this plan may switch on. */
  flows: readonly FlowType[];
  /** Sales points, in the order they are read. */
  features: readonly string[];
  popular?: boolean;
  /** Env var holding the flat monthly Stripe price id. */
  priceEnv: string;
  /** Env var holding the metered overage Stripe price id for this plan. */
  overagePriceEnv: string;
};

/** Cents per minute once the bundle is used up. Expressed in Stripe's tiers. */
export const OVERAGE_CENTS_PER_MINUTE = 35;

/** Days of free trial on every plan. A card is collected up front. */
export const TRIAL_DAYS = 14;

/** The single meter all three plans report minutes to. */
export const METER_EVENT_NAME = "vozio_call_minutes";

export const PLANS: Record<PlanKey, Plan> = {
  starter: {
    key: "starter",
    name: "Starter",
    blurb: "One service, running properly.",
    monthlyUsd: 39,
    includedMinutes: 100,
    flows: ["cod_confirm"],
    features: [
      "COD order confirmation calls",
      "100 minutes included each month",
      "Darija, French and English on every call",
      "Call recordings, transcripts and outcomes",
      "Email support",
    ],
    priceEnv: "STRIPE_PRICE_STARTER",
    overagePriceEnv: "STRIPE_PRICE_STARTER_OVERAGE",
  },
  growth: {
    key: "growth",
    name: "Growth",
    blurb: "Every service on one number.",
    monthlyUsd: 99,
    includedMinutes: 300,
    flows: ALL_FLOWS,
    features: [
      "Everything in Starter",
      "Every flow: order status, FAQ, appointments, cart recovery",
      "300 minutes included each month",
      "One inbound number answering all of it",
      "Email support",
    ],
    popular: true,
    priceEnv: "STRIPE_PRICE_GROWTH",
    overagePriceEnv: "STRIPE_PRICE_GROWTH_OVERAGE",
  },
  scale: {
    key: "scale",
    name: "Scale",
    blurb: "For a call volume that pays for itself.",
    monthlyUsd: 249,
    includedMinutes: 750,
    flows: ALL_FLOWS,
    features: [
      "Everything in Growth",
      "750 minutes included each month",
      "Priority call handling",
      "Priority support",
      "Onboarding help with your first flows",
    ],
    priceEnv: "STRIPE_PRICE_SCALE",
    overagePriceEnv: "STRIPE_PRICE_SCALE_OVERAGE",
  },
};

/** Display order, everywhere. */
export const PLAN_ORDER: PlanKey[] = ["starter", "growth", "scale"];

export function isPlanKey(value: string | null | undefined): value is PlanKey {
  return value === "starter" || value === "growth" || value === "scale";
}

/**
 * Which flows a plan may switch on.
 *
 * Unknown or absent plan falls back to Starter's set rather than to everything:
 * a merchant whose subscription row is missing should get the least, not the
 * most. This is a gate, and a gate that fails open is not a gate.
 */
export function allowedFlows(plan: PlanKey | null | undefined): readonly FlowType[] {
  return plan && PLANS[plan] ? PLANS[plan].flows : PLANS.starter.flows;
}

export function planAllowsFlow(plan: PlanKey | null | undefined, flow: string): boolean {
  return allowedFlows(plan).includes(flow as FlowType);
}

/** "$0.35" - the overage rate, for copy. */
export function overageRateLabel(): string {
  return `$${(OVERAGE_CENTS_PER_MINUTE / 100).toFixed(2)}`;
}
