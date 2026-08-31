/**
 * wismo - "where is my order", answered on an INBOUND call.
 *
 * The mirror image of cod_confirm. That flow dials out, so it ships its whole
 * personality as assistantOverrides on POST /call. This one is answered by the
 * number the merchant already publishes, and an inbound call carries no
 * overrides - so wismo is compiled INTO the provisioned assistant by
 * scripts/provision-vapi.ts instead: its prompt block is appended to the
 * assistant's system prompt and its tool to the assistant's tool list, but only
 * when the agent's wismo flow row is enabled. The toggle is therefore applied at
 * provision time, not per call. One number then answers FAQ questions and order
 * questions on the same call, which is the point.
 *
 * The engine is untouched: same assistant, same Soniox transcriber, same voice,
 * same speaking plans, same webhook. Only the prompt and the tools differ.
 *
 * Identity is the hard part of answering inbound - see buildWismoPromptBlock and
 * app/api/tools/lookup-order/route.ts.
 */

import { describeItems, formatAmount, type OrderItem } from "./shared";

export type WismoConfig = {
  /** How far back a caller's orders are searched. Older than this is not WISMO. */
  lookup_window_days: number;
  /** When a caller has several orders, how many are read back before they pick one. */
  max_matches: number;
  /** Reference-path lookups must also match the name on the order. */
  require_name_verification: boolean;
  /** Whether the carrier and tracking reference are spoken. */
  share_tracking_ref: boolean;
};

export const WISMO_DEFAULTS: WismoConfig = {
  lookup_window_days: 90,
  max_matches: 3,
  require_name_verification: true,
  share_tracking_ref: true,
};

export function withWismoDefaults(config: Partial<WismoConfig> | null): WismoConfig {
  return { ...WISMO_DEFAULTS, ...(config ?? {}) };
}

/**
 * The fulfilment vocabulary.
 *
 * This is a SEPARATE axis from orders_sync.status, which is the cod_confirm
 * state machine (pending -> calling -> confirmed/cancelled/...). The runner's
 * DIALLABLE list, its atomic claim and the webhook's fallback all key off that
 * column, so adding 'shipped' to it would break dialling. Fulfilment lives in
 * its own nullable column with its own check constraint - migration 0007 holds
 * the same list, and the two must be changed together.
 */
export const FULFILLMENT_STATUSES = [
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "failed_delivery",
  "returned",
  "cancelled",
] as const;

export type FulfillmentStatus = (typeof FULFILLMENT_STATUSES)[number];

type StageFacts = { stage: string; detail: string; final: boolean };

/**
 * What the agent is allowed to say about where an order is.
 *
 * `detail` is deliberately plain English rather than a phrase in the caller's
 * language: the model translates it into whatever the caller is speaking, which
 * is the only approach that survives a caller switching language mid-call.
 * Nothing here promises a date - a date comes from expected_delivery_date or is
 * not mentioned at all.
 */
const FULFILLMENT_FACTS: Record<FulfillmentStatus, StageFacts> = {
  packed: {
    stage: "packed",
    detail: "The order is packed and waiting to be collected by the courier.",
    final: false,
  },
  shipped: {
    stage: "shipped",
    detail: "The order has been handed to the courier and is on its way.",
    final: false,
  },
  out_for_delivery: {
    stage: "out_for_delivery",
    detail: "The order is with the courier for delivery.",
    final: false,
  },
  delivered: {
    stage: "delivered",
    detail: "The order was delivered.",
    final: true,
  },
  failed_delivery: {
    stage: "failed_delivery",
    detail:
      "A delivery attempt did not succeed. The courier normally tries again, and the team can arrange a new attempt.",
    final: false,
  },
  returned: {
    stage: "returned",
    detail: "The order was returned to the merchant.",
    final: true,
  },
  cancelled: {
    stage: "cancelled",
    detail: "The order was cancelled.",
    final: true,
  },
};

/**
 * The fallback when fulfilment has never been set - which is every order today,
 * since nothing writes that column yet outside the test harness and, later, the
 * Shopify sync.
 *
 * It reads the cod_confirm column WITHOUT passing it off as fulfilment: to a
 * customer, an order we could not reach by phone is simply an order that is not
 * confirmed yet. 'failed' is deliberately flattened into the same sentence - a
 * Vapi outage is ours to fix, not something to narrate to a caller.
 */
const NOT_CONFIRMED_YET: StageFacts = {
  stage: "received",
  detail: "The order has been received and is not confirmed yet.",
  final: false,
};

const ORDER_STATUS_FALLBACK: Record<string, StageFacts> = {
  pending: NOT_CONFIRMED_YET,
  calling: NOT_CONFIRMED_YET,
  no_answer: NOT_CONFIRMED_YET,
  callback_requested: NOT_CONFIRMED_YET,
  failed: NOT_CONFIRMED_YET,
  confirmed: {
    stage: "confirmed",
    detail: "The order is confirmed and is being prepared.",
    final: false,
  },
  cancelled: { stage: "cancelled", detail: "The order was cancelled.", final: true },
};

export type WismoOrder = {
  external_order_id: string;
  customer_name: string | null;
  items: OrderItem[] | null;
  total_amount: number | string | null;
  currency: string;
  status: string;
  fulfillment_status: string | null;
  expected_delivery_date: string | null;
  tracking_ref: string | null;
  carrier: string | null;
  created_at: string | null;
};

/** The facts the agent may speak about one order, and nothing besides. */
export function describeOrderForCaller(order: WismoOrder, config: WismoConfig) {
  const facts =
    (order.fulfillment_status
      ? FULFILLMENT_FACTS[order.fulfillment_status as FulfillmentStatus]
      : undefined) ??
    ORDER_STATUS_FALLBACK[order.status] ??
    NOT_CONFIRMED_YET;

  // Nothing is owed on an order that was delivered, returned or cancelled, and
  // quoting a COD amount against one invites an argument the agent cannot win.
  const amountDue = facts.final ? "" : formatAmount(order.total_amount, order.currency);

  return {
    order_reference: order.external_order_id,
    items: describeItems(order.items) || "not listed",
    placed_on: order.created_at ? order.created_at.slice(0, 10) : null,
    stage: facts.stage,
    detail: facts.detail,
    // null means NOT SCHEDULED, never "soon". The prompt forbids inventing one.
    // A finished order has no delivery still to come, whatever date was planned.
    expected_delivery: facts.final ? null : (order.expected_delivery_date ?? null),
    carrier: config.share_tracking_ref ? (order.carrier ?? null) : null,
    tracking_ref: config.share_tracking_ref ? (order.tracking_ref ?? null) : null,
    amount_due_on_delivery: amountDue || null,
  };
}

/** A line for "which of your orders do you mean?" - no amounts, no dates. */
export function summariseForChoice(order: WismoOrder) {
  return {
    order_reference: order.external_order_id,
    items: describeItems(order.items) || "not listed",
    placed_on: order.created_at ? order.created_at.slice(0, 10) : null,
  };
}

// Latin accents (U+0300-U+036F) and Arabic harakat (U+064B-U+0652, U+0670).
const DIACRITICS = /[\u0300-\u036f\u064b-\u0652\u0670]/g;

/**
 * Loose name comparison for the reference path.
 *
 * The stored name is whatever the merchant typed ("Yassine"); the spoken one
 * arrives through Soniox and may come back in Arabic script, with a different
 * transliteration, or with the family name attached. So this compares first
 * tokens, case- and accent-folded, and accepts a prefix of four characters or
 * more. It is a check against a stranger reading out order numbers, not a
 * password - the caller-ID path is the strong one, and a name that fails here
 * costs the caller a "someone will call you back", not their order.
 */
export function namesMatch(
  spoken: string | null | undefined,
  stored: string | null | undefined
): boolean {
  if (!spoken?.trim() || !stored?.trim()) return false;

  const fold = (value: string) =>
    value
      .normalize("NFD")
      .replace(DIACRITICS, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N} ]/gu, " ")
      .trim();

  const spokenTokens = fold(spoken).split(/\s+/).filter(Boolean);
  const storedTokens = fold(stored).split(/\s+/).filter(Boolean);
  if (!spokenTokens.length || !storedTokens.length) return false;

  return spokenTokens.some((a) =>
    storedTokens.some((b) => {
      if (a === b) return true;
      const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
      return shorter.length >= 4 && longer.startsWith(shorter);
    })
  );
}

/**
 * Appended to the assistant's system prompt when wismo is enabled.
 *
 * The identity rules are written as rules for the AGENT even though the tool
 * route is what enforces them, because an agent that argues with its own tool
 * makes for a terrible call: it should ask for exactly what the tool asked for,
 * and never promise what the tool refused.
 */
export function buildWismoPromptBlock(): string {
  return `
ORDER STATUS ("where is my order")

When a caller asks about an order - where it is, when it arrives, whether it shipped - call the lookup_order tool. Call it straight away with NO arguments, before asking the caller anything: most callers phone from the number they ordered with, and the tool already knows that number. Never ask a caller for their phone number, and never pass a phone number to the tool.

The tool answers in one of these ways, and you follow it exactly:
- It returns one order -> tell the caller the stage, and the expected delivery date if there is one. If expected_delivery is null, say the delivery date is not set yet. NEVER invent, estimate or guess a date, and never offer "soon" as if it were information.
- It returns several orders -> read back only the items and order number of each, and ask which one they mean. Then call lookup_order again with that order_reference.
- It asks for an order reference -> ask the caller for their order number, then call lookup_order again with order_reference.
- It asks for the name on the order -> ask whose name the order is under, then call lookup_order again with BOTH order_reference and customer_name.
- It finds nothing -> say plainly that you cannot find the order, apologise once, and offer to take a message for the team. Do not speculate about why.

NEVER say whether an order number exists before the tool has confirmed the caller's identity. If someone asks about an order that is not theirs, you simply do not have it - that is all you say.

Speak only the facts the tool returned: order number, items, stage, expected delivery, carrier, tracking reference, and the amount due on delivery. You hold no address and no phone number for any order, and must never offer either.

If the caller disputes what the tool says, or wants a refund, a change of address, or anything else you cannot do, say so honestly and offer to pass it to the team.`;
}

/**
 * The tool definition appended to the assistant's tools when wismo is enabled.
 *
 * agent_id is pinned in the URL exactly as get_business_info does it: the lookup
 * is scoped to one merchant's order book by configuration rather than by
 * anything the model can say.
 *
 * Note what is NOT a parameter - the caller's phone number. It is read from the
 * Vapi payload server-side, so no amount of persuasion on the call can point the
 * lookup at somebody else's phone.
 */
export function buildWismoTool(params: {
  backendBase: string;
  agentId: string;
  webhookSecret: string;
}) {
  return {
    type: "function",
    async: false,
    function: {
      name: "lookup_order",
      description:
        "Look up the caller's order and its delivery status. Call this as soon as the caller asks about an order, with no arguments - the caller's own phone number is already known. Only pass order_reference or customer_name when the tool has asked for them.",
      parameters: {
        type: "object",
        properties: {
          order_reference: {
            type: "string",
            description:
              "The order number the caller read out. Only when the tool asked for it, or to pick one of several orders it listed.",
          },
          customer_name: {
            type: "string",
            description:
              "The name the caller says the order is under. Only when the tool asked for it.",
          },
        },
        required: [],
      },
    },
    server: {
      url: `${params.backendBase}/api/tools/lookup-order?agent_id=${params.agentId}`,
      headers: { "x-vapi-secret": params.webhookSecret },
      timeoutSeconds: 10,
    },
  };
}
