# Translyo

Translate documents (`.docx`, `.pptx`, `.xlsx`, `.txt`) while keeping the original formatting.
Deployed entirely on **Cloudflare** — Pages (frontend + functions) + KV (database).
Translation by **Volcano Ark (火山方舟)**. Payments by **Paddle Billing** (Merchant of Record).

## Architecture (why it can't be bypassed)

```
Browser (index.html)
   │  POST /api/translate  (raw file bytes + target language + x-license)
   ▼
Cloudflare Pages Function  /functions/api/translate.js
   ├─ getPlan(license)        ← KV: is this a paid user?
   ├─ checkAndCountFree(ip)   ← KV: daily free limit (server-side)
   ├─ size limit check        ← server-side
   └─ translateDocument()     ← calls Volcano Ark with ARK_API_KEY (server-only secret)
   ▼
Returns the translated file

Paddle ──webhook──▶ /functions/api/webhook.js ──▶ KV "sub:<license>"  (verified Paddle-Signature)
```

The API key, the quota counting, and the paid-user check all run on the server.
Editing the page in the browser cannot grant free or paid translations.

## How paid unlock works (no accounts needed)
1. User clicks "Upgrade to Pro" → the browser generates a random `license` (stored in localStorage)
   and opens the Paddle checkout, passing the license as `customData`.
2. Paddle processes payment and calls `/api/webhook` → we verify the signature and write
   `sub:<license> = active` to KV.
3. The browser already holds the license and sends it as `x-license` on every translate request,
   so Pro is unlocked. Free users are limited by IP.

## Files
```
index.html  privacy.html  terms.html  refund.html   ← static frontend
blog/                                               ← SEO blog posts
favicon.svg / favicon.png / apple-touch-icon.png    ← site icons
404.html                     ← served with status 404 for unknown addresses (keep it: without it Pages returns the home page with 200)
functions/_middleware.js     ← redirects www.translyo.com to translyo.com (except /api/)
functions/api/translate.js   ← main endpoint
functions/api/webhook.js     ← Paddle webhook
functions/_lib/engine.js     ← Ark call + docx/pptx/xlsx/txt rebuild
functions/_lib/quota.js      ← server-side quota + plan lookup (KV)
sitemap.xml / robots.txt     ← SEO
package.json                 ← lists fflate (bundled by Cloudflare at build)
.env.example                 ← variables to set in the dashboard
```

## Deploy — all on Cloudflare
1. Push to GitHub → Cloudflare Pages (Framework preset: None, build command `npm install`, output `/`).
2. Create a KV namespace, bind it to the project as `KV`.
3. Add variables (full list in `.env.example`): `ARK_API_KEY` (Secret), `ARK_MODEL`,
   `PADDLE_ENV`, `PADDLE_CLIENT_TOKEN`, `PADDLE_WEBHOOK_SECRET` (Secret),
   `PADDLE_PRICE_PRO`, `PADDLE_PRICE_PACK`, optional `PACK_SIZE`.
4. Add the custom domain `translyo.com` (DNS auto-created since the domain is on Cloudflare).

## Paddle setup (after your Paddle seller account is approved)
1. Create a **Pro** product/price and a **pay-as-you-go** product/price → copy their Price IDs (`pri_...`).
2. Developer Tools → Authentication → copy the **client-side token**.
3. Put the token + price IDs into `index.html` (search for `PADDLE CONFIG`), commit.
4. Developer Tools → Notifications → add a destination pointing to
   `https://translyo.com/api/webhook`, subscribe to `subscription.*` and `transaction.*` events,
   copy its **secret key** into `PADDLE_WEBHOOK_SECRET` in Cloudflare, redeploy.

## Notes
- Free Cloudflare Workers has a per-request CPU limit; normal documents are fine.
- Roadmap: v2 = PDF, EPUB, glossary, translation memory.
```
