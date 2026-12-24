import { z } from "zod";
import type { BulkSideName } from "./bulk";

// The Whatnot page (/#/whatnot): books listed on eBay or Amazon that can go on
// Whatnot too, the ones already there, and the shows they're in.

export const whatnotSettingsSchema = z.object({
  packageId: z.string().regex(/^\d+$/).nullable(), // one of your Whatnot package sizes, which sets the shipping
  shop: z.boolean(), // also for sale in your Whatnot shop between shows
});
export type WhatnotSettings = z.infer<typeof whatnotSettingsSchema>;
export const DEFAULT_WHATNOT_SETTINGS: WhatnotSettings = { packageId: null, shop: true };

// Whatnot only takes whole-dollar prices.
export const wholeDollars = (price: number) => Math.max(1, Math.round(price));

// A book that isn't on Whatnot yet.
export interface WhatnotCandidate {
  side: BulkSideName; // the listing it's copied from
  id: string; // eBay item ID or Amazon SKU
  sku: string | null;
  title: string;
  condition: string | null;
  quantity: number;
  imageUrl: string | null;
  ebayPrice: number | null;
  amazonPrice: number | null;
  problem: string | null; // why it can't be listed
}

export interface WhatnotListing {
  productId: string;
  sku: string;
  title: string;
  price: number;
  imageUrl: string | null;
  quantity: number;
  status: "draft" | "live" | "removing";
  stuck: boolean; // stopped trying to publish it by itself
  shows: number; // how many of the shows below it's in
  offers: boolean; // Accept Offers has been switched on in Whatnot
  editUrl: string; // where to switch it on
  error: string | null;
}

export interface WhatnotOverview {
  configured: boolean;
  problem: string | null; // why Whatnot can't be reached
  settings: WhatnotSettings;
  packages: { id: string; name: string }[];
  shows: { id: string; title: string; live: boolean; startsAt: string | null; url: string | null; books: number }[];
  listings: WhatnotListing[];
  candidates: WhatnotCandidate[];
}
