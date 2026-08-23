import { createClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { requireEnv } from "./env";

/**
 * TWO CLIENTS. THEY ARE NOT INTERCHANGEABLE. READ THIS BEFORE USING EITHER.
 *
 *   supabaseAdmin()  - service-role key. BYPASSES RLS ENTIRELY. Sees and edits
 *                      every merchant's data. For MACHINE callers only: the Vapi
 *                      webhook, the Vapi tool routes, the outbound trigger, and
 *                      provisioning scripts - requests authenticated by the
 *                      shared x-vapi-secret, which carries no user identity.
 *
 *   supabaseServer() - the logged-in user's session. SUBJECT TO RLS. Sees only
 *                      the merchants that user belongs to, per merchant_users.
 *                      For every request made on behalf of a PERSON: dashboard
 *                      pages, server actions, session-authenticated routes.
 *
 * The failure mode is asymmetric and worth stating plainly. Using
 * supabaseServer() where admin was needed produces an obvious empty result you
 * will notice immediately. Using supabaseAdmin() to serve a dashboard page
 * silently hands one merchant every other merchant's customer names, phone
 * numbers and call recordings, and looks completely normal in testing with one
 * merchant. If a request came from a browser, it uses supabaseServer(). No
 * exceptions without a comment explaining why.
 */

/**
 * Service-role client - RLS bypassed. Machine routes only.
 * Never import this from a client component, and never use it to serve a page.
 */
export function supabaseAdmin() {
  return createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

/**
 * User-session client - RLS enforced. Everything a person triggers.
 *
 * Reads the session from cookies, so it only works inside a Server Component,
 * Server Action or Route Handler. The RLS policies in migration 0004 are what
 * constrain it; this client just carries the identity they evaluate.
 */
export async function supabaseServer() {
  const cookieStore = await cookies();

  return createServerClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL"),
    requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          } catch {
            // Server Components cannot set cookies. Session refresh is handled
            // by middleware instead, so swallowing this is correct rather than
            // merely convenient.
          }
        },
      },
    }
  );
}
