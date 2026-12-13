// POST /api/webhook  (Cloudflare Pages Function) — Paddle Billing notifications.
//
// Setup in Paddle: Developer Tools > Notifications > New destination
//   URL: https://translyo.com/api/webhook
//   Events: transaction.completed, subscription.created, subscription.updated,
//           subscription.canceled, subscription.paused, subscription.resumed
// Then copy that destination's secret key into the Cloudflare Pages
// environment variable PADDLE_WEBHOOK_SECRET.
//
// Trusts ONLY calls carrying a valid Paddle-Signature. Without the secret set,
// every call is rejected (so nobody can fake a payment).
import { addCredits, validLicense } from "../_lib/quota.js";

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });

async function verify(secret, header, raw) {
  const parts = Object.fromEntries(
    (header || "").split(";").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    })
  );
  const { ts, h1 } = parts;
  if (!ts || !h1) return false;
  // reject very old deliveries (replays)
  if (Math.abs(Date.now() / 1000 - parseInt(ts, 10)) > 60 * 60 * 24) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${raw}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (expected.length !== h1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ h1.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost({ request, env }) {
  if (!env.PADDLE_WEBHOOK_SECRET) return json({ error: "Webhook secret not configured" }, 500);
  if (!env.KV) return json({ error: "KV not bound" }, 500);
  const raw = await request.text();
  if (!(await verify(env.PADDLE_WEBHOOK_SECRET, request.headers.get("paddle-signature"), raw)))
    return json({ error: "Invalid signature" }, 401);

  let evt;
  try { evt = JSON.parse(raw); } catch (e) { return json({ error: "Bad JSON" }, 400); }

  const type = evt.event_type || "";
  const d = evt.data || {};
  const license = d.custom_data?.license;
  if (!validLicense(license)) return json({ ok: true, ignored: "no license" });

  // Each Paddle event is delivered at least once; remember the ones we handled.
  const seenKey = "evt:" + (evt.event_id || evt.notification_id || "");
  if (evt.event_id && (await env.KV.get(seenKey))) return json({ ok: true, duplicate: true });

  const priceIds = (d.items || []).map((it) => it.price?.id || it.price_id).filter(Boolean);

  if (type === "transaction.completed") {
    // One-time document pack(s)
    const packPrice = env.PADDLE_PRICE_PACK;
    const packSize = parseInt(env.PACK_SIZE || "10", 10);
    let packs = 0;
    for (const it of d.items || []) {
      if (packPrice && (it.price?.id || it.price_id) === packPrice) packs += it.quantity || 1;
    }
    if (packs > 0) await addCredits(env, license, packs * packSize);
    if (env.PADDLE_PRICE_PRO && priceIds.includes(env.PADDLE_PRICE_PRO)) {
      await env.KV.put("sub:" + license, JSON.stringify({ plan: "pro", status: "active", subscriptionId: d.subscription_id || null, customerId: d.customer_id || null }));
    }
  } else if (type.startsWith("subscription.")) {
    const status = d.status; // active | trialing | past_due | paused | canceled
    const active = status === "active" || status === "trialing" || status === "past_due";
    await env.KV.put("sub:" + license, JSON.stringify({ plan: "pro", status: active ? "active" : "canceled", subscriptionId: d.id || null, customerId: d.customer_id || null }));
  }

  if (evt.event_id) await env.KV.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 30 });
  return json({ ok: true });
}
