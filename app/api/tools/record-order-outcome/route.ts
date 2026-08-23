import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";

/**
 * The authoritative half of the cod_confirm writeback.
 *
 * The agent calls this mid-call, the moment the outcome is clear. Writing here
 * rather than at end-of-call means a call that drops right after the customer
 * says yes still records the yes. The webhook is the fallback for calls where
 * this never fires (no answer, voicemail, failure) and is conditional on
 * status = 'calling' so it can never overwrite what this wrote.
 */

type RawToolCall = {
  id: string;
  name?: string;
  arguments?: Record<string, unknown> | string;
  function?: { name?: string; arguments?: Record<string, unknown> | string };
};

function normalize(call: RawToolCall) {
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

const OUTCOME_TO_STATUS: Record<string, string> = {
  confirmed: "confirmed",
  cancelled: "cancelled",
  callback_requested: "callback_requested",
};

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

  // Pinned into the tool's server URL when the call was placed, so the model
  // cannot put an outcome on the wrong order.
  const orderId = request.nextUrl.searchParams.get("order_id");
  if (!orderId) {
    return Response.json({ error: "missing order_id in tool URL" }, { status: 400 });
  }

  const supabase = supabaseAdmin();

  const results = await Promise.all(
    rawCalls.map(async (raw) => {
      const call = normalize(raw);
      if (call.name !== "record_order_outcome") {
        return { toolCallId: call.id, result: `Unknown tool: ${call.name}` };
      }

      const outcome = String(call.args.outcome ?? "");
      const status = OUTCOME_TO_STATUS[outcome];
      if (!status) {
        // Tell the model what went wrong so it can retry with a valid value
        // rather than inventing a closing line over a call we never recorded.
        return {
          toolCallId: call.id,
          result: `Invalid outcome "${outcome}". Use confirmed, cancelled, or callback_requested.`,
        };
      }

      const reason = call.args.reason ? String(call.args.reason).slice(0, 300) : null;
      const callbackNote = call.args.callback_note
        ? String(call.args.callback_note).slice(0, 300)
        : null;

      // Unconditional: the tool is authoritative. If a customer says yes then
      // changes their mind in the same call, the second write must win.
      const { error } = await supabase
        .from("orders_sync")
        .update({
          status,
          outcome_reason: reason,
          callback_note: callbackNote,
          confirmed_at: status === "confirmed" ? new Date().toISOString() : null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", orderId);

      if (error) {
        console.error("record_order_outcome write failed", orderId, error);
        // Surfaced to the model as a failure so it does not tell the customer
        // the order is settled when nothing was persisted.
        return {
          toolCallId: call.id,
          result: "Could not record the outcome. Apologise briefly and say someone will call back.",
        };
      }

      console.log(`cod_confirm outcome: order=${orderId} status=${status}`);
      return { toolCallId: call.id, result: `Outcome recorded: ${status}.` };
    })
  );

  return Response.json({ results });
}
