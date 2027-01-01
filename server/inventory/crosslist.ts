// "List on eBay" on the inventory page: puts a book that's only on Amazon on
// eBay as well, under the same SKU, and links the two so a sale on one takes
// down the other.
import { and, eq, gt, or } from "drizzle-orm";
import { ebayListings, repricerListings } from "@shared/schema";
import type { CrosslistPreview } from "@shared/inventoryMarket";
import { BOOK_CONDITIONS } from "@shared/listing";
import { toIsbn13 } from "@shared/profit";
import { cleanNoteForEbay } from "@shared/selling";
import { db } from "../storage";
import * as amazon from "./amazon";
import * as ebay from "./ebay";
import * as listings from "./listings";
import { getPrefs } from "./selling";
import { inventoryStore } from "./store";
import { hasPendingPush, pushQuantity } from "./sync";

interface Book {
  sku: string;
  asin: string;
  isbn13: string;
  title: string;
  condition: (typeof BOOK_CONDITIONS)[number];
  note: string;
  quantity: number;
  amazonPrice: number;
}

// Read live from Amazon: our own list can be an hour old, and the book may
// have sold since.
async function readBook(sku: string): Promise<Book> {
  if (!ebay.ebayConnected()) throw new Error("Connect eBay at the top of this page first");
  if (!ebay.ebayListingConfigured()) throw new Error("eBay listing isn't set up (EBAY_POSTAL_CODE)");
  if (!amazon.amazonListingConfigured()) throw new Error("Amazon listing isn't set up (AMAZON_SELLER_ID)");
  const row = db.select().from(repricerListings).where(eq(repricerListings.sku, sku)).get();
  if (!row?.active || row.fba) throw new Error("Not one of the active Amazon listings you ship yourself");

  const item = inventoryStore.getByAmazonSku(sku) ?? inventoryStore.getBySku(sku);
  const live = db.select().from(ebayListings)
    .where(and(gt(ebayListings.quantity, 0), or(eq(ebayListings.sku, sku), eq(ebayListings.itemId, item?.ebayItemId ?? ""))))
    .get();
  if (live) throw new Error(`Already on eBay (item ${live.itemId})`);
  if (item?.fba) throw new Error("Amazon ships this book, so it can't be listed from here");
  if (item && hasPendingPush(item.id)) throw new Error("This book's quantity is still being updated on another marketplace. Try again in a few minutes.");
  if (item?.quantity === 0) {
    throw new Error('The sale sync has this book as sold out. If you have another copy, set its quantity under "Sale sync links" first.');
  }

  const offer = await amazon.getOfferDetails(sku);
  if (offer.quantity === null) throw new Error("Amazon didn't say how many you have, so it wasn't listed");
  const quantity = Math.min(offer.quantity, item?.quantity ?? Infinity);
  if (quantity < 1) throw new Error("Amazon shows none left, so it may have just sold");
  const condition = BOOK_CONDITIONS.find((c) => c.amazon === offer.conditionType)
    ?? (offer.conditionType === null ? BOOK_CONDITIONS.find((c) => c.value === row.condition) : undefined);
  if (!condition) throw new Error(`Amazon has it as "${(offer.conditionType ?? row.condition ?? "unknown").replace(/_/g, " ")}", which has no matching eBay book condition`);
  const isbn13 = toIsbn13(row.asin) ?? toIsbn13(sku) ?? (await amazon.isbnForAsin(row.asin));
  if (!isbn13) throw new Error("Amazon has no ISBN for this book, and eBay needs one to fill in its details. List it on eBay by hand.");
  return {
    sku, asin: row.asin, isbn13, title: row.title, condition, quantity, amazonPrice: row.price,
    note: getPrefs().cleanEbayNotes ? cleanNoteForEbay(offer.note) : offer.note,
  };
}

export async function previewCrosslist(sku: string): Promise<CrosslistPreview> {
  const book = await readBook(sku);
  // Only a guide for the price, so a failed search doesn't get in the way.
  const lowest = await ebay.searchMarket(book.isbn13, 1).then((m) => m[0] ?? null, () => null);
  return {
    isbn13: book.isbn13,
    condition: book.condition.label,
    note: book.condition.ebayId === 1000 ? "" : book.note, // eBay takes no note on new books
    quantity: book.quantity,
    price: book.amazonPrice,
    ebayLowest: lowest && { price: lowest.price, shipping: lowest.shipping, condition: lowest.condition, url: lowest.url },
  };
}

const busy = new Set<string>();

export async function crosslistToEbay(sku: string, price: number, by: string): Promise<{ itemId: string; url: string }> {
  if (busy.has(sku)) throw new Error("Already listing this book");
  busy.add(sku);
  try {
    const book = await readBook(sku);
    const existing = inventoryStore.getByAmazonSku(sku) ?? inventoryStore.getBySku(sku);
    // Saved before eBay is asked, so an Amazon sale in the meantime is counted.
    const item = inventoryStore.upsert({
      sku: existing?.sku ?? sku,
      title: existing?.title ?? book.title,
      quantity: book.quantity,
      amazonSku: sku,
    });
    let created: Awaited<ReturnType<typeof ebay.createListing>>;
    try {
      created = await ebay.createListing({
        sku,
        isbn13: book.isbn13,
        title: book.title,
        conditionId: book.condition.ebayId,
        note: book.note,
        price,
        quantity: book.quantity,
        amazonPhoto: () => amazon.coverPhoto(book.asin, book.isbn13),
        bookDetails: () => amazon.bookDetails(book.asin, book.isbn13),
      });
    } catch (e) {
      inventoryStore.log("error", `eBay listing failed: ${(e as Error).message}`, sku);
      throw e;
    }
    const url = `https://www.ebay.com/itm/${created.itemId}`;
    const now = inventoryStore.getById(item.id) ?? item;
    const linked = inventoryStore.upsert({ sku: now.sku, title: now.title, quantity: now.quantity, amazonSku: sku, ebayItemId: created.itemId });
    listings.addListing({
      itemId: created.itemId, sku, title: book.title, isbn: book.isbn13, price, quantity: linked.quantity,
      condition: book.condition.label, url,
    });
    inventoryStore.log("info", `Cross-listed to eBay at $${price.toFixed(2)} by ${by} (item ${created.itemId})`, sku);
    if (linked.quantity !== book.quantity) {
      await pushQuantity(linked, "amazon");
      if (linked.quantity === 0) throw new Error("The book sold while it was being listed, so it was taken off eBay again");
    }
    return { itemId: created.itemId, url };
  } finally {
    busy.delete(sku);
  }
}
