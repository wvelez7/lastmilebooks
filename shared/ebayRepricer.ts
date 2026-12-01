import { z } from "zod";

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
  undercut: z.number().min(0).max(20), // go this much below the cheapest copy; 0 = match it
  holdPercent: z.number().min(1).max(100), // bigger drops wait for you to approve them
  compareAmazon: z.boolean(),
  competeWithFba: z.boolean(),
  allowRaise: z.boolean(), // move up to the cheapest copy when you're well below it
});

export type EbayRepricerSettings = z.infer<typeof ebayRepricerSettingsSchema>;

export const DEFAULT_EBAY_REPRICER_SETTINGS: EbayRepricerSettings = {
  enabled: false,
  intervalHours: 12,
  shippingEstimate: 4,
  defaultMin: 5,
  undercut: 0,
  holdPercent: 50,
  compareAmazon: true,
  competeWithFba: true,
  allowRaise: false,
};

export const priceChangeSchema = z.object({
  itemId: z.string().regex(/^\d+$/),
  price: z.number().min(0.99).max(10000),
});

export interface EbayRepricerListing {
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
  minPrice: number | null; // set by hand; otherwise the default min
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
