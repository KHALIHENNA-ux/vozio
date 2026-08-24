import type { NextRequest } from "next/server";
import { supabaseServer } from "@/lib/supabase";

/**
 * Streams a call recording to the merchant it belongs to.
 *
 * The player never gets the provider URL. Vapi's recording links are long-lived
 * and unauthenticated - anyone holding one can replay a customer's phone call,
 * including the part where they read out their address - so putting one in an
 * <audio src> would leak it into browser history, referrer headers and any
 * screenshot of the page. Proxying keeps the recording behind the same session
 * check as everything else, and lets access stop the moment a login does.
 *
 * Range requests are passed through so seeking and mobile Safari work; Safari
 * will not play audio at all from a source that ignores Range.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ callId: string }> }) {
  const { callId } = await context.params;

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("not signed in", { status: 401 });

  // RLS is the authorisation: calls_select only matches this merchant's calls,
  // so another merchant's id simply comes back empty.
  const { data: call } = await supabase
    .from("calls")
    .select("id, recording_url")
    .eq("id", callId)
    .maybeSingle();
  if (!call) return new Response("not found", { status: 404 });
  if (!call.recording_url) return new Response("no recording for this call", { status: 404 });

  // The URL comes from our own webhook, but this server would happily fetch
  // anything - including internal addresses - if a bad row ever got in.
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(call.recording_url);
  } catch {
    return new Response("recording url is not usable", { status: 502 });
  }
  if (upstreamUrl.protocol !== "https:") {
    return new Response("recording url is not usable", { status: 502 });
  }

  const range = request.headers.get("range");
  const upstream = await fetch(upstreamUrl, {
    headers: range ? { Range: range } : undefined,
    cache: "no-store",
  }).catch(() => null);

  if (!upstream || !upstream.ok) {
    return new Response("recording unavailable from the provider", { status: 502 });
  }

  const headers = new Headers();
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("content-type")) headers.set("content-type", "audio/mpeg");
  if (!headers.has("accept-ranges")) headers.set("accept-ranges", "bytes");
  // private + no-store: a customer's recorded call must not sit in a shared
  // cache, and Netlify's CDN would otherwise be entitled to keep it.
  headers.set("cache-control", "private, no-store");
  headers.set("content-disposition", `inline; filename="call-${callId}.mp3"`);

  return new Response(upstream.body, { status: upstream.status, headers });
}
