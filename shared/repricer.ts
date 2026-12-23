import { z } from "zod";

// Amazon repricer (admin page at /#/repricer), in place of SmartRepricer's
// "Lowest MF Price" strategy: each book you ship yourself is priced to match
// the cheapest other copy in the same condition, never below its min or above
// its max. Settings widen that to better conditions or leave out FBA copies.

export const repricerSettingsSchema = z.object({
  enabled: z.boolean(), // off: checks and shows what it would do, changes nothing
  intervalHours: z.number().min(1, "Check at least an hour apart").max(24),
  defaultMin: z.number().positive("Enter a default min"),
  defaultMax: z.number().positive("Enter a default max"),
  // New listings stay within this percent of their first price for this many days.
  newBookDays: z.number().int().min(0).max(365),
  newBookPercent: z.number().min(0).max(100),
  competeWithFba: z.boolean(), // FBA copies are compared at their price, shipping included
  // Only copies in exactly the book's condition; off: better conditions count too.
  sameConditionOnly: z.boolean(),
  minFeedbackPercent: z.number().min(0).max(100), // ignore sellers rated below this; 0 = everyone
  noCompetition: z.enum(["keep", "max"]), // when no one else qualifies
  myShipping: z.number().min(0), // what buyers pay you for shipping, when Amazon doesn't say
  // The min is at most this percent under the price a book was listed at (a min
  // set by hand still wins); 0 turns it off.
  minPercentBelow: z.number().min(0).max(95),
  // Never below the price a book was listed at (a min set by hand still wins).
  holdListedPrice: z.boolean(),
});

export type RepricerSettings = z.infer<typeof repricerSettingsSchema>;

export const DEFAULT_REPRICER_SETTINGS: RepricerSettings = {
  enabled: false,
  intervalHours: 2,
  defaultMin: 9.5,
  defaultMax: 500,
  newBookDays: 30,
  newBookPercent: 10,
  competeWithFba: true,
  sameConditionOnly: true,
  minFeedbackPercent: 0,
  noCompetition: "keep",
  myShipping: 3.99,
  minPercentBelow: 20,
  holdListedPrice: true,
};

// Best first. Amazon calls like new "mint" in offers and "like_new" in listings.
export const CONDITION_ORDER = ["new", "like_new", "very_good", "good", "acceptable"] as const;
export type RepricerCondition = (typeof CONDITION_ORDER)[number];

export const CONDITION_LABELS: Record<RepricerCondition, string> = {
  new: "New",
  like_new: "Like New",
  very_good: "Very Good",
  good: "Good",
  acceptable: "Acceptable",
};

// "VeryGood", "very_good", "used_very_good", "Mint" and so on. null for
// conditions books don't use (collectible, refurbished).
export function normalizeCondition(raw: string | null | undefined): RepricerCondition | null {
  const s = (raw ?? "").toLowerCase().replace(/[^a-z]/g, "").replace(/^used/, "");
  if (s === "new" || s === "newnew") return "new";
  if (s === "mint" || s === "likenew") return "like_new";
  if (s === "verygood") return "very_good";
  if (s === "good") return "good";
  if (s === "acceptable") return "acceptable";
  return null;
}

// What the repricer has changed on a book so far (successful changes only).
export interface PriceChangeTotals {
  changeCount: number;
  netChange: number; // new price minus price before the first change; below 0 = lowered
  lastChangedAt: string | null;
}

export const NO_CHANGES: PriceChangeTotals = { changeCount: 0, netChange: 0, lastChangedAt: null };

export type MinMaxSource = "manual" | "new" | "file" | "default" | "listed" | "percent";

export interface RepricerListing extends PriceChangeTotals {
  sku: string;
  asin: string;
  title: string;
  condition: string | null;
  price: number;
  quantity: number;
  openedAt: string | null;
  firstPrice: number | null;
  minPrice: number | null; // set by hand or from a SmartRepricer file
  maxPrice: number | null;
  minMaxSource: "manual" | "file" | null;
  amazonMin: number | null; // Seller Central min price threshold
  amazonMax: number | null; // Seller Central max price threshold
  competitorPrice: number | null; // their price plus shipping
  competitorLabel: string | null;
  competitors: number | null;
  buyBoxPrice: number | null; // price plus shipping
  hasBuyBox: boolean;
  myShipping: number | null;
  targetPrice: number | null;
  status: string | null;
  checkedAt: string | null;
  changedAt: string | null;
  fba: boolean; // Amazon ships it; only repriced by an FBA template
  templateName: string | null; // the template that priced it last
  imageUrl: string | null; // Amazon's cover photo
}

const round = (n: number) => Math.round(n * 100) / 100;

// Set by hand wins; then a new listing stays near its first price; then a
// min/max from the SmartRepricer file; then the defaults.
// The $120 placeholder isn't a listed price: those books get their min from
// the placeholder rule instead.
const isPlaceholderPrice = (p: number) => Math.abs(p - 120) < 0.005;

export function effectiveMinMax(
  l: Pick<RepricerListing, "minPrice" | "maxPrice" | "minMaxSource" | "openedAt" | "firstPrice">,
  s: RepricerSettings,
  now = Date.now(),
): { min: number; max: number; source: MinMaxSource } {
  const r = baseMinMax(l, s, now);
  if (s.holdListedPrice && r.source !== "manual" && l.firstPrice !== null && !isPlaceholderPrice(l.firstPrice) && l.firstPrice > r.min) {
    return { min: l.firstPrice, max: Math.max(r.max, l.firstPrice), source: "listed" };
  }
  if (s.minPercentBelow > 0 && r.source !== "manual" && l.firstPrice !== null && !isPlaceholderPrice(l.firstPrice)) {
    const min = round(l.firstPrice * (1 - s.minPercentBelow / 100));
    if (min > r.min) return { min, max: Math.max(r.max, min), source: "percent" };
  }
  return r;
}

function baseMinMax(
  l: Pick<RepricerListing, "minPrice" | "maxPrice" | "minMaxSource" | "openedAt" | "firstPrice">,
  s: RepricerSettings,
  now: number,
): { min: number; max: number; source: MinMaxSource } {
  if (l.minMaxSource === "manual" && l.minPrice !== null && l.maxPrice !== null) {
    return { min: l.minPrice, max: l.maxPrice, source: "manual" };
  }
  const ageDays = l.openedAt ? (now - new Date(l.openedAt).getTime()) / 86_400_000 : Infinity;
  if (l.firstPrice !== null && s.newBookDays > 0 && ageDays < s.newBookDays) {
    const pct = s.newBookPercent / 100;
    return { min: round(l.firstPrice * (1 - pct)), max: round(l.firstPrice * (1 + pct)), source: "new" };
  }
  if (l.minMaxSource === "file" && l.minPrice !== null && l.maxPrice !== null) {
    return { min: l.minPrice, max: l.maxPrice, source: "file" };
  }
  return { min: s.defaultMin, max: s.defaultMax, source: "default" };
}

export type LowerMin =
  | { kind: "offer"; min: number; max: number } // the min that lets the book match the lowest seller
  | { kind: "blocked"; amazonMin: number } // Seller Central's own min would still hold the price up
  | { kind: "saved" }; // the min is low enough now; the price moves at the next check

// Your price if it matched the lowest seller: their total less your shipping.
export function lowestSellerPrice(l: Pick<RepricerListing, "competitorPrice" | "fba" | "myShipping">, s: RepricerSettings): number | null {
  if (l.competitorPrice === null) return null;
  const price = round(l.competitorPrice - (l.fba ? 0 : (l.myShipping ?? s.myShipping)));
  return price > 0 ? price : null;
}

// For a book held at its min by a cheaper seller. Prices here are before
// shipping, so the new min is the lowest seller's total less your shipping.
export function lowerMinOption(l: RepricerListing, s: RepricerSettings, now = Date.now()): LowerMin | null {
  // A template's profit floor isn't the book's min, so lowering that won't help.
  if (!l.status?.startsWith("At min") || l.status.includes("floor")) return null;
  const lowest = lowestSellerPrice(l, s);
  if (lowest === null) return null;
  if (l.amazonMin !== null && l.amazonMin > lowest) return { kind: "blocked", amazonMin: l.amazonMin };
  const range = effectiveMinMax(l, s, now);
  // A template can have a min of its own, which only one set by hand overrides.
  const templateMin = l.templateName !== null && range.source !== "manual";
  if (range.min <= lowest && !templateMin) return { kind: "saved" };
  return { kind: "offer", min: lowest, max: Math.max(range.max, lowest) };
}

export interface RepricerJob {
  running: boolean;
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  checked: number;
  changed: number; // pushed to Amazon, or would be while off
  failed: number;
}

export interface RepricerChange {
  id: number;
  sku: string;
  title: string;
  oldPrice: number;
  newPrice: number;
  competitorPrice: number | null;
  reason: string;
  error: string | null;
  createdAt: string;
}
