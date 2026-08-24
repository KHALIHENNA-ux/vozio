/**
 * Creates (or repairs) a confirmed account from the CLI, then provisions it.
 *
 * Escape hatch alongside confirm:user, for when the signup screen or the
 * free-tier mailer is in the way. Unlike confirm:user this one CAN create the
 * account and does set a password - so it prints that password once, to the
 * operator running it.
 *
 * After the account exists it signs in exactly as a browser would, over the
 * publishable key, and calls provision_merchant() through that session. That is
 * deliberate: provisioning must run as the user (the function reads auth.uid()),
 * and going through the session proves the real login path works rather than
 * just the admin API. The read-back at the end goes through RLS for the same
 * reason.
 *
 * Usage: npm run create:user -- you@example.com [password]
 */
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { requireEnv } from "../lib/env";

const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/$/, "");
const SERVICE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const PUBLIC_URL = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
const PUBLIC_KEY = requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");

async function admin(path: string, method: string, body?: unknown) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error("Usage: npm run create:user -- you@example.com [password]");

  const password = process.argv[3] ?? `Vozio-${randomBytes(6).toString("base64url")}`;

  const list = await admin(`/users?page=1&per_page=200`, "GET");
  const existing = (list.users ?? []).find((u: { email?: string }) => u.email?.toLowerCase() === email);

  if (existing) {
    await admin(`/users/${existing.id}`, "PUT", { password, email_confirm: true });
    console.log(`Account already existed - password reset and email confirmed.`);
  } else {
    await admin(`/users`, "POST", { email, password, email_confirm: true });
    console.log(`Created ${email}, email pre-confirmed.`);
  }

  // From here on, act as the user: publishable key, real password sign-in.
  const supabase = createClient(PUBLIC_URL, PUBLIC_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: session, error: signInError } = await supabase.auth.signInWithPassword({
    email,
    password,
  });
  if (signInError) throw new Error(`sign-in failed: ${signInError.message}`);
  console.log(`Signed in over the publishable key as ${session.user.id}`);

  const { data: merchantId, error: provisionError } = await supabase.rpc("provision_merchant");
  if (provisionError) throw new Error(`provision_merchant failed: ${provisionError.message}`);
  console.log(`provision_merchant -> ${merchantId}`);

  // Read back through RLS: this is what the dashboard will render.
  const [{ data: merchants }, { data: orders }, { data: calls }] = await Promise.all([
    supabase.from("merchants").select("id, name"),
    supabase.from("orders_sync").select("external_order_id, customer_name, status"),
    supabase.from("calls").select("id", { count: "exact" }),
  ]);

  console.log(`\nWhat this account sees through RLS:`);
  console.log(`  merchants: ${(merchants ?? []).map((m) => m.name).join(", ") || "(none)"}`);
  for (const o of orders ?? []) {
    console.log(`  order: ${o.external_order_id}  ${o.customer_name}  [${o.status}]`);
  }
  console.log(`  calls: ${(calls ?? []).length}`);

  console.log(`\nSign in at ${process.env.BACKEND_BASE_URL ?? ""}/login`);
  console.log(`  email:    ${email}`);
  console.log(`  password: ${password}`);

  await supabase.auth.signOut();
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
