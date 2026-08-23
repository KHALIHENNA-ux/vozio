import { requireEnv } from "./env";

const VAPI_BASE = "https://api.vapi.ai";

/**
 * Thin Vapi REST client for request handlers.
 *
 * scripts/provision-vapi.ts has its own copy of this because it runs as a
 * standalone tsx script; this one is the runtime path used by API routes.
 */
export async function vapiFetch<T = unknown>(
  path: string,
  method: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`${VAPI_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${requireEnv("VAPI_API_KEY")}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Vapi ${method} ${path} -> ${res.status}: ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/**
 * Resolves the phone number outbound calls are placed from.
 *
 * VAPI_PHONE_NUMBER_ID short-circuits the lookup. Without it we ask Vapi which
 * number is attached to our assistant, which keeps a fresh checkout working but
 * costs a round trip before every call — the log line nudges toward pinning it.
 */
export async function resolvePhoneNumberId(assistantId: string): Promise<string> {
  const pinned = process.env.VAPI_PHONE_NUMBER_ID;
  if (pinned) return pinned;

  const numbers = await vapiFetch<Array<{ id: string; number?: string; assistantId?: string }>>(
    "/phone-number",
    "GET"
  );
  const match = numbers?.find((n) => n.assistantId === assistantId) ?? numbers?.[0];
  if (!match) {
    throw new Error(
      "No Vapi phone number available. Run: npm run provision:vapi -- --with-phone"
    );
  }
  console.log(`Using Vapi phone number ${match.number ?? match.id}. Pin it with VAPI_PHONE_NUMBER_ID=${match.id}`);
  return match.id;
}
