const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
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

function equalConstantTime(left: string, right: string) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index++) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

function toHex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function verifySignature(payload: string, header: string, secret: string) {
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (name === "t") timestamp = value;
    if (name === "v1") signatures.push(value);
  }
  const timestampNumber = Number(timestamp);
  if (!Number.isSafeInteger(timestampNumber) || Math.abs(Date.now() / 1000 - timestampNumber) > 300) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signedPayload = timestamp + "." + payload;
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedPayload));
  const expected = toHex(digest);
  return signatures.some(signature => equalConstantTime(signature, expected));
}

async function callRpc(base: string, headers: Record<string, string>, name: string, args: Record<string, unknown>) {
  const result = await fetch(base + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers,
    body: JSON.stringify(args)
  });
  if (!result.ok) {
    const message = await result.text();
    throw new Error("Supabase order update failed: " + message.slice(0, 300));
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return response({ error: "Method not allowed." }, 405);

  const signingSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
  if (!signingSecret.startsWith("whsec_")) return response({ error: "Webhook is not configured." }, 503);

  const signature = req.headers.get("stripe-signature") || "";
  const payload = await req.text();
  let verified = false;
  try {
    verified = await verifySignature(payload, signature, signingSecret);
  } catch (error) {
    console.error("Webhook signature verification error", error instanceof Error ? error.message : "unknown");
  }
  if (!verified) return response({ error: "Invalid Stripe signature." }, 400);

  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return response({ error: "Invalid event payload." }, 400);
  }

  const session = event?.data?.object;
  if (!session || session.livemode !== true) return response({ received: true });

  const reservationId = session.metadata?.bright_moments_reservation_id || "";
  if (!UUID_RE.test(reservationId)) return response({ received: true });

  const base = Deno.env.get("SUPABASE_URL") || "";
  let admin: Record<string, string>;
  try {
    if (!base) throw new Error("Supabase URL is missing.");
    admin = serviceHeaders();
  } catch (error) {
    console.error("Webhook database configuration error", error instanceof Error ? error.message : "unknown");
    return response({ error: "Order storage is not configured." }, 503);
  }

  try {
    if ((event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") &&
        session.payment_status === "paid") {
      if (!session.id || !Number.isSafeInteger(session.amount_total) || session.amount_total < 0) {
        return response({ error: "Paid checkout session is missing required fields." }, 400);
      }
      const paymentIntent = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || null;
      await callRpc(base, admin, "complete_bright_moments_order", {
        p_reservation_id: reservationId,
        p_stripe_session_id: session.id,
        p_stripe_payment_intent_id: paymentIntent,
        p_customer_email: session.customer_details?.email || session.customer_email || null,
        p_customer_name: session.customer_details?.name || null,
        p_amount_total: session.amount_total,
        p_currency: session.currency || "usd",
        p_shipping_details: session.shipping_details || null
      });
    } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
      await callRpc(base, admin, "release_bright_moments_reservation", {
        p_reservation_id: reservationId
      });
    }
    return response({ received: true });
  } catch (error) {
    console.error("Stripe webhook processing error", error instanceof Error ? error.message : "unknown");
    return response({ error: "Webhook processing failed; Stripe may retry delivery." }, 500);
  }
});
