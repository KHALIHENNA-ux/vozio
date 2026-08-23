/**
 * Confirms a signed-up user's email via the Supabase admin API.
 *
 * Escape hatch, not part of the product. Supabase's built-in mailer is heavily
 * rate-limited on the free tier (a couple of messages an hour) and can be slow
 * or silently dropped, which would leave you unable to log in to an account
 * that otherwise exists and is fine.
 *
 * This only flips email_confirm on an account that already signed up. It cannot
 * create accounts and it never sets or reveals a password.
 *
 * Usage: npm run confirm:user -- you@example.com
 */
import { requireEnv } from "../lib/env";

const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/$/, "");
const SERVICE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");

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
  if (!email) {
    throw new Error("Usage: npm run confirm:user -- you@example.com");
  }

  const list = await admin(`/users?page=1&per_page=200`, "GET");
  const user = (list.users ?? []).find((u: { email?: string }) => u.email?.toLowerCase() === email);
  if (!user) {
    throw new Error(`No account found for ${email}. Sign up first at /signup.`);
  }

  if (user.email_confirmed_at) {
    console.log(`${email} is already confirmed (${user.email_confirmed_at}). Just sign in.`);
    return;
  }

  await admin(`/users/${user.id}`, "PUT", { email_confirm: true });
  console.log(`Confirmed ${email}. You can now sign in at /login.`);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
