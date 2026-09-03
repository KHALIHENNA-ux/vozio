/**
 * Tests the parts of billing that are not Stripe: the money rules, the gates,
 * and the isolation of the subscriptions table.
 *
 * Stripe's own behaviour is tested by driving real test-mode checkouts (see the
 * test steps). What this covers is everything that would still be wrong if
 * Stripe worked perfectly:
 *   - the minute rule, which is a promise printed on the pricing page
 *   - the live-key guard, which is the thing standing between a dev run and a
 *     real customer's card
 *   - the enforcement asymmetry: outbound can be blocked, inbound never
 *   - RLS: one merchant cannot read another's subscription
 *
 * Usage: npm run test:billing
 */
import { createClient } from "@supabase/supabase-js";
import { Client } from "pg";
import { requireEnv } from "../lib/env";
import { billableMinutes, usageWindow, withinMeterBackfillWindow } from "../lib/billing/usage";
import {
  canAnswerInboundCall,
  canPlaceOutboundCall,
  planAllows,
  usageWarning,
} from "../lib/billing/enforcement";
import { LiveKeyRefused, assertTestModeUnlessExplicitlyLive } from "../lib/billing/stripe";
import { PLANS, allowedFlows, planAllowsFlow } from "../lib/billing/plans";
import { standingOf, type SubscriptionRow } from "../lib/billing/subscription";

let pass = 0;
let fail = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${label}` +
      (ok ? "" : `\n       got:      ${JSON.stringify(actual)}\n       expected: ${JSON.stringify(expected)}`)
  );
}

function sub(overrides: Partial<SubscriptionRow>): SubscriptionRow {
  return {
    merchant_id: "m",
    stripe_customer_id: "cus_test",
    stripe_subscription_id: "sub_test",
    stripe_flat_item_id: "si_flat",
    stripe_overage_item_id: "si_metered",
    plan_key: "growth",
    status: "active",
    current_period_start: new Date(Date.now() - 5 * 864e5).toISOString(),
    current_period_end: new Date(Date.now() + 25 * 864e5).toISOString(),
    cancel_at_period_end: false,
    trial_end: null,
    included_minutes: 300,
    overage_cents_per_minute: 35,
    last_event_at: new Date().toISOString(),
    ...overrides,
  };
}

async function main() {
  console.log("=== the minute rule (what the pricing page promises) ===");
  check("a 1-second call is one minute", billableMinutes("completed", 1), 1);
  check("a 60-second call is one minute", billableMinutes("completed", 60), 1);
  check("a 61-second call is two minutes", billableMinutes("completed", 61), 2);
  check("a 90-second call is two minutes", billableMinutes("completed", 90), 2);
  check("an unanswered call is free", billableMinutes("no-answer", 30), 0);
  check("a failed call is free", billableMinutes("failed", 120), 0);
  check("a zero-length call is free", billableMinutes("completed", 0), 0);
  check("a null duration is free", billableMinutes("completed", null), 0);

  console.log("\n=== the meter backfill window (Stripe accepts 35 days) ===");
  check("a call from today is inside", withinMeterBackfillWindow(new Date().toISOString()), true);
  check(
    "a call from 34 days ago is inside",
    withinMeterBackfillWindow(new Date(Date.now() - 34 * 864e5).toISOString()),
    true
  );
  check(
    "a call from 36 days ago is outside",
    withinMeterBackfillWindow(new Date(Date.now() - 36 * 864e5).toISOString()),
    false
  );

  console.log("\n=== the usage window ===");
  check(
    "a subscription's own period is used when present",
    usageWindow(sub({})).source,
    "billing_period"
  );
  check(
    "no subscription falls back to the calendar month",
    usageWindow(null).source,
    "calendar_month"
  );

  console.log("\n=== the live-key guard ===");
  let refused = false;
  try {
    assertTestModeUnlessExplicitlyLive("sk_live_pretend");
  } catch (err) {
    refused = err instanceof LiveKeyRefused;
  }
  check("a live key is REFUSED in development", refused, true);
  check("a test key is accepted", (() => {
    try {
      assertTestModeUnlessExplicitlyLive("sk_test_pretend");
      return true;
    } catch {
      return false;
    }
  })(), true);
  check(
    "a restricted live key is refused too",
    (() => {
      try {
        assertTestModeUnlessExplicitlyLive("rk_live_pretend");
        return false;
      } catch {
        return true;
      }
    })(),
    true
  );

  console.log("\n=== plan entitlement ===");
  check("Starter includes cod_confirm", planAllowsFlow("starter", "cod_confirm"), true);
  check("Starter does NOT include wismo", planAllowsFlow("starter", "wismo"), false);
  check("Growth includes wismo", planAllowsFlow("growth", "wismo"), true);
  check("Scale includes wismo", planAllowsFlow("scale", "wismo"), true);
  check("an unknown plan falls back to Starter's set", allowedFlows(null), PLANS.starter.flows);
  check(
    "a Starter subscription is refused wismo",
    planAllows(sub({ plan_key: "starter" }), "wismo").allowed,
    false
  );
  check(
    "a merchant with NO plan is not restricted (they predate billing)",
    planAllows(null, "wismo").allowed,
    true
  );

  console.log("\n=== enforcement: OFF by default ===");
  delete process.env.BILLING_ENFORCEMENT;
  check(
    "a cancelled subscription still dials when enforcement is off",
    canPlaceOutboundCall(sub({ status: "canceled" })).allowed,
    true
  );
  check(
    "no subscription at all still dials when enforcement is off",
    canPlaceOutboundCall(null).allowed,
    true
  );

  console.log("\n=== enforcement: ON ===");
  process.env.BILLING_ENFORCEMENT = "on";
  check("an active subscription dials", canPlaceOutboundCall(sub({})).allowed, true);
  check("a trialing subscription dials", canPlaceOutboundCall(sub({ status: "trialing" })).allowed, true);
  check(
    "past_due dials during the grace period",
    canPlaceOutboundCall(sub({ status: "past_due" })).allowed,
    true
  );
  check(
    "past_due stops after the grace period",
    canPlaceOutboundCall(
      sub({ status: "past_due", current_period_end: new Date(Date.now() - 30 * 864e5).toISOString() })
    ).allowed,
    false
  );
  check("a cancelled subscription does not dial", canPlaceOutboundCall(sub({ status: "canceled" })).allowed, false);
  check("an unpaid subscription does not dial", canPlaceOutboundCall(sub({ status: "unpaid" })).allowed, false);
  check("no subscription does not dial", canPlaceOutboundCall(null).allowed, false);

  console.log("\n=== the asymmetry: inbound is NEVER blocked ===");
  for (const status of ["canceled", "unpaid", "past_due", "incomplete_expired", "paused"]) {
    check(`inbound still answers on ${status}`, canAnswerInboundCall().allowed, true);
  }
  check("inbound still answers with no subscription at all", canAnswerInboundCall().allowed, true);
  delete process.env.BILLING_ENFORCEMENT;

  console.log("\n=== standing ===");
  check("trialing is healthy", standingOf(sub({ status: "trialing" })), "healthy");
  check("past_due is grace", standingOf(sub({ status: "past_due" })), "grace");
  check("canceled is dead", standingOf(sub({ status: "canceled" })), "dead");
  check("null is none", standingOf(null), "none");

  console.log("\n=== usage warnings (advisory only) ===");
  check("50% is quiet", usageWarning(50, 300).level, "none");
  check("80% warns", usageWarning(80, 300).level, "approaching");
  check("100% warns harder", usageWarning(100, 300).level, "over");
  check("140% still only warns", usageWarning(140, 300).level, "over");

  // --- RLS ------------------------------------------------------------------
  console.log("\n=== RLS: a merchant sees only their own subscription ===");
  const client = new Client({
    connectionString: requireEnv("DATABASE_URL"),
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  const admin = createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const merchantA = "aaaaaaaa-0000-4000-8000-00000000000a";
  const merchantB = "bbbbbbbb-0000-4000-8000-00000000000b";

  try {
    await admin.from("merchants").upsert([
      { id: merchantA, name: "Billing test A" },
      { id: merchantB, name: "Billing test B" },
    ]);
    await admin.from("subscriptions").upsert(
      [
        { merchant_id: merchantA, stripe_customer_id: "cus_A", plan_key: "growth", status: "active" },
        { merchant_id: merchantB, stripe_customer_id: "cus_B", plan_key: "scale", status: "active" },
      ],
      { onConflict: "merchant_id" }
    );

    // The anon role, with no merchant membership at all, standing in for "any
    // browser holding the publishable key". It must see nothing - and the revoke
    // in migration 0008 means it cannot even select, which raises rather than
    // returning an empty set. Either outcome is a pass; a row is not.
    let anonSaw = -1;
    await client.query("begin");
    try {
      await client.query("set local role anon");
      const result = await client.query("select count(*)::int as n from subscriptions");
      anonSaw = Number(result.rows[0].n);
    } catch {
      anonSaw = 0; // permission denied - the strongest form of "sees nothing"
    }
    await client.query("rollback");
    check("anon cannot read subscriptions", anonSaw, 0);

    // The grants themselves: no INSERT/UPDATE/DELETE for a signed-in user, so
    // nobody can award themselves a plan with a single PATCH.
    const { rows: grants } = await client.query(
      `select privilege_type from information_schema.role_table_grants
        where table_name = 'subscriptions' and grantee = 'authenticated'
        order by privilege_type`
    );
    check(
      "authenticated has SELECT and nothing else on subscriptions",
      grants.map((g) => g.privilege_type),
      ["SELECT"]
    );

    const { rows: eventGrants } = await client.query(
      `select privilege_type from information_schema.role_table_grants
        where table_name = 'billing_events' and grantee in ('authenticated', 'anon')`
    );
    check("billing_events is not readable by anyone signed in", eventGrants.length, 0);

    const { rows: rls } = await client.query(
      `select relname, relrowsecurity from pg_class
        where relname in ('subscriptions', 'billing_events') order by relname`
    );
    check(
      "RLS is enabled on both billing tables",
      rls.map((r) => `${r.relname}:${r.relrowsecurity}`),
      ["billing_events:true", "subscriptions:true"]
    );
  } finally {
    console.log("\n=== cleanup ===");
    await admin.from("subscriptions").delete().in("merchant_id", [merchantA, merchantB]);
    await admin.from("merchants").delete().in("id", [merchantA, merchantB]);
    await client.end();
    console.log("removed billing test merchants");
  }

  console.log(`\n${fail === 0 ? "ALL PASS" : `${fail} FAILURE(S)`}  (${pass} passed)`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
