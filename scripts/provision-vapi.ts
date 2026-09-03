/**
 * Provisions the Phase 1 Vapi assistant (create or update).
 *
 * Usage:
 *   npm run provision:vapi                  # create/update the assistant
 *   npm run provision:vapi -- --with-phone  # also create a free Vapi phone number
 *
 * Reads the agent row from Supabase (name, disclosure_line, voice_id,
 * merchant) and builds the assistant config from it. Field names verified
 * against Vapi's OpenAPI spec (api.vapi.ai/api-json), Aug 2026.
 *
 * It also COMPILES THE ENABLED INBOUND FLOWS into the assistant. An inbound call
 * carries no assistantOverrides - Vapi answers it with whatever the assistant
 * itself says - so an inbound flow cannot be switched on per call the way
 * cod_confirm is. Instead each enabled flow contributes a block to the system
 * prompt and a tool to the tool list, right here. The consequence to know:
 * toggling an inbound flow in the flows table takes effect on the next
 * provision:vapi run, not immediately. (The tool route re-checks the toggle at
 * request time, so a flow switched OFF stops answering straight away; it is
 * switching one ON that needs the re-provision.)
 *
 * BYOK note: provider keys cannot be set via the public API — add them once in
 * the Vapi dashboard under Provider Keys. Vapi then uses YOUR keys instead of
 * charging pass-through. Anthropic + ElevenLabs keys are expected there.
 * Deepgram is OPTIONAL: with no Deepgram key in the dashboard, Vapi's managed
 * Deepgram is used (fine for testing; add your own key later for BYOK rates).
 */
import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";
import { buildWismoPromptBlock, buildWismoTool } from "../lib/flows/wismo";
import { planAllowsFlow, type PlanKey } from "../lib/billing/plans";

const VAPI_BASE = "https://api.vapi.ai";

const SYSTEM_PROMPT = (businessName: string) => `You are the voice assistant for ${businessName}.

At the very start of EVERY call, before anything else, clearly disclose that you are an AI assistant — in the language the caller uses.

You speak Moroccan Darija, French, and English. Detect the caller's language from their first words and reply in that same language. If they mix languages in one sentence (Darija + French + English), follow their mix naturally — do not force one language.

Keep replies short and natural for speech: one or two sentences, no lists, no long monologues. You are on a phone call, not writing.

To answer questions about the business (hours, address, pricing, services), call the get_business_info tool. Never invent information. If you don't know or the caller needs something you can't do, say so honestly and offer to take a message.

Be warm, brief, and human.`;

// ElevenLabs "Sarah" — multilingual-capable default premade voice.
const DEFAULT_VOICE_ID = "EXAVITQu4vr4xnSDxMaL";

/**
 * STT is the whole game for us (CLAUDE.md), so the transcriber is swappable via
 * STT_PROVIDER to make the Deepgram-vs-Soniox benchmark a one-line re-provision.
 *
 * Deepgram nova-3 `language: "multi"` covers only en/es/fr/de/hi/ru/pt/ja/it/nl
 * — Arabic is NOT in that set, so Darija audio gets forced into the nearest
 * Romance language (observed live: Darija → "Buenas tardes"). Unusable for us
 * until Deepgram adds Arabic to multi; `ar-MA` would fix Darija but lose the
 * French/English code-switching our callers actually use.
 */
const TRANSCRIBERS = {
  soniox: {
    provider: "soniox",
    model: "stt-rt-v5",
    // Hint the three languages our callers actually mix. Open auto-detect ([])
    // searched all 70+ languages and rendered live Darija as garbled English;
    // constraining the set is what makes code-switching land on the right one.
    // Vapi defaults languageHintsStrict=true, so this is a hard restriction.
    languages: ["ar", "fr", "en"] as string[],
  },
  deepgram: {
    provider: "deepgram",
    model: "nova-3",
    language: "multi",
  },
} as const;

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
  if (!res.ok) {
    throw new Error(`Vapi ${method} ${path} → ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function main() {
  const withPhone = process.argv.includes("--with-phone");

  const backendBase = requireEnv("BACKEND_BASE_URL").replace(/\/$/, "");
  const webhookSecret = requireEnv("VAPI_WEBHOOK_SECRET");
  const agentId = requireEnv("VOZIO_AGENT_ID");

  const supabase = createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const { data: agent, error } = await supabase
    .from("agents")
    .select("id, merchant_id, name, voice_id, disclosure_line, merchants(name)")
    .eq("id", agentId)
    .single();
  if (error || !agent) {
    throw new Error(`Could not load agent ${agentId}: ${error?.message}`);
  }

  // The flow toggles. Only inbound flows matter here: cod_confirm dials out and
  // ships its own prompt and tool as assistantOverrides, so it is deliberately
  // NOT compiled in - putting record_order_outcome on the inbound assistant
  // would hand a random caller a tool that settles someone's order.
  const { data: flowRows } = await supabase
    .from("flows")
    .select("type, enabled")
    .eq("agent_id", agent.id);

  // Plan entitlement, applied where the flow is actually compiled in. A flow row
  // can be enabled in the database - by a seed, by hand, or by a plan that has
  // since been downgraded - and this is the last gate before it reaches a live
  // assistant. Starter includes cod_confirm only, so wismo does not get built
  // into the prompt no matter what the flow row says.
  const { data: subscription } = await supabase
    .from("subscriptions")
    .select("plan_key")
    .eq("merchant_id", agent.merchant_id)
    .maybeSingle();
  const planKey = (subscription?.plan_key ?? null) as PlanKey | null;

  const wismoRowEnabled = Boolean(flowRows?.find((f) => f.type === "wismo")?.enabled);
  // No plan at all means not yet subscribed, not "restricted to Starter" - see
  // planAllows() in lib/billing/enforcement.ts for why that distinction matters.
  const wismoEntitled = planKey === null || planAllowsFlow(planKey, "wismo");
  const wismoEnabled = wismoRowEnabled && wismoEntitled;
  if (wismoRowEnabled && !wismoEntitled) {
    console.log(
      `wismo is enabled in the database but the ${planKey ?? "current"} plan does not include it - not compiling it in.`
    );
  }
  const merchant = agent.merchants as unknown as { name: string } | null;
  const businessName = (merchant?.name ?? agent.name).replace(/\s*\(test\)$/, "");

  // Env wins over the stored voice so a voice can be A/B'd by editing .env.local
  // and re-provisioning; the DB is updated to match below.
  const voiceId = process.env.ELEVENLABS_VOICE_ID || agent.voice_id || DEFAULT_VOICE_ID;
  // flash_v2_5 is the measured winner and therefore the default: multilingual_v2
  // sounds better on Arabic but produced 5.4-14.3s reply gaps live vs 2.5-3.9s,
  // and callers hung up. The default must match what shipped, or an environment
  // without ELEVENLABS_MODEL set (Netlify) silently regresses to the slow voice.
  const voiceModel = process.env.ELEVENLABS_MODEL ?? "eleven_flash_v2_5";

  const sttProvider = (process.env.STT_PROVIDER ?? "soniox") as keyof typeof TRANSCRIBERS;
  const transcriber = TRANSCRIBERS[sttProvider];
  if (!transcriber) {
    throw new Error(
      `Unknown STT_PROVIDER "${sttProvider}" — expected one of: ${Object.keys(TRANSCRIBERS).join(", ")}`
    );
  }
  console.log(`Transcriber: ${transcriber.provider} (${transcriber.model})`);

  const secretHeaders = { "x-vapi-secret": webhookSecret };

  const businessInfoTool = {
    type: "function",
    async: false,
    function: {
      name: "get_business_info",
      description:
        "Look up the business's real info: opening hours, address, phone, services, pricing. Call this whenever the caller asks anything factual about the business. Never guess.",
      parameters: { type: "object", properties: {}, required: [] },
    },
    server: {
      url: `${backendBase}/api/tools/get-business-info?agent_id=${agent.id}`,
      headers: secretHeaders,
      timeoutSeconds: 10,
    },
  };

  // One assistant, one prompt, one tool list - assembled from whatever inbound
  // flows this agent has switched on. A caller can ask an FAQ question and an
  // order question in the same breath, which is the whole point of doing it
  // this way rather than standing up a second assistant per service.
  // buildWismoPromptBlock() opens with its own blank line, so it appends cleanly.
  const systemPrompt = wismoEnabled
    ? SYSTEM_PROMPT(businessName) + buildWismoPromptBlock()
    : SYSTEM_PROMPT(businessName);
  const tools = wismoEnabled
    ? [businessInfoTool, buildWismoTool({ backendBase, agentId: agent.id, webhookSecret })]
    : [businessInfoTool];

  console.log(`Inbound flows: inbound_faq${wismoEnabled ? ", wismo" : ""}`);

  const assistantConfig = {
    name: `Vozio — ${agent.name}`,
    firstMessage: agent.disclosure_line ?? undefined,
    transcriber,
    model: {
      provider: "anthropic",
      model: "claude-sonnet-5",
      temperature: 0.4,
      // Phone replies are one or two sentences; a tight cap keeps a rambling
      // completion from stretching time-to-first-word.
      maxTokens: 150,
      messages: [{ role: "system", content: systemPrompt }],
      tools,
    },
    voice: {
      provider: "11labs",
      voiceId,
      model: voiceModel,
    },
    // Callers were hanging up before replies landed (measured gaps: 1.3–3.5s),
    // so bias both plans toward speed.
    startSpeakingPlan: {
      // Down from the 0.4 default — how long silence must last before we reply.
      waitSeconds: 0.2,
    },
    stopSpeakingPlan: {
      // 0 let any noise kill a reply mid-sentence on a live call — a confused
      // caller talking over the agent lost the answer entirely. 2 words keeps
      // real barge-in working without back-channel ("ah", "wah") cutting us off.
      numWords: 2,
      voiceSeconds: 0.2,
      backoffSeconds: 1,
    },
    server: {
      url: `${backendBase}/api/webhooks/vapi`,
      headers: secretHeaders,
    },
    serverMessages: ["end-of-call-report"],
    metadata: { agent_id: agent.id, merchant_id: agent.merchant_id },
    maxDurationSeconds: 600,
  };

  const existingId = process.env.VAPI_ASSISTANT_ID;
  const assistant = existingId
    ? await vapi(`/assistant/${existingId}`, "PATCH", assistantConfig)
    : await vapi("/assistant", "POST", assistantConfig);

  console.log(`${existingId ? "Updated" : "Created"} assistant: ${assistant.id}`);
  if (!existingId) {
    console.log(`→ Add to .env.local:  VAPI_ASSISTANT_ID=${assistant.id}`);
  }

  // Keep the DB canonical: persist the voice actually in use.
  if (agent.voice_id !== voiceId) {
    await supabase.from("agents").update({ voice_id: voiceId }).eq("id", agent.id);
    console.log(`Saved voice_id ${voiceId} on agent ${agent.id}`);
  }

  if (withPhone) {
    // Free Vapi numbers are US-only, and the API requires an area code to pick
    // from. For a Moroccan number later, import a Twilio/Telnyx number instead
    // (Phase 2+ concern).
    const areaCode = process.env.VAPI_NUMBER_AREA_CODE ?? "415";
    const existingNumbers: Array<{ id: string; number?: string; assistantId?: string }> =
      await vapi("/phone-number", "GET");
    const mine = existingNumbers?.find((n) => n.assistantId === assistant.id);

    if (mine) {
      console.log(`Phone number already attached: ${mine.number ?? mine.id}`);
    } else {
      const buyNumber = (code: string) =>
        vapi("/phone-number", "POST", {
          provider: "vapi",
          assistantId: assistant.id,
          name: `Vozio — ${agent.name}`,
          numberDesiredAreaCode: code,
        });

      let phone;
      try {
        phone = await buyNumber(areaCode);
      } catch (err) {
        // Vapi's stock is US-only and rotates; on "not available" it hints at
        // codes that are. Take the first hint rather than failing the run.
        const hint = String(err).match(/Try one of ([\d, ]+)/)?.[1];
        if (!hint) throw err;
        const fallback = hint.split(",")[0].trim();
        console.log(`Area code ${areaCode} unavailable — falling back to ${fallback}.`);
        phone = await buyNumber(fallback);
      }
      console.log(`Phone number created: ${phone.number ?? JSON.stringify(phone)}`);
    }
  } else {
    console.log(
      "No phone number created (pass --with-phone for a free US Vapi number, or attach one in the Vapi dashboard)."
    );
  }

  console.log(
    `\nReminder (BYOK): Anthropic and ElevenLabs keys belong in the Vapi dashboard → Provider Keys. The ${transcriber.provider} key is optional — without one, Vapi's managed instance is used and billed as pass-through.`
  );
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
