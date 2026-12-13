// GET /api/license  (header x-license) — what plan this license key has.
// Lets a customer paste their key on a new device, and lets the page show
// "Pro active" / "7 documents left" after checkout.
import { getPlan, validLicense, freeRemaining, clientIp } from "../_lib/quota.js";

export async function onRequestGet({ request, env }) {
  const license = request.headers.get("x-license") || "";
  const p = await getPlan(env, license);
  const out = { plan: p.plan, credits: p.credits, valid: validLicense(license) };
  if (p.plan === "free") out.freeLeftToday = await freeRemaining(env, clientIp(request));
  return new Response(JSON.stringify(out), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
