import { toIsbn13 } from "@shared/profit";
import { effectiveMin, wantedPrice } from "@shared/ebayRepricer";
import { effectiveMinMax, lowestSellerPrice } from "@shared/repricer";
import type { AmazonSide, EbaySide, InventoryListing, InventoryListingsResponse, LowestOffer, MatchResult } from "@shared/inventoryMarket";
import { matchMin, matchPrice } from "@shared/inventoryMarket";
import { isbn10 } from "./ebayRepricer";
import { db } from "../storage";
import { ebayListings } from "@shared/schema";
import { inventoryStore } from "./store";
import * as ebayRepricer from "./ebayRepricer";
import * as repricer from "./repricer";
import { matchCrossListed } from "./profit";
import { listingStatus as ebayListingStatus } from "./listings";

// Every book listed on eBay or Amazon (self-shipped), one line per book, for the
// inventory page: prices, the repricers' min/max, links, and the cheapest other
// copy either repricer found.

const round = (n: number) => Math.round(n * 100) / 100;

function earliest(...dates: (string | null | undefined)[]): string | null {
  const known = dates.filter((d): d is string => Boolean(d) && !Number.isNaN(Date.parse(d!)));
  if (known.length === 0) return null;
  return known.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
}

// Amazon's "all offers" view for a book, where the cheapest seller is listed.
const amazonOffersUrl = (asin: string) => `https://www.amazon.com/dp/${encodeURIComponent(asin)}?aod=1`;
// eBay Buy It Now search for the ISBN, cheapest with shipping first, for when
// the repricer didn't keep the cheapest listing's own link.
const ebaySearchUrl = (isbn: string) =>
  `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(isbn)}&LH_BIN=1&_sop=15`;

// The cheapest copy on each marketplace, cheapest first.
function perMarketplace(offers: LowestOffer[]): LowestOffer[] {
  const best = new Map<string, LowestOffer>();
  for (const o of offers) {
    const b = best.get(o.where);
    if (!b || o.price < b.price) best.set(o.where, o);
  }
  return Array.from(best.values()).map((o) => ({ ...o, price: round(o.price) })).sort((a, b) => a.price - b.price);
}

function cheapest(offers: LowestOffer[]): LowestOffer | null {
  if (offers.length === 0) return null;
  const best = offers.reduce((a, b) => (b.price < a.price ? b : a));
  return { ...best, price: round(best.price) };
}

// A book on more than one line means a second listing of it on eBay or Amazon
// (one line already covers an eBay and an Amazon listing of the same copy).
export function markSameBook(listings: InventoryListing[]): void {
  const count = new Map<string, number>();
  for (const l of listings) if (l.bookKey) count.set(l.bookKey, (count.get(l.bookKey) ?? 0) + 1);
  for (const l of listings) l.sameBook = l.bookKey ? (count.get(l.bookKey) ?? 1) - 1 : 0;
}

export function listInventory(): InventoryListingsResponse {
  const now = Date.now();
  const ebaySettings = ebayRepricer.getSettings();
  const amazonSettings = repricer.getSettings();
  const startedAt = new Map(
    db.select({ itemId: ebayListings.itemId, startedAt: ebayListings.startedAt }).from(ebayListings).all().map((r) => [r.itemId, r.startedAt]),
  );

  const ebayRows = ebayRepricer.listListings(); // in stock only
  const amazonRows = repricer.listListings(); // active, self-shipped

  const pairs = matchCrossListed(
    amazonRows.map((l) => ({ sku: l.sku, isbn: toIsbn13(l.asin) ?? toIsbn13(l.sku) })),
    ebayRows.map((l) => ({ itemId: l.itemId, sku: l.sku, isbn: l.isbn ?? (l.sku ? toIsbn13(l.sku) : null) })),
    inventoryStore
      .listItems()
      .filter((i) => i.amazonSku && i.ebayItemId)
      .map((i) => ({ amazon: i.amazonSku!, ebay: i.ebayItemId! })),
  );
  const amazonFor = new Map(pairs.map((p) => [p.ebay, p.amazon]));
  const paired = new Set(pairs.map((p) => p.amazon));
  const amazonBySku = new Map(amazonRows.map((a) => [a.sku, a]));

  const toAmazon = (a: (typeof amazonRows)[number]): { side: AmazonSide; offers: LowestOffer[] } => {
    const range = effectiveMinMax(a, amazonSettings, now);
    const offers: LowestOffer[] = [];
    if (a.competitorPrice !== null) {
      offers.push({ price: a.competitorPrice, where: "Amazon", label: a.competitorLabel, url: amazonOffersUrl(a.asin) });
    }
    return {
      side: {
        sku: a.sku,
        asin: a.asin,
        url: `https://www.amazon.com/dp/${encodeURIComponent(a.asin)}`,
        price: a.price,
        total: round(a.price + (a.myShipping ?? amazonSettings.myShipping)),
        quantity: a.quantity,
        min: round(range.min),
        max: round(range.max),
        minMaxSource: range.source,
        matchPrice: lowestSellerPrice(a, amazonSettings),
        allowedMin: a.amazonMin,
        allowedMax: a.amazonMax,
        hasBuyBox: a.hasBuyBox,
        buyBoxPrice: a.buyBoxPrice,
        listedAt: a.openedAt,
        status: a.status,
        checkedAt: a.checkedAt,
      },
      offers,
    };
  };

  const listings: InventoryListing[] = [];
  for (const e of ebayRows) {
    const min = effectiveMin(e, ebaySettings);
    const ebay: EbaySide = {
      itemId: e.itemId,
      sku: e.sku,
      url: e.url ?? `https://www.ebay.com/itm/${e.itemId}`,
      price: e.price,
      shipping: e.shipping,
      total: round(e.price + (e.shipping ?? ebaySettings.shippingEstimate)),
      quantity: e.quantity,
      min: round(min.min),
      minSource: min.source,
      max: null,
      matchPrice: wantedPrice(e, ebaySettings),
      listedAt: startedAt.get(e.itemId) ?? null,
      status: e.status,
      checkedAt: e.checkedAt,
    };
    const offers: LowestOffer[] = [];
    const amazonSku = amazonFor.get(e.itemId);
    const a = amazonSku ? amazonBySku.get(amazonSku) : undefined;
    // The eBay repricer looks Amazon up by the ISBN-10, which is the book's ASIN.
    const asin = a?.asin ?? (e.isbn ? isbn10(e.isbn) : null);
    if (e.ebayPrice !== null) {
      offers.push({ price: e.ebayPrice, where: "eBay", label: e.ebayLabel, url: e.ebayUrl ?? (e.isbn ? ebaySearchUrl(e.isbn) : null) });
    }
    if (e.amazonPrice !== null) {
      offers.push({ price: e.amazonPrice, where: "Amazon", label: e.amazonLabel, url: asin ? amazonOffersUrl(asin) : null });
    }
    const amazon = a ? toAmazon(a) : null;
    listings.push({
      key: `ebay:${e.itemId}`,
      title: e.title,
      isbn: e.isbn,
      condition: e.condition,
      imageUrl: e.imageUrl ?? a?.imageUrl ?? null,
      listedAt: earliest(ebay.listedAt, amazon?.side.listedAt),
      ebay,
      amazon: amazon?.side ?? null,
      lowest: cheapest([...offers, ...(amazon?.offers ?? [])]),
      offers: perMarketplace([...offers, ...(amazon?.offers ?? [])]),
      sameBook: 0,
      bookKey: (e.isbn ? toIsbn13(e.isbn) : null) ?? a?.asin ?? e.isbn ?? null,
    });
  }
  for (const a of amazonRows) {
    if (paired.has(a.sku)) continue;
    const amazon = toAmazon(a);
    listings.push({
      key: `amazon:${a.sku}`,
      title: a.title,
      isbn: toIsbn13(a.asin) ?? toIsbn13(a.sku),
      condition: a.condition,
      imageUrl: a.imageUrl,
      listedAt: amazon.side.listedAt,
      ebay: null,
      amazon: amazon.side,
      lowest: cheapest(amazon.offers),
      offers: perMarketplace(amazon.offers),
      sameBook: 0,
      bookKey: toIsbn13(a.asin) ?? a.asin,
    });
  }
  markSameBook(listings);

  return {
    listings,
    ebayShippingEstimate: ebaySettings.shippingEstimate,
    ebayAt: ebayListingStatus().refreshedAt,
    amazonAt: repricer.listingsRefreshedAt(),
  };
}

// "Match Lowest Price" for one book: on each marketplace where you're above the
// cheapest other copy, set the price so the buyer pays the same, and bring the
// repricer's min down to $1 under it if the min was in the way.
export async function matchLowest(key: string): Promise<MatchResult[]> {
  const listing = listInventory().listings.find((l) => l.key === key);
  if (!listing) throw new Error("That book isn't listed anymore");
  if (!listing.lowest) throw new Error("No other copies to match");
  const lowest = listing.lowest.price;
  const results: MatchResult[] = [];

  if (listing.ebay) {
    const e = listing.ebay;
    const price = matchPrice(e, lowest);
    if (price !== null) {
      const [r] = await ebayRepricer.applyPrices([{ itemId: e.itemId, price }], "Matched lowest by hand");
      if (!r.ok) {
        results.push({ side: "ebay", ok: false, error: r.error ?? "eBay didn't take the price" });
      } else {
        // A price set this way is the new starting price, like one typed in.
        ebayRepricer.setBasePrice(e.itemId, price);
        const min = matchMin(e.min, price);
        if (min !== null) ebayRepricer.setMin(e.itemId, min);
        results.push({ side: "ebay", ok: true, price, ...(min !== null ? { min } : {}) });
      }
    }
  }

  if (listing.amazon) {
    const a = listing.amazon;
    const price = matchPrice(a, lowest);
    if (price !== null) {
      try {
        await repricer.setPriceByHand(a.sku, price);
        const min = matchMin(a.min, price);
        if (min !== null) repricer.setMinMax(a.sku, min, Math.max(a.max, price));
        results.push({ side: "amazon", ok: true, price, ...(min !== null ? { min } : {}) });
      } catch (err) {
        results.push({ side: "amazon", ok: false, error: (err as Error).message });
      }
    }
  }

  if (results.length === 0) throw new Error("You're already at or below the lowest price");
  return results;
}
