/**
 * Reports any call minutes Stripe has not been told about yet.
 *
 * The Vapi webhook meters each call as it ends, and deliberately swallows every
 * failure so a Stripe outage can never cost us a call log. This is the other
 * half of that bargain: the sweep that picks up what the webhook could not send.
 *
 *   npm run meter:usage             # report everything outstanding
 *   npm run meter:usage -- --dry    # list what would be reported, send nothing
 *
 * Safe to run as often as you like. Three independent guards stop a call being
 * billed twice: metered_at on the row, the Stripe idempotency key, and the meter
 * event identifier - all keyed on the call id.
 *
 * Stripe rejects meter events older than 35 days. Calls past that window are
 * marked metered with nothing sent, so the sweep does not retry them forever;
 * they keep their minutes and still appear in the merchant's usage.
 */
import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";
import { assertTestModeUnlessExplicitlyLive } from "../lib/billing/stripe";
import { METER_BACKFILL_DAYS, reportCallUsage, withinMeterBackfillWindow } from "../lib/billing/usage";

async function main() {
  const dry = process.argv.includes("--dry");

  const secretKey = requireEnv("STRIPE_SECRET_KEY");
  assertTestModeUnlessExplicitlyLive(secretKey);
  console.log(
    `Stripe mode: ${secretKey.startsWith("sk_test_") ? "TEST" : "LIVE"}${dry ? "  (dry run)" : ""}\n`
  );

  const supabase = createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const { data: calls, error } = await supabase
    .from("calls")
    .select("id, merchant_id, created_at, billable_minutes, metered_at, duration_sec, status")
    .is("metered_at", null)
    .not("billable_minutes", "is", null)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) throw new Error(`could not read calls: ${error.message}`);

  const outstanding = calls ?? [];
  if (outstanding.length === 0) {
    console.log("Nothing outstanding. Every call with billable minutes has been reported.");
    return;
  }

  // One customer lookup per merchant, not per call.
  const merchantIds = [...new Set(outstanding.map((c) => c.merchant_id).filter(Boolean))] as string[];
  const { data: subscriptions } = await supabase
    .from("subscriptions")
    .select("merchant_id, stripe_customer_id")
    .in("merchant_id", merchantIds);
  const customerOf = new Map(
    (subscriptions ?? [])
      .filter((s) => s.stripe_customer_id)
      .map((s) => [s.merchant_id as string, s.stripe_customer_id as string])
  );

  let reported = 0;
  let skipped = 0;
  let expired = 0;
  let noCustomer = 0;
  let failed = 0;

  for (const call of outstanding) {
    const minutes = call.billable_minutes ?? 0;
    const customerId = call.merchant_id ? customerOf.get(call.merchant_id) : undefined;

    if (!customerId) {
      // A merchant with no Stripe customer has never subscribed. Their calls
      // stay unmetered on purpose - the row keeps its minutes, and the sweep
      // will pick them up if they subscribe within the 35-day window.
      noCustomer++;
      continue;
    }
    if (!withinMeterBackfillWindow(call.created_at ?? "")) expired++;

    if (dry) {
      console.log(
        `would report  call=${call.id}  minutes=${minutes}  ${call.created_at?.slice(0, 10)}  ` +
          (withinMeterBackfillWindow(call.created_at ?? "") ? "" : `(outside ${METER_BACKFILL_DAYS}d window - would be marked, not sent)`)
      );
      continue;
    }

    try {
      const result = await reportCallUsage(supabase, call, customerId);
      if (result.reported) {
        reported++;
        console.log(`reported      call=${call.id}  minutes=${minutes}`);
      } else {
        skipped++;
        console.log(`skipped       call=${call.id}  ${result.reason}`);
      }
    } catch (err) {
      failed++;
      console.error(`FAILED        call=${call.id}  ${String(err).slice(0, 160)}`);
    }
  }

  console.log(
    `\n${outstanding.length} outstanding: ${reported} reported, ${skipped} skipped, ` +
      `${noCustomer} without a Stripe customer, ${failed} failed` +
      (expired ? `, ${expired} past the ${METER_BACKFILL_DAYS}-day window` : "")
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
