// Veeqo's API: https://developers.veeqo.com/api. A private API key, from
// Veeqo's Settings > Users, is sent on every call. It's either VEEQO_API_KEY or
// the one the owner pasted on the Orders page, which never leaves the server.
import { inventoryStore } from "./store";

const BASE = process.env.VEEQO_API_BASE || "https://api.veeqo.com";
const KEY = "veeqo_api_key";

export class VeeqoError extends Error {
  // unsure: Veeqo may have done it even though we got no answer.
  constructor(message: string, readonly status: number, readonly unsure = false) {
    super(message);
  }
}

function apiKey(): string | undefined {
  return process.env.VEEQO_API_KEY?.trim() || inventoryStore.getState(KEY) || undefined;
}

export function veeqoConfigured(): boolean {
  return Boolean(apiKey());
}

// Checked with Veeqo first, so a bad paste is caught here.
export async function saveApiKey(key: string): Promise<void> {
  await call("GET", "/orders?page_size=1", undefined, key);
  inventoryStore.setState(KEY, key);
}

// error_messages is a string or a list, and an entry can be JSON from the
// carrier: {"message":"Validation error","errors":[{"message":"..."}]}
export function errorText(text: string): string {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return "";
  }
  const raw = [body?.error_messages ?? body?.full_messages ?? body?.error ?? []].flat();
  return raw
    .filter((m): m is string => typeof m === "string")
    .map((m) => {
      try {
        const inner = JSON.parse(m);
        const parts = (inner.errors ?? []).map((e: any) => e?.message).filter(Boolean);
        return parts.length ? parts.join("; ") : (inner.message ?? m);
      } catch {
        return m;
      }
    })
    .join("; ")
    .slice(0, 300);
}

async function call(method: string, path: string, body?: unknown, key = apiKey(), accept = "application/json"): Promise<Response> {
  if (!key) throw new VeeqoError("Connect Veeqo first", 0);
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers: { "x-api-key": key, Accept: accept, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new VeeqoError("Veeqo didn't answer. Try again in a minute", 0, true);
    }
    // 5 calls a second; a refused call did nothing, so repeating it is safe.
    if (res.status === 429 && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (res.ok) return res;
    const said = errorText(await res.text().catch(() => ""));
    if (res.status === 401) throw new VeeqoError("Veeqo didn't accept the key. Make a new one in Veeqo and paste it here", 401);
    if (res.status === 403) throw new VeeqoError(said ? `Veeqo won't allow that: ${said}` : "Veeqo doesn't let this key do that. Check your plan and the user the key belongs to in Veeqo", 403);
    throw new VeeqoError(said ? `Veeqo: ${said}` : `Veeqo had a problem (${res.status})`, res.status, res.status >= 500);
  }
}

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await call(method, path, body);
  try {
    return (await res.json()) as T;
  } catch {
    throw new VeeqoError("Veeqo's answer couldn't be read", res.status, true);
  }
}

// ---- Orders ----------------------------------------------------------------------

export interface VeeqoPackage {
  weight: number;
  width: number;
  height: number;
  depth: number;
  weight_unit: string; // "oz", "lb", "g" or "kg"
  dimensions_unit: string; // "inches" or "cm"
  package_provider: string | null;
  package_id: string | null;
}
export interface VeeqoShipment {
  id: number;
  tracking_number?: string | { tracking_number?: string } | null;
  service_carrier_name?: string | null;
  sub_carrier_id?: string | null;
  service_name?: string | null;
  label_url?: string | null;
  outbound_label_charges?: { value?: number | string | null } | null;
}
export interface VeeqoAllocation {
  id: number;
  total_weight: number | null;
  weight_unit: string | null;
  allocation_package: VeeqoPackage | null;
  shipment: VeeqoShipment | null;
  line_items: { quantity: number; sellable?: { sku_code?: string | null } }[];
}
export interface VeeqoOrder {
  id: number;
  number: string;
  sales_record_number: string | null;
  status: string;
  channel: { type_code: string; name: string } | null;
  deliver_to: { city?: string | null; state?: string | null } | null;
  allocations: VeeqoAllocation[];
}

export function searchOrders(text: string): Promise<VeeqoOrder[]> {
  return json("GET", `/orders?${new URLSearchParams({ query: text, page_size: "25" })}`);
}

export async function ordersToShip(): Promise<VeeqoOrder[]> {
  const out: VeeqoOrder[] = [];
  for (let page = 1; page <= 5; page++) {
    const got = await json<VeeqoOrder[]>("GET", `/orders?status=awaiting_fulfillment&page_size=100&page=${page}`);
    out.push(...got);
    if (got.length < 100) break;
  }
  return out;
}

export function getOrder(id: number): Promise<VeeqoOrder> {
  return json("GET", `/orders/${id}`);
}

// ---- Labels ----------------------------------------------------------------------

export async function savePackage(allocationId: number, p: Partial<VeeqoPackage>): Promise<VeeqoPackage> {
  const got = await json<{ data: { attributes: VeeqoPackage } }>("PUT", `/allocations/${allocationId}/allocation_package`, {
    allocation_package: p, save_for_similar_shipments: false,
  });
  return got.data.attributes;
}

export interface VeeqoRate {
  carrier: string;
  name: string; // the rate's own ID, sent back as service_type
  title: string;
  total_net_charge: string;
  base_rate: string;
  remote_shipment_id: string;
  sub_carrier_id: string;
  service_carrier: string;
  expires_at: string | null;
  delivery_promise_date: string | null;
  expected_delivery_days: number | null;
  hidden?: boolean;
  shipping_service_options?: {
    key: string;
    type: string;
    default: unknown;
    values: { value: string; price: number }[];
  }[];
}

export async function getRates(allocationId: number): Promise<VeeqoRate[]> {
  const page = await json<{ available?: VeeqoRate[]; error_messages?: string | string[] }>("GET", `/shipping/rates/${allocationId}?from_allocation_package=true`);
  if (!page.available?.length && page.error_messages?.length) throw new VeeqoError(`Veeqo: ${errorText(JSON.stringify(page))}`, 200);
  return page.available ?? [];
}

// Each group of extras (signature and so on) has to be answered. This picks the
// free answer, and gives null when a group has none, since that rate would cost
// more than its price says.
export function freeExtras(rate: VeeqoRate): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const o of rate.shipping_service_options ?? []) {
    if (!o.key.startsWith("value_added_service__") || o.type !== "select" || !o.values.length) continue;
    const free = o.values.filter((v) => !Number(v.price));
    const pick = free.find((v) => v.value === o.default) ?? free.find((v) => /^NO_/i.test(v.value)) ?? free[0];
    if (!pick) return null;
    out[o.key] = pick.value;
  }
  return out;
}

// Spends money. Never repeated here: see buyLabel in labels.ts.
export function buyRate(allocationId: number, rate: VeeqoRate): Promise<VeeqoShipment> {
  return json("POST", "/shipping/shipments", {
    carrier: rate.carrier,
    shipment: {
      allocation_id: allocationId,
      remote_shipment_id: rate.remote_shipment_id,
      service_type: rate.name,
      sub_carrier_id: rate.sub_carrier_id,
      service_carrier: rate.service_carrier,
      total_net_charge: rate.total_net_charge,
      base_rate: rate.base_rate,
      ...(rate.expires_at ? { expires_at: rate.expires_at } : {}),
      // The marketplace already tells the buyer.
      notify_customer: false,
      try_inbound_label: false,
      ...freeExtras(rate),
    },
  });
}

export async function labelPdf(shipmentId: number): Promise<Buffer> {
  const res = await call("GET", `/shipping/labels.pdf?shipment_ids%5B%5D=${shipmentId}`, undefined, apiKey(), "application/pdf");
  const pdf = Buffer.from(await res.arrayBuffer());
  if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new VeeqoError("Veeqo has no label file for this shipment yet. Try again in a minute", 200);
  return pdf;
}

// ---- Orders from our own shop -----------------------------------------------------
// Marketplaces send Veeqo their orders; the shop's have to be made here.
// https://developers.veeqo.com/guides/create-an-order

export interface ShopOrderForVeeqo {
  number: string;
  email: string;
  phone: string | null;
  name: string;
  address: { line1: string; line2: string | null; city: string; state: string; zip: string; country: string };
  lines: { price: number; quantity: number }[]; // dollars
  shipping: number;
  note: string;
}

const SHOP_SKU = "WEBSITE-BOOK";

async function directStore(): Promise<number> {
  const stores = (await json<{ id: number; name: string; type_code: string }[]>("GET", "/channels?type_code=direct&page_size=100")).filter((s) => s.type_code === "direct");
  // Veeqo also keeps its own "Reship" store of this type, which is for replacements.
  const store = stores.find((s) => /website/i.test(s.name)) ?? stores.find((s) => /phone/i.test(s.name)) ?? stores.find((s) => !/reship/i.test(s.name));
  if (!store) throw new VeeqoError('Veeqo has no store for website orders. In Veeqo, add a store of the type "Direct" or "Phone"', 200);
  return store.id;
}

async function mediaMail(): Promise<number> {
  const all = await json<{ id: number; name: string }[]>("GET", "/delivery_methods?page_size=100");
  return (all.find((m) => /media mail/i.test(m.name)) ?? (await json<{ id: number }>("POST", "/delivery_methods", { name: "USPS Media Mail", cost: "0.0" }))).id;
}

// Every shop book is this one product with endless stock: the real stock is the
// book sheet, and each order's note names the books.
async function shopProduct(): Promise<number> {
  type Product = { sellables: { id: number; sku_code: string | null }[] };
  const ours = (ps: Product[]) => ps.flatMap((p) => p.sellables ?? []).find((s) => s.sku_code === SHOP_SKU)?.id;
  let id = ours(await json<Product[]>("GET", `/products?${new URLSearchParams({ query: SHOP_SKU, page_size: "25" })}`));
  if (!id) {
    id = ours([await json<Product>("POST", "/products", {
      product: { title: "Used book (website shop)", product_variants_attributes: [{ title: "Used book", sku_code: SHOP_SKU, price: 5 }] },
    })]);
    if (!id) throw new VeeqoError("Veeqo's answer couldn't be read", 200);
  }
  // Never Amazon's own warehouse: an order sent there can't get a label here.
  const places = (await json<{ id: number; name: string | null }[]>("GET", "/warehouses?page_size=100")).filter((w) => !/\bfba\b/i.test(w.name ?? ""));
  if (!places.length) throw new VeeqoError("Veeqo has no location of your own to ship from. Add one in Veeqo under Settings, Locations", 200);
  for (const w of places) {
    await json("PUT", `/sellables/${id}/warehouses/${w.id}/stock_entry`, { stock_entry: { physical_stock_level: 0, infinite: true } });
  }
  return id;
}

// Makes what every shop order needs before the first one comes in, so a problem
// with the key or the plan shows up now and not on a customer's order.
export async function prepareShop(): Promise<void> {
  await directStore();
  await mediaMail();
  await shopProduct();
}

async function customer(o: ShopOrderForVeeqo, address: object): Promise<number> {
  const known = (await json<{ id: number; email: string | null }[]>("GET", `/customers?${new URLSearchParams({ query: o.email, page_size: "25" })}`))
    .find((c) => c.email?.toLowerCase() === o.email.toLowerCase());
  if (known) return known.id;
  return (await json<{ id: number }>("POST", "/customers", {
    customer: { email: o.email, customer_type: "retail", ...(o.phone ? { phone: o.phone } : {}), billing_address_attributes: address },
  })).id;
}

// Looked up by number first, so trying again can't make a second one.
export async function createShopOrder(o: ShopOrderForVeeqo): Promise<number> {
  const made = (await searchOrders(o.number)).find((v) => v.number === o.number);
  if (made) return made.id;
  const [channel, method, sellable] = [await directStore(), await mediaMail(), await shopProduct()];
  const [first, ...rest] = o.name.trim().split(/\s+/);
  const address = {
    first_name: first, last_name: rest.join(" ") || "-", address1: o.address.line1, address2: o.address.line2 ?? "",
    city: o.address.city, state: o.address.state, zip: o.address.zip, country: o.address.country,
  };
  const buyer = await customer(o, address);
  const order = await json<{ id: number }>("POST", "/orders", {
    order: {
      number: o.number, channel_id: channel, customer_id: buyer, delivery_method_id: method, delivery_cost: o.shipping,
      send_notification_email: false,
      deliver_to_attributes: { ...address, customer_id: buyer, ...(o.phone ? { phone: o.phone } : {}) },
      line_items_attributes: o.lines.map((l) => ({ sellable_id: sellable, price_per_unit: l.price, quantity: l.quantity, tax_rate: 0 })),
      payment_attributes: { payment_type: "credit_card", reference_number: o.number },
      customer_note_attributes: { text: o.note },
    },
  });
  if (!order.id) throw new VeeqoError("Veeqo's answer couldn't be read", 200, true);
  return order.id;
}
