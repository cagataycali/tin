# @tin/stripe

Stripe's API from Tin: nested form params (`metadata[k]`, `line_items[0][price]`), idempotency keys, an optional pinned
API version, helpers for customers, payment intents and Checkout, `call` for any other endpoint, and webhook
signature verification (`Stripe-Signature: t=…,v1=…`, 5-minute tolerance, constant-time compare).

```
import "@tin/stripe"

fn main() {
  let s = stripe.client(env("STRIPE_SECRET_KEY"))
  match s.checkout("price_123", 1, "https://example.com/thanks", "https://example.com/cart") {
    Ok(session) => print(session.field("url"))
    Err(why) => print(why)                  // stripe 400: No such price: price_123
  }
  print(s.call("GET", "/v1/balance", Null, ""))
  // webhooks: stripe.verify(env("STRIPE_WEBHOOK_SECRET"), signatureHeader, rawBody) → Ok(event)
}
```

Reaches: net.fetch, clock. Not run against the live Stripe API (no key on the machine that wrote it); the form encoding
and signatures are unit-tested, the signature against an independent HMAC.
