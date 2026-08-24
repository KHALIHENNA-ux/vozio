import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";
import { resolvePhoneNumberId } from "@/lib/vapi";
import { buildAssistantOverrides, type OrderItem } from "@/lib/flows/cod-confirm";
import {
  isWithinCallingHours,
  loadCodConfirmContext,
  placeCodConfirmCall,
} from "@/lib/flows/cod-confirm-runner";

/**
 * Manual / API trigger for the cod_confirm flow.
 *
 * Phase 2 has no scheduler: a no_answer stays retryable and is re-dialled by
 * calling this again. Automatic retry scheduling waits for Phase 3, when there
 * is a dashboard to watch it.
 *
 * Auth reuses VAPI_WEBHOOK_SECRET via the x-vapi-secret header. It is the only
 * auth primitive we have until Phase 3 brings real merchant sessions, and one
 * shared secret is easier to reason about than two.
 */

type OrderInput = {
  external_order_id?: string;
  customer_name?: string | null;
  customer_phone?: string;
  language_hint?: string | null;
  items?: OrderItem[];
  total_amount?: number | string | null;
  currency?: string;
};

// DIALLABLE, the calling-window check, the attempt cap and the atomic claim now
// live in lib/flows/cod-confirm-runner.ts, shared with the dashboard's Call
// button. This route's request and response shapes are unchanged.

export async function POST(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body) {
    return Response.json({ error: "expected a JSON body" }, { status: 400 });
  }

  // Accept { orders: [...] }, or a single bare order object for easy curl-ing.
  const inputs: OrderInput[] = Array.isArray(body.orders)
    ? body.orders
    : body.customer_phone
      ? [body as OrderInput]
      : [];
  if (inputs.length === 0) {
    return Response.json(
      { error: "no orders in request - send { orders: [...] } or a single order object" },
      { status: 400 }
    );
  }

  // dry_run previews the call without writing or dialling, so the exact
  // disclosure and prompt that would be spoken can be reviewed safely.
  const dryRun = body.dry_run === true;

  const agentId = body.agent_id ?? process.env.VOZIO_AGENT_ID;
  if (!agentId) {
    return Response.json({ error: "no agent_id given and VOZIO_AGENT_ID is unset" }, { status: 400 });
  }

  const supabase = supabaseAdmin();

  const loaded = await loadCodConfirmContext(supabase, agentId);
  if ("failure" in loaded) {
    return Response.json(loaded.failure.body, { status: loaded.failure.status });
  }
  const ctx = loaded.ctx;
  const { config, merchantName } = ctx;

  const hours = isWithinCallingHours(config);
  if (!hours.ok && !dryRun) {
    return Response.json(
      {
        error: "outside calling window",
        local_time: hours.localTime,
        timezone: config.timezone,
        calling_hours: config.calling_hours,
        note: "orders were not created or dialled; retry inside the window",
      },
      { status: 409 }
    );
  }

  // Resolved once for the whole batch rather than per order, as before.
  ctx.phoneNumberId = dryRun ? null : await resolvePhoneNumberId(ctx.assistantId);

  const results = [];
  for (const input of inputs) {
    const externalId = input.external_order_id?.trim();
    const phone = input.customer_phone?.trim();
    if (!externalId || !phone) {
      results.push({
        external_order_id: externalId ?? null,
        status: "rejected",
        error: "external_order_id and customer_phone are required",
      });
      continue;
    }
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      results.push({
        external_order_id: externalId,
        status: "rejected",
        error: `customer_phone must be E.164, e.g. +2126...  (got "${phone}")`,
      });
      continue;
    }

    // Preview before any write. This branch sits ahead of the upsert on
    // purpose: a dry run must not create an order row, or reviewing the wording
    // would leave phantom 'pending' orders behind in the merchant's queue.
    if (dryRun) {
      const preview = buildAssistantOverrides({
        order: {
          id: "dry-run-no-order-created",
          external_order_id: externalId,
          customer_name: input.customer_name ?? null,
          items: input.items ?? [],
          total_amount: input.total_amount ?? null,
          currency: input.currency ?? "MAD",
          language_hint: input.language_hint ?? null,
        },
        merchantName,
        agentId: ctx.agentId,
        merchantId: ctx.merchantId,
        config,
        backendBase: ctx.backendBase,
        webhookSecret: ctx.webhookSecret,
      });
      results.push({
        external_order_id: externalId,
        status: "dry_run",
        wrote_to_database: false,
        would_dial: phone,
        first_message: preview.firstMessage,
        system_prompt: preview.model.messages[0].content,
        max_duration_seconds: preview.maxDurationSeconds,
      });
      continue;
    }

    // Idempotent on (merchant_id, external_order_id). status and attempts are
    // deliberately absent: re-sending an order refreshes its details but must
    // never reset a decision already recorded, or hand back a spent retry.
    const { data: order, error: upsertError } = await supabase
      .from("orders_sync")
      .upsert(
        {
          merchant_id: ctx.merchantId,
          external_order_id: externalId,
          customer_name: input.customer_name ?? null,
          customer_phone: phone,
          language_hint: input.language_hint ?? null,
          items: input.items ?? [],
          total_amount: input.total_amount ?? null,
          currency: input.currency ?? "MAD",
          updated_at: new Date().toISOString(),
        },
        { onConflict: "merchant_id,external_order_id" }
      )
      .select()
      .single();
    if (upsertError || !order) {
      results.push({
        external_order_id: externalId,
        status: "error",
        error: upsertError?.message ?? "could not store order",
      });
      continue;
    }

    // Diallability, the attempt cap, the atomic claim, the dial and the
    // release-on-failure all live in the shared runner, so this route and the
    // dashboard's Call button cannot drift apart on the rules that decide
    // whether a real customer's phone rings.
    results.push(await placeCodConfirmCall(supabase, order, ctx));
  }

  return Response.json({ agent_id: agentId, dry_run: dryRun, results });
}

/** Queue state, for eyeballing during testing. */
export async function GET(request: NextRequest) {
  if (!verifyVapiSecret(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const supabase = supabaseAdmin();
  const { data, error } = await supabase
    .from("orders_sync")
    .select(
      "id, external_order_id, customer_name, customer_phone, status, attempts, outcome_reason, callback_note, last_vapi_call_id, confirmed_at, updated_at"
    )
    .order("updated_at", { ascending: false })
    .limit(50);
  if (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }

  const counts: Record<string, number> = {};
  for (const row of data ?? []) counts[row.status] = (counts[row.status] ?? 0) + 1;

  return Response.json({ counts, orders: data });
}
