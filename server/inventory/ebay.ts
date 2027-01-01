import { looksLikeSameBook, titleSearchWords } from "@shared/bookTitle";
import { toIsbn13 } from "@shared/profit";
import type { BookDetails } from "./amazon";
import { inventoryStore } from "./store";
import { API_HOST, MEDIA_HOST, appToken, tokenRequest } from "./ebayApp";

// eBay: OAuth user token (authorization-code grant, refreshed automatically),
// the Fulfillment API to read orders, and the Trading API to change listing
// quantities and list scanned books. Works for listings created anywhere
// (Seller Hub, app, etc.).
//
// Env: EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_RU_NAME (from
// developer.ebay.com → Application Keys / User Tokens).
const AUTH_HOST = "https://auth.ebay.com";
const SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
].join(" ");
const REFRESH_TOKEN_KEY = "ebay_refresh_token";

export function ebayAppConfigured(): boolean {
  return Boolean(
    process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET && process.env.EBAY_RU_NAME,
  );
}

export function ebayConnected(): boolean {
  return ebayAppConfigured() && Boolean(inventoryStore.getState(REFRESH_TOKEN_KEY));
}

export function authorizeUrl(state: string): string {
  const qs = new URLSearchParams({
    client_id: process.env.EBAY_CLIENT_ID!,
    redirect_uri: process.env.EBAY_RU_NAME!,
    response_type: "code",
    scope: SCOPES,
    state,
  });
  return `${AUTH_HOST}/oauth2/authorize?${qs}`;
}

let cachedAccess: { token: string; expiresAt: number } | null = null;

export async function exchangeCode(code: string): Promise<void> {
  const json = await tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: process.env.EBAY_RU_NAME!,
  });
  if (!json.refresh_token) throw new Error("eBay did not return a refresh token");
  inventoryStore.setState(REFRESH_TOKEN_KEY, json.refresh_token);
  cachedAccess = { token: json.access_token!, expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000 };
}

async function accessToken(): Promise<string> {
  if (cachedAccess && cachedAccess.expiresAt - 60_000 > Date.now()) return cachedAccess.token;
  const refresh = inventoryStore.getState(REFRESH_TOKEN_KEY);
  if (!refresh) throw new Error("eBay is not connected yet");
  const json = await tokenRequest({
    grant_type: "refresh_token",
    refresh_token: refresh,
    scope: SCOPES,
  });
  cachedAccess = { token: json.access_token!, expiresAt: Date.now() + (json.expires_in ?? 7200) * 1000 };
  return cachedAccess.token;
}

// ---- Orders (Fulfillment API) ---------------------------------------------

export interface EbayLineItem {
  lineItemId: string;
  legacyItemId: string;
  sku?: string;
  title: string;
  quantity: number;
}

export interface EbayOrder {
  orderId: string;
  creationDate: string;
  cancelStatus?: { cancelState?: string };
  lineItems: EbayLineItem[];
  orderFulfillmentStatus?: string; // "NOT_STARTED" | "IN_PROGRESS" | "FULFILLED"
  orderPaymentStatus?: string;
  pricingSummary?: { total?: { value?: string } };
  fulfillmentStartInstructions?: { shippingStep?: { shipTo?: EbayShipTo } }[];
}

export interface EbayShipTo {
  fullName?: string;
  primaryPhone?: { phoneNumber?: string };
  contactAddress?: {
    addressLine1?: string;
    addressLine2?: string;
    city?: string;
    stateOrProvince?: string;
    postalCode?: string;
    countryCode?: string;
  };
}

export async function getOrder(orderId: string): Promise<EbayOrder> {
  const res = await fetch(`${API_HOST}/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${await accessToken()}` },
  });
  if (!res.ok) throw new Error(`eBay order lookup failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as EbayOrder;
}

// Tells eBay (and the buyer) the whole order is on its way.
export async function markShipped(order: EbayOrder, carrier: string, tracking: string): Promise<void> {
  const res = await fetch(`${API_HOST}/sell/fulfillment/v1/order/${encodeURIComponent(order.orderId)}/shipping_fulfillment`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      lineItems: order.lineItems.map((l) => ({ lineItemId: l.lineItemId, quantity: l.quantity })),
      // eBay takes letters and numbers only.
      ...(tracking ? { shippingCarrierCode: carrier, trackingNumber: tracking.replace(/[^A-Za-z0-9]/g, "") } : {}),
    }),
  });
  if (!res.ok) throw new Error(`eBay didn't take the shipment: ${res.status} ${(await res.text()).slice(0, 300)}`);
}

export async function listOrdersSince(since: Date): Promise<EbayOrder[]> {
  const out: EbayOrder[] = [];
  const token = await accessToken();
  for (let offset = 0; ; offset += 200) {
    const qs = new URLSearchParams({
      filter: `creationdate:[${since.toISOString()}..]`,
      limit: "200",
      offset: String(offset),
    });
    const res = await fetch(`${API_HOST}/sell/fulfillment/v1/order?${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`eBay getOrders failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    const page = (await res.json()) as { orders?: EbayOrder[]; total?: number };
    out.push(...(page.orders ?? []));
    if (!page.orders?.length || offset + 200 >= (page.total ?? 0)) return out;
  }
}

// ---- Listings (Trading API) -----------------------------------------------

// "Add at least 1 photo", "at least 500 pixels" and "Picture is missing": what
// eBay says when its catalog has no photo, or one it won't accept itself.
const PHOTO_ERRORS = ["21919136", "21919137", "21916034"];
const ALREADY_CLOSED = "1047"; // "The auction has already been closed"

class TradingError extends Error {
  constructor(message: string, public codes: string[]) {
    super(message);
  }
  isAboutPhotos(): boolean {
    return this.codes.some((c) => PHOTO_ERRORS.includes(c)) || /\b(photo|picture)s?\b/i.test(this.message);
  }
  needsDetails(): boolean {
    return /\bdescription is required|\bitem specific .+ is missing/i.test(this.message);
  }
}

async function trading(callName: string, innerXml: string): Promise<string> {
  const token = await accessToken();
  const res = await fetch(`${API_HOST}/ws/api.dll`, {
    method: "POST",
    headers: {
      "X-EBAY-API-CALL-NAME": callName,
      "X-EBAY-API-SITEID": "0",
      "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
      "X-EBAY-API-IAF-TOKEN": token,
      "Content-Type": "text/xml",
    },
    body: `<?xml version="1.0" encoding="utf-8"?><${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">${innerXml}</${callName}Request>`,
  });
  const xml = await res.text();
  const ack = tag(xml, "Ack");
  if (!res.ok || (ack !== "Success" && ack !== "Warning")) {
    const msg = errorMessages(xml) || `HTTP ${res.status}`;
    throw new TradingError(`eBay ${callName} failed: ${msg}`, Array.from(xml.matchAll(/<ErrorCode>(\d+)</g), (m) => m[1]));
  }
  return xml;
}

// Everything eBay objected to, so one problem doesn't hide the next. Warnings
// come mixed in, and only count when there's nothing else.
function errorMessages(xml: string): string {
  const all = xml.match(/<Errors>[\s\S]*?<\/Errors>/g) ?? [];
  const errors = all.filter((e) => tag(e, "SeverityCode") !== "Warning");
  const messages = (errors.length ? errors : all).flatMap((e) => tag(e, "LongMessage") ?? tag(e, "ShortMessage") ?? []);
  return Array.from(new Set(messages)).join(" ");
}

function tag(xml: string, name: string): string | undefined {
  // Attributes are allowed: prices look like <CurrentPrice currencyID="USD">.
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? decodeXml(m[1]) : undefined;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// Sets the listing's available quantity. At 0 the listing is hidden
// (out-of-stock control); if the account doesn't allow 0, the listing is ended.
export async function setListingQuantity(itemId: string, quantity: number): Promise<"updated" | "ended"> {
  if (!/^\d+$/.test(itemId)) throw new Error(`Invalid eBay item ID "${itemId}"`);
  try {
    await trading(
      "ReviseInventoryStatus",
      `<InventoryStatus><ItemID>${itemId}</ItemID><Quantity>${quantity}</Quantity></InventoryStatus>`,
    );
    return "updated";
  } catch (e) {
    if (quantity !== 0) throw e;
    try {
      await trading(
        "EndFixedPriceItem",
        `<ItemID>${itemId}</ItemID><EndingReason>NotAvailable</EndingReason>`,
      );
    } catch (end) {
      // Already down is what we wanted. Failing here would retry it forever.
      const closed = end instanceof TradingError && (end.codes.includes(ALREADY_CLOSED) || /already been closed/i.test(end.message));
      if (!closed) throw end;
    }
    return "ended";
  }
}

// How many are for sale right now, asked of eBay rather than our own list.
export async function getLiveQuantity(itemId: string): Promise<number> {
  if (!/^\d+$/.test(itemId)) throw new Error(`Invalid eBay item ID "${itemId}"`);
  const xml = await trading("GetItem", `<ItemID>${itemId}</ItemID>`);
  if (tag(xml, "ListingStatus") !== "Active") return 0;
  return Math.max(0, Number(tag(xml, "Quantity") ?? 0) - Number(tag(xml, "QuantitySold") ?? 0));
}

export interface EbayListing {
  itemId: string;
  sku: string;
  title: string;
  quantity: number;
}

// Active listings that have a Custom label (SKU), for matching against Whatnot.
export async function listListings(): Promise<EbayListing[]> {
  const all = await listActiveListings();
  return all.flatMap((l) => (l.sku ? [{ ...l, sku: l.sku }] : []));
}

export interface EbayActiveListing {
  itemId: string;
  sku: string | null;
  title: string;
  quantity: number;
  price: number;
  url: string | null;
  startedAt?: string | null; // when the listing went live
}

// Changes a fixed-price listing's Buy It Now price.
export async function setListingPrice(itemId: string, price: number): Promise<void> {
  if (!/^\d+$/.test(itemId)) throw new Error(`Invalid eBay item ID "${itemId}"`);
  if (!(price >= 0.99)) throw new Error(`Invalid price ${price}`);
  await trading(
    "ReviseInventoryStatus",
    `<InventoryStatus><ItemID>${itemId}</ItemID><StartPrice>${price.toFixed(2)}</StartPrice></InventoryStatus>`,
  );
}

const OFFERS_ON = "<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>";

// Lets buyers send offers on a listing that's already up.
export async function turnOnOffers(itemId: string, sku: string | null): Promise<void> {
  if (!/^\d+$/.test(itemId)) throw new Error(`Invalid eBay item ID "${itemId}"`);
  try {
    await trading("ReviseFixedPriceItem", `<Item><ItemID>${itemId}</ItemID>${OFFERS_ON}</Item>`);
  } catch (e) {
    if (!sku || !/inventory-based listing/i.test((e as Error).message)) throw e;
    await turnOnInventoryOffers(itemId, sku);
  }
}

async function inventoryApi(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API_HOST}/sell/inventory/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json", "Content-Language": "en-US", "Accept-Language": "en-US" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`eBay Inventory API ${method} failed: ${mediaError(text) ?? res.status}`);
  return parseJson(text);
}

// Listings made by a tool that uses eBay's Inventory API can only be changed
// there. An update replaces the whole offer, so everything read is sent back.
async function turnOnInventoryOffers(itemId: string, sku: string): Promise<void> {
  const { offers = [] } = await inventoryApi("GET", `offer?sku=${encodeURIComponent(sku)}`);
  const found = offers.find((o: any) => o.listing?.listingId === itemId);
  if (!found) throw new Error("eBay has no Inventory API record of this listing under its SKU");
  const { offerId, sku: _sku, marketplaceId: _m, format: _f, listing: _l, status: _s, ...offer } = found;
  const policies = offer.listingPolicies ?? {};
  if (policies.bestOfferTerms?.bestOfferEnabled) return;
  await inventoryApi("PUT", `offer/${encodeURIComponent(offerId)}`, {
    ...offer,
    listingPolicies: { ...policies, bestOfferTerms: { ...policies.bestOfferTerms, bestOfferEnabled: true } },
  });
}

// Every active listing, with or without a Custom label.
export async function listActiveListings(): Promise<EbayActiveListing[]> {
  const out: EbayActiveListing[] = [];
  for (let pageNumber = 1; ; pageNumber++) {
    const xml = await trading(
      "GetMyeBaySelling",
      `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${pageNumber}</PageNumber></Pagination></ActiveList><DetailLevel>ReturnAll</DetailLevel>`,
    );
    const active = xml.match(/<ActiveList>([\s\S]*?)<\/ActiveList>/)?.[1] ?? "";
    for (const item of active.match(/<Item>[\s\S]*?<\/Item>/g) ?? []) {
      const sku = tag(item, "SKU")?.trim() || null;
      const itemId = tag(item, "ItemID");
      if (!itemId) continue;
      out.push({
        itemId,
        sku,
        title: tag(item, "Title") ?? sku ?? itemId,
        quantity: Number(tag(item, "QuantityAvailable") ?? tag(item, "Quantity") ?? 0),
        price: Number(tag(item, "CurrentPrice") ?? tag(item, "BuyItNowPrice") ?? 0),
        url: tag(item, "ViewItemURL") ?? null,
        startedAt: tag(item, "StartTime") ?? null,
      });
    }
    const totalPages = Number(tag(active, "TotalNumberOfPages") ?? 1);
    if (pageNumber >= totalPages) return out;
  }
}

export interface EbayListingDetails {
  isbn: string | null;
  shipping: number | null;
  condition: string | null;
  imageUrl: string | null;
}

// The listing call has no ISBN, so this reads it from the item's specifics or
// catalog product. One API call per listing; callers cache the result.
export async function getListingDetails(itemId: string): Promise<EbayListingDetails> {
  if (!/^\d+$/.test(itemId)) throw new Error(`Invalid eBay item ID "${itemId}"`);
  const xml = await trading(
    "GetItem",
    `<ItemID>${itemId}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`,
  );
  return parseListingDetails(xml);
}

export function parseListingDetails(xml: string): EbayListingDetails {
  const candidates = [tag(xml, "ISBN")];
  for (const pair of xml.match(/<NameValueList>[\s\S]*?<\/NameValueList>/g) ?? []) {
    if (!/^ISBN/i.test(tag(pair, "Name") ?? "")) continue;
    for (const v of pair.match(/<Value>[\s\S]*?<\/Value>/g) ?? []) candidates.push(tag(v, "Value"));
  }
  const isbn = candidates.map((c) => (c ? toIsbn13(c) : null)).find(Boolean) ?? null;

  const shippingBlock = tag(xml, "ShippingDetails") ?? "";
  const flat = !/Calculated/i.test(tag(shippingBlock, "ShippingType") ?? "");
  const cost = tag(shippingBlock, "ShippingServiceCost");
  return {
    isbn,
    shipping: flat && cost !== undefined ? Number(cost) : null,
    condition: tag(xml, "ConditionDisplayName") ?? null,
    imageUrl: tag(xml, "GalleryURL") ?? tag(xml, "PictureURL") ?? null,
  };
}

// ---- New listings (Trading API) --------------------------------------------
// Needs EBAY_POSTAL_CODE (where books ship from). Shipping, returns and
// payment come from the account's business policies; shipping is always a
// Media Mail one.

export function ebayListingConfigured(): boolean {
  return ebayConnected() && Boolean(process.env.EBAY_POSTAL_CODE);
}

const BOOKS_CATEGORY = "261186"; // Books & Magazines > Books

// eBay works out postage from these, and refuses a listing without them. No
// book here has its own weight or size on record, so all go up as 1.5 lb and
// 8 x 6 x 3 in.
const PACKAGE =
  `<ShippingPackageDetails><MeasurementUnit>English</MeasurementUnit><ShippingPackage>PackageThickEnvelope</ShippingPackage>` +
  `<PackageLength>8</PackageLength><PackageWidth>6</PackageWidth><PackageDepth>3</PackageDepth>` +
  `<WeightMajor>1</WeightMajor><WeightMinor>8</WeightMinor></ShippingPackageDetails>`;

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface BusinessPolicy {
  type: string; // "SHIPPING" | "RETURN_POLICY" | "PAYMENT"
  id: string;
  name: string;
  isDefault: boolean;
}

export function parseBusinessPolicies(xml: string): BusinessPolicy[] {
  return (xml.match(/<SupportedSellerProfile>[\s\S]*?<\/SupportedSellerProfile>/g) ?? []).flatMap((p) => {
    const id = tag(p, "ProfileID");
    const type = tag(p, "ProfileType");
    if (!id || !type) return [];
    return [{ type, id, name: tag(p, "ProfileName") ?? id, isDefault: tag(p, "IsDefault") === "true" }];
  });
}

let cachedPolicies: { policies: BusinessPolicy[]; at: number } | null = null;

// The default policy of each kind, or the first if none is marked default. For
// shipping, only among those named for Media Mail: the name is all eBay gives.
async function defaultPolicies(): Promise<Record<"SHIPPING" | "RETURN_POLICY" | "PAYMENT", BusinessPolicy>> {
  if (!cachedPolicies || Date.now() - cachedPolicies.at > 60 * 60 * 1000) {
    const xml = await trading("GetUserPreferences", "<ShowSellerProfilePreferences>true</ShowSellerProfilePreferences>");
    cachedPolicies = { policies: parseBusinessPolicies(xml), at: Date.now() };
  }
  const pick = (type: string) => {
    let all = cachedPolicies!.policies.filter((p) => p.type === type);
    if (type === "SHIPPING" && all.length) {
      const named = all.filter((p) => /media ?mail/i.test(p.name));
      all = named.length ? named : all.filter((p) => /usps ?media/i.test(p.name));
      if (!all.length) {
        cachedPolicies = null; // so a new one is seen right away
        throw new Error('Add a shipping policy with "Media Mail" in its name in eBay Seller Hub (Account → Business policies) first');
      }
    }
    const found = all.find((p) => p.isDefault) ?? all[0];
    if (!found) {
      throw new Error("Set up shipping, return and payment policies in eBay Seller Hub (Account → Business policies) first");
    }
    return found;
  };
  return { SHIPPING: pick("SHIPPING"), RETURN_POLICY: pick("RETURN_POLICY"), PAYMENT: pick("PAYMENT") };
}

export interface NewListing {
  sku: string;
  isbn13: string;
  title: string;
  conditionId: number;
  note: string;
  price: number;
  quantity: number;
  // Your own photos, as data URLs. Without them eBay's catalog photo is used,
  // and Amazon's (fetched only then) when eBay's catalog has none.
  photos?: string[];
  amazonPhoto?: () => Promise<string>; // throws saying why there is none
  // Fetched only when eBay's catalog doesn't know the book.
  bookDetails?: () => Promise<BookDetails>;
}

// Puts one photo on eBay's servers and returns its address. eBay deletes it
// after 30 days unless a listing uses it.
async function uploadPhoto(dataUrl: string): Promise<string> {
  const m = /^data:(image\/(jpeg|png|webp));base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error("That photo isn't a JPG, PNG or WebP");
  const headers = { Authorization: `Bearer ${await accessToken()}`, Accept: "application/json" };
  const form = new FormData();
  form.append("image", new Blob([Buffer.from(m[3], "base64")], { type: m[1] }), `book.${m[2] === "jpeg" ? "jpg" : m[2]}`);
  const res = await fetch(`${MEDIA_HOST}/commerce/media/v1_beta/image/create_image_from_file`, { method: "POST", headers, body: form });
  const text = await res.text();
  if (!res.ok) throw new Error(`eBay didn't take the photo: ${mediaError(text) ?? res.status}`);
  let url = parseImageUrl(text);
  const id = res.headers.get("location")?.split("/").pop();
  if (!url && id) {
    const image = await fetch(`${MEDIA_HOST}/commerce/media/v1_beta/image/${id}`, { headers });
    url = parseImageUrl(await image.text());
  }
  if (!url) throw new Error("eBay took the photo but didn't say where it is");
  return url;
}

function parseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

function parseImageUrl(text: string): string | undefined {
  const url = parseJson(text).imageUrl;
  return typeof url === "string" ? url : undefined;
}

function mediaError(text: string): string | undefined {
  const first = (parseJson(text).errors as { message?: string; longMessage?: string }[] | undefined)?.[0];
  return first?.longMessage ?? first?.message;
}

const pictureXml = (urls: string[]) =>
  urls.length ? `<PictureDetails>${urls.map((u) => `<PictureURL>${escapeXml(u)}</PictureURL>`).join("")}</PictureDetails>` : "";

// What eBay requires of every book. A missing one is left out, so eBay names it.
function specificsXml(title: string, d: BookDetails): string {
  const pairs = [["Book Title", d.title ?? title], ["Author", d.author], ["Language", d.language]] as const;
  const list = pairs.flatMap(([name, value]) =>
    value ? `<NameValueList><Name>${name}</Name><Value>${escapeXml(value.slice(0, 65).trim())}</Value></NameValueList>` : []);
  return `<ItemSpecifics>${list.join("")}</ItemSpecifics>`;
}

// In case eBay accepts a listing that ended up with no photo at all. The book
// is already live, so a problem here is only logged.
async function addMissingPhoto(itemId: string, listing: NewListing): Promise<boolean> {
  try {
    const live = await trading("GetItem", `<ItemID>${itemId}</ItemID><DetailLevel>ReturnAll</DetailLevel>`);
    if (tag(live, "StockPhotoURL") || tag(live, "PictureURL") || tag(live, "GalleryURL")) return false;
    const photo = await listing.amazonPhoto!();
    await trading("ReviseFixedPriceItem", `<Item><ItemID>${itemId}</ItemID>${pictureXml([await uploadPhoto(photo)])}</Item>`);
    return true;
  } catch (e) {
    inventoryStore.log("warn", `Couldn't check the eBay photo: ${(e as Error).message}`, listing.sku);
    return false;
  }
}

// Fixed-price, good 'til cancelled. eBay's catalog fills in the book's details
// from the ISBN.
export async function createListing(listing: NewListing): Promise<{ itemId: string; shippingPolicy: string; photoFrom: "you" | "Amazon" | "eBay" }> {
  const policies = await defaultPolicies();
  const photos: string[] = [];
  for (const p of listing.photos ?? []) photos.push(await uploadPhoto(p));
  // eBay rejects a condition description on new items.
  const note = listing.note && listing.conditionId !== 1000
    ? `<ConditionDescription>${escapeXml(listing.note)}</ConditionDescription>`
    : "";
  const about = [listing.title, listing.conditionId === 1000 ? "" : listing.note, `ISBN: ${listing.isbn13}`];
  const description = `<Description>${escapeXml(about.filter(Boolean).map((t) => `<p>${escapeXml(t)}</p>`).join(""))}</Description>`;
  const add = (pictures: string[], details: BookDetails | null) => trading(
    "AddFixedPriceItem",
    `<Item>` +
      `<Title>${escapeXml(listing.title.slice(0, 80))}</Title>${details ? description + specificsXml(listing.title, details) : ""}` +
      `<SKU>${escapeXml(listing.sku)}</SKU>` +
      `<PrimaryCategory><CategoryID>${BOOKS_CATEGORY}</CategoryID></PrimaryCategory>` +
      `<StartPrice currencyID="USD">${listing.price.toFixed(2)}</StartPrice>` +
      `<Quantity>${listing.quantity}</Quantity>` +
      `<ConditionID>${listing.conditionId}</ConditionID>${note}${pictureXml(pictures)}` +
      `<ProductListingDetails><ISBN>${listing.isbn13}</ISBN>` +
      `<IncludeStockPhotoURL>${!pictures.length}</IncludeStockPhotoURL><UseStockPhotoURLAsGallery>${!pictures.length}</UseStockPhotoURLAsGallery>` +
      `<IncludeeBayProductDetails>true</IncludeeBayProductDetails><UseFirstProduct>true</UseFirstProduct>` +
      `</ProductListingDetails>` +
      `<Country>US</Country><Currency>USD</Currency>` +
      `<PostalCode>${escapeXml(process.env.EBAY_POSTAL_CODE!)}</PostalCode>` +
      `<ListingType>FixedPriceItem</ListingType><ListingDuration>GTC</ListingDuration>${OFFERS_ON}${PACKAGE}` +
      `<SellerProfiles>` +
      `<SellerShippingProfile><ShippingProfileID>${policies.SHIPPING.id}</ShippingProfileID></SellerShippingProfile>` +
      `<SellerReturnProfile><ReturnProfileID>${policies.RETURN_POLICY.id}</ReturnProfileID></SellerReturnProfile>` +
      `<SellerPaymentProfile><PaymentProfileID>${policies.PAYMENT.id}</PaymentProfileID></SellerPaymentProfile>` +
      `</SellerProfiles>` +
      `</Item>`,
  );
  let photoFrom: "you" | "Amazon" | "eBay" = photos.length ? "you" : "eBay";
  let details: BookDetails | null = null;
  let xml: string | undefined;
  while (!xml) {
    try {
      xml = await add(photos, details);
    } catch (e) {
      if (!(e instanceof TradingError)) throw e;
      // eBay only says its catalog lacks the photo or the book's details by
      // refusing the listing. Each is filled in once.
      const wantsPhoto = !photos.length && listing.amazonPhoto && e.isAboutPhotos();
      const wantsDetails: boolean = !details && e.needsDetails();
      if (!wantsPhoto && !wantsDetails) throw e;
      if (wantsDetails) details = (await listing.bookDetails?.()) ?? { title: null, author: null, language: null };
      if (wantsPhoto) {
        inventoryStore.log("info", `eBay's catalog photo didn't work, trying Amazon's (${e.message})`, listing.sku);
        try {
          photos.push(await uploadPhoto(await listing.amazonPhoto!()));
        } catch (why) {
          throw new Error(`eBay has no usable photo of this book, and Amazon's couldn't be used: ${(why as Error).message}. Add your own photo, then list it again.`);
        }
        photoFrom = "Amazon";
      }
    }
  }
  const itemId = tag(xml, "ItemID");
  if (!itemId) throw new Error("eBay listed the book but didn't return its item number");
  if (photoFrom === "eBay" && listing.amazonPhoto && (await addMissingPhoto(itemId, listing))) photoFrom = "Amazon";
  return { itemId, shippingPolicy: policies.SHIPPING.name, photoFrom };
}

// ---- What others charge (Browse API) ---------------------------------------

export interface EbayMarketOffer {
  title: string;
  price: number;
  shipping: number | null;
  condition: string | null;
  url: string | null;
  imageUrl: string | null;
  itemId: string | null; // legacy (Trading API) item ID
  seller: string | null;
}

interface BrowseItem {
  title: string;
  legacyItemId?: string;
  seller?: { username?: string };
  price?: { value: string };
  shippingOptions?: { shippingCost?: { value: string } }[];
  condition?: string;
  itemWebUrl?: string;
  image?: { imageUrl: string };
}

const BOOKS = "267"; // eBay's Books & Magazines category

async function browse(search: Record<string, string>): Promise<EbayMarketOffer[]> {
  const qs = new URLSearchParams({
    ...search,
    filter: "buyingOptions:{FIXED_PRICE},itemLocationCountry:US",
    sort: "price",
  });
  const res = await fetch(`${API_HOST}/buy/browse/v1/item_summary/search?${qs}`, {
    headers: {
      Authorization: `Bearer ${await appToken()}`,
      "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
    },
  });
  if (!res.ok) {
    throw new Error(`eBay search failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
  const page = (await res.json()) as { itemSummaries?: BrowseItem[] };
  const offers: EbayMarketOffer[] = (page.itemSummaries ?? []).map((i) => {
    const shipping = i.shippingOptions?.[0]?.shippingCost?.value;
    return {
      title: i.title,
      price: Number(i.price?.value ?? 0),
      shipping: shipping === undefined ? null : Number(shipping),
      condition: i.condition ?? null,
      url: i.itemWebUrl ?? null,
      imageUrl: i.image?.imageUrl ?? null,
      itemId: i.legacyItemId ?? null,
      seller: i.seller?.username ?? null,
    };
  });
  return offers.sort((a, b) => a.price + (a.shipping ?? 0) - (b.price + (b.shipping ?? 0)));
}

// The cheapest fixed-price US listings for a barcode, cheapest (with shipping) first.
export async function searchMarket(gtin: string, limit = 3): Promise<EbayMarketOffer[]> {
  return (await browse({ gtin, limit: "20" })).slice(0, limit);
}

// For sellers who typed the ISBN somewhere but left eBay's ISBN field empty.
export async function searchMarketByIsbnText(isbn13: string, isbn10: string | null, limit = 3): Promise<EbayMarketOffer[]> {
  const q = isbn10 ? `(${isbn13}, ${isbn10})` : isbn13;
  return (await browse({ q, category_ids: BOOKS, limit: "20" })).slice(0, limit);
}

// Listings of what looks like the same book, for older ones listed with no ISBN
// at all. They can be another edition, so they're to look at, never to price from.
export async function searchSimilar(title: string, author: string | null, limit = 3): Promise<EbayMarketOffer[]> {
  const words = titleSearchWords(title, author);
  if (!words) return [];
  return (await browse({ q: words.join(" "), category_ids: BOOKS, limit: "50" }))
    .filter((o) => looksLikeSameBook(o.title, words))
    .slice(0, limit);
}
