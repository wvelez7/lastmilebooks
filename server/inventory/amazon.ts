// Amazon Selling Partner API. Reads orders you ship yourself (merchant-
// fulfilled) so they count against shipping supplies; FBA orders use none of
// our supplies and are skipped. Also looks up a scanned book's prices and
// sales rank, lists books, and keeps their quantity in sync.
//
// Env: AMAZON_LWA_CLIENT_ID, AMAZON_LWA_CLIENT_SECRET, AMAZON_REFRESH_TOKEN
// (Seller Central → Apps and Services → Develop Apps, a private app that you
// authorize for your own account), optional AMAZON_MARKETPLACE_ID (default US).
import sharp from "sharp";
import type { AmazonBook, AmazonOffer, AmazonPrice } from "@shared/listing";

// The hosts can be pointed at a stand-in for testing.
const TOKEN_URL = process.env.AMAZON_TOKEN_URL || "https://api.amazon.com/auth/o2/token";
export const API_HOST = process.env.AMAZON_API_HOST || "https://sellingpartnerapi-na.amazon.com";
const US_MARKETPLACE = "ATVPDKIKX0DER";

// Paid for and not cancelled; "Pending" can still be cancelled, so it waits.
export const SHIPPABLE_STATUSES = ["Unshipped", "PartiallyShipped", "Shipped"];

export function amazonConfigured(): boolean {
  return Boolean(
    process.env.AMAZON_LWA_CLIENT_ID && process.env.AMAZON_LWA_CLIENT_SECRET && process.env.AMAZON_REFRESH_TOKEN,
  );
}

let cachedAccess: { token: string; expiresAt: number } | null = null;

export async function accessToken(): Promise<string> {
  if (cachedAccess && cachedAccess.expiresAt - 60_000 > Date.now()) return cachedAccess.token;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      // Trimmed: a pasted key often picks up a stray space or line break.
      refresh_token: (process.env.AMAZON_REFRESH_TOKEN ?? "").trim(),
      client_id: (process.env.AMAZON_LWA_CLIENT_ID ?? "").trim(),
      client_secret: (process.env.AMAZON_LWA_CLIENT_SECRET ?? "").trim(),
    }),
  });
  if (!res.ok) {
    // Amazon puts a long error_index first; show the reason, not that.
    const text = await res.text();
    let reason = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: string; error_description?: string };
      if (j.error || j.error_description) reason = [j.error, j.error_description].filter(Boolean).join(": ");
    } catch {
      // not JSON; keep the start of the text
    }
    throw new Error(`Amazon sign-in failed: ${res.status} ${reason}`);
  }
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  cachedAccess = { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return cachedAccess.token;
}

export interface AmazonOrder {
  AmazonOrderId: string;
  PurchaseDate: string;
  OrderStatus: string;
  FulfillmentChannel?: string; // "MFN" = you ship it, "AFN" = FBA
  SalesChannel?: string; // "Amazon.com", or "Non-Amazon US" for your other stores
  OrderTotal?: { Amount?: string };
}

// Updated since `since`, so an order that was Pending when placed is still
// seen once it's paid. getOrders allows about one call a minute.
export async function listShippableOrdersSince(since: Date): Promise<AmazonOrder[]> {
  const orders = await listOrders({ LastUpdatedAfter: since.toISOString(), FulfillmentChannels: "MFN", OrderStatuses: SHIPPABLE_STATUSES.join(",") });
  // Filtered again in case the marketplace ignores a filter.
  return orders.filter((o) => o.FulfillmentChannel !== "AFN" && SHIPPABLE_STATUSES.includes(o.OrderStatus));
}

// FBA sales on Amazon itself. Orders Amazon ships for your other stores come
// back too, marked "Non-Amazon", and were already counted where they sold.
export async function listFbaSalesSince(since: Date): Promise<AmazonOrder[]> {
  const orders = await listOrders({ LastUpdatedAfter: since.toISOString(), FulfillmentChannels: "AFN", OrderStatuses: SHIPPABLE_STATUSES.join(",") });
  return orders.filter((o) => o.FulfillmentChannel === "AFN" && !/^non-amazon/i.test(o.SalesChannel ?? ""));
}

export async function listOrders(filters: Record<string, string>): Promise<AmazonOrder[]> {
  const out: AmazonOrder[] = [];
  const marketplace = process.env.AMAZON_MARKETPLACE_ID || US_MARKETPLACE;
  let nextToken: string | undefined;
  do {
    const qs = new URLSearchParams({ MarketplaceIds: marketplace });
    if (nextToken) qs.set("NextToken", nextToken);
    else {
      for (const [k, v] of Object.entries(filters)) qs.set(k, v);
      qs.set("MaxResultsPerPage", "100");
    }
    const res = await fetch(`${API_HOST}/orders/v0/orders?${qs}`, {
      headers: { "x-amz-access-token": await accessToken() },
    });
    if (!res.ok) {
      throw new Error(`Amazon getOrders failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    const page = (await res.json()) as { payload?: { Orders?: AmazonOrder[]; NextToken?: string } };
    out.push(...(page.payload?.Orders ?? []));
    nextToken = page.payload?.NextToken;
  } while (nextToken);
  return out;
}

// --- Book lookup for the barcode scanner ---
// Needs the "Product Listing" (catalog) and "Pricing" roles on the app, and a
// refresh token issued after those roles were added.

export type { AmazonBook, AmazonPrice };

export function marketplaceId(): string {
  return process.env.AMAZON_MARKETPLACE_ID || US_MARKETPLACE;
}

export async function spRequest<T>(method: string, path: string, what: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_HOST}${path}`, {
    method,
    headers: {
      "x-amz-access-token": await accessToken(),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 403) {
    const roles = /^\/(fba|inbound)\//.test(path) ? "Amazon Fulfillment role" : "Product Listing and Pricing roles";
    throw new Error(`Amazon ${what} not allowed: add the ${roles} to your app, then authorize it again`);
  }
  if (res.status === 429) throw new Error(`Amazon ${what} is busy. Try again in a few seconds.`);
  if (!res.ok) throw new Error(`Amazon ${what} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  // Confirmations can come back with nothing in them.
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

function spGet<T>(path: string, what: string): Promise<T> {
  return spRequest<T>("GET", path, what);
}

interface CatalogItem {
  asin: string;
  summaries?: { itemName?: string; contributors?: { role?: { value?: string }; value: string }[] }[];
  images?: { images?: CatalogImage[] }[];
  attributes?: { language?: { value?: string; type?: string }[] };
  salesRanks?: { displayGroupRanks?: { rank: number }[]; classificationRanks?: { rank: number }[] }[];
}

// Every edition sharing the ISBN is one product, so the first match is the book.
async function findByIsbn13(isbn13: string): Promise<CatalogItem | null> {
  const qs = new URLSearchParams({
    identifiers: isbn13,
    identifiersType: "EAN",
    marketplaceIds: marketplaceId(),
    includedData: "summaries,images,salesRanks",
  });
  const page = await spGet<{ items?: CatalogItem[] }>(`/catalog/2022-04-01/items?${qs}`, "catalog search");
  return page.items?.[0] ?? null;
}

// For a book known only by its title (in a ShopGoodwill lot): the first
// catalog match that has an ISBN. The edition may not be the one in the lot.
export async function findIsbnByTitle(title: string): Promise<string | null> {
  const qs = new URLSearchParams({
    keywords: title.slice(0, 200),
    marketplaceIds: marketplaceId(),
    includedData: "identifiers",
    pageSize: "5",
  });
  const page = await spGet<{
    items?: { identifiers?: { identifiers?: { identifierType: string; identifier: string }[] }[] }[];
  }>(`/catalog/2022-04-01/items?${qs}`, "catalog search");
  for (const item of page.items ?? []) {
    for (const group of item.identifiers ?? []) {
      const ean = group.identifiers?.find((i) => /^(EAN|ISBN)$/.test(i.identifierType) && /^97[89]\d{10}$/.test(i.identifier));
      if (ean) return ean.identifier;
    }
  }
  return null;
}

interface Money {
  Amount: number;
}

interface PriceEntry {
  condition: string; // "new", "used", ...
  fulfillmentChannel?: string; // "Amazon" or "Merchant"
  ListingPrice?: Money;
  Shipping?: Money;
}

interface OffersSummary {
  LowestPrices?: PriceEntry[];
  BuyBoxPrices?: PriceEntry[];
  NumberOfOffers?: { condition: string; OfferCount: number }[];
}

interface Offer {
  SubCondition?: string; // "very_good", "good", ...
  ListingPrice?: Money;
  Shipping?: Money;
  IsFulfilledByAmazon?: boolean;
  SellerId?: string;
}

interface OffersPayload {
  Summary?: OffersSummary;
  Offers?: Offer[];
}

const OFFERS_SHOWN = 10;

// Exported for testing with a saved response.
export function listOffers(offers: Offer[]): AmazonOffer[] {
  return offers
    .flatMap((o) =>
      o.ListingPrice
        ? [{
            price: o.ListingPrice.Amount,
            shipping: o.Shipping?.Amount ?? 0,
            condition: (o.SubCondition ?? "used").toLowerCase(),
            fba: Boolean(o.IsFulfilledByAmazon),
            ...(o.SellerId && o.SellerId === process.env.AMAZON_SELLER_ID ? { mine: true } : {}),
          }]
        : [],
    )
    .sort((a, b) => a.price + a.shipping - (b.price + b.shipping))
    .slice(0, OFFERS_SHOWN);
}

function toPrice(e: PriceEntry | undefined): AmazonPrice | null {
  if (!e?.ListingPrice) return null;
  return { price: e.ListingPrice.Amount, shipping: e.Shipping?.Amount ?? 0 };
}

function cheapest(entries: PriceEntry[]): AmazonPrice | null {
  const prices = entries.map(toPrice).filter((p): p is AmazonPrice => p !== null);
  prices.sort((a, b) => a.price + a.shipping - (b.price + b.shipping));
  return prices[0] ?? null;
}

// Exported for testing with a saved response.
export function summarizeOffers(summary: OffersSummary) {
  const lowest = summary.LowestPrices ?? [];
  const isUsed = (e: { condition: string }) => e.condition.toLowerCase() === "used";
  const isNew = (e: { condition: string }) => e.condition.toLowerCase() === "new";
  const offers = (match: (e: { condition: string }) => boolean) =>
    (summary.NumberOfOffers ?? []).filter(match).reduce((n, o) => n + o.OfferCount, 0);
  return {
    lowestUsed: cheapest(lowest.filter((e) => isUsed(e) && e.fulfillmentChannel !== "Amazon")),
    lowestUsedFba: cheapest(lowest.filter((e) => isUsed(e) && e.fulfillmentChannel === "Amazon")),
    lowestNew: cheapest(lowest.filter(isNew)),
    buyBoxUsed: toPrice((summary.BuyBoxPrices ?? []).find(isUsed)),
    usedOffers: offers(isUsed),
    newOffers: offers(isNew),
  };
}

// getItemOffers allows one call every 2 seconds, so fast scanning waits its turn.
const OFFERS_SPACING_MS = 2100;
let offersQueue: Promise<unknown> = Promise.resolve();

function getOffers(asin: string): Promise<OffersPayload> {
  const run = offersQueue.then(async () => {
    const qs = new URLSearchParams({ MarketplaceId: marketplaceId(), ItemCondition: "Used" });
    const page = await spGet<{ payload?: OffersPayload }>(
      `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers?${qs}`,
      "price check",
    );
    return page.payload ?? {};
  });
  // The next call waits; this one returns as soon as Amazon answers.
  offersQueue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, OFFERS_SPACING_MS)));
  return run;
}

// null when Amazon doesn't carry the book.
export async function lookupBook(isbn13: string): Promise<AmazonBook | null> {
  const item = await findByIsbn13(isbn13);
  if (!item) return null;
  const images = item.images?.[0]?.images ?? [];
  const rank = item.salesRanks?.[0];
  const people = item.summaries?.[0]?.contributors ?? [];
  const [offers, restriction] = await Promise.all([getOffers(item.asin), usedRestriction(item.asin)]);
  return {
    asin: item.asin,
    title: item.summaries?.[0]?.itemName ?? "",
    author: people.find((p) => p.role?.value?.toLowerCase() === "author")?.value ?? null,
    imageUrl: [...images].sort((a, b) => (a.height ?? 0) - (b.height ?? 0))[0]?.link ?? null,
    salesRank: rank?.displayGroupRanks?.[0]?.rank ?? rank?.classificationRanks?.[0]?.rank ?? null,
    ...summarizeOffers(offers.Summary ?? {}),
    offers: listOffers(offers.Offers ?? []),
    restriction,
  };
}

export interface BookDetails {
  title: string | null;
  author: string | null;
  language: string | null; // "English"
}

// What eBay asks for when its own catalog doesn't know the book.
export async function bookDetails(asin: string | null, isbn13: string): Promise<BookDetails> {
  const id = asin ?? (await findByIsbn13(isbn13))?.asin;
  const qs = new URLSearchParams({ marketplaceIds: marketplaceId(), includedData: "summaries,attributes" });
  const item = id ? await spGet<CatalogItem>(`/catalog/2022-04-01/items/${encodeURIComponent(id)}?${qs}`, "book lookup") : null;
  const people = item?.summaries?.[0]?.contributors ?? [];
  const languages = item?.attributes?.language ?? [];
  const language = (languages.find((l) => l.type === "published") ?? languages[0])?.value;
  return {
    title: item?.summaries?.[0]?.itemName ?? null,
    author: (people.find((p) => p.role?.value?.toLowerCase() === "author") ?? people[0])?.value ?? null,
    // ISBNs starting 978-0, 978-1 and 979-8 are for books from English-speaking countries.
    language: languageName(language) ?? (/^(978[01]|9798)/.test(isbn13) ? "English" : null),
  };
}

// Amazon writes a language as "english" or as a code like "en_US".
function languageName(value: string | undefined): string | null {
  if (!value) return null;
  if (!/^[a-z]{2,3}([_-][A-Za-z]{2,4})?$/.test(value)) return value.replace(/_/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
  return new Intl.DisplayNames("en", { type: "language", fallback: "none" }).of(value.slice(0, value.search(/[_-]|$/))) ?? null;
}

const MIN_PHOTO_SIDE = 500; // eBay refuses smaller
const TOO_SMALL_TO_ENLARGE = 150;

interface CatalogImage {
  variant?: string;
  link?: string;
  height?: number;
  width?: number;
}

// The address of the book's largest Amazon cover photo.
export async function coverPhotoUrl(asin: string | null, isbn13: string): Promise<string> {
  let images: CatalogImage[];
  if (asin) {
    const qs = new URLSearchParams({ marketplaceIds: marketplaceId(), includedData: "images" });
    const page = await spGet<Pick<CatalogItem, "images">>(`/catalog/2022-04-01/items/${encodeURIComponent(asin)}?${qs}`, "photo lookup");
    images = page.images?.[0]?.images ?? [];
  } else {
    images = (await findByIsbn13(isbn13))?.images?.[0]?.images ?? [];
  }
  const longSide = (i: CatalogImage) => Math.max(i.height ?? 0, i.width ?? 0);
  const front = images.filter((i) => i.variant === "MAIN");
  const best = (front.length ? front : images).filter((i) => i.link).sort((a, b) => longSide(b) - longSide(a))[0];
  if (!best) throw new Error("Amazon has no photo of it");
  return best.link!;
}

// The book's largest Amazon cover photo, as a data URL. Many book covers are
// under eBay's minimum, so those are enlarged. Throws saying why there's none.
export async function coverPhoto(asin: string | null, isbn13: string): Promise<string> {
  const res = await fetch(await coverPhotoUrl(asin, isbn13), { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Amazon's photo didn't download (${res.status})`);
  const photo = sharp(Buffer.from(await res.arrayBuffer()));
  const { width = 0, height = 0 } = await photo.metadata();
  if (Math.max(width, height) < TOO_SMALL_TO_ENLARGE) throw new Error("Amazon's photo is too small to use");
  if (Math.max(width, height) < MIN_PHOTO_SIDE) photo.resize(width >= height ? { width: 600 } : { height: 600 });
  const jpeg = await photo.flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

// --- Listing books you ship yourself ---
// Needs AMAZON_SELLER_ID: Seller Central → Settings → Account Info → Merchant Token.

export function amazonListingConfigured(): boolean {
  return amazonConfigured() && Boolean(process.env.AMAZON_SELLER_ID);
}

function listingPath(sku: string): string {
  const qs = new URLSearchParams({ marketplaceIds: marketplaceId() });
  return `/listings/2021-08-01/items/${encodeURIComponent(process.env.AMAZON_SELLER_ID!)}/${encodeURIComponent(sku)}?${qs}`;
}

// Some books are gated by publisher or condition. Checked as "used, good",
// which matches what most of our books are; null also when it can't be
// checked, so a failed check never hides the price.
async function usedRestriction(asin: string): Promise<string | null> {
  if (!amazonListingConfigured()) return null;
  const qs = new URLSearchParams({
    asin,
    sellerId: process.env.AMAZON_SELLER_ID!,
    marketplaceIds: marketplaceId(),
    conditionType: "used_good",
  });
  try {
    const page = await spGet<{ restrictions?: { reasons?: { message?: string }[] }[] }>(
      `/listings/2021-08-01/restrictions?${qs}`,
      "restriction check",
    );
    const reasons = (page.restrictions ?? []).flatMap((r) => r.reasons ?? []);
    if ((page.restrictions ?? []).length === 0) return null;
    return reasons.map((r) => r.message).filter(Boolean).join(" ") || "Amazon doesn't let you list this book.";
  } catch {
    return null;
  }
}

interface ListingIssue {
  message: string;
  severity: string; // "ERROR" | "WARNING" | "INFO"
}

interface ListingSubmission {
  status: string; // "ACCEPTED" | "INVALID"
  issues?: ListingIssue[];
}

function submissionError(what: string, result: ListingSubmission): Error | null {
  const errors = (result.issues ?? []).filter((i) => i.severity === "ERROR");
  if (result.status === "ACCEPTED" && errors.length === 0) return null;
  return new Error(`Amazon ${what}: ${errors.map((i) => i.message).join(" ") || result.status}`);
}

export interface NewOffer {
  sku: string;
  asin: string;
  conditionType: string; // e.g. "used_very_good"
  note: string;
  price: number;
  quantity: number;
  fba?: boolean; // Amazon stores and ships it
}

// An offer on the book's existing Amazon page, shipped by you with your
// default shipping template. Amazon accepts it at once and has it live
// within about 15 minutes.
export async function createOffer(offer: NewOffer): Promise<void> {
  const marketplace_id = marketplaceId();
  const attributes: Record<string, unknown[]> = {
    merchant_suggested_asin: [{ value: offer.asin, marketplace_id }],
    condition_type: [{ value: offer.conditionType, marketplace_id }],
    purchasable_offer: [
      { currency: "USD", marketplace_id, our_price: [{ schedule: [{ value_with_tax: offer.price }] }] },
    ],
    // Amazon counts FBA copies itself, so those have no quantity.
    fulfillment_availability: offer.fba
      ? [{ fulfillment_channel_code: "AMAZON_NA" }]
      : [{ fulfillment_channel_code: "DEFAULT", quantity: offer.quantity }],
  };
  if (offer.fba) {
    // FBA needs the battery and dangerous-goods questions answered; books are neither.
    attributes.batteries_required = [{ value: false, marketplace_id }];
    attributes.supplier_declared_dg_hz_regulation = [{ value: "not_applicable", marketplace_id }];
  }
  if (offer.note) {
    attributes.condition_note = [{ value: offer.note, language_tag: "en_US", marketplace_id }];
  }
  const result = await spRequest<ListingSubmission>("PUT", listingPath(offer.sku), "listing", {
    productType: "PRODUCT",
    requirements: "LISTING_OFFER_ONLY",
    attributes,
  });
  const error = submissionError("didn't accept the listing", result);
  if (error) throw error;
}

// Amazon's own estimate of the FBA fee for one copy (not its referral or
// closing fees, which come from your settings). null when it can't say.
export async function fbaFeeEstimate(asin: string, price: number): Promise<number | null> {
  try {
    const page = await spRequest<{
      payload?: { FeesEstimateResult?: { FeesEstimate?: { FeeDetailList?: { FeeType: string; FinalFee?: { Amount?: number } }[] } } };
    }>("POST", `/products/fees/v0/items/${encodeURIComponent(asin)}/feesEstimate`, "fee estimate", {
      FeesEstimateRequest: {
        MarketplaceId: marketplaceId(),
        IsAmazonFulfilled: true,
        Identifier: asin,
        PriceToEstimateFees: { ListingPrice: { CurrencyCode: "USD", Amount: price } },
      },
    });
    const fees = page.payload?.FeesEstimateResult?.FeesEstimate?.FeeDetailList ?? [];
    const fba = fees.filter((f) => /^FBA/i.test(f.FeeType));
    return fba.length ? Math.round(fba.reduce((n, f) => n + (f.FinalFee?.Amount ?? 0), 0) * 100) / 100 : null;
  } catch {
    return null;
  }
}

// At 0 the offer stays on Amazon but can't be bought.
export async function setOfferQuantity(sku: string, quantity: number): Promise<void> {
  const result = await spRequest<ListingSubmission>("PATCH", listingPath(sku), "quantity update", {
    productType: "PRODUCT",
    patches: [
      {
        op: "replace",
        path: "/attributes/fulfillment_availability",
        value: [{ fulfillment_channel_code: "DEFAULT", quantity }],
      },
    ],
  });
  const error = submissionError("didn't accept the quantity", result);
  if (error) throw error;
}

// The item price only; shipping comes from your shipping template.
export async function setOfferPrice(sku: string, price: number): Promise<void> {
  const marketplace_id = marketplaceId();
  const result = await spRequest<ListingSubmission>("PATCH", listingPath(sku), "price update", {
    productType: "PRODUCT",
    patches: [
      {
        op: "replace",
        path: "/attributes/purchasable_offer",
        value: [{ currency: "USD", marketplace_id, our_price: [{ schedule: [{ value_with_tax: price }] }] }],
      },
    ],
  });
  const error = submissionError("didn't accept the price", result);
  if (error) throw error;
}

// Everything Amazon holds for one of our listings, as it sends it, for diagnosing
// why an offer isn't buyable.
export function getListingRaw(sku: string): Promise<unknown> {
  const qs = new URLSearchParams({
    marketplaceIds: marketplaceId(),
    includedData: "summaries,issues,attributes,offers,fulfillmentAvailability",
  });
  return spGet(`/listings/2021-08-01/items/${encodeURIComponent(process.env.AMAZON_SELLER_ID!)}/${encodeURIComponent(sku)}?${qs}`, "listing check");
}

export interface OfferDetails {
  quantity: number | null; // null when Amazon doesn't say
  conditionType: string | null; // e.g. "used_very_good"
  note: string;
}

// The stock, condition and note of one of our offers, for listing it elsewhere.
export async function getOfferDetails(sku: string): Promise<OfferDetails> {
  type Stock = { fulfillmentChannelCode?: string; fulfillment_channel_code?: string; quantity?: number };
  const page = (await getListingRaw(sku)) as {
    summaries?: { conditionType?: string }[];
    fulfillmentAvailability?: Stock[];
    attributes?: {
      condition_type?: { value?: string }[];
      condition_note?: { value?: string }[];
      fulfillment_availability?: Stock[];
    };
  };
  const stock = [...(page.fulfillmentAvailability ?? []), ...(page.attributes?.fulfillment_availability ?? [])];
  return {
    quantity: stock.find((s) => (s.fulfillmentChannelCode ?? s.fulfillment_channel_code) === "DEFAULT" && s.quantity !== undefined)?.quantity ?? null,
    conditionType: page.summaries?.[0]?.conditionType ?? page.attributes?.condition_type?.[0]?.value ?? null,
    note: page.attributes?.condition_note?.[0]?.value ?? "",
  };
}

export const PHOTOS_PER_CALL = 20; // the most Amazon takes at once
const THUMBNAIL_HEIGHT = 130; // sharp at the size the admin pages show

// Small cover photos for up to 20 books, by ASIN. Books without one are left out.
export async function coverThumbnails(asins: string[]): Promise<Map<string, string>> {
  const qs = new URLSearchParams({
    identifiers: asins.join(","),
    identifiersType: "ASIN",
    marketplaceIds: marketplaceId(),
    includedData: "images",
    pageSize: String(PHOTOS_PER_CALL),
  });
  const page = await spGet<{ items?: CatalogItem[] }>(`/catalog/2022-04-01/items?${qs}`, "photo lookup");
  const out = new Map<string, string>();
  for (const item of page.items ?? []) {
    const images = (item.images?.[0]?.images ?? []).filter((i) => i.link);
    const front = images.filter((i) => i.variant === "MAIN");
    const bySize = (front.length ? front : images).sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
    const best = bySize.find((i) => (i.height ?? 0) >= THUMBNAIL_HEIGHT) ?? bySize.at(-1);
    if (best) out.set(item.asin, best.link!);
  }
  return out;
}

// For books whose ASIN isn't their ISBN-10 (979 ISBNs and some older books).
export async function isbnForAsin(asin: string): Promise<string | null> {
  const qs = new URLSearchParams({ marketplaceIds: marketplaceId(), includedData: "identifiers" });
  const page = await spGet<{
    identifiers?: { identifiers?: { identifierType: string; identifier: string }[] }[];
  }>(`/catalog/2022-04-01/items/${encodeURIComponent(asin)}?${qs}`, "catalog lookup");
  return (page.identifiers ?? [])
    .flatMap((g) => g.identifiers ?? [])
    .map((i) => i.identifier)
    .find((i) => /^97[89]\d{10}$/.test(i)) ?? null;
}

export interface ListingState {
  statuses: string[]; // e.g. ["DISCOVERABLE"]; "BUYABLE" when it can be bought
  issues: { code: string; message: string; severity: string; categories: string[] }[];
  // The price and the min/max price thresholds set in Seller Central (or by a repricer).
  ourPrice: number | null;
  minAllowed: number | null;
  maxAllowed: number | null;
}

type Schedule = { schedule?: { value_with_tax?: number }[] }[];
const scheduleValue = (s: Schedule | undefined) => s?.[0]?.schedule?.[0]?.value_with_tax ?? null;

// What Amazon says about one of our listings: whether it can be bought, and why not.
export async function getListingState(sku: string): Promise<ListingState> {
  const qs = new URLSearchParams({ marketplaceIds: marketplaceId(), includedData: "summaries,issues,attributes" });
  const page = await spGet<{
    attributes?: {
      purchasable_offer?: { our_price?: Schedule; minimum_seller_allowed_price?: Schedule; maximum_seller_allowed_price?: Schedule }[];
    };
    summaries?: { status?: string[] }[];
    issues?: { code?: string; message?: string; severity?: string; categories?: string[] }[];
  }>(`/listings/2021-08-01/items/${encodeURIComponent(process.env.AMAZON_SELLER_ID!)}/${encodeURIComponent(sku)}?${qs}`, "listing check");
  const offer = page.attributes?.purchasable_offer?.[0];
  return {
    statuses: page.summaries?.[0]?.status ?? [],
    issues: (page.issues ?? []).map((i) => ({
      code: i.code ?? "",
      message: i.message ?? "",
      severity: i.severity ?? "",
      categories: i.categories ?? [],
    })),
    ourPrice: scheduleValue(offer?.our_price),
    minAllowed: scheduleValue(offer?.minimum_seller_allowed_price),
    maxAllowed: scheduleValue(offer?.maximum_seller_allowed_price),
  };
}

// Sends a whole offer back to Amazon (price, min/max thresholds, audience...),
// as read from the listing with any changes made.
export async function setPurchasableOffer(sku: string, offer: Record<string, unknown>): Promise<void> {
  const value = { currency: "USD", marketplace_id: marketplaceId(), ...offer };
  const result = await spRequest<ListingSubmission>("PATCH", listingPath(sku), "offer update", {
    productType: "PRODUCT",
    patches: [{ op: "replace", path: "/attributes/purchasable_offer", value: [value] }],
  });
  const error = submissionError("didn't accept the offer", result);
  if (error) throw error;
}

export interface CompetingOffer {
  sellerId: string | null;
  condition: string; // as Amazon sends it, e.g. "VeryGood" or "very_good"
  price: number;
  shipping: number;
  fba: boolean;
  mine: boolean;
  buyBoxWinner: boolean;
  feedbackPercent: number | null;
}

export interface ItemOffers {
  asin: string;
  offers: CompetingOffer[];
  buyBox: AmazonPrice | null;
  error: string | null;
}

interface BatchOffer extends Offer {
  SellerId?: string;
  MyOffer?: boolean;
  IsBuyBoxWinner?: boolean;
  SellerFeedbackRating?: { SellerPositiveFeedbackRating?: number };
}

// Exported for testing with a saved response.
export function toItemOffers(asin: string, payload: OffersPayload & { Offers?: BatchOffer[] }, isNew: boolean): ItemOffers {
  const box = (payload.Summary?.BuyBoxPrices ?? []).find((e) => (e.condition.toLowerCase() === "new") === isNew);
  return {
    asin,
    buyBox: toPrice(box),
    error: null,
    offers: ((payload.Offers ?? []) as BatchOffer[]).flatMap((o) =>
      o.ListingPrice
        ? [{
            sellerId: o.SellerId ?? null,
            condition: o.SubCondition ?? (isNew ? "new" : ""),
            price: o.ListingPrice.Amount,
            shipping: o.Shipping?.Amount ?? 0,
            fba: Boolean(o.IsFulfilledByAmazon),
            // MyOffer doesn't always come back in batch answers, so the seller ID counts too.
            mine: Boolean(o.MyOffer) || Boolean(o.SellerId && o.SellerId === process.env.AMAZON_SELLER_ID),
            buyBoxWinner: Boolean(o.IsBuyBoxWinner),
            feedbackPercent: o.SellerFeedbackRating?.SellerPositiveFeedbackRating ?? null,
          }]
        : [],
    ),
  };
}

// Up to 20 books per call with getItemOffersBatch, which allows one call
// every 10 seconds, so 1,000 books take about 8 minutes. Amazon sends the
// 20 cheapest offers in the condition asked for.
const BATCH_SIZE = 20;
const BATCH_SPACING_MS = 10_500;

export async function getOffersInBatches(
  asins: string[],
  isNew: boolean,
  onProgress?: (done: number) => void,
): Promise<ItemOffers[]> {
  const out: ItemOffers[] = [];
  for (let i = 0; i < asins.length; i += BATCH_SIZE) {
    if (i > 0) await new Promise((r) => setTimeout(r, BATCH_SPACING_MS));
    const chunk = asins.slice(i, i + BATCH_SIZE);
    const body = {
      requests: chunk.map((asin) => ({
        uri: `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`,
        method: "GET",
        MarketplaceId: marketplaceId(),
        ItemCondition: isNew ? "New" : "Used",
        CustomerType: "Consumer",
      })),
    };
    let page: {
      responses?: {
        status?: { statusCode?: number };
        request?: { uri?: string };
        body?: { payload?: OffersPayload & { ASIN?: string }; errors?: { message?: string }[] };
      }[];
    };
    for (let attempt = 0; ; attempt++) {
      try {
        page = await spRequest("POST", "/batches/products/pricing/v0/itemOffers", "price check", body);
        break;
      } catch (e) {
        if (attempt >= 3 || !/busy/.test((e as Error).message)) throw e;
        await new Promise((r) => setTimeout(r, 30_000));
      }
    }
    // Matched by the ASIN each answer names, in case they come back out of order.
    const responses = page.responses ?? [];
    const asinOf = (r: (typeof responses)[number]) =>
      r.body?.payload?.ASIN ?? decodeURIComponent(/items\/([^/]+)\/offers/.exec(r.request?.uri ?? "")?.[1] ?? "");
    chunk.forEach((asin, j) => {
      const r = responses.find((x) => asinOf(x) === asin) ?? responses[j];
      const code = r?.status?.statusCode ?? 0;
      if (code === 200 && r?.body?.payload) out.push(toItemOffers(asin, r.body.payload, isNew));
      else {
        const message = r?.body?.errors?.map((e) => e.message).join(" ") || `status ${code}`;
        out.push({ asin, offers: [], buyBox: null, error: message });
      }
    });
    onProgress?.(Math.min(i + BATCH_SIZE, asins.length));
  }
  return out;
}

export interface AmazonOrderItem {
  OrderItemId: string;
  SellerSKU?: string;
  Title?: string;
  QuantityOrdered: number;
}

// Which books an order is for; the order list doesn't say.
export async function listOrderItems(orderId: string): Promise<AmazonOrderItem[]> {
  const out: AmazonOrderItem[] = [];
  let nextToken: string | undefined;
  do {
    const qs = nextToken ? `?${new URLSearchParams({ NextToken: nextToken })}` : "";
    const page = await spGet<{ payload?: { OrderItems?: AmazonOrderItem[]; NextToken?: string } }>(
      `/orders/v0/orders/${encodeURIComponent(orderId)}/orderItems${qs}`,
      "order items",
    );
    out.push(...(page.payload?.OrderItems ?? []));
    nextToken = page.payload?.NextToken;
  } while (nextToken);
  return out;
}
