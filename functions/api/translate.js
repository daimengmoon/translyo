// POST /api/translate  (Cloudflare Pages Function)
// Body = raw file bytes. Headers: x-filename, x-target, x-source, x-license.
// All quota / paid / size checks run HERE on the server.
import { translateDocument } from "../_lib/engine.js";
import { clientIp, getPlan, freeRemaining, countFree, useCredit } from "../_lib/quota.js";

const json = (o, status) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });

export async function onRequestPost({ request, env }) {
  const apiKey = env.ARK_API_KEY;
  const model = env.ARK_MODEL || "doubao-seed-2-0-lite";
  if (!apiKey) return json({ error: "Server not configured." }, 500);

  const dec = (v, d) => { try { return v ? decodeURIComponent(v) : d; } catch (e) { return v || d; } };
  const filename = dec(request.headers.get("x-filename"), "document");
  const target = dec(request.headers.get("x-target"), "English").slice(0, 40);
  const source = dec(request.headers.get("x-source"), "auto").slice(0, 40);
  const license = request.headers.get("x-license") || "";

  try {
    const { plan, maxBytes } = await getPlan(env, license);
    const len = parseInt(request.headers.get("content-length") || "0", 10);
    if (len > maxBytes) return json({ error: `File too large for the ${plan} plan (max ${Math.round(maxBytes / 1048576)} MB).`, code: "SIZE", plan }, 413);

    const ip = clientIp(request);
    if (plan === "free" && (await freeRemaining(env, ip)) <= 0) {
      return json({ error: "You've used today's free documents. Upgrade to Pro or buy a document pack to keep going.", code: "QUOTA" }, 402);
    }

    const buf = new Uint8Array(await request.arrayBuffer());
    if (!buf.length) return json({ error: "Empty file" }, 400);
    if (buf.length > maxBytes) return json({ error: `File too large for the ${plan} plan.`, code: "SIZE", plan }, 413);

    const { buffer, ext } = await translateDocument(buf, filename, target, source, { apiKey, model });

    // Count usage only after a successful translation.
    let remaining = null;
    if (plan === "free") await countFree(env, ip);
    else if (plan === "credits") remaining = await useCredit(env, license);

    const types = {
      txt: "text/plain; charset=utf-8",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const base = filename.replace(/\.[^.]+$/, "");
    const headers = {
      "Content-Type": types[ext] || "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(base)}-translated.${ext}`,
      "x-plan": plan,
    };
    if (remaining !== null) headers["x-credits-left"] = String(remaining);
    return new Response(buffer, { status: 200, headers });
  } catch (e) {
    return json({ error: e.message || "Translation failed" }, 500);
  }
}
