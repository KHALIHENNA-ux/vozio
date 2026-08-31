/**
 * The plumbing every Vapi tool route shares: reading a tool-calls message and
 * answering it.
 *
 * normalize() was written twice already (get-business-info and
 * record-order-outcome hold identical copies) and lookup-order would have been
 * the third. Both existing routes now import it from here; their behaviour is
 * unchanged.
 *
 * Shapes verified against Vapi's OpenAPI spec (api.vapi.ai/api-json, Aug 2026):
 * ServerMessageToolCalls carries { toolCallList, customer, call, ... }, ToolCall
 * is { id, type, function: { name, arguments } } where arguments is a JSON
 * string, and ToolCallResult requires { name, toolCallId } alongside result.
 */

/**
 * Vapi's tool-calls message delivers calls as { id, name, arguments } but some
 * payload versions use the OpenAPI-documented { id, function: { name,
 * arguments } }. Both are accepted.
 */
export type RawToolCall = {
  id: string;
  name?: string;
  arguments?: Record<string, unknown> | string;
  function?: { name?: string; arguments?: Record<string, unknown> | string };
};

export function normalize(call: RawToolCall) {
  const name = call.name ?? call.function?.name ?? "";
  const rawArgs = call.arguments ?? call.function?.arguments ?? {};
  let args: Record<string, unknown> = {};
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      args = {};
    }
  } else {
    args = rawArgs;
  }
  return { id: call.id, name, args };
}

type ToolCallsMessage = {
  customer?: { number?: string };
  call?: { type?: string; customer?: { number?: string } };
};

/**
 * The number the caller is calling FROM, read from the payload - never from a
 * model argument.
 *
 * This is the whole identity gate for inbound wismo, so it must not be
 * something the conversation can influence: a caller who says "I'm calling
 * about the order on 0612345678" must not be able to reach that order, and a
 * model cannot pass along a number it was never given.
 *
 * Per the spec, Call.customer is "only relevant for outboundPhoneCall and
 * inboundPhoneCall" - on an inbound call it is the caller. The top-level
 * message.customer is checked first because it is the message's own view of
 * who is on the line; call.customer is the same value on the call record.
 *
 * Returns null when the caller withheld caller ID, or on a web call. Null is a
 * normal outcome, not an error: the flow falls back to asking for a reference.
 */
export function callerNumber(message: ToolCallsMessage | null | undefined): string | null {
  const number = message?.customer?.number ?? message?.call?.customer?.number ?? null;
  if (!number) return null;
  const trimmed = number.trim();
  return trimmed.length ? trimmed : null;
}

/**
 * A phone number for a log line: enough to confirm caller ID arrived and which
 * country it came from, without writing a customer's full number into a log
 * that outlives the call.
 */
export function maskNumber(number: string | null): string {
  if (!number) return "none";
  if (number.length <= 8) return `${number.slice(0, 2)}***`;
  return `${number.slice(0, 5)}${"*".repeat(Math.max(0, number.length - 9))}${number.slice(-4)}`;
}
