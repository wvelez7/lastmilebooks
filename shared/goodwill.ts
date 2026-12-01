import { z } from "zod";
import { computeAmazonProfit, computeProfit, toIsbn13 } from "./profit";
import type { ScanSettings } from "./profit";

// ShopGoodwill buying helper (/#/goodwill). ShopGoodwill's terms of use ban
// robots, scrapers and other automated access ("extract data", apps that
// interact with the site), so the app never fetches ShopGoodwill pages. You
// paste a listing's text (or type its details) and the app checks the books
// on Amazon and eBay. Suggestions only: nothing here bids or buys.

// ---- What you paste in ----------------------------------------------------

export const goodwillInputSchema = z.object({
  url: z.string().trim().max(500).nullable(),
  title: z.string().trim().min(1, "Enter the listing title").max(300),
  currentPrice: z.number().min(0), // current bid, or the Buy It Now price
  buyNow: z.boolean(), // true when currentPrice is a Buy It Now price
  shipping: z.number().min(0).nullable(), // ShopGoodwill shipping & handling; null = not known yet
  endsAt: z.string().datetime().nullable(),
  itemCount: z.number().int().min(1).max(500),
  isbns: z.array(z.string()).max(60), // ISBN-13
  titles: z.array(z.string().trim().min(2).max(200)).max(60), // books without an ISBN
});
export type GoodwillInput = z.infer<typeof goodwillInputSchema>;

export const MAX_LOOKUPS_PER_LISTING = 40;

// ---- What the app finds ---------------------------------------------------

export interface BookLookup {
  query: string; // the ISBN-13 or title searched
  by: "isbn" | "title";
  isbn13: string | null;
  title: string | null;
  asin: string | null;
  imageUrl: string | null;
  salesRank: number | null; // Amazon Books rank; lower sells faster
  amazonPrice: number | null; // price that matches the lowest used offer (shipping counted)
  amazonUsedOffers: number;
  restriction: string | null; // Amazon won't let you list it used
  ebayPrice: number | null; // cheapest fixed-price US listing
  ebayShipping: number | null; // null = calculated / free not stated
  ebayListings: number; // how many fixed-price listings came back (up to 20)
  error: string | null;
  checkedAt: string;
}

export interface GoodwillListing extends GoodwillInput {
  id: string; // ShopGoodwill item number when known
  addedAt: string;
  books: BookLookup[];
  status: "waiting" | "checking" | "done";
}

export const goodwillSettingsSchema = z.object({
  // Sales tax ShopGoodwill charges you on the item + shipping (0 once it has your resale certificate).
  buyTaxPercent: z.number().min(0).max(20),
  // "Highest bid" leaves at least this much profit.
  targetProfit: z.number().min(0).max(1000),
});
export type GoodwillSettings = z.infer<typeof goodwillSettingsSchema>;
export const DEFAULT_GOODWILL_SETTINGS: GoodwillSettings = { buyTaxPercent: 7.75, targetProfit: 3 };

// Your selling costs, as /#/profit and /#/supplies have them.
export interface SellingCosts {
  scan: ScanSettings; // marketplace fee rates from the scanner settings
  amazonPostage: number;
  ebayPostage: number;
  suppliesPerOrder: number;
}

// ---- Profit ----------------------------------------------------------------

export type Confidence = "high" | "medium" | "low";
export type Channel = "amazon" | "ebay";

export interface BookValue {
  book: BookLookup;
  amazonNet: number | null; // what you keep after fees, postage and supplies
  ebayNet: number | null;
  best: Channel | null;
  net: number; // the better of the two, 0 if neither pays
  confidence: Confidence;
}

export interface ListingEstimate {
  values: BookValue[];
  resale: number; // what the identified books leave after selling costs
  identified: number; // books with a price found
  unidentified: number; // books in the lot not checked
  cost: number; // at the current price: bid + shipping, plus tax
  profit: number;
  maxBid: number | null; // highest whole-dollar bid that leaves the target profit; null = none does
  speed: { label: string; rank: number | null };
  confidence: Confidence;
  reasons: string[]; // why confidence isn't high
  textbook: boolean;
  ended: boolean;
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

export function bookValue(book: BookLookup, costs: SellingCosts): BookValue {
  const amazonSettings = { ...costs.scan, shippingCost: costs.amazonPostage + costs.suppliesPerOrder, bookCost: 0 };
  const ebaySettings = { ...costs.scan, shippingCost: costs.ebayPostage + costs.suppliesPerOrder, bookCost: 0 };
  const amazonNet =
    book.amazonPrice !== null && !book.restriction ? computeAmazonProfit(book.amazonPrice, amazonSettings).profit : null;
  const ebayNet = book.ebayPrice !== null ? computeProfit(book.ebayPrice, book.ebayShipping, ebaySettings).profit : null;
  let best: Channel | null = null;
  if (amazonNet !== null && (ebayNet === null || amazonNet >= ebayNet)) best = "amazon";
  else if (ebayNet !== null) best = "ebay";
  const net = Math.max(0, best === "amazon" ? amazonNet! : best === "ebay" ? ebayNet! : 0);

  let confidence: Confidence = "medium";
  const amazonSolid = book.amazonPrice !== null && book.amazonUsedOffers >= 2 && (book.salesRank ?? Infinity) <= 1_000_000;
  const ebaySolid = book.ebayPrice !== null && book.ebayListings >= 3;
  if (book.by === "title" || best === null || (book.salesRank ?? 0) > 3_000_000) confidence = "low";
  else if (best === "amazon" ? amazonSolid : ebaySolid) confidence = "high";
  return { book, amazonNet, ebayNet, best, net: roundCents(net), confidence };
}

export function speedLabel(rank: number | null): string {
  if (rank === null) return "Unknown";
  if (rank <= 100_000) return "Sells fast";
  if (rank <= 500_000) return "Sells steadily";
  if (rank <= 2_000_000) return "Sells slowly";
  return "Rarely sells";
}

const TEXTBOOK = /\btext ?books?\b|\bworkbook\b|\bstudent (edition|guide)\b|\binstructor'?s?\b|\bsolutions? manual\b|\bstudy guide\b|\blab manual\b|\b\d{1,2}(st|nd|rd|th) edition\b|\bcalculus\b|\balgebra\b|\bchemistry\b|\bphysics\b|\banatomy\b|\bphysiology\b|\bmicrobiology\b|\baccounting\b|\beconomics\b|\bnursing\b|\bpsychology\b|\bstatistics\b|\bbiology\b|\bpharmacology\b|\bcollege\b|\bhomeschool\b|\bcurriculum\b/i;

export function looksLikeTextbook(listing: Pick<GoodwillListing, "title" | "titles" | "books">): boolean {
  const names = [listing.title, ...listing.titles, ...listing.books.map((b) => b.title ?? "")];
  return names.some((n) => TEXTBOOK.test(n));
}

const LEVELS: Confidence[] = ["low", "medium", "high"];
const lower = (c: Confidence): Confidence => LEVELS[Math.max(0, LEVELS.indexOf(c) - 1)];

export function estimateListing(
  listing: GoodwillListing,
  costs: SellingCosts,
  settings: GoodwillSettings,
  now = Date.now(),
): ListingEstimate {
  const values = listing.books.map((b) => bookValue(b, costs)).sort((a, b) => b.net - a.net);
  const resale = roundCents(values.reduce((s, v) => s + v.net, 0));
  const identified = values.filter((v) => v.best !== null).length;
  const unidentified = Math.max(0, listing.itemCount - identified);
  const taxRate = 1 + settings.buyTaxPercent / 100;
  const shipping = listing.shipping ?? 0;
  const cost = roundCents((listing.currentPrice + shipping) * taxRate);
  const profit = roundCents(resale - cost);
  const topBid = Math.floor((resale - settings.targetProfit) / taxRate - shipping);
  const maxBid = identified > 0 && topBid >= 1 ? topBid : null;

  // How fast the books carrying most of the value sell.
  const carrying = values.filter((v) => v.net > 0 && v.net >= resale * 0.25);
  const ranks = carrying.map((v) => v.book.salesRank).filter((r): r is number => r !== null);
  const rank = ranks.length ? Math.max(...ranks) : null;

  const reasons: string[] = [];
  let confidence: Confidence = carrying.length
    ? carrying.reduce<Confidence>((c, v) => (LEVELS.indexOf(v.confidence) < LEVELS.indexOf(c) ? v.confidence : c), "high")
    : "low";
  if (!carrying.length) reasons.push(identified ? "No book here sells for more than it costs to ship" : "No book identified yet");
  if (carrying.some((v) => v.book.by === "title")) reasons.push("Matched by title, so the edition may differ");
  if (carrying.some((v) => v.confidence !== "high" && v.book.by === "isbn")) reasons.push("Few competing offers or a slow sales rank");
  if (unidentified > 0 && identified > 0) {
    reasons.push(`${unidentified} of ${listing.itemCount} books not priced (counted as $0)`);
    if (identified / listing.itemCount < 0.5) confidence = lower(confidence);
  }
  if (listing.shipping === null) {
    reasons.push("Shipping not entered yet (counted as $0)");
    confidence = lower(confidence);
  }
  return {
    values,
    resale,
    identified,
    unidentified,
    cost,
    profit,
    maxBid,
    speed: { label: speedLabel(rank), rank },
    confidence,
    reasons,
    textbook: looksLikeTextbook(listing),
    ended: listing.endsAt !== null && Date.parse(listing.endsAt) <= now,
  };
}

// ---- Reading a pasted listing ------------------------------------------------

export interface ParsedListing {
  id: string | null;
  url: string | null;
  title: string | null;
  currentPrice: number | null;
  buyNow: boolean;
  shipping: number | null;
  endsAt: string | null;
  itemCount: number | null;
  isbns: string[];
}

const money = (s: string) => Number(s.replace(/,/g, ""));

// Wall-clock time in Los Angeles (ShopGoodwill shows Pacific times) → ISO.
export function pacificToIso(y: number, mo: number, d: number, h: number, mi: number, s = 0): string {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const shown = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return new Date(guess + (guess - shown)).toISOString();
}

function parseEnd(text: string, now: number): string | null {
  const m = text.match(
    /End(?:s|ing)?(?:\s*(?:Date|Time))?(?:\s*\/\s*Time)?\s*:?\s*(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i,
  );
  if (m) {
    let h = Number(m[4]);
    if (m[7]) h = (h % 12) + (m[7].toUpperCase() === "PM" ? 12 : 0);
    const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    return pacificToIso(y, Number(m[1]), Number(m[2]), h, Number(m[5]), Number(m[6] ?? 0));
  }
  // "Time Left: 2d 4h 15m"
  const left = text.match(/Time\s*(?:Left|Remaining)\s*:?\s*((?:\d+\s*[dhms][a-z]*\s*,?\s*)+)/i);
  if (left) {
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 } as const;
    let ms = 0;
    for (const [, n, u] of Array.from(left[1].matchAll(/(\d+)\s*([dhms])/gi))) ms += Number(n) * unit[u.toLowerCase() as keyof typeof unit];
    if (ms > 0) return new Date(now + ms).toISOString();
  }
  return null;
}

function parseCount(text: string): number | null {
  const patterns = [
    /\b(?:lot|set|bundle|box|collection|bag)\s+of\s+(\d{1,3})\b/i,
    /\b(\d{1,3})\s*(?:x\s*)?(?:books|hardcovers?|paperbacks?|hardbacks?|volumes|vols?\b|novels|titles)/i,
    /\(?(\d{1,3})\)?\s*(?:pcs|pieces)\b/i,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m && Number(m[1]) > 0) return Number(m[1]);
  }
  return null;
}

const NOT_A_TITLE = /^(shopgoodwill|home|categories|sign in|log in|register|search|my account|cart|help|item|seller|location|current|shipping|bid|buy|ends?|time|watch|share|description|details|\$)/i;

// Best guess at what you'd fill in, from the text of a ShopGoodwill item page
// (select all, copy, paste) or from a link. Everything can be corrected.
export function parseListingText(text: string, now = Date.now()): ParsedListing {
  const url = text.match(/https?:\/\/(?:www\.)?shopgoodwill\.com\/item\/\d+[^\s]*/i)?.[0] ?? null;
  const id =
    url?.match(/\/item\/(\d+)/)?.[1] ??
    text.match(/Item\s*(?:#|No\.?|Number|ID)\s*:?\s*(\d{5,})/i)?.[1] ??
    null;

  const price = text.match(/(?:Current\s*(?:Price|Bid)|Minimum\s*Bid|Starting\s*Bid|High\s*Bid)\s*:?\s*\$\s*([\d,]+(?:\.\d{2})?)/i);
  const buyNow = text.match(/Buy\s*(?:It\s*)?Now\s*(?:Price)?\s*(?:for)?\s*:?\s*\$\s*([\d,]+(?:\.\d{2})?)/i);
  const shipping = text.match(
    /Shipping(?:\s*(?:&|and)\s*Handling)?(?:\s*(?:Cost|Price|Charge))?\s*:?\s*\$\s*([\d,]+(?:\.\d{2})?)/i,
  );

  const isbns = new Set<string>();
  for (const m of Array.from(text.matchAll(/\b(?:97[89][-\s]?)?(?:\d[-\s]?){9}[\dXx]\b/g))) {
    const isbn = toIsbn13(m[0]);
    if (isbn) isbns.add(isbn);
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 8 && l.length <= 200 && /[a-z]/i.test(l) && !/https?:/i.test(l) && !NOT_A_TITLE.test(l));
  const title = lines[0] ?? null;

  return {
    id,
    url: url ?? (id ? `https://shopgoodwill.com/item/${id}` : null),
    title,
    currentPrice: price ? money(price[1]) : buyNow ? money(buyNow[1]) : null,
    buyNow: !price && Boolean(buyNow),
    shipping: shipping ? money(shipping[1]) : null,
    endsAt: parseEnd(text, now),
    itemCount: parseCount(text) ?? (title ? parseCount(title) : null),
    isbns: Array.from(isbns),
  };
}

// ---- Links -----------------------------------------------------------------

export function amazonUrl(book: BookLookup): string | null {
  if (book.asin) return `https://www.amazon.com/dp/${book.asin}?aod=1`;
  return null;
}

export function ebaySoldUrl(book: BookLookup): string {
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(book.isbn13 ?? book.query)}&LH_Sold=1&LH_Complete=1`;
}
