import { z } from "zod";

// The inventory page (/#/inventory): every book listed on eBay or Amazon (books
// you ship yourself), one line per book. A book on both is matched by a link
// on the sync, the same SKU, or the same ISBN.

export interface LowestOffer {
  price: number; // what the buyer pays, shipping included
  where: "eBay" | "Amazon";
  label: string | null; // e.g. "Very Good" or "FBA Like New"
  url: string | null; // that copy's listing, or the page that lists it
}

export interface EbaySide {
  itemId: string;
  sku: string | null;
  url: string;
  price: number;
  shipping: number | null; // null = calculated shipping
  total: number; // price plus shipping (the estimate when calculated)
  quantity: number;
  min: number; // the repricer's floor
  minSource: "manual" | "listed" | "percent" | "default";
  max: null; // the eBay repricer has no max
  matchPrice: number | null; // what the repricer would charge with no min in the way
  listedAt: string | null;
  status: string | null; // the repricer's last word on it
  checkedAt: string | null;
}

export interface AmazonSide {
  sku: string;
  asin: string;
  url: string;
  price: number;
  total: number; // price plus the shipping Amazon charges the buyer
  quantity: number;
  min: number;
  max: number;
  minMaxSource: string;
  matchPrice: number | null; // your price if it matched the lowest Amazon seller
  // Seller Central's own limits; Amazon deactivates an offer priced outside them.
  allowedMin: number | null;
  allowedMax: number | null;
  hasBuyBox: boolean;
  buyBoxPrice: number | null;
  listedAt: string | null;
  status: string | null;
  checkedAt: string | null;
}

export interface InventoryListing {
  key: string; // "ebay:<item id>" or "amazon:<sku>"
  title: string;
  isbn: string | null;
  condition: string | null;
  imageUrl: string | null;
  listedAt: string | null; // the earlier of the two
  ebay: EbaySide | null;
  amazon: AmazonSide | null;
  lowest: LowestOffer | null; // cheapest other copy on either marketplace
  offers: LowestOffer[]; // the cheapest on each marketplace, cheapest first
  // Other lines for the same book (same ISBN, or the same ASIN when there's no
  // ISBN): the book is listed more than once on a marketplace, so one copy can
  // sell twice unless you really have that many.
  sameBook: number;
  bookKey: string | null; // what to search for to see them all together
}

export interface InventoryListingsResponse {
  listings: InventoryListing[];
  ebayShippingEstimate: number; // added to an eBay price with calculated shipping
  ebayAt: string | null;
  amazonAt: string | null;
}

export const priceInputSchema = z.object({ price: z.number().min(0.99).max(10000) });

// "Match Lowest Price": the price that makes what the buyer pays (shipping
// included) equal to the cheapest other copy, or null if you're already there.
const cents = (n: number) => Math.round(n * 100) / 100;

export function matchPrice(side: { price: number; total: number }, lowest: number): number | null {
  const price = cents(lowest - (side.total - side.price));
  return price >= 0.99 && price < side.price - 0.005 ? price : null;
}

// If the min would block the matched price, it goes to $1 under that price.
export function matchMin(min: number, price: number): number | null {
  return min > price + 0.005 ? Math.max(0.99, cents(price - 1)) : null;
}

// Whether a price is as low as the repricer may take it, on either marketplace.
// Seller Central's own minimum counts too, since the repricer won't go under it.
export function atMin(l: Pick<InventoryListing, "ebay" | "amazon">): boolean {
  const { ebay, amazon } = l;
  return (
    (ebay !== null && ebay.price <= ebay.min + 0.005) ||
    (amazon !== null && amazon.price <= Math.max(amazon.min, amazon.allowedMin ?? 0) + 0.005)
  );
}

export interface MatchResult {
  side: "ebay" | "amazon";
  ok: boolean;
  price?: number; // the new price
  min?: number; // the new min, when it had to come down
  error?: string;
}

// What cross-listing an Amazon book to eBay would list, for the confirm step.
export interface CrosslistPreview {
  isbn13: string;
  condition: string;
  note: string;
  quantity: number;
  price: number; // your Amazon price, to start from
  ebayLowest: { price: number; shipping: number | null; condition: string | null; url: string | null } | null;
}

export const matchInputSchema = z.object({ key: z.string().min(1) });
