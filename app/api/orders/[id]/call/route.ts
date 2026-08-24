import type { NextRequest } from "next/server";
import { triggerCallFromSession } from "@/lib/orders";

/**
 * Place a cod_confirm call for one order, as the logged-in merchant.
 *
 * The machine trigger (/api/flows/cod-confirm/trigger) is unchanged and stays
 * on the shared Vapi secret: it serves integrations, not people. This route is
 * the session-authenticated door to the same engine, for the dashboard's Call
 * button and anything else a merchant drives directly.
 *
 * It lives under /api, which the proxy matcher excludes, so it authenticates
 * itself - triggerCallFromSession() reads the order through RLS and refuses
 * anything the session cannot see.
 */
export async function POST(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const result = await triggerCallFromSession(id);
  return Response.json(result.body, { status: result.status });
}
