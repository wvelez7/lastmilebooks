import crypto from "node:crypto";
import { wholeDollars } from "@shared/whatnot";

// Whatnot Seller API (REST v2): https://developers.whatnot.com
// Uses a personal access token from whatnot.com/dashboard/developer with
// read:orders, write:inventory, write:merchandising and read:shows (write
// access includes read).
const BASE = process.env.WHATNOT_API_BASE || "https://api.whatnot.com/seller-api/rest/v2";

export function whatnotConfigured(): boolean {
  return Boolean(process.env.WHATNOT_API_TOKEN);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class WhatnotError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// Errors are problem+json. What's wrong is in detail, or per field in errors.
function errorMessage(method: string, path: string, status: number, text: string): string {
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const scopes = body?.required_scopes;
  if (status === 403 && Array.isArray(scopes)) {
    return `Your Whatnot token needs more permissions: ${scopes.join(", ")}. Add them at whatnot.com/dashboard/developer`;
  }
  if (status === 401) return "Whatnot didn't accept the token. It may have expired: make a new one at whatnot.com/dashboard/developer";
  const parts: string[] = [];
  if (typeof body?.detail === "string") parts.push(body.detail);
  for (const e of [body?.detail, body?.errors].filter(Array.isArray).flat()) {
    const what = typeof e === "string" ? e : (e?.message ?? e?.msg ?? e?.detail);
    if (typeof what === "string") parts.push(what);
  }
  return parts.length ? `Whatnot: ${parts.join("; ").slice(0, 300)}` : `Whatnot ${method} ${path} failed: ${status} ${text.slice(0, 300)}`;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = process.env.WHATNOT_API_TOKEN;
  if (!token) throw new Error("WHATNOT_API_TOKEN is not set");

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    // 10 requests/second per seller; honour Retry-After and back off.
    if (res.status === 429 && attempt < 5) {
      const retryAfter = Number(res.headers.get("retry-after")) || 1;
      await sleep(retryAfter * 1000 * 2 ** attempt + Math.random() * 250);
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      throw new WhatnotError(errorMessage(method, path, res.status, text), res.status);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
}

interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface WhatnotOrder {
  id: string;
  status: "pending" | "pending_fulfillment" | "completed" | "cancelled" | "failed";
  created_at: string | null;
}

export interface WhatnotOrderItem {
  id: string;
  order_id: string;
  variant_id: string | null;
  quantity: number;
  purchased_item: { title: string; sku: string | null } | null;
}

interface WhatnotProduct {
  id: string;
  title: string;
}

interface WhatnotVariant {
  id: string;
  sku: string | null;
  inventory: { available_quantity: number };
}

export interface WhatnotListing {
  variantId: string;
  sku: string;
  title: string;
  quantity: number;
}

// Orders created at or after `since`, newest first.
export async function listOrdersSince(since: Date): Promise<WhatnotOrder[]> {
  const out: WhatnotOrder[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ limit: "50", reverse: "true" });
    if (cursor) qs.set("cursor", cursor);
    const page: Page<WhatnotOrder> = await request("GET", `/orders?${qs}`);
    for (const order of page.data) {
      if (order.created_at && new Date(order.created_at) < since) return out;
      out.push(order);
    }
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

export async function getOrder(orderId: string): Promise<WhatnotOrder> {
  return request("GET", `/orders/${encodeURIComponent(orderId)}`);
}

export async function listOrderItems(orderId: string): Promise<WhatnotOrderItem[]> {
  const out: WhatnotOrderItem[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ limit: "50" });
    if (cursor) qs.set("cursor", cursor);
    const page: Page<WhatnotOrderItem> = await request(
      "GET",
      `/orders/${encodeURIComponent(orderId)}/items?${qs}`,
    );
    out.push(...page.data);
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

export async function setVariantQuantity(variantId: string, quantity: number): Promise<void> {
  const res: { results: { status: string }[] } = await request("POST", "/inventory/set", {
    items: [{ variant_id: variantId, quantity, idempotency_key: crypto.randomUUID() }],
  });
  const status = res.results[0]?.status;
  if (status !== "applied" && status !== "already_applied") {
    throw new Error(`Whatnot inventory update for variant ${variantId} returned "${status}"`);
  }
}

// Every product variant that has a SKU, for matching against eBay.
export async function listListings(): Promise<WhatnotListing[]> {
  const out: WhatnotListing[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ limit: "50" });
    if (cursor) qs.set("cursor", cursor);
    const page: Page<WhatnotProduct> = await request("GET", `/products?${qs}`);
    for (const product of page.data) {
      let vCursor: string | null = null;
      do {
        const vqs = new URLSearchParams({ limit: "50" });
        if (vCursor) vqs.set("cursor", vCursor);
        const variants: Page<WhatnotVariant> = await request(
          "GET",
          `/products/${encodeURIComponent(product.id)}/variants?${vqs}`,
        );
        for (const v of variants.data) {
          if (!v.sku) continue;
          out.push({
            variantId: v.id,
            sku: v.sku.trim(),
            title: product.title,
            quantity: v.inventory.available_quantity,
          });
        }
        vCursor = variants.next_cursor;
      } while (vCursor);
      await sleep(150); // stay well under the rate limit on big catalogs
    }
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

// ---- Listing books and adding them to shows (/#/whatnot) ----------------------

async function listAll<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ limit: "50", ...params });
    if (cursor) qs.set("cursor", cursor);
    const page: Page<T> = await request("GET", `${path}?${qs}`);
    out.push(...page.data);
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

const product = (id: string) => `/products/${encodeURIComponent(id)}`;
const merchandising = (id: string) => `/merchandising/products/${encodeURIComponent(id)}`;

export interface WhatnotShow {
  id: string;
  title: string;
  status: string;
  startsAt: string | null;
  url: string | null;
}

// Shows you can still sell in: scheduled ones and any that's live now.
export async function listOpenShows(): Promise<WhatnotShow[]> {
  const shows: WhatnotShow[] = [];
  for (const status of ["live", "scheduled"]) {
    const page = await listAll<{ id: string; title: string; status: string; url: string; scheduled_start_at: string | null }>("/shows", { status });
    shows.push(...page.map((s) => ({ id: s.id, title: s.title || "Untitled show", status: s.status, startsAt: s.scheduled_start_at, url: s.url })));
  }
  return shows;
}

export interface PackageSize {
  id: string;
  name: string;
}

export async function listPackageSizes(): Promise<PackageSize[]> {
  const rows = await listAll<{ id: string; name: string | null; active: boolean | null }>("/shipping/dimension_profiles");
  return rows.filter((r) => r.active !== false).map((r) => ({ id: r.id, name: r.name || `Package ${r.id}` }));
}

export const MAX_TITLE = 850;
export const MAX_IMAGES = 12;
const NEW_AND_USED_BOOKS = "1081"; // github.com/Whatnot-Inc/product-taxonomy
const CONDITION = "415";

export async function createProduct(p: {
  sku: string;
  title: string;
  description: string;
  condition: string;
  packageId: string;
  images: string[];
}): Promise<{ id: string; url: string | null }> {
  const res = await request<{ id: string; url?: string | null }>("POST", "/products", {
    title: p.title.slice(0, MAX_TITLE),
    description: p.description,
    external_id: p.sku,
    category: { id: NEW_AND_USED_BOOKS },
    attributes: [{ id: CONDITION, value: p.condition }],
    dimension_profile: { id: p.packageId },
    media: p.images.slice(0, MAX_IMAGES).map((url) => ({ url })),
  });
  return { id: res.id, url: res.url ?? null };
}

export async function onlyVariant(productId: string): Promise<string> {
  const page = await request<Page<WhatnotVariant>>("GET", `${product(productId)}/variants?limit=2`);
  if (page.data.length !== 1) throw new Error(`Whatnot made ${page.data.length} variants of the book instead of 1`);
  return page.data[0].id;
}

export async function setVariantDetails(productId: string, variantId: string, details: { price: number; sku?: string }): Promise<void> {
  await request("PATCH", `${product(productId)}/variants`, {
    variants: [
      {
        id: variantId,
        price: { amount: String(wholeDollars(details.price)), currency: "USD" },
        ...(details.sku ? { sku: details.sku } : {}),
      },
    ],
  });
}

export const SHOWS_PER_CALL = 25;

// Puts it on sale at its price, and in these shows. The first call publishes
// the draft. A product not kept for live is also in the profile shop.
export async function publish(productId: string, showIds: string[], liveOnly: boolean): Promise<void> {
  await request("POST", merchandising(productId), {
    transaction_type: "buy_it_now",
    reserve_for_live: liveOnly,
    ...(showIds.length ? { shows: { strategy: "ADD", show_ids: showIds } } : {}),
  });
}

export async function addToShows(productId: string, showIds: string[]): Promise<void> {
  await request("POST", merchandising(productId), { shows: { strategy: "ADD", show_ids: showIds } });
}

export async function removeFromAllShows(productId: string): Promise<void> {
  await request("POST", merchandising(productId), { shows: { strategy: "REPLACE", show_ids: [] } });
}

export async function setLiveOnly(productId: string, liveOnly: boolean): Promise<void> {
  await request("POST", merchandising(productId), { reserve_for_live: liveOnly });
}

// Already gone counts as deleted.
export async function deleteProduct(productId: string): Promise<void> {
  try {
    await request("DELETE", product(productId));
  } catch (e) {
    if (!(e instanceof WhatnotError && e.status === 404)) throw e;
  }
}

// CSV-imported products have no variants in the API, so they can't be matched by
// SKU or have their quantity set. They can only be found by title.
export async function hasProductTitled(title: string): Promise<boolean> {
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ limit: "50" });
    if (cursor) qs.set("cursor", cursor);
    const page: Page<WhatnotProduct> = await request("GET", `/products?${qs}`);
    if (page.data.some((p) => p.title.trim() === title.trim())) return true;
    cursor = page.next_cursor;
  } while (cursor);
  return false;
}

// Standard Webhooks signature check: HMAC-SHA256 over "{id}.{timestamp}.{body}".
export function verifyWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const secret = process.env.WHATNOT_WEBHOOK_SECRET;
  if (!secret) return false;
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (typeof id !== "string" || typeof timestamp !== "string" || typeof signatures !== "string") {
    return false;
  }
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 5 * 60) return false;

  const key = Buffer.from(secret.replace(/^wn_wh_/, ""), "base64");
  const expected = crypto
    .createHmac("sha256", key)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest();
  return signatures.split(" ").some((entry) => {
    const [version, sig] = entry.split(",", 2);
    if (version !== "v1" || !sig) return false;
    const given = Buffer.from(sig, "base64");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}
