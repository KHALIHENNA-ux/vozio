import { createHash, timingSafeEqual } from "node:crypto";

// Vapi has no built-in signing for server URLs; instead we configure
// server.headers = { "x-vapi-secret": VAPI_WEBHOOK_SECRET } at provisioning
// time and verify that header on every request Vapi makes to us.
export function verifyVapiSecret(request: Request): boolean {
  const secret = process.env.VAPI_WEBHOOK_SECRET;
  if (!secret) return false;
  const received = request.headers.get("x-vapi-secret") ?? "";
  // Hash both sides so timingSafeEqual gets equal-length buffers.
  const a = createHash("sha256").update(received).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}
