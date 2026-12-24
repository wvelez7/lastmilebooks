// Which eBay listing and which Amazon listing are the same copy of a book. The
// sale sync can only take down listings that are linked in inventory_items, so
// books listed on both outside this app are found and linked here, before every
// check for sales.
import { eq } from "drizzle-orm";
import { ebayListings, repricerListings } from "@shared/schema";
import type { InventoryItem } from "@shared/schema";
import { toIsbn13 } from "@shared/profit";
import { normalizeCondition } from "@shared/repricer";
import { db } from "../storage";
import { ebayCondition } from "./ebayRepricer";
import { matchCrossListed } from "./profit";
import { inventoryStore } from "./store";

const UNLINKED_KEY = "unlinked_pairs"; // pairs taken apart with "Stop syncing"

interface Listing {
  id: string; // eBay item ID or Amazon SKU
  sku: string | null;
  title: string;
  isbn: string | null;
  condition: string | null;
  quantity: number;
}

function onEbay(): Listing[] {
  return db.select().from(ebayListings).all()
    .filter((l) => l.quantity > 0)
    .map((l) => ({
      id: l.itemId, sku: l.sku, title: l.title, quantity: l.quantity,
      isbn: l.isbn ?? toIsbn13(l.sku ?? ""), condition: ebayCondition(l.condition),
    }));
}

// Books you ship yourself; Amazon counts FBA stock itself.
function onAmazon(): Listing[] {
  return db.select().from(repricerListings).where(eq(repricerListings.active, true)).all()
    .filter((l) => !l.fba && l.quantity > 0)
    .map((l) => ({
      id: l.sku, sku: l.sku, title: l.title, quantity: l.quantity,
      isbn: toIsbn13(l.asin) ?? toIsbn13(l.sku), condition: normalizeCondition(l.condition),
    }));
}

const pairKey = (amazon: string, ebay: string) => `${amazon}|${ebay}`;

function unlinkedPairs(): Set<string> {
  try {
    return new Set(JSON.parse(inventoryStore.getState(UNLINKED_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

// Called when a book is taken out of the sync, so it isn't linked straight back.
export function rememberUnlinked(item: InventoryItem): void {
  if (!item.amazonSku || !item.ebayItemId) return;
  const pairs = unlinkedPairs().add(pairKey(item.amazonSku, item.ebayItemId));
  inventoryStore.setState(UNLINKED_KEY, JSON.stringify(Array.from(pairs)));
}

// Same SKU, or the same ISBN and condition when that fits only one listing on
// each side. With two copies in the same condition there's no telling which
// one is which, so those are left for possibleCopies to warn about.
// Exported for testing.
export function samePairs(
  amazon: Listing[],
  ebay: Listing[],
  links: { amazon: string; ebay: string }[],
): { amazon: string; ebay: string }[] {
  const pairs = matchCrossListed(
    amazon.map((a) => ({ sku: a.id, isbn: null })),
    ebay.map((e) => ({ itemId: e.id, sku: e.sku, isbn: null })),
    links,
  );
  const group = (list: Listing[], used: Set<string>) => {
    const out = new Map<string, Listing[]>();
    for (const l of list) {
      if (used.has(l.id) || !l.isbn || !l.condition) continue;
      const key = `${l.isbn}|${l.condition}`;
      out.set(key, [...(out.get(key) ?? []), l]);
    }
    return out;
  };
  const ebayGroups = group(ebay, new Set(pairs.map((p) => p.ebay)));
  for (const [key, mine] of Array.from(group(amazon, new Set(pairs.map((p) => p.amazon))))) {
    const theirs = ebayGroups.get(key) ?? [];
    if (mine.length === 1 && theirs.length === 1) pairs.push({ amazon: mine[0].id, ebay: theirs[0].id });
  }
  return pairs;
}

// Links every book that's on both and isn't linked yet. Returns how many.
export function linkCrossListed(): number {
  const amazon = new Map(onAmazon().map((l) => [l.id, l]));
  const ebay = new Map(onEbay().map((l) => [l.id, l]));
  const items = inventoryStore.listItems();
  const linked = items.filter((i) => i.amazonSku && i.ebayItemId).map((i) => ({ amazon: i.amazonSku!, ebay: i.ebayItemId! }));
  const done = new Set(linked.map((l) => pairKey(l.amazon, l.ebay)));
  const skip = unlinkedPairs();
  let added = 0;
  for (const pair of samePairs(Array.from(amazon.values()), Array.from(ebay.values()), linked)) {
    const key = pairKey(pair.amazon, pair.ebay);
    if (done.has(key) || skip.has(key)) continue;
    const a = amazon.get(pair.amazon)!;
    const e = ebay.get(pair.ebay)!;
    const row = inventoryStore.getByAmazonSku(a.id) ?? inventoryStore.getBySku(a.id);
    const other = inventoryStore.getByEbayItem(e.id) ?? (e.sku ? inventoryStore.getBySku(e.sku) : undefined);
    const keep = row ?? other;
    const merge = row && other && row.id !== other.id ? other : undefined;
    if (keep?.fba || merge?.fba) continue;
    // Still linked to a different listing that's for sale: leave it be.
    if (keep?.amazonSku && keep.amazonSku !== a.id && amazon.has(keep.amazonSku)) continue;
    if (keep?.ebayItemId && keep.ebayItemId !== e.id && ebay.has(keep.ebayItemId)) continue;
    if (merge) {
      if (merge.amazonSku && merge.amazonSku !== a.id) continue;
      if (merge.whatnotVariantId && keep!.whatnotVariantId) continue;
      if (merge.abebooksSku && keep!.abebooksSku) continue;
    }
    db.transaction(() => {
      if (merge) inventoryStore.deleteItem(merge.id);
      // The lowest count anyone shows, so a copy is never sold twice.
      const quantity = keep
        ? Math.min(keep.quantity, merge?.quantity ?? Infinity)
        : Math.min(a.quantity, e.quantity);
      inventoryStore.upsert({
        sku: keep?.sku ?? a.id,
        title: keep?.title ?? e.title,
        quantity,
        amazonSku: a.id,
        ebayItemId: e.id,
        ...(merge?.whatnotVariantId ? { whatnotVariantId: merge.whatnotVariantId } : {}),
        ...(merge?.abebooksSku ? { abebooksSku: merge.abebooksSku } : {}),
      });
    });
    added++;
  }
  if (added) {
    inventoryStore.log("info", `Linked ${added} ${added === 1 ? "book" : "books"} listed on both Amazon and eBay: a sale on one now takes down the other`);
  }
  return added;
}

// Listings on the other marketplace that may be the copy that just sold, when
// the sold one isn't linked to any: same ISBN and not a different condition.
export function possibleCopies(soldOn: "amazon" | "ebay", listingId: string | null | undefined, sku: string | null | undefined): Listing[] {
  const items = inventoryStore.listItems();
  if (soldOn === "amazon") {
    const row = db.select().from(repricerListings).where(eq(repricerListings.sku, listingId ?? sku ?? "")).get();
    const isbn = toIsbn13(row?.asin ?? "") ?? toIsbn13(sku ?? "");
    const condition = normalizeCondition(row?.condition);
    const linked = new Set(items.filter((i) => i.amazonSku).map((i) => i.ebayItemId));
    return isbn ? onEbay().filter((l) => l.isbn === isbn && !linked.has(l.id) && (!condition || !l.condition || l.condition === condition)) : [];
  }
  const row = db.select().from(ebayListings).where(eq(ebayListings.itemId, listingId ?? "")).get();
  const isbn = row?.isbn ?? toIsbn13(sku ?? "");
  const condition = ebayCondition(row?.condition);
  const linked = new Set(items.filter((i) => i.ebayItemId).map((i) => i.amazonSku));
  return isbn ? onAmazon().filter((l) => l.isbn === isbn && !linked.has(l.id) && (!condition || !l.condition || l.condition === condition)) : [];
}

// Everything for sale on eBay and Amazon, grouped by which listings are linked,
// for putting a book on Whatnot. "unsure" is an unlinked listing on the other
// marketplace that may be the same copy: a sale there couldn't take this down.
export interface LinkedCopy {
  item: InventoryItem | undefined;
  ebay: Listing | null;
  amazon: Listing | null;
  unsure: string | null;
}

export function linkedCopies(): LinkedCopy[] {
  const items = inventoryStore.listItems();
  const byEbay = new Map(items.filter((i) => i.ebayItemId).map((i) => [i.ebayItemId!, i]));
  const byAmazon = new Map(items.filter((i) => i.amazonSku).map((i) => [i.amazonSku!, i]));
  const ebay = onEbay();
  const amazon = onAmazon();
  const amazonById = new Map(amazon.map((l) => [l.id, l]));
  const used = new Set<string>();
  const copies: LinkedCopy[] = ebay.map((e) => {
    const item = byEbay.get(e.id);
    const a = (item?.amazonSku && amazonById.get(item.amazonSku)) || null;
    if (a) used.add(a.id);
    return { item, ebay: e, amazon: a, unsure: null };
  });
  for (const a of amazon) if (!used.has(a.id)) copies.push({ item: byAmazon.get(a.id), ebay: null, amazon: a, unsure: null });

  const single = (side: "ebay" | "amazon", other: "ebay" | "amazon") => {
    const out = new Map<string, Listing[]>();
    for (const c of copies) {
      const l = c[side];
      if (l?.isbn && !c[other]) out.set(l.isbn, [...(out.get(l.isbn) ?? []), l]);
    }
    return out;
  };
  const loneEbay = single("ebay", "amazon");
  const loneAmazon = single("amazon", "ebay");
  const apart = unlinkedPairs();
  for (const c of copies) {
    if (c.ebay && c.amazon) continue;
    const mine = (c.ebay ?? c.amazon)!;
    const twin = ((c.ebay ? loneAmazon : loneEbay).get(mine.isbn ?? "") ?? []).find(
      (l) =>
        (!l.condition || !mine.condition || l.condition === mine.condition) &&
        !apart.has(c.ebay ? pairKey(l.id, mine.id) : pairKey(mine.id, l.id)),
    );
    if (twin) c.unsure = `${c.ebay ? "Amazon SKU" : "eBay item"} ${twin.id}`;
  }
  return copies;
}

// Keeps the admin pages right between refreshes of the marketplaces' lists.
export function noteQuantity(platform: "amazon" | "ebay", id: string, quantity: number): void {
  if (platform === "ebay") db.update(ebayListings).set({ quantity }).where(eq(ebayListings.itemId, id)).run();
  else db.update(repricerListings).set({ quantity, ...(quantity === 0 ? { active: false } : {}) }).where(eq(repricerListings.sku, id)).run();
}
