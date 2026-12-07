import { ebayListings, ebayRepricer, repricerListings } from "@shared/schema";
import type { InventoryItem } from "@shared/schema";
import type { InventoryItemWithMarket, LowestOffer } from "@shared/inventoryMarket";
import { eq } from "drizzle-orm";
import { db } from "../storage";
import { getSettings as ebayRepricerSettings } from "./ebayRepricer";

// Adds listing date, prices and the cheapest competing copy to each inventory
// book, from what the eBay listing refresh and the two repricers stored.

const round = (n: number) => Math.round(n * 100) / 100;

function earliest(...dates: (string | null | undefined)[]): string | null {
  const known = dates.filter((d): d is string => Boolean(d) && !Number.isNaN(Date.parse(d!)));
  if (known.length === 0) return null;
  return known.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
}

function latest(...dates: (string | null | undefined)[]): string | null {
  const known = dates.filter((d): d is string => Boolean(d));
  return known.length ? known.reduce((a, b) => (a >= b ? a : b)) : null;
}

export function withMarket(items: InventoryItem[]): InventoryItemWithMarket[] {
  const listings = new Map(db.select().from(ebayListings).all().map((l) => [l.itemId, l]));
  const ebayChecks = new Map(db.select().from(ebayRepricer).all().map((r) => [r.itemId, r]));
  const amazonRows = new Map(
    db.select().from(repricerListings).where(eq(repricerListings.active, true)).all().map((r) => [r.sku, r]),
  );
  const shippingEstimate = ebayRepricerSettings().shippingEstimate;

  return items.map((item) => {
    const listing = item.ebayItemId ? listings.get(item.ebayItemId) : undefined;
    const check = item.ebayItemId ? ebayChecks.get(item.ebayItemId) : undefined;
    const amazon = amazonRows.get(item.amazonSku ?? item.sku);

    const offers: LowestOffer[] = [];
    if (check?.ebayPrice != null) {
      offers.push({ price: check.ebayPrice, where: "eBay", label: check.ebayLabel, url: check.ebayUrl });
    }
    if (check?.amazonPrice != null) {
      offers.push({ price: check.amazonPrice, where: "Amazon", label: check.amazonLabel, url: null });
    }
    if (amazon?.competitorPrice != null) {
      offers.push({ price: amazon.competitorPrice, where: "Amazon", label: amazon.competitorLabel, url: null });
    }
    const lowest = offers.length ? offers.reduce((a, b) => (b.price < a.price ? b : a)) : null;

    const ebayPrice = listing?.price ?? null;
    const ebayShipping = listing?.shipping ?? null;
    return {
      ...item,
      market: {
        listedAt: earliest(listing?.startedAt, amazon?.openedAt),
        ebayPrice,
        ebayShipping,
        amazonPrice: amazon?.price ?? null,
        ebayTotal: ebayPrice == null ? null : round(ebayPrice + (ebayShipping ?? shippingEstimate)),
        lowest: lowest && { ...lowest, price: round(lowest.price) },
        checkedAt: latest(check?.checkedAt, amazon?.checkedAt),
      },
    };
  });
}
