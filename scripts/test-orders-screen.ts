/**
 * Tests the pieces of the orders screen that are not a browser: the queries the
 * pages run, the history trigger behind them, and the parsing that turns what a
 * merchant types or uploads into an order.
 *
 * The RLS test proves isolation. This proves the screen's own logic - that a
 * merchant adding an order through the dashboard produces history, that the
 * column lists the pages select actually exist, and that a phone number typed
 * the way a Moroccan merchant types it becomes something Vapi can dial.
 *
 * It signs in as a real user over the publishable key, exactly as the dashboard
 * does, so every read here is subject to RLS.
 *
 * Usage: npm run test:orders -- you@example.com yourpassword
 */
import { createClient } from "@supabase/supabase-js";
import { Client } from "pg";
import { requireEnv } from "../lib/env";
import { parseCsv } from "../lib/csv";
import { normalizePhone, parseItems, E164 } from "../lib/orders";
import { undiallableReason } from "../lib/flows/cod-confirm-runner";
import { withDefaults } from "../lib/flows/cod-confirm";

const PUBLIC_URL = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
const PUBLIC_KEY = requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");

let pass = 0;
let fail = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass++;
    console.log(`ok   ${label}`);
  } else {
    fail++;
    console.log(`FAIL ${label}\n       expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const TEST_REF = "ORDERS-SCREEN-TEST";

async function main() {
  const email = process.argv[2];
  const password = process.argv[3];
  if (!email || !password) {
    throw new Error("Usage: npm run test:orders -- you@example.com yourpassword");
  }

  // ------------------------------------------------------------- parsing
  console.log("=== what a merchant types becomes something dialable ===");
  check("a local Moroccan number becomes E.164", normalizePhone("06 12 34 56 78"), "+212612345678");
  check("00 becomes +", normalizePhone("0033612345678"), "+33612345678");
  check("an E.164 number is left alone", normalizePhone("+212612345678"), "+212612345678");
  check("the result is dialable", E164.test(normalizePhone("06-12-34-56-78")), true);
  check("a number with no country code at all stays invalid", E164.test(normalizePhone("612345678")), false);

  check("quantities in front are read", parseItems("2x tajine"), [{ name: "tajine", qty: 2 }]);
  check("quantities behind are read", parseItems("mint tea x3"), [{ name: "mint tea", qty: 3 }]);
  check("an item with no quantity survives", parseItems("bread"), [{ name: "bread" }]);
  check("items split on semicolons", parseItems("2x tajine; bread").length, 2);

  console.log("\n=== the CSV reader ===");
  const csv = parseCsv(
    'external_order_id,Customer Name,customer_phone,total_amount\r\nX-1,"Alaoui, Yassine",0612345678,180\r\n'
  );
  check("headers are normalised", csv.headers, [
    "external_order_id",
    "customer_name",
    "customer_phone",
    "total_amount",
  ]);
  check("a comma inside quotes does not split the row", csv.rows[0].customer_name, "Alaoui, Yassine");
  check("the column after the quoted one is still aligned", csv.rows[0].customer_phone, "0612345678");

  // -------------------------------------------------------- diallability
  console.log("\n=== the Call button's rules ===");
  const config = withDefaults({ max_attempts: 3 });
  const base = { customer_phone: "+212612345678" };
  check("a pending order can be called", undiallableReason({ ...base, status: "pending", attempts: 0 }, config), null);
  check(
    "a no_answer can be re-called",
    undiallableReason({ ...base, status: "no_answer", attempts: 1 }, config),
    null
  );
  check(
    "a live call blocks a second dial",
    undiallableReason({ ...base, status: "calling", attempts: 1 }, config),
    "a call is in progress"
  );
  check(
    "a confirmed order is never re-asked",
    undiallableReason({ ...base, status: "confirmed", attempts: 1 }, config),
    "already confirmed"
  );
  check(
    "the attempt cap stops the loop",
    undiallableReason({ ...base, status: "no_answer", attempts: 3 }, config),
    "attempt cap reached (3/3)"
  );

  // ------------------------------------------------- the screen's queries
  console.log("\n=== the queries the pages run, as a signed-in merchant ===");
  const supabase = createClient(PUBLIC_URL, PUBLIC_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
  if (signInError) throw new Error(`sign-in failed: ${signInError.message}`);

  const { data: merchants } = await supabase.from("merchants").select("id, name");
  const merchantId = merchants?.[0]?.id;
  check("the session resolves to exactly one merchant", merchants?.length, 1);

  // The list page's column list. A typo here is a runtime 500 on the page.
  const { error: listError } = await supabase
    .from("orders_sync")
    .select(
      "id, external_order_id, customer_name, customer_phone, status, attempts, total_amount, currency, outcome_reason, callback_note, updated_at"
    )
    .order("updated_at", { ascending: false });
  check("the orders list query is valid", listError, null);

  const { error: callsError } = await supabase
    .from("calls")
    .select("id, status, direction, duration_sec, recording_url, transcript, created_at")
    .limit(1);
  check("the calls query the detail page runs is valid", callsError, null);

  const { error: eventsError } = await supabase
    .from("order_events")
    .select("id, from_status, to_status, source, note, attempts, created_at")
    .limit(1);
  check("the history query is valid", eventsError, null);

  // ------------------------------------------- manual entry writes history
  console.log("\n=== adding an order by hand ===");
  const admin = new Client({
    connectionString: requireEnv("DATABASE_URL"),
    ssl: { rejectUnauthorized: false },
  });
  await admin.connect();
  try {
    await admin.query(`delete from orders_sync where external_order_id = $1`, [TEST_REF]);

    const { data: inserted, error: insertError } = await supabase
      .from("orders_sync")
      .insert({
        merchant_id: merchantId,
        external_order_id: TEST_REF,
        customer_name: "Screen Test",
        customer_phone: normalizePhone("0612345678"),
        items: parseItems("2x tajine; mint tea"),
        total_amount: 180,
        currency: "MAD",
      })
      .select("id, status, attempts")
      .single();
    check("a merchant can add an order through RLS", insertError, null);
    check("it starts pending with no attempts", [inserted?.status, inserted?.attempts], ["pending", 0]);

    const { data: created } = await supabase
      .from("order_events")
      .select("from_status, to_status, source")
      .eq("order_id", inserted!.id);
    check("adding it wrote one history row", created?.length, 1);
    check("the history row records the dashboard as the source", created?.[0].source, "dashboard");
    check("it records the status it started in", [created?.[0].from_status, created?.[0].to_status], [null, "pending"]);

    // What the webhook does when a call goes unanswered.
    await admin.query(`update orders_sync set status = 'no_answer', outcome_reason = 'customer-did-not-answer' where id = $1`, [
      inserted!.id,
    ]);
    const { data: afterCall } = await supabase
      .from("order_events")
      .select("from_status, to_status, source, note")
      .eq("order_id", inserted!.id)
      .order("created_at", { ascending: true });
    check("a machine status change appends a second row", afterCall?.length, 2);
    check(
      "the appended row records the transition",
      [afterCall?.[1].from_status, afterCall?.[1].to_status],
      ["pending", "no_answer"]
    );
    check("the reason travels with it", afterCall?.[1].note, "customer-did-not-answer");

    check(
      "and the order is now re-callable from the screen",
      undiallableReason({ status: "no_answer", attempts: 1, customer_phone: "+212612345678" }, config),
      null
    );
  } finally {
    console.log("\n=== cleanup ===");
    await admin.query(`delete from orders_sync where external_order_id = $1`, [TEST_REF]);
    await admin.end();
    await supabase.auth.signOut();
    console.log("removed the test order (its history cascades with it)");
  }

  console.log(`\n${fail === 0 ? "ALL PASS" : fail + " FAILURE(S)"}  (${pass} passed)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("HARNESS ERROR:", err.message ?? err);
  process.exit(1);
});
