import { planAllowsFlow } from "./plans";
import { standingOf, type SubscriptionRow } from "./subscription";

/**
 * What billing is allowed to switch off, and what it is never allowed to switch
 * off.
 *
 * The asymmetry is deliberate and it is the important thing in this file.
 *
 * OUTBOUND (cod_confirm dialling) may be hard-blocked. We initiate those calls
 * and each one spends money on telephony, STT, TTS and tokens. Placing them for
 * an account that has stopped paying is a loss we choose to take, so we don't.
 *
 * INBOUND (the number a merchant publishes on their storefront, their receipts
 * and their Google listing) is NEVER silently blocked. A billing lapse turning
 * that number into dead air is a catastrophe we would have caused, on a channel
 * their customers rely on, and no unpaid invoice justifies it. It warns, it
 * emails, it waits - and any inbound fallback beyond that needs an explicit,
 * separate decision from the founder. There is deliberately no code path here
 * that can degrade inbound.
 *
 * OVERAGE never blocks anything. It bills. That is the entire point of having
 * an overage rate.
 *
 * All of it is off unless BILLING_ENFORCEMENT=on. The default is that this file
 * observes and reports and changes nothing.
 */

export type EnforcementMode = "off" | "on";

export function enforcementMode(): EnforcementMode {
  return process.env.BILLING_ENFORCEMENT === "on" ? "on" : "off";
}

/**
 * How long a failed payment is tolerated before outbound stops.
 *
 * Stripe retries a failed card for days before giving up, and a merchant whose
 * card expired should not lose their COD confirmations - the thing that earns
 * them the money to pay us - on the first failure.
 */
export const GRACE_DAYS = 7;

export function graceExpiresAt(subscription: SubscriptionRow | null): Date | null {
  if (!subscription?.current_period_end) return null;
  const end = Date.parse(subscription.current_period_end);
  if (Number.isNaN(end)) return null;
  return new Date(end + GRACE_DAYS * 24 * 60 * 60 * 1000);
}

export type Gate = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: Gate = { allowed: true };

/**
 * May this merchant place an OUTBOUND call right now?
 *
 * Returns allowed:true whenever enforcement is off, whatever the subscription
 * says - so switching enforcement on is the only thing that can ever stop a
 * call, and it is one env var to switch back.
 */
export function canPlaceOutboundCall(subscription: SubscriptionRow | null): Gate {
  if (enforcementMode() === "off") return ALLOWED;

  const standing = standingOf(subscription);
  if (standing === "healthy") return ALLOWED;

  if (standing === "grace") {
    const expires = graceExpiresAt(subscription);
    if (!expires || Date.now() < expires.getTime()) return ALLOWED;
    return {
      allowed: false,
      reason: "payment has failed and the grace period has passed - update the card to resume calls",
    };
  }

  if (standing === "dead") {
    return { allowed: false, reason: `subscription is ${subscription?.status} - outbound calling is paused` };
  }

  return { allowed: false, reason: "no active subscription" };
}

/**
 * INBOUND is always allowed. This function exists so that the decision is
 * written down in code where someone would look for it, rather than being an
 * absence they have to notice.
 */
export function canAnswerInboundCall(): Gate {
  return ALLOWED;
}

/**
 * May this merchant run this flow on their plan?
 *
 * Plan entitlement is NOT payment enforcement, so it applies whether or not
 * BILLING_ENFORCEMENT is on: a Starter merchant does not get the Growth feature
 * set just because enforcement is off. What it never does is stop a flow that is
 * already switched on from answering - it gates enabling and provisioning.
 */
export function planAllows(subscription: SubscriptionRow | null, flow: string): Gate {
  // A merchant with NO plan at all is not gated by plan. They are not sneaking a
  // paid feature - they predate billing, or have not chosen a plan yet, and
  // silently narrowing them to Starter's feature set would switch off flows that
  // are already live for them. What stops an unpaid merchant is the payment
  // standing gate above, once enforcement is switched on. Only a merchant who
  // HAS a plan is held to that plan's feature set.
  if (!subscription?.plan_key) return ALLOWED;
  if (planAllowsFlow(subscription.plan_key, flow)) return ALLOWED;
  return {
    allowed: false,
    reason: `the ${subscription?.plan_key ?? "current"} plan does not include ${flow}`,
  };
}

export type UsageWarning = { level: "none" | "approaching" | "over"; message: string | null };

/** The 80% / 100% warnings. Advisory only - nothing acts on these. */
export function usageWarning(percentUsed: number, includedMinutes: number): UsageWarning {
  if (includedMinutes <= 0) return { level: "none", message: null };
  if (percentUsed >= 100) {
    return {
      level: "over",
      message: "You have used all your included minutes. Calls keep working - extra minutes are billed as overage.",
    };
  }
  if (percentUsed >= 80) {
    return {
      level: "approaching",
      message: "You have used 80% of your included minutes for this cycle.",
    };
  }
  return { level: "none", message: null };
}
