import { z } from "zod";
import type { PriceChangeTotals } from "./repricer";

// eBay repricer (admin page at /#/ebay-repricer). Each listing is priced to
// match the cheapest other copy in the same or better condition, on eBay or
// used on Amazon, compared with shipping included. While switched off it only
// shows what it would do; prices can still be changed by hand from the page.

export const ebayRepricerSettingsSchema = z.object({
  enabled: z.boolean(), // on: changes prices on eBay by itself after each check
  intervalHours: z.number().min(4, "Checks must be at least 4 hours apart").max(72),
  // Your listings use calculated shipping, so eBay doesn't say what buyers pay.
  shippingEstimate: z.number().min(0).max(50),
  defaultMin: z.number().min(0.99, "The lowest eBay price is $0.99"),
  // Min as a percent below each book's starting price (0 = off). The starting
  // price is what it was listed at, or the last price you set by hand, so
  // automatic drops never lower the min further.
  minPercentBelow: z.number().min(0).max(99),
  undercut: z.number().min(0).max(20), // go this much below the cheapest copy; 0 = match it
  // Against an Amazon copy: take off your shipping, then this percent more.
  amazonDiscountPercent: z.number().min(0).max(90),
  holdPercent: z.number().min(1).max(100), // bigger drops wait for you to approve them
  compareAmazon: z.boolean(),
  competeWithFba: z.boolean(),
  allowRaise: z.boolean(), // move up to the cheapest copy when you're well below it
  // Never below the price a book was listed at (a min set by hand still wins).
  holdListedPrice: z.boolean(),
});

export type EbayRepricerSettings = z.infer<typeof ebayRepricerSettingsSchema>;

export const DEFAULT_EBAY_REPRICER_SETTINGS: EbayRepricerSettings = {
  enabled: false,
  intervalHours: 12,
  shippingEstimate: 4,
  defaultMin: 5,
  minPercentBelow: 0,
  undercut: 0,
  amazonDiscountPercent: 10,
  holdPercent: 50,
  compareAmazon: true,
  competeWithFba: true,
  allowRaise: false,
  holdListedPrice: true,
};

export const priceChangeSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  price: z.number().min(0.99).max(10000),
});

export interface EbayRepricerListing extends PriceChangeTotals {
  itemId: string;
  sku: string | null;
  title: string;
  isbn: string | null;
  condition: string | null;
  price: number;
  shipping: number | null; // null = calculated; the estimate is used
  quantity: number;
  url: string | null;
  imageUrl: string | null;
  minPrice: number | null; // set by hand; otherwise worked out by effectiveMin
  basePrice: number | null; // the starting price the percent min is taken from
  ebayPrice: number | null; // cheapest other eBay copy, with shipping
  ebayLabel: string | null;
  ebayUrl: string | null;
  amazonPrice: number | null; // cheapest Amazon copy, with shipping
  amazonLabel: string | null;
  competitorPrice: number | null; // the cheaper of the two
  targetPrice: number | null; // null = leave it alone
  held: boolean; // a big drop waiting for approval
  status: string | null;
  checkedAt: string | null;
  changedAt: string | null;
}

const round = (n: number) => Math.round(n * 100) / 100;

// A min set by hand wins; otherwise the higher of the default min and the
// percent below the starting price.
export function effectiveMin(
  l: { minPrice: number | null; basePrice: number | null; price: number },
  s: EbayRepricerSettings,
): { min: number; source: "manual" | "listed" | "percent" | "default" } {
  if (l.minPrice !== null) return { min: l.minPrice, source: "manual" };
  // The starting price is the listed price, or the matched price for a book
  // listed at the $120 placeholder.
  const listed = l.basePrice ?? l.price;
  if (s.holdListedPrice && Math.abs(listed - 120) >= 0.005 && listed > s.defaultMin) {
    return { min: round(listed), source: "listed" };
  }
  if (s.minPercentBelow > 0) {
    const pct = Math.max(0.99, round((l.basePrice ?? l.price) * (1 - s.minPercentBelow / 100)));
    if (pct > s.defaultMin) return { min: pct, source: "percent" };
  }
  return { min: s.defaultMin, source: "default" };
}

// What to charge against one other copy (its price with shipping). eBay copies
// are matched after taking off your shipping; Amazon copies are beaten by a
// further percent, since buyers there don't pay you shipping.
export function priceAgainst(source: "eBay" | "Amazon", landed: number, myShipping: number, s: EbayRepricerSettings): number {
  return source === "Amazon"
    ? round((landed - myShipping) * (1 - s.amazonDiscountPercent / 100) - s.undercut)
    : round(landed - myShipping - s.undercut);
}

// The price the repricer would want with no min in the way.
export function wantedPrice(
  l: Pick<EbayRepricerListing, "ebayPrice" | "amazonPrice" | "shipping">,
  s: EbayRepricerSettings,
): number | null {
  const myShipping = l.shipping ?? s.shippingEstimate;
  const wanted: number[] = [];
  if (l.ebayPrice !== null) wanted.push(priceAgainst("eBay", l.ebayPrice, myShipping, s));
  if (l.amazonPrice !== null) wanted.push(priceAgainst("Amazon", l.amazonPrice, myShipping, s));
  return wanted.length ? Math.min(...wanted) : null;
}

export interface EbayRepricerJob {
  running: boolean;
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  checked: number;
  changed: number; // sent to eBay, or would be while off
  held: number;
  failed: number;
}

export interface EbayRepricerChange {
  id: number;
  itemId: string;
  title: string;
  oldPrice: number;
  newPrice: number;
  competitorPrice: number | null;
  reason: string;
  error: string | null;
  createdAt: string;
}
