import type { InventoryItem } from "./schema";

// What the inventory page (/#/inventory) shows next to each book: when it was
// listed, what it's priced at, and the cheapest other copy the repricers found.

export interface LowestOffer {
  price: number; // what the buyer pays, shipping included
  where: "eBay" | "Amazon";
  label: string | null; // e.g. "Very Good" or "FBA Like New"
  url: string | null;
}

export interface InventoryMarket {
  listedAt: string | null; // the earliest listing date we know, eBay or Amazon
  ebayPrice: number | null;
  ebayShipping: number | null; // null = calculated shipping
  amazonPrice: number | null;
  // Your eBay price plus shipping (your shipping estimate when it's calculated),
  // to compare with lowest.price.
  ebayTotal: number | null;
  lowest: LowestOffer | null;
  checkedAt: string | null; // when a repricer last looked
}

export type InventoryItemWithMarket = InventoryItem & { market: InventoryMarket };
