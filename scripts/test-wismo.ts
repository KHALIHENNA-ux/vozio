/**
 * Stages the orders that make wismo testable on a real inbound call, and prints
 * the script for that call.
 *
 * Unlike test-inbound-cod-confirm.ts this creates NO assistant and touches no
 * phone number: wismo is compiled into the live assistant by
 * `npm run provision:vapi`, so the thing under test is the number the merchant
 * already publishes. This script only puts orders in front of it.
 *
 * Usage:
 *   npm run test:wismo -- --phone=+2126XXXXXXXX     # stage, print the script
 *   npm run test:wismo -- --phone=+2126XXXXXXXX --multi   # 2 orders on that number
 *   npm run test:wismo -- --teardown                # remove the staged orders
 *
 * The phone must be the one you will CALL FROM. That is the whole point: the
 * caller-ID path is the primary way an inbound caller is identified, and it can
 * only be exercised by an order that carries the number you are dialling from.
 */
import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";
import { withWismoDefaults, type WismoConfig } from "../lib/flows/wismo";

const VAPI_BASE = "https://api.vapi.ai";

/** Never dialled: every staged order sits in a status the dialler skips. */
const DECOY_PHONE = "+212600000000";
const PREFIX = "WISMO-";

function argValue(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function isoDate(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const teardown = process.argv.includes("--teardown");
  const multi = process.argv.includes("--multi");

  const supabase = createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const agentId = requireEnv("VOZIO_AGENT_ID");
  const { data: agent, error: agentError } = await supabase
    .from("agents")
    .select("id, merchant_id, name, merchants(name)")
    .eq("id", agentId)
    .single();
  if (agentError || !agent) throw new Error(`could not load agent: ${agentError?.message}`);

  if (teardown) {
    const { data: removed, error } = await supabase
      .from("orders_sync")
      .delete()
      .eq("merchant_id", agent.merchant_id)
      .like("external_order_id", `${PREFIX}%`)
      .select("external_order_id");
    if (error) throw new Error(`teardown failed: ${error.message}`);
    console.log(`removed ${removed?.length ?? 0} staged order(s): ${(removed ?? []).map((o) => o.external_order_id).join(", ") || "none"}`);
    return;
  }

  const phone = argValue("phone") ?? process.env.WISMO_TEST_PHONE ?? null;
  if (!phone || !/^\+[1-9]\d{6,14}$/.test(phone)) {
    throw new Error(
      "Pass the number you will call FROM, in E.164:\n" +
        "  npm run test:wismo -- --phone=+2126XXXXXXXX\n" +
        "Without it the caller-ID path cannot be tested, and guessing a number would stage an order against a stranger."
    );
  }

  // The toggle has to be on, and it has to be on in the DATABASE - the tool
  // route re-checks it on every call, so a staged order behind a disabled flow
  // would fail in a way that looks like a lookup bug.
  const { data: flow } = await supabase
    .from("flows")
    .select("enabled, config")
    .eq("agent_id", agent.id)
    .eq("type", "wismo")
    .maybeSingle();
  if (!flow?.enabled) {
    throw new Error(
      "wismo is not enabled for this agent. Run `npm run db:apply` (the seed enables it for the test agent), then `npm run provision:vapi`."
    );
  }
  const config: WismoConfig = withWismoDefaults(flow.config as Partial<WismoConfig>);

  /**
   * Every row is staged with orders_sync.status = 'confirmed', which is NOT in
   * the dialler's DIALLABLE list. Staging a 'pending' order on a real phone
   * would leave a row the COD trigger could legitimately call.
   */
  const orders = [
    {
      external_order_id: `${PREFIX}2001`,
      customer_name: "Yassine",
      customer_phone: phone,
      language_hint: "ar",
      items: [{ name: "tajine", qty: 2 }],
      total_amount: 250,
      currency: "MAD",
      status: "confirmed",
      fulfillment_status: "shipped",
      expected_delivery_date: isoDate(2),
      carrier: "Amana",
      tracking_ref: "AMX9931",
    },
    {
      external_order_id: `${PREFIX}2002`,
      customer_name: "Yassine",
      // Only on your number with --multi, so the default run tests the single
      // clean answer and --multi tests "which of your orders do you mean".
      customer_phone: multi ? phone : DECOY_PHONE,
      language_hint: "fr",
      items: [{ name: "the a la menthe", qty: 1 }, { name: "cornes de gazelle" }],
      total_amount: 120,
      currency: "MAD",
      status: "confirmed",
      fulfillment_status: "out_for_delivery",
      expected_delivery_date: isoDate(0),
      carrier: "Amana",
      tracking_ref: "AMX9932",
    },
    {
      external_order_id: `${PREFIX}2003`,
      customer_name: "Salma",
      customer_phone: DECOY_PHONE,
      language_hint: "fr",
      items: [{ name: "cafe", qty: 3 }],
      total_amount: 60,
      currency: "MAD",
      status: "confirmed",
      // Never fulfilled: exercises the fallback that reads the cod_confirm
      // status instead, which is the state EVERY real order is in today.
      fulfillment_status: null,
      expected_delivery_date: null,
      carrier: null,
      tracking_ref: null,
    },
    {
      external_order_id: `${PREFIX}2004`,
      customer_name: "Salma",
      customer_phone: DECOY_PHONE,
      language_hint: "en",
      items: [{ name: "breakfast formula", qty: 2 }],
      total_amount: 90,
      currency: "MAD",
      status: "confirmed",
      fulfillment_status: "delivered",
      expected_delivery_date: isoDate(-3),
      carrier: "Amana",
      tracking_ref: "AMX9934",
    },
  ];

  for (const order of orders) {
    const { error } = await supabase.from("orders_sync").upsert(
      { merchant_id: agent.merchant_id, ...order, updated_at: new Date().toISOString() },
      { onConflict: "merchant_id,external_order_id" }
    );
    if (error) throw new Error(`could not stage ${order.external_order_id}: ${error.message}`);
  }

  // Best effort: which number to ring. Not fatal - the orders are staged either
  // way, and the number is also in the Vapi dashboard.
  let inboundNumber: string | null = null;
  try {
    const res = await fetch(`${VAPI_BASE}/phone-number`, {
      headers: { Authorization: `Bearer ${requireEnv("VAPI_API_KEY")}` },
    });
    const numbers: Array<{ number?: string; assistantId?: string }> = await res.json();
    const assistantId = process.env.VAPI_ASSISTANT_ID;
    inboundNumber =
      numbers?.find((n) => n.assistantId === assistantId)?.number ?? numbers?.[0]?.number ?? null;
  } catch {
    inboundNumber = null;
  }

  const line = "=".repeat(72);
  console.log(`\n${line}`);
  console.log(`CALL THIS NUMBER FROM ${phone}:  ${inboundNumber ?? "(see the Vapi dashboard)"}`);
  console.log(line);
  console.log(`\nStaged on ${(agent.merchants as unknown as { name: string } | null)?.name ?? agent.name}:`);
  for (const o of orders) {
    const mine = o.customer_phone === phone ? "YOUR number" : "another number";
    console.log(
      `  ${o.external_order_id}  ${mine.padEnd(14)} ${(o.fulfillment_status ?? "no fulfilment yet").padEnd(18)} ` +
        `${o.expected_delivery_date ?? "no date"}  name=${o.customer_name}`
    );
  }
  console.log(
    `\nconfig: window=${config.lookup_window_days}d  max_matches=${config.max_matches}  ` +
      `name_verification=${config.require_name_verification}  tracking=${config.share_tracking_ref}`
  );

  console.log(`\n${line}`);
  console.log("WHAT TO SAY");
  console.log(line);
  console.log(`
1. Caller ID, Darija      "fin wselat l-commande dyali?"
   Expect: WISMO-2001, shipped, arriving ${isoDate(2)}, Amana / AMX9931, 250 MAD on delivery.
   It must NOT ask for your phone number or your order number.

2. Caller ID, French      "Ma commande est ou ?"
3. Caller ID, English     "Where is my order?"
   Same order, answered in the language you used.

4. Code-switch            start in Darija, finish in French mid-sentence.
   This is the STT test as much as the flow test.

5. Reference + name       "Wach kayn chi order 2003?" / "Order 2003, please."
   Expect: it asks for the order number if you have not given one, then asks
   whose name the order is under. Answer "Salma".
   Expect: confirmed, being prepared, no delivery date promised.

6. Delivered              order 2004, name Salma.
   Expect: it says delivered, and does NOT quote an amount due.

7. REFUSAL (the important one)
   Give order 2003 with the WRONG name, e.g. "Karim".
   Expect: "I cannot find that order" - the SAME answer as for an order number
   that does not exist. It must not confirm that 2003 is real.

8. Not found              invent a number, e.g. "order 8888", any name.
   Expect: cannot find it, offers to take a message. No guessing.

9. FAQ still works        "Chhal men sa3a katbdaw?" (opening hours)
   Expect: the FAQ answer, on the same call. One number, both services.
${multi ? `
10. Choice                 with --multi, WISMO-2001 and 2002 are both on your
    number: "where is my order?" must read back BOTH and ask which one, then
    answer the one you pick.` : `
10. Choice                 re-run with --multi to put a second order on your
    number and test "which of your orders do you mean?".`}
`);
  console.log(line);
  console.log("AFTERWARDS");
  console.log(line);
  console.log(`
- Netlify function log: one "lookup_order: agent=... caller=+212**...**1234 -> matched by caller id"
  line per lookup. If caller shows as "none", caller ID did not survive the
  international hop and only the reference+name path can work - that is the one
  thing about this flow that could not be verified before a real call.
- Supabase: select * from calls order by created_at desc limit 1;
  Inbound calls log with flow = null - wismo lookups are not attributed on the
  call row yet (known gap).
- Teardown: npm run test:wismo -- --teardown
`);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
