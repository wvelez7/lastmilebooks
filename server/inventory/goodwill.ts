import {
  DEFAULT_GOODWILL_SETTINGS,
  goodwillSettingsSchema,
  MAX_LOOKUPS_PER_LISTING,
} from "@shared/goodwill";
import type { BookLookup, GoodwillInput, GoodwillListing, GoodwillSettings, SellingCosts } from "@shared/goodwill";
import { inventoryStore } from "./store";
import * as amazon from "./amazon";
import * as ebay from "./ebay";
import * as profit from "./profit";
import { getScanSettings } from "./listings";
import { suggestedAmazonPrice } from "@shared/listing";

// ShopGoodwill buying helper (/#/goodwill). Never contacts ShopGoodwill: its
// terms of use forbid automated access, so listings are pasted in by hand.
// Only Amazon (SP-API) and eBay (Browse API) are asked about the books, one
// book at a time, and answers are kept for a day.

const LISTINGS_KEY = "goodwill.listings";
const SETTINGS_KEY = "goodwill.settings";
const CACHE_KEY = "goodwill.cache";
const CACHE_MS = 24 * 60 * 60 * 1000;
const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;

function load<T>(key: string, fallback: T): T {
  try {
    const raw = inventoryStore.getState(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function listListings(): GoodwillListing[] {
  return load<GoodwillListing[]>(LISTINGS_KEY, []);
}

function saveListings(listings: GoodwillListing[]): void {
  inventoryStore.setState(LISTINGS_KEY, JSON.stringify(listings));
}

function update(id: string, change: (l: GoodwillListing) => GoodwillListing | null): GoodwillListing | null {
  let result: GoodwillListing | null = null;
  const next = listListings().flatMap((l) => {
    if (l.id !== id) return [l];
    result = change(l);
    return result ? [result] : [];
  });
  saveListings(next);
  return result;
}

export function getSettings(): GoodwillSettings {
  try {
    return goodwillSettingsSchema.parse({ ...DEFAULT_GOODWILL_SETTINGS, ...load(SETTINGS_KEY, {}) });
  } catch {
    return DEFAULT_GOODWILL_SETTINGS;
  }
}

export function saveSettings(s: GoodwillSettings): void {
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(s));
}

// Same numbers /#/profit uses: its postage settings, and supplies from
// /#/supplies unless a per-order figure was typed in there.
export function sellingCosts(): SellingCosts {
  const s = profit.getSettings();
  return {
    scan: getScanSettings(),
    amazonPostage: s.amazonPostage,
    ebayPostage: s.ebayPostage,
    suppliesPerOrder: s.suppliesPerOrder ?? profit.suppliesCostPerOrder() ?? 0,
  };
}

export function marketsAvailable() {
  return { amazon: amazon.amazonConfigured(), ebay: ebay.ebayAppConfigured() };
}

// ---- Adding and changing listings -----------------------------------------

function queries(input: GoodwillInput): { query: string; by: "isbn" | "title" }[] {
  return [
    ...input.isbns.map((q) => ({ query: q, by: "isbn" as const })),
    ...input.titles.map((q) => ({ query: q, by: "title" as const })),
  ].slice(0, MAX_LOOKUPS_PER_LISTING);
}

export function addListing(id: string | null, input: GoodwillInput): GoodwillListing {
  const listing: GoodwillListing = {
    ...input,
    id: id ?? `m${Date.now().toString(36)}`,
    addedAt: new Date().toISOString(),
    books: [],
    status: "waiting",
  };
  const rest = listListings().filter((l) => l.id !== listing.id);
  saveListings([listing, ...rest]);
  queueLookups();
  return listing;
}

export function editListing(id: string, input: GoodwillInput): GoodwillListing | null {
  const result = update(id, (l) => {
    const wanted = new Set(queries(input).map((q) => q.query));
    const books = l.books.filter((b) => wanted.has(b.query));
    const done = books.length === wanted.size;
    return { ...l, ...input, books, status: done ? "done" : "waiting" };
  });
  queueLookups();
  return result;
}

export function deleteListing(id: string): boolean {
  const all = listListings();
  const kept = all.filter((l) => l.id !== id);
  saveListings(kept);
  return kept.length < all.length;
}

export function clearEnded(): number {
  const now = Date.now();
  const all = listListings();
  const kept = all.filter((l) => !l.endsAt || Date.parse(l.endsAt) > now);
  saveListings(kept);
  return all.length - kept.length;
}

export function recheck(id: string): GoodwillListing | null {
  const listing = listListings().find((l) => l.id === id);
  if (!listing) return null;
  const cache = load<Record<string, BookLookup>>(CACHE_KEY, {});
  for (const q of queries(listing)) delete cache[q.query];
  inventoryStore.setState(CACHE_KEY, JSON.stringify(cache));
  const result = update(id, (l) => ({ ...l, books: [], status: "waiting" }));
  queueLookups();
  return result;
}

// ---- Looking books up -----------------------------------------------------

async function lookupBook(query: string, by: "isbn" | "title"): Promise<BookLookup> {
  const result: BookLookup = {
    query,
    by,
    isbn13: by === "isbn" ? query : null,
    title: by === "title" ? query : null,
    asin: null,
    imageUrl: null,
    salesRank: null,
    amazonPrice: null,
    amazonUsedOffers: 0,
    restriction: null,
    ebayPrice: null,
    ebayShipping: null,
    ebayListings: 0,
    error: null,
    checkedAt: new Date().toISOString(),
  };
  const errors: string[] = [];
  const { amazon: amazonOn, ebay: ebayOn } = marketsAvailable();

  if (by === "title" && amazonOn) {
    try {
      result.isbn13 = await amazon.findIsbnByTitle(query);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  const isbn = result.isbn13;
  await Promise.all([
    (async () => {
      if (!isbn || !amazonOn) return;
      try {
        const book = await amazon.lookupBook(isbn);
        if (!book) return;
        result.asin = book.asin;
        result.title = book.title || result.title;
        result.imageUrl = book.imageUrl;
        result.salesRank = book.salesRank;
        result.amazonPrice = suggestedAmazonPrice(book, getScanSettings());
        result.amazonUsedOffers = book.usedOffers;
        result.restriction = book.restriction;
      } catch (e) {
        errors.push((e as Error).message);
      }
    })(),
    (async () => {
      if (!isbn || !ebayOn) return;
      try {
        const offers = await ebay.searchMarket(isbn, 20);
        result.ebayListings = offers.length;
        if (offers[0]) {
          result.ebayPrice = offers[0].price;
          result.ebayShipping = offers[0].shipping;
          if (!result.title) result.title = offers[0].title;
        }
      } catch (e) {
        errors.push((e as Error).message);
      }
    })(),
  ]);
  if (!amazonOn && !ebayOn) errors.push("Amazon and eBay aren't connected on this server");
  else if (by === "title" && !amazonOn) errors.push("Finding a book by title needs Amazon connected");
  else if (by === "title" && !isbn && !errors.length) errors.push("No matching book found on Amazon");
  result.error = errors.length ? errors.join("; ") : null;
  return result;
}

async function cachedLookup(query: string, by: "isbn" | "title"): Promise<BookLookup> {
  const cache = load<Record<string, BookLookup>>(CACHE_KEY, {});
  const hit = cache[query];
  if (hit && !hit.error && Date.now() - Date.parse(hit.checkedAt) < CACHE_MS) return hit;
  const fresh = await lookupBook(query, by);
  const now = Date.now();
  const next = load<Record<string, BookLookup>>(CACHE_KEY, {});
  for (const [k, v] of Object.entries(next)) if (now - Date.parse(v.checkedAt) > CACHE_MS) delete next[k];
  next[query] = fresh;
  inventoryStore.setState(CACHE_KEY, JSON.stringify(next));
  return fresh;
}

let running = false;

// One listing, one book at a time. The Amazon price call already waits 2s
// between calls (its rate limit), so this stays slow and polite.
export function queueLookups(): void {
  if (running) return;
  running = true;
  void (async () => {
    try {
      for (;;) {
        const next = listListings().find((l) => l.status !== "done");
        if (!next) break;
        update(next.id, (l) => ({ ...l, status: "checking" }));
        for (const q of queries(next)) {
          const current = listListings().find((l) => l.id === next.id);
          if (!current) break; // deleted while checking
          if (!queries(current).some((c) => c.query === q.query)) continue; // edited away
          if (current.books.some((b) => b.query === q.query)) continue;
          const book = await cachedLookup(q.query, q.by);
          update(next.id, (l) => ({ ...l, books: [...l.books.filter((b) => b.query !== q.query), book] }));
        }
        update(next.id, (l) => {
          const done = queries(l).every((q) => l.books.some((b) => b.query === q.query));
          return { ...l, status: done ? "done" : "waiting" };
        });
      }
    } catch (e) {
      inventoryStore.log("error", `ShopGoodwill lookups stopped: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  })();
}

// Listings that ended over a week ago are dropped; anything left mid-check
// when the server restarted is picked up again.
export function startGoodwill(): void {
  const cutoff = Date.now() - KEEP_ENDED_MS;
  const all = listListings();
  const kept = all
    .filter((l) => !l.endsAt || Date.parse(l.endsAt) > cutoff)
    .map((l) => (l.status === "checking" ? { ...l, status: "waiting" as const } : l));
  saveListings(kept);
  queueLookups();
}
