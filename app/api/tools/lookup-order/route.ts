import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";
import { callerNumber, maskNumber, normalize, type RawToolCall } from "@/lib/vapi-tools";
import {
  describeOrderForCaller,
  namesMatch,
  summariseForChoice,
  withWismoDefaults,
  type WismoConfig,
  type WismoOrder,
} from "@/lib/flows/wismo";

/**
 * lookup_order - the wismo tool. Answers "where is my order" on an inbound call.
 *
 * THE IDENTITY GATE. Everything else here is a database query; this is the part
 * that matters. An inbound number is dialled by whoever dials it, so the caller
 * is not authenticated in any sense, and the order book holds names, items and
 * amounts belonging to other people. Two rules follow:
 *
 * 1. The caller's phone number is read from the Vapi payload, NEVER from a model
 *    argument. It is not in the tool's parameter schema at all. A caller can say
 *    any number they like and it changes nothing.
 * 2. A spoken order reference alone is not identity - it is a short string a
 *    stranger could guess or overhear. So the reference path also demands the
 *    name on the order, and an unknown reference is answered exactly like a
 *    known one whose name has not been given yet: with a request for the name.
 *    The caller therefore cannot use us to discover which order numbers exist.
 *
 * The reply is JSON in the tool result string, which the model reads and speaks.
 * It carries only what the agent may say aloud: reference, items, stage, date,
 * carrier, tracking, amount due. No address, no phone, no other customer.
 */

/** Columns the agent is allowed to know about. customer_phone is not among them. */
const ORDER_COLUMNS =
  "external_order_id, customer_name, items, total_amount, currency, status, fulfillment_status, expected_delivery_date, tracking_ref, carrier, created_at";

type LoadedOrder = WismoOrder & { customer_name: string | null };

function windowStart(config: WismoConfig): string {
  const since = new Date(Date.now() - config.lookup_window_days * 24 * 60 * 60 * 1000);
  return since.toISOString();
}

/** Newest first - the order someone rings about is nearly always the recent one. */
function newestFirst(orders: LoadedOrder[]): LoadedOrder[] {
  return [...orders].sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}

function referenceMatches(order: LoadedOrder, reference: string): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const spoken = fold(reference);
  const stored = fold(order.external_order_id);
  if (!spoken || !stored) return false;
  // Suffix as well as equality: callers say "one thousand one" for TEST-1001,
  // and the model passes back what it heard rather than the merchant's prefix.
  return stored === spoken || (spoken.length >= 3 && stored.endsWith(spoken));
}

export async function POST(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const message = body?.message;
  const rawCalls: RawToolCall[] = message?.toolCallList ?? [];
  if (message?.type !== "tool-calls" || rawCalls.length === 0) {
    return Response.json({ error: "expected a Vapi tool-calls message" }, { status: 400 });
  }

  // Pinned into the tool's server URL at provisioning time, exactly as
  // get_business_info does it, so the search is scoped to one order book.
  const agentId = request.nextUrl.searchParams.get("agent_id") ?? process.env.VOZIO_AGENT_ID;
  if (!agentId) {
    return Response.json({ error: "missing agent_id in tool URL" }, { status: 400 });
  }

  // Read from the payload, never from the model. Null is normal: a withheld
  // caller ID just means the caller has to give a reference and a name.
  const caller = callerNumber(message);

  const supabase = supabaseAdmin();

  const { data: agent, error: agentError } = await supabase
    .from("agents")
    .select("id, merchant_id")
    .eq("id", agentId)
    .maybeSingle();
  if (agentError || !agent) {
    console.error("lookup_order: unknown agent", agentId, agentError);
    return Response.json({
      results: rawCalls.map((raw) => ({
        toolCallId: raw.id,
        name: normalize(raw).name,
        result: "Order lookup is unavailable right now.",
      })),
    });
  }

  // The toggle, enforced at request time as well as at provisioning time. The
  // tool is compiled into the assistant only when the flow is enabled, but an
  // assistant provisioned before the flow was switched off would still hold it,
  // and a disabled service must not answer.
  const { data: flow } = await supabase
    .from("flows")
    .select("enabled, config")
    .eq("agent_id", agent.id)
    .eq("type", "wismo")
    .maybeSingle();

  if (!flow?.enabled) {
    console.warn(`lookup_order: wismo not enabled for agent ${agent.id}`);
    return Response.json({
      results: rawCalls.map((raw) => ({
        toolCallId: raw.id,
        name: normalize(raw).name,
        result: JSON.stringify({
          found: false,
          reason: "Order lookup is not available for this business.",
        }),
      })),
    });
  }

  const config = withWismoDefaults(flow.config as Partial<WismoConfig>);
  const since = windowStart(config);

  /** Orders belonging to the number the caller is calling from. */
  async function ordersForCaller(): Promise<LoadedOrder[]> {
    if (!caller) return [];

    const exact = await supabase
      .from("orders_sync")
      .select(ORDER_COLUMNS)
      .eq("merchant_id", agent!.merchant_id)
      .eq("customer_phone", caller)
      .gte("created_at", since)
      .limit(20);
    if (exact.data?.length) return exact.data as unknown as LoadedOrder[];

    // Fallback on the last 8 digits. Stored numbers are E.164 because that is
    // the only shape Vapi dials, but a caller ID can arrive with a different
    // prefix form for the same phone. Eight digits is long enough that a
    // collision inside one merchant's book is not a practical concern, and
    // short enough to survive the difference.
    const suffix = caller.replace(/\D/g, "").slice(-8);
    if (suffix.length < 8) return [];
    const loose = await supabase
      .from("orders_sync")
      .select(ORDER_COLUMNS)
      .eq("merchant_id", agent!.merchant_id)
      .like("customer_phone", `%${suffix}`)
      .gte("created_at", since)
      .limit(20);
    return (loose.data ?? []) as unknown as LoadedOrder[];
  }

  /** One order by reference - only ever returned after the name has matched. */
  async function orderByReference(reference: string): Promise<LoadedOrder | null> {
    const { data } = await supabase
      .from("orders_sync")
      .select(ORDER_COLUMNS)
      .eq("merchant_id", agent!.merchant_id)
      .gte("created_at", since)
      .limit(50);
    const orders = (data ?? []) as unknown as LoadedOrder[];
    return newestFirst(orders).find((order) => referenceMatches(order, reference)) ?? null;
  }

  const results = await Promise.all(
    rawCalls.map(async (raw) => {
      const call = normalize(raw);
      if (call.name !== "lookup_order") {
        return { toolCallId: call.id, name: call.name, result: `Unknown tool: ${call.name}` };
      }

      const reference = call.args.order_reference ? String(call.args.order_reference).slice(0, 60) : null;
      const spokenName = call.args.customer_name ? String(call.args.customer_name).slice(0, 120) : null;

      const reply = (payload: Record<string, unknown>, log: string) => {
        console.log(
          `lookup_order: agent=${agent!.id} caller=${maskNumber(caller)} ref=${reference ?? "-"} -> ${log}`
        );
        return { toolCallId: call.id, name: call.name, result: JSON.stringify(payload) };
      };

      // --- path 1: the number they are calling from ------------------------
      const mine = newestFirst(await ordersForCaller());
      const narrowed = reference ? mine.filter((order) => referenceMatches(order, reference)) : mine;

      if (narrowed.length === 1) {
        // Caller ID IS the verification here: this order is on this phone.
        return reply(
          { found: true, verified_by: "caller_id", order: describeOrderForCaller(narrowed[0], config) },
          "matched by caller id"
        );
      }

      if (narrowed.length > 1) {
        return reply(
          {
            found: true,
            multiple: true,
            orders: narrowed.slice(0, config.max_matches).map(summariseForChoice),
            ask: "Ask which of these orders they mean, then call lookup_order again with order_reference.",
          },
          `${narrowed.length} orders on this number`
        );
      }

      // --- path 2: a spoken reference, plus the name on the order ----------
      if (!reference) {
        return reply(
          {
            found: false,
            need: "order_reference",
            ask: "Ask the caller for their order number.",
          },
          "no caller-id match, asking for reference"
        );
      }

      if (config.require_name_verification && !spokenName) {
        // Asked BEFORE the reference is looked up, so an unknown reference and a
        // real one are indistinguishable from the call. This is the leak guard.
        return reply(
          {
            found: false,
            need: "name_verification",
            ask: "Ask whose name the order is under, then call lookup_order again with order_reference and customer_name.",
          },
          "asking for name verification"
        );
      }

      const candidate = await orderByReference(reference);
      if (!candidate) {
        return reply(
          { found: false, ask: "Tell the caller you cannot find that order and offer to take a message." },
          "reference not found"
        );
      }

      if (config.require_name_verification && !namesMatch(spokenName, candidate.customer_name)) {
        // Deliberately the same answer as "not found": confirming that a
        // reference exists but the name was wrong would tell a stranger they
        // guessed a real order number.
        return reply(
          { found: false, ask: "Tell the caller you cannot find that order and offer to take a message." },
          "name did not match"
        );
      }

      return reply(
        { found: true, verified_by: "reference_and_name", order: describeOrderForCaller(candidate, config) },
        "matched by reference + name"
      );
    })
  );

  return Response.json({ results });
}
