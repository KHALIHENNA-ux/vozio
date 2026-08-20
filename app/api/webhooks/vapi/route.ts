import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";

function mapStatus(endedReason: string | undefined): string {
  if (!endedReason) return "completed";
  if (endedReason.includes("did-not-answer") || endedReason.includes("busy")) {
    return "no-answer";
  }
  if (endedReason.includes("error") || endedReason.includes("failed")) {
    return "failed";
  }
  return "completed";
}

export async function POST(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const message = body?.message;
  if (!message?.type) {
    return Response.json({ error: "expected a Vapi server message" }, { status: 400 });
  }

  // Phase 1 only records finished calls; acknowledge everything else so Vapi
  // doesn't retry.
  if (message.type !== "end-of-call-report") {
    return Response.json({ received: true });
  }

  const call = message.call ?? {};
  const artifact = message.artifact ?? {};

  const startedAt = message.startedAt ?? call.startedAt;
  const endedAt = message.endedAt ?? call.endedAt;
  const durationSec =
    startedAt && endedAt
      ? Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000))
      : null;

  // agent/merchant ids travel on assistant.metadata (set at provisioning).
  const metadata = message.assistant?.metadata ?? call.assistant?.metadata ?? {};
  const agentId = metadata.agent_id ?? process.env.VOZIO_AGENT_ID ?? null;
  const merchantId = metadata.merchant_id ?? process.env.VOZIO_MERCHANT_ID ?? null;

  const row = {
    merchant_id: merchantId,
    agent_id: agentId,
    direction: "in",
    from_number: message.customer?.number ?? call.customer?.number ?? null,
    to_number: message.phoneNumber?.number ?? call.phoneNumber?.number ?? null,
    status: mapStatus(message.endedReason ?? call.endedReason),
    duration_sec: durationSec,
    recording_url: artifact.recordingUrl ?? null,
    transcript: {
      text: artifact.transcript ?? null,
      messages: artifact.messages ?? [],
      ended_reason: message.endedReason ?? null,
      vapi_call_id: call.id ?? null,
    },
  };

  const { error } = await supabaseAdmin().from("calls").insert(row);
  if (error) {
    console.error("failed to log call", error);
    // 500 so Vapi retries — we don't want to silently drop call logs.
    return Response.json({ error: "failed to log call" }, { status: 500 });
  }

  return Response.json({ received: true });
}
