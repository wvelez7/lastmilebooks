// Stripe Checkout, for the shop: https://docs.stripe.com/api/checkout/sessions
// The buyer pays on Stripe's page, so card details never reach this server.

const BASE = process.env.STRIPE_API_BASE || "https://api.stripe.com";
const VERSION = "2025-03-31.basil";

export class StripeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const key = () => process.env.STRIPE_SECRET_KEY?.trim();
export const stripeConfigured = (): boolean => Boolean(key());

export interface StripeAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
}
export interface CheckoutSession {
  id: string;
  url: string | null;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid" | "no_payment_required";
  amount_total: number | null;
  total_details: { amount_tax: number } | null;
  customer_details: { email: string | null; name: string | null; phone: string | null } | null;
  collected_information: { shipping_details: { name: string | null; address: StripeAddress } | null } | null;
  payment_intent: { id: string; latest_charge: { refunded: boolean } | null } | null;
}

// Stripe takes forms: {a: [{b: 1}]} is a[0][b]=1.
function form(value: unknown, name = "", out = new URLSearchParams()): URLSearchParams {
  if (value === undefined || value === null) return out;
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) form(v, name ? `${name}[${k}]` : k, out);
  } else out.append(name, String(value));
  return out;
}

async function call(method: string, path: string, body?: object, idempotencyKey?: string): Promise<CheckoutSession> {
  const secret = key();
  if (!secret) throw new StripeError("Payments aren't set up", 0);
  let res: Response;
  try {
    res = await fetch(`${BASE}/v1/checkout/sessions${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        "Stripe-Version": VERSION,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: body ? form(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new StripeError("Stripe didn't answer", 0);
  }
  const data = (await res.json().catch(() => null)) as (CheckoutSession & { error?: { message?: string } }) | null;
  if (!res.ok || !data) throw new StripeError(data?.error?.message ?? `Stripe had a problem (${res.status})`, res.status);
  return data;
}

export interface NewSession {
  order: string; // our order number
  lines: { name: string; description: string; price: number }[];
  shipping: number;
  expiresAt: number; // seconds; Stripe wants at least 30 minutes ahead
  successUrl: string;
  cancelUrl: string;
}

export function createSession(s: NewSession): Promise<CheckoutSession> {
  // On unless turned off. Stripe adds tax only for states registered in its Tax settings, so until
  // California is added there, checkout works and the tax is $0.
  const tax = !/^(0|off|false|no)$/i.test((process.env.STRIPE_TAX ?? "").trim());
  const exclusive = tax ? { tax_behavior: "exclusive" } : {};
  return call("POST", "", {
    mode: "payment",
    // Cards, Apple Pay and Google Pay: all settle at once, so an order is either paid or not.
    payment_method_types: ["card"],
    client_reference_id: s.order,
    metadata: { order: s.order },
    payment_intent_data: { description: `Website order ${s.order}`, metadata: { order: s.order } },
    line_items: s.lines.map((l) => ({
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: l.price,
        ...exclusive,
        product_data: { name: l.name.slice(0, 250), ...(l.description ? { description: l.description.slice(0, 500) } : {}) }, // taxed as the Tax settings' preset category, Books
      },
    })),
    shipping_address_collection: { allowed_countries: ["US"] },
    shipping_options: [{
      shipping_rate_data: {
        type: "fixed_amount",
        display_name: s.shipping === 0 ? "Free shipping (USPS Media Mail)" : "USPS Media Mail",
        fixed_amount: { amount: s.shipping, currency: "usd" },
        ...exclusive,
        ...(tax ? { tax_code: "txcd_92010001" } : {}), // shipping
      },
    }],
    ...(tax ? { automatic_tax: { enabled: true } } : {}),
    expires_at: s.expiresAt,
    success_url: s.successUrl,
    cancel_url: s.cancelUrl,
  }, `shop-${s.order}-${s.expiresAt}`);
}

export const getSession = (id: string) => call("GET", `/${encodeURIComponent(id)}?expand%5B%5D=payment_intent.latest_charge`);
export const expireSession = (id: string) => call("POST", `/${encodeURIComponent(id)}/expire`);
