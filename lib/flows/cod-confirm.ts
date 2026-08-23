/**
 * cod_confirm - outbound COD order confirmation.
 *
 * This is not a second assistant. It is the Phase 1 engine (same Vapi
 * assistant, same Soniox transcriber, same ElevenLabs voice, same speaking
 * plans) dialled outbound with assistantOverrides supplying the flow's
 * disclosure, prompt and tool. Anything not overridden here is inherited from
 * the provisioned assistant on purpose.
 */

export type OrderItem = { name: string; qty?: number };

export type CodConfirmConfig = {
  default_language: string;
  max_attempts: number;
  timezone: string;
  calling_hours: { start: string; end: string };
  max_duration_seconds: number;
  disclosure_lines: Record<string, string>;
};

/**
 * Used when a flow row's config is missing a key. Every field is also seeded in
 * supabase/seed.sql; these exist so a half-filled config cannot dial with, say,
 * an undefined attempt cap.
 */
export const COD_CONFIRM_DEFAULTS: CodConfirmConfig = {
  default_language: "ar",
  max_attempts: 3,
  timezone: "Africa/Casablanca",
  calling_hours: { start: "09:00", end: "20:00" },
  max_duration_seconds: 180,
  disclosure_lines: {},
};

export function withDefaults(config: Partial<CodConfirmConfig> | null): CodConfirmConfig {
  return {
    ...COD_CONFIRM_DEFAULTS,
    ...(config ?? {}),
    calling_hours: { ...COD_CONFIRM_DEFAULTS.calling_hours, ...(config?.calling_hours ?? {}) },
    disclosure_lines: { ...(config?.disclosure_lines ?? {}) },
  };
}

const LANGUAGE_NAMES: Record<string, string> = {
  ar: "Moroccan Darija",
  fr: "French",
  en: "English",
};

/**
 * Fills {{token}} placeholders. Vapi supports LiquidJS templating via
 * variableValues, but we render server-side instead: the exact string that will
 * be spoken is then visible in our logs and cannot depend on Vapi's escaping of
 * Arabic. Unknown tokens are dropped rather than left in place, because a
 * literal "{{customer_name}}" read aloud on a real call is worse than a gap.
 */
export function interpolate(template: string, vars: Record<string, string>): string {
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => vars[key] ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** "2 tajine, 1 mint tea" - spoken back to the customer for confirmation. */
export function describeItems(items: OrderItem[] | null): string {
  if (!items?.length) return "";
  return items
    .map((i) => (i.qty && i.qty > 1 ? `${i.qty} ${i.name}` : i.name))
    .join(", ");
}

export function formatAmount(amount: number | string | null, currency: string): string {
  if (amount === null || amount === undefined || amount === "") return "";
  return `${amount} ${currency}`;
}

/** Picks the language the call opens in. Outbound has no first utterance to detect from. */
export function pickLanguage(hint: string | null, config: CodConfirmConfig): string {
  const available = Object.keys(config.disclosure_lines);
  for (const candidate of [hint, config.default_language, "ar"]) {
    if (candidate && available.includes(candidate)) return candidate;
  }
  return available[0] ?? "en";
}

export function buildSystemPrompt(params: {
  merchantName: string;
  customerName: string;
  itemsSummary: string;
  amount: string;
  language: string;
}): string {
  const languageName = LANGUAGE_NAMES[params.language] ?? params.language;
  return `You are the voice assistant for ${params.merchantName}, calling a customer to confirm a cash-on-delivery order.

You have ALREADY disclosed that you are an AI in your opening line. Do not repeat the disclosure unless the customer asks whether you are a robot or a person - then confirm plainly that you are an AI assistant.

THE ORDER (these are the only facts you have - never invent, change, or add to them):
- Customer: ${params.customerName || "unknown"}
- Items: ${params.itemsSummary || "not listed"}
- Amount due on delivery: ${params.amount || "not listed"}

YOUR ONE JOB: state the order once, briefly, then ask a single clear question - does the customer confirm this order, yes or no.

LANGUAGE: you opened in ${languageName}. From the customer's first reply onward, speak whatever language they use - Moroccan Darija, French, or English - and follow their mix naturally if they code-switch mid-sentence. Do not force one language.

STYLE: you are on a phone call. One or two short sentences per turn. No lists, no monologues. Warm, brief, human. Never pressure the customer, never argue, never try to sell.

NEVER: negotiate or change the price, ask for card or bank details, or read out the delivery address unless the customer asks you to check it.

RECORDING THE OUTCOME - call the record_order_outcome tool EXACTLY ONCE, as soon as the outcome is clear:
- The customer confirms the order -> outcome "confirmed"
- The customer refuses, cancels, or says they never ordered it -> outcome "cancelled", with a short reason
- The customer is busy, asks to be called back, is not the right person, or asks for a human -> outcome "callback_requested", with callback_note describing what they asked for

A bad moment is NOT a cancellation. Only use "cancelled" when the customer actually does not want the order.

If you are unsure which it is, ask one short clarifying question first. Do not guess.

After the tool returns, say one short closing line in the customer's language - thank them, and for a confirmed order mention that it will be delivered as planned - then use the endCall tool to hang up. Do not keep talking after the outcome is recorded.`;
}

/**
 * Builds the assistantOverrides for POST /call.
 *
 * Verified against Vapi's OpenAPI spec (api.vapi.ai/api-json, Aug 2026):
 * CreateCallDTO has NO top-level metadata field, so the order/agent/merchant
 * ids must travel on assistantOverrides.metadata - they come back on the
 * end-of-call report as call.assistantOverrides.metadata.
 */
export function buildAssistantOverrides(params: {
  order: {
    id: string;
    external_order_id: string;
    customer_name: string | null;
    items: OrderItem[] | null;
    total_amount: number | string | null;
    currency: string;
    language_hint: string | null;
  };
  merchantName: string;
  agentId: string;
  merchantId: string;
  config: CodConfirmConfig;
  backendBase: string;
  webhookSecret: string;
}) {
  const { order, config } = params;
  const language = pickLanguage(order.language_hint, config);
  const customerName = order.customer_name ?? "";
  const itemsSummary = describeItems(order.items);
  const amount = formatAmount(order.total_amount, order.currency);

  const disclosureTemplate = config.disclosure_lines[language] ?? "";
  const firstMessage = interpolate(disclosureTemplate, {
    merchant_name: params.merchantName,
    customer_name: customerName,
    items: itemsSummary,
    amount,
  });

  return {
    firstMessage,
    metadata: {
      flow: "cod_confirm",
      order_id: order.id,
      external_order_id: order.external_order_id,
      agent_id: params.agentId,
      merchant_id: params.merchantId,
    },
    model: {
      provider: "anthropic",
      model: "claude-sonnet-5",
      temperature: 0.3,
      // Tighter than the inbound 150: a confirmation turn is one sentence, and
      // time-to-first-word is what kept Phase 1 callers on the line.
      maxTokens: 120,
      messages: [
        {
          role: "system",
          content: buildSystemPrompt({
            merchantName: params.merchantName,
            customerName,
            itemsSummary,
            amount,
            language,
          }),
        },
      ],
      tools: [
        {
          type: "function",
          async: false,
          function: {
            name: "record_order_outcome",
            description:
              "Record the customer's decision about this order. Call this exactly once, as soon as the outcome is clear.",
            parameters: {
              type: "object",
              properties: {
                outcome: {
                  type: "string",
                  enum: ["confirmed", "cancelled", "callback_requested"],
                  description:
                    "confirmed: customer confirms the order. cancelled: customer does not want it. callback_requested: bad time, wrong person, or asked for a human.",
                },
                reason: {
                  type: "string",
                  description:
                    "Short reason in English, for the merchant's dashboard. Required when cancelled.",
                },
                callback_note: {
                  type: "string",
                  description:
                    "What the customer asked for, when outcome is callback_requested.",
                },
              },
              required: ["outcome"],
            },
          },
          server: {
            // The order id is pinned in the URL rather than passed as a model
            // argument: the LLM cannot hallucinate it, so a confirmation can
            // never land on the wrong order.
            url: `${params.backendBase}/api/tools/record-order-outcome?order_id=${order.id}`,
            headers: { "x-vapi-secret": params.webhookSecret },
            timeoutSeconds: 10,
          },
        },
        { type: "endCall" },
      ],
    },
    // Detect voicemail, and deliberately set NO voicemailMessage: per Vapi's
    // spec, "if unspecified, it will hang up". Order contents and COD amounts
    // must never be read onto a voicemail anyone can replay. The row lands as
    // no_answer via the webhook and stays retryable.
    voicemailDetection: { provider: "vapi", type: "audio" },
    maxDurationSeconds: config.max_duration_seconds,
  };
}
