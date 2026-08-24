"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { supabaseServer } from "@/lib/supabase";
import { parseCsv } from "@/lib/csv";
import { E164, normalizePhone, parseItems, sessionMerchant, triggerCallFromSession } from "@/lib/orders";

/**
 * Order screen actions: place a call, add one order, import a CSV.
 *
 * Like the auth screens, results come back as query-string banners rather than
 * component state - these pages are server components with no client JS, which
 * is all Phase 3 needs and all Phase 3.5 will keep.
 *
 * Every write goes through supabaseServer(), so RLS decides what a merchant may
 * insert or update. The one exception is placing a call, which needs the
 * service-role client for the 'calling' bookkeeping; that path authorises the
 * order through RLS first (see lib/orders.ts).
 */

/** Only ever bounce back into the orders screens - never to an arbitrary URL. */
function safeReturn(raw: FormDataEntryValue | null): string {
  const value = String(raw ?? "");
  return value.startsWith("/orders") ? value.split("?")[0] : "/orders";
}

function back(path: string, params: Record<string, string>): never {
  const query = new URLSearchParams(params).toString();
  redirect(`${path}?${query}`);
}

export async function callOrder(formData: FormData) {
  const orderId = String(formData.get("order_id") ?? "");
  const target = safeReturn(formData.get("redirect_to"));

  const result = await triggerCallFromSession(orderId);
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);

  if (result.status === 200) {
    back(target, { ok: "Calling now. The outcome lands here when the call ends." });
  }
  const body = result.body as { error?: string; reason?: string };
  back(target, { error: body.error ?? body.reason ?? "The call could not be placed." });
}

export async function createOrder(formData: FormData) {
  const externalId = String(formData.get("external_order_id") ?? "").trim();
  const rawPhone = String(formData.get("customer_phone") ?? "").trim();
  const customerName = String(formData.get("customer_name") ?? "").trim();
  const amountRaw = String(formData.get("total_amount") ?? "").trim();
  const currency = String(formData.get("currency") ?? "MAD").trim() || "MAD";
  const languageHint = String(formData.get("language_hint") ?? "").trim();
  const items = parseItems(String(formData.get("items") ?? ""));

  if (!externalId || !rawPhone) {
    back("/orders", { error: "Order reference and phone number are required." });
  }

  const phone = normalizePhone(rawPhone);
  if (!E164.test(phone)) {
    back("/orders", {
      error: `"${rawPhone}" is not a dialable number. Use +212612345678, or a local number starting with 0.`,
    });
  }

  const amount = amountRaw === "" ? null : Number(amountRaw);
  if (amount !== null && !Number.isFinite(amount)) {
    back("/orders", { error: `"${amountRaw}" is not a number.` });
  }

  const merchant = await sessionMerchant();
  if (!merchant) back("/orders", { error: "No merchant on this session." });

  const supabase = await supabaseServer();
  // merchant_id is written explicitly and RLS re-checks it: orders_insert's
  // WITH CHECK refuses any row assigned to a merchant this session is not a
  // member of, so a tampered form cannot plant an order in someone else's queue.
  const { error } = await supabase.from("orders_sync").insert({
    merchant_id: merchant.merchantId,
    external_order_id: externalId,
    customer_name: customerName || null,
    customer_phone: phone,
    language_hint: languageHint || null,
    items,
    total_amount: amount,
    currency,
  });

  if (error) {
    const message = error.code === "23505" ? `Order ${externalId} already exists.` : error.message;
    back("/orders", { error: message });
  }

  revalidatePath("/orders");
  back("/orders", {
    ok: `Added ${externalId} for ${phone}${phone === rawPhone.replace(/[\s().-]/g, "") ? "" : ` (read from "${rawPhone}")`}.`,
  });
}

export async function uploadOrdersCsv(formData: FormData) {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    back("/orders", { error: "Choose a CSV file first." });
  }
  // A merchant's whole order book is still a small file; this cap exists so a
  // wrong file (a video, a database dump) fails fast instead of being parsed.
  if (file.size > 2_000_000) {
    back("/orders", { error: "That file is over 2MB. Split it, or send it through the API." });
  }

  const merchant = await sessionMerchant();
  if (!merchant) back("/orders", { error: "No merchant on this session." });

  const { rows } = parseCsv(await file.text());
  if (rows.length === 0) {
    back("/orders", { error: "No data rows found. Row 1 must be the header." });
  }

  const accepted: Record<string, unknown>[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();

  rows.forEach((row, index) => {
    // +2: row 1 is the header, and humans count from 1.
    const line = index + 2;
    const externalId = (row.external_order_id || row.order_id || row.order || row.reference || "").trim();
    const rawPhone = (row.customer_phone || row.phone || row.telephone || "").trim();

    if (!externalId || !rawPhone) {
      rejected.push(`row ${line}: needs external_order_id and customer_phone`);
      return;
    }
    const phone = normalizePhone(rawPhone);
    if (!E164.test(phone)) {
      rejected.push(`row ${line}: "${rawPhone}" is not a dialable number`);
      return;
    }
    // Two rows for one order in the same file would make the upsert fight
    // itself; Postgres rejects the whole batch with "cannot affect row a second
    // time", which would lose the good rows too.
    if (seen.has(externalId)) {
      rejected.push(`row ${line}: ${externalId} appears more than once in this file`);
      return;
    }
    seen.add(externalId);

    const amountRaw = (row.total_amount || row.amount || row.total || "").trim();
    const amount = amountRaw === "" ? null : Number(amountRaw.replace(/[^\d.-]/g, ""));
    if (amount !== null && !Number.isFinite(amount)) {
      rejected.push(`row ${line}: "${amountRaw}" is not a number`);
      return;
    }

    accepted.push({
      merchant_id: merchant.merchantId,
      external_order_id: externalId,
      customer_name: (row.customer_name || row.name || "").trim() || null,
      customer_phone: phone,
      language_hint: (row.language_hint || row.language || "").trim() || null,
      items: parseItems(row.items || row.products || ""),
      total_amount: amount,
      currency: (row.currency || "MAD").trim() || "MAD",
      updated_at: new Date().toISOString(),
    });
  });

  if (accepted.length === 0) {
    back("/orders", { error: `Nothing imported. ${rejected.slice(0, 3).join("; ")}` });
  }

  const supabase = await supabaseServer();
  // Same idempotency rule as the machine trigger: status and attempts are not
  // in the payload, so re-importing a file refreshes details without reviving a
  // decided order or handing back a spent retry.
  const { error } = await supabase
    .from("orders_sync")
    .upsert(accepted, { onConflict: "merchant_id,external_order_id" });

  if (error) back("/orders", { error: error.message });

  revalidatePath("/orders");
  const skipped = rejected.length ? ` ${rejected.length} skipped: ${rejected.slice(0, 3).join("; ")}` : "";
  back("/orders", { ok: `Imported ${accepted.length} order(s).${skipped}` });
}
