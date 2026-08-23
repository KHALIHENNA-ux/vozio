"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";

/**
 * Auth server actions.
 *
 * Errors come back as a query string rather than component state: these pages
 * are plain server components with no client JS, which is all Phase 3 needs.
 * Phase 3.5 redesigns them anyway, so anything fancier would be thrown away.
 */

function fail(path: string, message: string): never {
  redirect(`${path}?error=${encodeURIComponent(message)}`);
}

export async function signIn(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) fail("/login", "Email and password are required.");

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    // Supabase returns "Email not confirmed" as a plain invalid-credentials
    // style error; surfacing it verbatim is the difference between a user
    // retrying their password forever and going to check their inbox.
    fail("/login", error.message);
  }

  redirect("/dashboard");
}

export async function signUp(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) fail("/signup", "Email and password are required.");
  if (password.length < 8) fail("/signup", "Password must be at least 8 characters.");

  const origin = (await headers()).get("origin") ?? process.env.BACKEND_BASE_URL ?? "";

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: `${origin}/auth/callback` },
  });

  if (error) fail("/signup", error.message);

  // This project requires email confirmation, so there is no session yet.
  redirect("/signup?sent=1");
}

export async function signOut() {
  const supabase = await supabaseServer();
  await supabase.auth.signOut();
  redirect("/login");
}
