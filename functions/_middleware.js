// Runs before every page, file and API route.
// Sends www.translyo.com to the same address on translyo.com, so search engines
// see one site. (Pages' _redirects file cannot match on the domain name.)
const WWW_HOST = "www.translyo.com";
const MAIN_HOST = "translyo.com";

export function onRequest({ request, next }) {
  const url = new URL(request.url);
  if (url.hostname !== WWW_HOST) return next();

  // API calls are answered on www too: Paddle does not follow redirects when it
  // calls a webhook, and a redirected POST can lose its body.
  if (url.pathname.startsWith("/api/")) return next();

  url.protocol = "https:";
  url.hostname = MAIN_HOST;
  url.port = "";
  return new Response(null, { status: 301, headers: { Location: url.href } });
}
