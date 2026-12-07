# Bright Moments — live Stripe checkout

The public Store now uses a live-only checkout function. It accepts a live Stripe API key (sk_live_ or restricted rk_live_) and refuses test keys. The sandbox checkout remains separate.

## Supabase secrets

In the Supabase Edge Function Secrets page, add:

- STRIPE_SECRET_KEY: the owner's live Stripe API key.
- STRIPE_WEBHOOK_SECRET: the signing secret for the live webhook endpoint (starts with whsec_).

Enter both values directly in Supabase. Never put them in GitHub, browser code, or chat. Live checkout remains unavailable until both are configured.

## Stripe webhook

In the owner's Live Stripe dashboard, create a webhook endpoint:

https://wxgqesprekuzgqhhimlz.supabase.co/functions/v1/bright-moments-stripe-webhook

Subscribe to checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, and checkout.session.expired.

Copy that endpoint's signing secret into Supabase as STRIPE_WEBHOOK_SECRET. The live webhook secret is different from any sandbox webhook secret.

## Store behavior

- The browser sends item IDs only. Supabase checks the current price and availability.
- Items are reserved while a Stripe Checkout Session is open.
- A verified paid webhook records the order and marks purchased pieces unavailable.
- Expired or failed sessions release their item reservations.
- Order and reservation tables have no public read/write policies.
- The checkout collects a US shipping address. Shipping charges and sales tax are not currently calculated; configure those before taking real orders if they apply to the business.

## Launch check

Confirm the Stripe account is fully activated. Set both Supabase secrets, then make one small real purchase and verify the order appears in Stripe and the corresponding piece becomes unavailable in the Bright Moments editor. Refund the purchase afterward if appropriate.
