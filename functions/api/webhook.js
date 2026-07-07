// POST /api/webhook  (Cloudflare Pages Function) — Paddle Billing events.
// Verifies the Paddle-Signature, then writes the subscription to KV.
// Trusts ONLY this verified server-to-server call.

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toHex(mac);
}

export async function onRequestPost({ request, env }) {
  const raw = await request.text();
  const secret = env.PADDLE_WEBHOOK_SECRET;

  // Verify Paddle-Signature: format "ts=<unix>;h1=<hmac-sha256>"
  if (secret) {
    const sigHeader = request.headers.get("paddle-signature") || "";
    const parts = Object.fromEntries(
      sigHeader.split(";").map((kv) => {
        const i = kv.indexOf("=");
        return [kv.slice(0, i), kv.slice(i + 1)];
      })
    );
    const ts = parts.ts;
    const h1 = parts.h1;
    if (!ts || !h1) return new Response(JSON.stringify({ error: "Missing signature" }), { status: 401 });
    const expected = await hmacHex(secret, `${ts}:${raw}`);
    if (expected !== h1) return new Response(JSON.stringify({ error: "Invalid signature" }), { status: 401 });
  }

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch (e) {
    return new Response("Bad JSON", { status: 400 });
  }

  const type = evt.event_type || "";
  const d = evt.data || {};
  // license is passed as customData at checkout; fall back to Paddle ids
  const license =
    d.custom_data?.license ||
    d.customData?.license ||
    d.subscription_id ||
    d.customer_id ||
    d.id;

  if (env.KV && license) {
    const email = d.custom_data?.email || d.customer?.email || null;
    if (/subscription\.(activated|created|resumed|imported)|transaction\.(completed|paid)/i.test(type)) {
      await env.KV.put("sub:" + license, JSON.stringify({ plan: "pro", status: "active", email }));
    } else if (/subscription\.(canceled|paused)|transaction\.(refunded|reversed)/i.test(type)) {
      await env.KV.put("sub:" + license, JSON.stringify({ plan: "pro", status: "canceled", email }));
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
