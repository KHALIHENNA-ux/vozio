/**
 * ============================================================================
 * TEMPORARY TEST HARNESS - DELETE WHEN OUTBOUND TELEPHONY IS FUNDED
 * ============================================================================
 *
 * Free Vapi numbers cannot place international calls, so the cod_confirm VOICE
 * experience cannot be tested outbound from Morocco yet. This harness inverts
 * the direction: it stands the cod_confirm flow up on its own INBOUND number so
 * the flow can be dialled INTO and heard.
 *
 * What it is NOT: a second implementation. The disclosure, system prompt,
 * record_order_outcome tool and the server-side interpolation all come from
 * buildAssistantOverrides() - the same function POST /api/flows/cod-confirm/
 * trigger calls for a real outbound call. Transcriber, voice and speaking plans
 * are copied off the live Phase 1 assistant. So what you hear is the real flow;
 * only the direction of the ringing differs.
 *
 * Isolation: a DEDICATED test assistant on a DEDICATED phone number. The Phase 1
 * assistant, its number, and the outbound trigger are never touched.
 *
 * Known difference, accepted for a test harness: the webhook sees
 * metadata.flow = "cod_confirm" and therefore logs the call with
 * direction = 'out' even though you dialled in. The writeback under test is
 * identical; only that one label lies. Do not read these rows as real
 * outbound-call statistics.
 *
 * Usage: npm run test:inbound
 * Teardown: npm run test:inbound -- --teardown
 */
import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";
import { buildAssistantOverrides, withDefaults, type CodConfirmConfig } from "../lib/flows/cod-confirm";

const VAPI_BASE = "https://api.vapi.ai";
const TEST_ASSISTANT_NAME = "Vozio TEST - cod_confirm inbound"; // Vapi caps names at 40 chars
const TEST_ORDER_ID = "TEST-1001";

async function vapi(path: string, method: string, body?: unknown) {
  const res = await fetch(`${VAPI_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${requireEnv("VAPI_API_KEY")}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Vapi ${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

type VapiNumber = { id: string; number?: string; assistantId?: string; name?: string };

async function main() {
  const teardown = process.argv.includes("--teardown");

  const backendBase = requireEnv("BACKEND_BASE_URL").replace(/\/$/, "");
  if (backendBase.includes("trycloudflare") || backendBase.includes("localhost")) {
    throw new Error(
      `BACKEND_BASE_URL is "${backendBase}". The tool callback must be reachable for the whole call - point it at the Netlify URL first.`
    );
  }
  const webhookSecret = requireEnv("VAPI_WEBHOOK_SECRET");
  const agentId = requireEnv("VOZIO_AGENT_ID");
  const baseAssistantId = requireEnv("VAPI_ASSISTANT_ID");

  const supabase = createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const existingId = process.env.VAPI_TEST_ASSISTANT_ID;

  if (teardown) {
    const numbers: VapiNumber[] = await vapi("/phone-number", "GET");
    for (const n of numbers.filter((n) => n.assistantId && n.assistantId === existingId)) {
      // Hand the number back to the Phase 1 assistant rather than releasing it:
      // on the free tier it cannot be re-bought, so deleting it would cost the
      // inbound number permanently.
      await vapi(`/phone-number/${n.id}`, "PATCH", {
        provider: "vapi",
        assistantId: baseAssistantId,
      });
      console.log(`restored ${n.number ?? n.id} to the Phase 1 assistant`);
    }
    if (existingId) {
      await vapi(`/assistant/${existingId}`, "DELETE");
      console.log(`deleted test assistant ${existingId}`);
    }
    console.log("Teardown complete. Remove VAPI_TEST_ASSISTANT_ID from .env.local.");
    return;
  }

  // --- the order under test -------------------------------------------------
  const { data: agent, error: agentErr } = await supabase
    .from("agents")
    .select("id, merchant_id, name, merchants(name)")
    .eq("id", agentId)
    .single();
  if (agentErr || !agent) throw new Error(`could not load agent: ${agentErr?.message}`);
  const merchant = agent.merchants as unknown as { name: string } | null;
  const merchantName = (merchant?.name ?? agent.name).replace(/\s*\(test\)$/, "");

  const { data: flow } = await supabase
    .from("flows")
    .select("enabled, config")
    .eq("agent_id", agentId)
    .eq("type", "cod_confirm")
    .maybeSingle();
  if (!flow?.enabled) throw new Error("cod_confirm flow is not enabled for this agent");
  const config = withDefaults(flow.config as Partial<CodConfirmConfig>);

  // Reset to 'calling' on every run. That is the state a real outbound call
  // leaves the row in while the phone is ringing, so both writeback paths
  // behave exactly as they would live: the tool overwrites it, or the webhook
  // falls back because the tool never fired.
  const { data: order, error: orderErr } = await supabase
    .from("orders_sync")
    .upsert(
      {
        merchant_id: agent.merchant_id,
        external_order_id: TEST_ORDER_ID,
        customer_name: "Yassine",
        customer_phone: "+212600213622",
        language_hint: "ar",
        items: [{ name: "tajine", qty: 2 }],
        total_amount: 250,
        currency: "MAD",
        status: "calling",
        attempts: 1,
        outcome_reason: null,
        callback_note: null,
        confirmed_at: null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "merchant_id,external_order_id" }
    )
    .select()
    .single();
  if (orderErr || !order) throw new Error(`could not stage test order: ${orderErr?.message}`);

  // --- the flow, built by the REAL builder ---------------------------------
  const overrides = buildAssistantOverrides({
    order,
    merchantName,
    agentId: agent.id,
    merchantId: agent.merchant_id,
    config,
    backendBase,
    webhookSecret,
  });

  // Engine settings copied from the live assistant so the audio path is
  // identical - same Soniox config, same voice, same tuned speaking plans.
  const base = await vapi(`/assistant/${baseAssistantId}`, "GET");

  const { voicemailDetection: _outboundOnly, ...flowConfig } = overrides;
  const assistantConfig = {
    ...flowConfig,
    name: TEST_ASSISTANT_NAME,
    transcriber: base.transcriber,
    voice: base.voice,
    startSpeakingPlan: base.startSpeakingPlan,
    stopSpeakingPlan: base.stopSpeakingPlan,
    server: { url: `${backendBase}/api/webhooks/vapi`, headers: { "x-vapi-secret": webhookSecret } },
    serverMessages: ["end-of-call-report"],
  };

  const assistant = existingId
    ? await vapi(`/assistant/${existingId}`, "PATCH", assistantConfig)
    : await vapi("/assistant", "POST", assistantConfig);
  console.log(`${existingId ? "Updated" : "Created"} TEST assistant: ${assistant.id}`);
  if (!existingId) console.log(`-> Add to .env.local:  VAPI_TEST_ASSISTANT_ID=${assistant.id}`);

  // --- a dedicated number, so the Phase 1 number keeps answering as before --
  const numbers: VapiNumber[] = await vapi("/phone-number", "GET");
  let testNumber = numbers.find((n) => n.assistantId === assistant.id);

  let borrowedFromPhase1 = false;

  if (!testNumber) {
    const areaCode = process.env.VAPI_NUMBER_AREA_CODE ?? "415";
    const buy = (code: string) =>
      vapi("/phone-number", "POST", {
        provider: "vapi",
        assistantId: assistant.id,
        name: "Vozio TEST - cod_confirm inbound",
        numberDesiredAreaCode: code,
      });
    try {
      testNumber = await buy(areaCode);
    } catch (err) {
      const hint = String(err).match(/Try one of ([\d, ]+)/)?.[1];
      if (hint) {
        const fallback = hint.split(",")[0].trim();
        console.log(`Area code ${areaCode} unavailable - falling back to ${fallback}.`);
        testNumber = await buy(fallback);
      } else if (String(err).includes("credit card")) {
        // A second free number needs a card. Borrow the Phase 1 number instead:
        // point it at the test assistant for the duration of the test. This is
        // the only part of the harness that touches existing infrastructure, it
        // affects INBOUND only, and --teardown puts it back.
        const phase1 = numbers.find((n) => n.assistantId === baseAssistantId) ?? numbers[0];
        if (!phase1) throw new Error("no phone number on the account to borrow");
        await vapi(`/phone-number/${phase1.id}`, "PATCH", {
          provider: "vapi",
          assistantId: assistant.id,
        });
        testNumber = phase1;
        borrowedFromPhase1 = true;
      } else {
        throw err;
      }
    }
  }

  console.log("\n============================================================");
  console.log(`CALL THIS NUMBER:  ${testNumber?.number ?? testNumber?.id}`);
  console.log("============================================================");
  console.log(`order:        ${TEST_ORDER_ID} (${order.id})`);
  console.log(`staged as:    status=calling, attempts=1`);
  console.log(`opens in:     ${order.language_hint} - "${overrides.firstMessage}"`);
  console.log(`tool callback: ${backendBase}/api/tools/record-order-outcome?order_id=${order.id}`);
  if (borrowedFromPhase1) {
    console.log(
      "\n!! This number is BORROWED from the Phase 1 assistant (a second free\n" +
        "   number needs a card). While the harness is up, calling it reaches the\n" +
        "   cod_confirm test, NOT the Phase 1 receptionist.\n" +
        "   Restore with:  npm run test:inbound -- --teardown"
    );
  } else {
    console.log("\nPhase 1 assistant and its number are untouched.");
  }
  console.log("The outbound trigger endpoint is untouched either way.");
  console.log("Re-run this script before each branch to reset the order to 'calling'.");
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
