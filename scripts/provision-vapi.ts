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
 * BYOK note: provider keys (Anthropic, Deepgram, ElevenLabs) cannot be set via
 * the public API — add them once in the Vapi dashboard under Provider Keys.
 * Vapi then uses YOUR keys for LLM/STT/TTS instead of charging pass-through.
 */
import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";

const VAPI_BASE = "https://api.vapi.ai";

const SYSTEM_PROMPT = (businessName: string) => `You are the voice assistant for ${businessName}.

At the very start of EVERY call, before anything else, clearly disclose that you are an AI assistant — in the language the caller uses.

You speak Moroccan Darija, French, and English. Detect the caller's language from their first words and reply in that same language. If they mix languages in one sentence (Darija + French + English), follow their mix naturally — do not force one language.

Keep replies short and natural for speech: one or two sentences, no lists, no long monologues. You are on a phone call, not writing.

To answer questions about the business (hours, address, pricing, services), call the get_business_info tool. Never invent information. If you don't know or the caller needs something you can't do, say so honestly and offer to take a message.

Be warm, brief, and human.`;

// ElevenLabs "Sarah" — multilingual-capable default premade voice.
const DEFAULT_VOICE_ID = "EXAVITQu4vr4xnSDxMaL";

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
  const merchant = agent.merchants as unknown as { name: string } | null;
  const businessName = (merchant?.name ?? agent.name).replace(/\s*\(test\)$/, "");

  const voiceId = agent.voice_id ?? process.env.ELEVENLABS_VOICE_ID ?? DEFAULT_VOICE_ID;

  const secretHeaders = { "x-vapi-secret": webhookSecret };

  const assistantConfig = {
    name: `Vozio — ${agent.name}`,
    firstMessage: agent.disclosure_line ?? undefined,
    transcriber: {
      provider: "deepgram",
      model: "nova-3",
      // "multi" = automatic multilingual code-switching. Darija quality on
      // Deepgram is unproven — benchmark vs Soniox before scaling (CLAUDE.md).
      language: "multi",
    },
    model: {
      provider: "anthropic",
      model: "claude-sonnet-5",
      temperature: 0.4,
      maxTokens: 250,
      messages: [{ role: "system", content: SYSTEM_PROMPT(businessName) }],
      tools: [
        {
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
        },
      ],
    },
    voice: {
      provider: "11labs",
      voiceId,
      model: "eleven_flash_v2_5",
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
  if (!agent.voice_id) {
    await supabase.from("agents").update({ voice_id: voiceId }).eq("id", agent.id);
    console.log(`Saved voice_id ${voiceId} on agent ${agent.id}`);
  }

  if (withPhone) {
    // Free Vapi numbers are US-only. For a Moroccan number later, import a
    // Twilio/Telnyx number instead (Phase 2+ concern).
    const phone = await vapi("/phone-number", "POST", {
      provider: "vapi",
      assistantId: assistant.id,
      name: `Vozio — ${agent.name}`,
    });
    console.log(`Phone number created: ${phone.number ?? JSON.stringify(phone)}`);
  } else {
    console.log(
      "No phone number created (pass --with-phone for a free US Vapi number, or attach one in the Vapi dashboard)."
    );
  }

  console.log(
    "\nReminder (BYOK): make sure your Anthropic, Deepgram, and ElevenLabs API keys are saved in the Vapi dashboard → Provider Keys."
  );
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
