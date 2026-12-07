const HOME = "https://sdot61.github.io/bright-moments/";
const CORS = {
  "Access-Control-Allow-Origin": "https://sdot61.github.io",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey",
  "Vary": "Origin"
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" }
});

function serviceHeaders() {
  const secretMap = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
  const key = secretMap.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!key) throw new Error("Supabase server key is not configured.");
  const headers: Record<string, string> = {
    "apikey": key,
    "Content-Type": "application/json"
  };
  if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  return headers;
}

async function releaseReservation(base: string, headers: Record<string, string>, reservationId: string) {
  try {
    await fetch(base + "/rest/v1/rpc/release_bright_moments_reservation", {
      method: "POST",
      headers,
      body: JSON.stringify({ p_reservation_id: reservationId })
    });
  } catch (error) {
    console.error("Reservation release failed", error instanceof Error ? error.message : "unknown");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return response({ error: "Use POST to start checkout." }, 405);

  const origin = req.headers.get("origin");
  if (origin && origin !== "https://sdot61.github.io") return response({ error: "Origin not allowed." }, 403);

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY") || "";
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
  if (!(stripeKey.startsWith("sk_live_") || stripeKey.startsWith("rk_live_"))) {
    return response({ error: "Live Stripe is not connected. Add a live Stripe API key in Supabase Edge Function secrets." }, 503);
  }
  if (!webhookSecret.startsWith("whsec_")) {
    return response({ error: "Live payment verification is not configured yet." }, 503);
  }

  const base = Deno.env.get("SUPABASE_URL") || "";
  if (!base) return response({ error: "Store database connection is not configured." }, 503);

  let admin;
  try {
    admin = serviceHeaders();
  } catch (error) {
    return response({ error: "Store server connection is not configured." }, 503);
  }

  let reservationId = "";
  try {
    const body = await req.json();
    const ids = body?.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10 ||
        ids.some((id: unknown) => typeof id !== "string" || !UUID_RE.test(id)) ||
        new Set(ids).size !== ids.length) {
      return response({ error: "Select 1–10 distinct store items." }, 400);
    }

    reservationId = crypto.randomUUID();
    const reserveResponse = await fetch(base + "/rest/v1/rpc/reserve_bright_moments_items", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ p_item_ids: ids, p_reservation_id: reservationId })
    });
    const reserved = await reserveResponse.json().catch(() => []);
    if (!reserveResponse.ok || !Array.isArray(reserved) || reserved.length !== ids.length) {
      return response({ error: "A piece is no longer available or has no valid price. Refresh your cart." }, 409);
    }

    const byId = new Map(reserved.map((item: { id: string }) => [item.id, item]));
    const expiresAt = Math.floor(Date.now() / 1000) + 35 * 60;
    const form = new URLSearchParams();
    form.set("mode", "payment");
    form.set("success_url", HOME + "?section=store&checkout=returned&session_id={CHECKOUT_SESSION_ID}");
    form.set("cancel_url", HOME + "?section=store&checkout=cancelled");
    form.set("expires_at", String(expiresAt));
    form.set("customer_creation", "always");
    form.set("automatic_tax[enabled]", "true");
    form.set("shipping_address_collection[allowed_countries][0]", "US");
    form.set("metadata[bright_moments_reservation_id]", reservationId);
    form.set("metadata[bright_moments_image_ids]", ids.join(","));

    ids.forEach((id: string, index: number) => {
      const item = byId.get(id) as { title: string; price_cents: number };
      const prefix = "line_items[" + index + "]";
      form.set(prefix + "[price_data][currency]", "usd");
      form.set(prefix + "[price_data][tax_behavior]", "exclusive");
      form.set(prefix + "[price_data][product_data][tax_code]", "txcd_99999999");
      form.set(prefix + "[price_data][unit_amount]", String(item.price_cents));
      form.set(prefix + "[price_data][product_data][name]", String(item.title).slice(0, 150));
      form.set(prefix + "[quantity]", "1");
    });

    const checkoutResponse = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + stripeKey,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": reservationId
      },
      body: form.toString()
    });
    const result = await checkoutResponse.json().catch(() => ({}));
    if (!checkoutResponse.ok) {
      throw new Error(result?.error?.message || "Stripe could not start checkout.");
    }
    if (!result.url || !result.url.startsWith("https://checkout.stripe.com/") || result.livemode !== true) {
      throw new Error("Stripe did not return a valid live checkout session.");
    }
    return response({ url: result.url, mode: "live" });
  } catch (error) {
    if (reservationId) await releaseReservation(base, admin, reservationId);
    console.error("Live checkout error", error instanceof Error ? error.message : "unknown");
    return response({ error: error instanceof Error ? error.message : "Could not start live checkout." }, 502);
  }
});
