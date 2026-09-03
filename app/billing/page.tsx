import Link from "next/link";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import AppBar from "../components/AppBar";
import StatusBadge from "../components/StatusBadge";
import ui from "../ui.module.css";
import styles from "./billing.module.css";
import { signOut } from "../(auth)/actions";
import { changePlan, openPortal, startCheckout } from "./actions";
import {
  PLANS,
  PLAN_ORDER,
  TRIAL_DAYS,
  isPlanKey,
  overageRateLabel,
  type PlanKey,
} from "@/lib/billing/plans";
import { billingConfigured, isTestMode } from "@/lib/billing/stripe";
import { standingOf, type SubscriptionRow } from "@/lib/billing/subscription";
import { usageForMerchant } from "@/lib/billing/usage";
import { enforcementMode, usageWarning } from "@/lib/billing/enforcement";

/**
 * Billing.
 *
 * Every read goes through supabaseServer(), so RLS decides what is visible -
 * subscriptions grants SELECT to a merchant's own row only, and nothing here
 * filters by merchant_id in application code. Usage is computed from this
 * merchant's own call rows, not fetched from Stripe: Stripe processes meter
 * events asynchronously and its summaries lag, so a number read from there would
 * disagree with the merchant's own call list.
 */

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function day(value: string | null): string {
  if (!value) return "-";
  return new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** Subscription status -> the badge vocabulary, which is written + shaped + coloured. */
const STATUS_BADGE: Record<string, string> = {
  trialing: "calling",
  active: "confirmed",
  past_due: "no_answer",
  incomplete: "pending",
  unpaid: "failed",
  canceled: "cancelled",
  incomplete_expired: "cancelled",
  paused: "pending",
};

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const banner = await searchParams;
  const supabase = await supabaseServer();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  await supabase.rpc("provision_merchant");

  const [{ data: merchants }, { data: subscriptions }] = await Promise.all([
    supabase.from("merchants").select("id, name"),
    supabase
      .from("subscriptions")
      .select(
        "merchant_id, stripe_customer_id, stripe_subscription_id, stripe_flat_item_id, stripe_overage_item_id, plan_key, status, current_period_start, current_period_end, cancel_at_period_end, trial_end, included_minutes, overage_cents_per_minute, last_event_at"
      ),
  ]);

  const merchant = merchants?.[0];
  const subscription = (subscriptions?.[0] as SubscriptionRow | undefined) ?? null;

  const usage = merchant
    ? await usageForMerchant(supabase, merchant.id, subscription)
    : null;

  const planKey: PlanKey | null = isPlanKey(subscription?.plan_key) ? subscription!.plan_key : null;
  const plan = planKey ? PLANS[planKey] : null;
  const standing = standingOf(subscription);
  const warning = usage ? usageWarning(usage.percentUsed, usage.includedMinutes) : { level: "none" as const, message: null };
  const meterPercent = usage && usage.includedMinutes > 0 ? Math.min(100, usage.percentUsed) : 0;

  return (
    <div className={styles.shell}>
      <AppBar current="billing">
        <form action={signOut}>
          <button className={`${ui.btn} ${ui.btnGhost} ${ui.btnSm}`} type="submit">
            Sign out
          </button>
        </form>
      </AppBar>

      <main className={styles.wrap}>
        <header className={styles.head}>
          <div>
            <p className={ui.eyebrow}>Billing</p>
            <h1 className={styles.title}>{merchant?.name ?? "Your business"}</h1>
          </div>
          {isTestMode() && <span className={`${ui.badge} ${ui.toneTesting}`}>Stripe test mode</span>}
        </header>

        {banner.ok && (
          <p className={`${ui.alert} ${ui.alertOk}`} role="status">
            {banner.ok}
          </p>
        )}
        {banner.error && (
          <p className={`${ui.alert} ${ui.alertError}`} role="alert">
            {banner.error}
          </p>
        )}

        {!billingConfigured() && (
          <p className={`${ui.alert} ${ui.alertNotice}`} role="status">
            Billing is not configured on this deployment yet. Nothing on this page can charge anyone.
          </p>
        )}

        {/* --- Current plan ------------------------------------------------ */}
        <section className={`${ui.card} ${ui.cardPad} ${styles.panel}`} aria-labelledby="plan-heading">
          <div className={styles.panelHead}>
            <h2 className={styles.panelTitle} id="plan-heading">
              Current plan
            </h2>
            {subscription?.status && (
              <StatusBadge status={STATUS_BADGE[subscription.status] ?? subscription.status} />
            )}
          </div>

          {plan ? (
            <>
              <p className={styles.planLine}>
                <span className={styles.planName}>{plan.name}</span>
                <span className={styles.planPrice}>
                  ${plan.monthlyUsd}/month &middot; {plan.includedMinutes} minutes included &middot;{" "}
                  {overageRateLabel()}/min after
                </span>
              </p>

              <dl className={styles.facts}>
                {subscription?.status === "trialing" && (
                  <div className={styles.fact}>
                    <dt className={styles.factName}>Trial ends</dt>
                    <dd className={styles.factValue}>{day(subscription.trial_end)}</dd>
                  </div>
                )}
                <div className={styles.fact}>
                  <dt className={styles.factName}>
                    {subscription?.cancel_at_period_end ? "Access ends" : "Renews"}
                  </dt>
                  <dd className={styles.factValue}>{day(subscription?.current_period_end ?? null)}</dd>
                </div>
                <div className={styles.fact}>
                  <dt className={styles.factName}>Cycle started</dt>
                  <dd className={styles.factValue}>{day(subscription?.current_period_start ?? null)}</dd>
                </div>
              </dl>

              {subscription?.cancel_at_period_end && (
                <p className={`${ui.alert} ${ui.alertWarn} ${styles.inlineAlert}`} role="status">
                  This subscription is set to cancel. Your number keeps answering until{" "}
                  {day(subscription.current_period_end)}.
                </p>
              )}

              {standing === "grace" && (
                <p className={`${ui.alert} ${ui.alertWarn} ${styles.inlineAlert}`} role="alert">
                  The last payment did not go through. Update your card and everything keeps running -
                  your inbound number is not affected.
                </p>
              )}

              <div className={styles.actions}>
                <form action={openPortal}>
                  <button className={`${ui.btn} ${ui.btnGhost}`} type="submit">
                    Manage billing
                  </button>
                </form>
                <p className={ui.hint}>Cards, invoices and cancellation are handled by Stripe.</p>
              </div>
            </>
          ) : (
            <>
              <p className={styles.empty}>
                No plan yet. Every plan starts with a {TRIAL_DAYS}-day free trial - no charge for{" "}
                {TRIAL_DAYS} days, cancel anytime.
              </p>
              <Link className={`${ui.link} ${styles.pricingLink}`} href="/pricing">
                Compare the plans
              </Link>
            </>
          )}
        </section>

        {/* --- Usage ------------------------------------------------------- */}
        {usage && (
          <section className={`${ui.card} ${ui.cardPad} ${styles.panel}`} aria-labelledby="usage-heading">
            <div className={styles.panelHead}>
              <h2 className={styles.panelTitle} id="usage-heading">
                Minutes this cycle
              </h2>
              <span className={ui.hint}>
                {usage.window.source === "billing_period"
                  ? `${day(usage.window.start)} - ${day(usage.window.end)}`
                  : "This calendar month"}
              </span>
            </div>

            <p className={styles.usageLine}>
              <span className={styles.usageBig}>{usage.minutesUsed}</span>
              <span className={styles.usageOf}>
                {usage.includedMinutes > 0 ? `of ${usage.includedMinutes} included` : "minutes used"}
              </span>
            </p>

            {usage.includedMinutes > 0 && (
              <>
                {/* A meter with a written value beside it - the bar is never the
                    only way to read the number. */}
                <div
                  className={styles.meter}
                  role="meter"
                  aria-valuenow={usage.minutesUsed}
                  aria-valuemin={0}
                  aria-valuemax={usage.includedMinutes}
                  aria-label="Included minutes used"
                >
                  <span
                    className={`${styles.meterFill} ${usage.percentUsed >= 100 ? styles.meterFull : ""}`}
                    style={{ width: `${meterPercent}%` }}
                  />
                </div>
                <p className={ui.hint}>{usage.percentUsed}% of your bundle</p>
              </>
            )}

            {warning.message && (
              <p
                className={`${ui.alert} ${warning.level === "over" ? ui.alertWarn : ui.alertNotice} ${styles.inlineAlert}`}
                role="status"
              >
                {warning.message}
              </p>
            )}

            <dl className={styles.facts}>
              <div className={styles.fact}>
                <dt className={styles.factName}>Calls counted</dt>
                <dd className={styles.factValue}>{usage.callsCounted}</dd>
              </div>
              <div className={styles.fact}>
                <dt className={styles.factName}>Overage minutes</dt>
                <dd className={styles.factValue}>{usage.overageMinutes}</dd>
              </div>
              <div className={styles.fact}>
                <dt className={styles.factName}>Overage so far</dt>
                <dd className={styles.factValue}>{money(usage.overageCents)}</dd>
              </div>
            </dl>

            <p className={ui.hint}>
              A connected call rounds up to the minute. Calls nobody answered are free. Stripe&apos;s
              invoice is the final word - this is our own count of the same calls.
            </p>
          </section>
        )}

        {/* --- Plans ------------------------------------------------------- */}
        <section className={styles.panel} aria-labelledby="plans-heading">
          <h2 className={styles.panelTitle} id="plans-heading">
            {plan ? "Change plan" : "Choose a plan"}
          </h2>

          <div className={styles.planGrid}>
            {PLAN_ORDER.map((key) => {
              const option = PLANS[key];
              const current = planKey === key;
              return (
                <article
                  key={key}
                  className={`${ui.card} ${ui.cardPad} ${styles.planCard} ${current ? styles.planCurrent : ""}`}
                >
                  <div className={styles.planCardHead}>
                    <h3 className={styles.planCardName}>{option.name}</h3>
                    {current && <StatusBadge status="enabled" />}
                  </div>
                  <p className={styles.planCardPrice}>
                    ${option.monthlyUsd}
                    <span className={styles.per}>/mo</span>
                  </p>
                  <p className={styles.planCardMinutes}>{option.includedMinutes} minutes included</p>
                  <p className={ui.hint}>
                    {option.flows.length === 1 ? "COD confirmation only" : "Every flow"}
                  </p>

                  <form action={subscription?.stripe_subscription_id ? changePlan : startCheckout}>
                    <input type="hidden" name="plan" value={key} />
                    <button
                      className={`${ui.btn} ${current ? ui.btnGhost : ui.btnPrimary} ${ui.btnBlock} ${styles.planCta}`}
                      type="submit"
                      disabled={current || !billingConfigured()}
                    >
                      {current
                        ? "Current plan"
                        : subscription?.stripe_subscription_id
                          ? `Switch to ${option.name}`
                          : `Start ${TRIAL_DAYS}-day trial`}
                    </button>
                  </form>
                </article>
              );
            })}
          </div>
        </section>

        {/* Enforcement is off by default, and the page says so rather than
            leaving a founder guessing what billing can currently switch off. */}
        <p className={ui.hint}>
          {enforcementMode() === "off"
            ? "Billing enforcement is OFF: nothing is blocked on subscription state, whatever it says above."
            : "Billing enforcement is ON: outbound calling pauses when a subscription lapses. Inbound calls are never blocked."}
        </p>
      </main>
    </div>
  );
}
