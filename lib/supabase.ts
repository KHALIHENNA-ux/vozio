import { createClient } from "@supabase/supabase-js";
import { requireEnv } from "./env";

// Server-only client using the service-role key (bypasses RLS).
// Never import this from client components.
export function supabaseAdmin() {
  return createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}
