// Server-side plan + quota checks using Cloudflare KV (binding name: KV).
// This is the part the browser CANNOT bypass.
//
// KV keys:
//   sub:<license>      {plan:"pro", status:"active"|"canceled", email, subscriptionId}
//   credits:<license>  number of pay-as-you-go documents left
//   usage:<ip>:<day>   free documents used today by this IP

export function clientIp(request) {
  return (
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

const MB = 1024 * 1024;
export const LIMITS = (env) => ({
  freeDaily: parseInt(env.FREE_DAILY_LIMIT || "3", 10),
  freeBytes: parseInt(env.FREE_MAX_BYTES || String(30 * MB), 10),
  paidBytes: parseInt(env.PRO_MAX_BYTES || String(50 * MB), 10),
});

const validLicense = (l) => typeof l === "string" && /^[A-Za-z0-9-]{8,80}$/.test(l);

export async function getPlan(env, license) {
  const L = LIMITS(env);
  const free = { plan: "free", maxBytes: L.freeBytes, credits: 0 };
  if (!validLicense(license) || !env.KV) return free;
  const [subRaw, creditsRaw] = await Promise.all([
    env.KV.get("sub:" + license),
    env.KV.get("credits:" + license),
  ]);
  const credits = parseInt(creditsRaw || "0", 10) || 0;
  if (subRaw) {
    try {
      const s = JSON.parse(subRaw);
      if (s.status === "active") return { plan: "pro", maxBytes: L.paidBytes, credits };
    } catch (e) {}
  }
  if (credits > 0) return { plan: "credits", maxBytes: L.paidBytes, credits };
  return free;
}

export async function useCredit(env, license) {
  const key = "credits:" + license;
  const cur = parseInt((await env.KV.get(key)) || "0", 10) || 0;
  await env.KV.put(key, String(Math.max(0, cur - 1)));
  return Math.max(0, cur - 1);
}

export async function addCredits(env, license, n) {
  const key = "credits:" + license;
  const cur = parseInt((await env.KV.get(key)) || "0", 10) || 0;
  await env.KV.put(key, String(cur + n));
  return cur + n;
}

// Free tier: check first, count only after a successful translation.
export async function freeRemaining(env, ip) {
  const limit = LIMITS(env).freeDaily;
  if (!env.KV) return limit;
  const day = new Date().toISOString().slice(0, 10);
  const cur = parseInt((await env.KV.get(`usage:${ip}:${day}`)) || "0", 10);
  return Math.max(0, limit - cur);
}

export async function countFree(env, ip) {
  if (!env.KV) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `usage:${ip}:${day}`;
  const cur = parseInt((await env.KV.get(key)) || "0", 10);
  await env.KV.put(key, String(cur + 1), { expirationTtl: 60 * 60 * 48 });
}

export { validLicense };
