import { z } from "zod";

// The inventory page (/#/inventory): every book listed on eBay or Amazon (books
// you ship yourself), one line per book. A book on both is matched by a link
// on the sync, the same SKU, or the same ISBN.

export interface LowestOffer {
  price: number; // what the buyer pays, shipping included
  where: "eBay" | "Amazon";
  label: string | null; // e.g. "Very Good" or "FBA Like New"
  url: string | null;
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
}

export interface InventoryListingsResponse {
  listings: InventoryListing[];
  ebayShippingEstimate: number; // added to an eBay price with calculated shipping
  ebayAt: string | null;
  amazonAt: string | null;
}

export const priceInputSchema = z.object({ price: z.number().min(0.99).max(10000) });
