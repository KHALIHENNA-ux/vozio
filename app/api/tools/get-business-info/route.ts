import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";
import { normalize, type RawToolCall } from "@/lib/vapi-tools";

export async function POST(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const message = body?.message;
  const rawCalls: RawToolCall[] = message?.toolCallList ?? [];
  if (message?.type !== "tool-calls" || rawCalls.length === 0) {
    return Response.json(
      { error: "expected a Vapi tool-calls message" },
      { status: 400 }
    );
  }

  // Phase 1: one hardcoded agent. The agent_id is baked into the tool's server
  // URL as a query param at provisioning time; an explicit argument wins.
  const defaultAgentId =
    request.nextUrl.searchParams.get("agent_id") ?? process.env.VOZIO_AGENT_ID;

  const supabase = supabaseAdmin();

  const results = await Promise.all(
    rawCalls.map(async (raw) => {
      const call = normalize(raw);
      if (call.name !== "get_business_info") {
        return { toolCallId: call.id, result: `Unknown tool: ${call.name}` };
      }
      const agentId = (call.args.agent_id as string) || defaultAgentId;
      if (!agentId) {
        return { toolCallId: call.id, result: "No agent configured." };
      }
      const { data, error } = await supabase
        .from("agents")
        .select("name, business_info")
        .eq("id", agentId)
        .single();
      if (error || !data) {
        console.error("get_business_info lookup failed", error);
        return {
          toolCallId: call.id,
          result: "Business info is unavailable right now.",
        };
      }
      return {
        toolCallId: call.id,
        result: JSON.stringify({
          business: data.name,
          ...(data.business_info ?? {}),
        }),
      };
    })
  );

  return Response.json({ results });
}
