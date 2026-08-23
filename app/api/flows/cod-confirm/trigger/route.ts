import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyVapiSecret } from "@/lib/vapi-auth";
import { vapiFetch, resolvePhoneNumberId } from "@/lib/vapi";
import {
  buildAssistantOverrides,
  withDefaults,
  type CodConfirmConfig,
  type OrderItem,
} from "@/lib/flows/cod-confirm";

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

// Statuses a call may be placed from. 'calling' is excluded so a live call is
// never dialled twice; confirmed/cancelled are excluded so a decided order is
// never re-asked. callback_requested is diallable because the customer asked to
// be called back, and failed because the customer was never reached at all -
// the attempt cap is what stops either from looping.
const DIALLABLE = ["pending", "no_answer", "callback_requested", "failed"];

function isWithinCallingHours(config: CodConfirmConfig) {
  // hourCycle h23 rather than hour12:false: the latter renders midnight as
  // "24:00" in some ICU builds, which would compare above any end time.
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date());
  const { start, end } = config.calling_hours;
  // Zero-padded HH:MM compares correctly as a string.
  return { ok: localTime >= start && localTime < end, localTime };
}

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

  const { data: agent, error: agentError } = await supabase
    .from("agents")
    .select("id, merchant_id, name, merchants(name)")
    .eq("id", agentId)
    .maybeSingle();
  if (agentError || !agent) {
    return Response.json({ error: `unknown agent ${agentId}` }, { status: 404 });
  }
  const merchant = agent.merchants as unknown as { name: string } | null;
  const merchantName = (merchant?.name ?? agent.name).replace(/\s*\(test\)$/, "");

  // The toggle. A disabled or absent flow row means this service is not sold to
  // this agent, so nothing is dialled.
  const { data: flow } = await supabase
    .from("flows")
    .select("enabled, config")
    .eq("agent_id", agentId)
    .eq("type", "cod_confirm")
    .maybeSingle();
  if (!flow?.enabled) {
    return Response.json(
      { error: `cod_confirm is not enabled for agent ${agentId}` },
      { status: 409 }
    );
  }
  const config = withDefaults(flow.config as Partial<CodConfirmConfig>);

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

  const backendBase = (process.env.BACKEND_BASE_URL ?? "").replace(/\/$/, "");
  const webhookSecret = process.env.VAPI_WEBHOOK_SECRET;
  const assistantId = process.env.VAPI_ASSISTANT_ID;
  if (!backendBase || !webhookSecret || !assistantId) {
    return Response.json(
      { error: "BACKEND_BASE_URL, VAPI_WEBHOOK_SECRET and VAPI_ASSISTANT_ID must all be set" },
      { status: 500 }
    );
  }

  const phoneNumberId = dryRun ? null : await resolvePhoneNumberId(assistantId);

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
        agentId: agent.id,
        merchantId: agent.merchant_id,
        config,
        backendBase,
        webhookSecret,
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
          merchant_id: agent.merchant_id,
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

    if (!DIALLABLE.includes(order.status)) {
      results.push({
        external_order_id: externalId,
        order_id: order.id,
        status: "skipped",
        reason: `order is already ${order.status}`,
      });
      continue;
    }
    if (order.attempts >= config.max_attempts) {
      results.push({
        external_order_id: externalId,
        order_id: order.id,
        status: "skipped",
        reason: `attempt cap reached (${order.attempts}/${config.max_attempts})`,
      });
      continue;
    }

    const overrides = buildAssistantOverrides({
      order,
      merchantName,
      agentId: agent.id,
      merchantId: agent.merchant_id,
      config,
      backendBase,
      webhookSecret,
    });

    // Atomic claim. Two concurrent triggers both read 'pending', but Postgres
    // re-checks this WHERE clause after the first commits, so the second
    // matches zero rows and the customer is never called twice.
    const { data: claimed } = await supabase
      .from("orders_sync")
      .update({
        status: "calling",
        attempts: order.attempts + 1,
        updated_at: new Date().toISOString(),
      })
      .eq("id", order.id)
      .in("status", DIALLABLE)
      .select()
      .maybeSingle();
    if (!claimed) {
      results.push({
        external_order_id: externalId,
        order_id: order.id,
        status: "skipped",
        reason: "another trigger claimed this order first",
      });
      continue;
    }

    try {
      const call = await vapiFetch<{ id: string }>("/call", "POST", {
        assistantId,
        phoneNumberId,
        customer: { number: phone, name: input.customer_name ?? undefined },
        assistantOverrides: overrides,
      });
      await supabase
        .from("orders_sync")
        .update({ last_vapi_call_id: call.id, updated_at: new Date().toISOString() })
        .eq("id", order.id);
      results.push({
        external_order_id: externalId,
        order_id: order.id,
        status: "calling",
        vapi_call_id: call.id,
        attempt: claimed.attempts,
      });
    } catch (err) {
      // The call never happened, so this must not burn a retry: release the
      // claim back to the status it was dialled from and give the attempt back.
      await supabase
        .from("orders_sync")
        .update({
          status: order.status,
          attempts: order.attempts,
          outcome_reason: `dial failed: ${String(err).slice(0, 200)}`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", order.id)
        .eq("status", "calling");
      console.error("cod_confirm dial failed", externalId, err);
      results.push({
        external_order_id: externalId,
        order_id: order.id,
        status: "error",
        error: String(err).slice(0, 300),
      });
    }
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
