// GET /api/config — PUBLIC settings the browser needs to open Paddle checkout.
// The client-side token is meant to be public; secrets are never returned.
export async function onRequestGet({ env }) {
  const body = {
    paddle: {
      clientToken: env.PADDLE_CLIENT_TOKEN || "",
      environment: env.PADDLE_ENV || "production",
      proPrice: env.PADDLE_PRICE_PRO || "",
      packPrice: env.PADDLE_PRICE_PACK || "",
    },
    packSize: parseInt(env.PACK_SIZE || "10", 10),
    freeDaily: parseInt(env.FREE_DAILY_LIMIT || "3", 10),
  };
  body.checkoutReady = Boolean(body.paddle.clientToken && (body.paddle.proPrice || body.paddle.packPrice));
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
