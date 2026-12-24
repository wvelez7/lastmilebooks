// The Whatnot page (/#/whatnot): puts books on Whatnot as Buy It Now, keeps
// them in every upcoming and live show, and takes them off when they sell
// somewhere else (sync.ts calls takeDown).
import { asc, eq } from "drizzle-orm";
import { ebayListings, repricerListings, whatnotListings } from "@shared/schema";
import type { InventoryItem, WhatnotListingRow } from "@shared/schema";
import type { BulkSideName } from "@shared/bulk";
import { bookCondition } from "@shared/listing";
import type { BookCondition } from "@shared/listing";
import { toIsbn13 } from "@shared/profit";
import { normalizeCondition } from "@shared/repricer";
import { cleanNoteForEbay } from "@shared/selling";
import { DEFAULT_WHATNOT_SETTINGS, wholeDollars, whatnotSettingsSchema } from "@shared/whatnot";
import type { WhatnotCandidate, WhatnotOverview, WhatnotSettings } from "@shared/whatnot";
import { db } from "../storage";
import * as amazon from "./amazon";
import * as ebay from "./ebay";
import { getListingPhotos } from "./ebayApp";
import { ebayCondition } from "./ebayRepricer";
import { linkedCopies } from "./links";
import type { LinkedCopy } from "./links";
import { inventoryStore } from "./store";
import { hasPendingPush, pushQuantity } from "./sync";
import * as whatnot from "./whatnot";
import { WhatnotError } from "./whatnot";

const SETTINGS_KEY = "whatnot_settings";
const SHOWS_EVERY_MS = 60_000;
const MAX_ATTEMPTS = 10; // about an hour, waiting longer each time
const CALL_GAP_MS = 200; // half of Whatnot's 10 calls a second, so sale checks still get through

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refused = (e: unknown, ...statuses: number[]) => e instanceof WhatnotError && statuses.includes(e.status);

export function getSettings(): WhatnotSettings {
  try {
    return whatnotSettingsSchema.parse({ ...DEFAULT_WHATNOT_SETTINGS, ...JSON.parse(inventoryStore.getState(SETTINGS_KEY) ?? "") });
  } catch {
    return DEFAULT_WHATNOT_SETTINGS;
  }
}

export function saveSettings(settings: WhatnotSettings): void {
  const shopChanged = settings.shop !== getSettings().shop;
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(settings));
  if (shopChanged) void applyShop(settings.shop);
}

// ---- What's saved ---------------------------------------------------------------

const allRows = () => db.select().from(whatnotListings).orderBy(asc(whatnotListings.title)).all();
const getRow = (productId: string) => db.select().from(whatnotListings).where(eq(whatnotListings.productId, productId)).get();

function patchRow(productId: string, patch: Partial<WhatnotListingRow>): void {
  db.update(whatnotListings).set(patch).where(eq(whatnotListings.productId, productId)).run();
}

function itemFor(row: WhatnotListingRow): InventoryItem | undefined {
  return row.variantId ? inventoryStore.getByWhatnotVariant(row.variantId) : inventoryStore.getBySku(row.sku);
}

const showsOf = (row: WhatnotListingRow): string[] => JSON.parse(row.shows);

function forget(row: WhatnotListingRow): void {
  const item = row.variantId ? inventoryStore.getByWhatnotVariant(row.variantId) : undefined;
  if (item) inventoryStore.upsert({ sku: item.sku, title: item.title, quantity: item.quantity, whatnotVariantId: null });
  db.delete(whatnotListings).where(eq(whatnotListings.productId, row.productId)).run();
}

// ---- Which books can go on Whatnot --------------------------------------------------

function problemWith(c: LinkedCopy): string | null {
  if (c.item?.whatnotVariantId) return "Already on Whatnot";
  if (c.item?.fba) return "Amazon ships this book";
  if (c.item && c.item.quantity < 1) return "The sale sync has it as sold out";
  if (c.unsure) {
    return `May be the same copy as ${c.unsure}, and a sale there couldn't take it off Whatnot. Give both the same SKU and they link by themselves`;
  }
  if (!(c.ebay ?? c.amazon)!.condition) return "Its condition isn't known yet";
  return null;
}

function candidates(): WhatnotCandidate[] {
  const ebayRows = new Map(db.select().from(ebayListings).all().map((l) => [l.itemId, l]));
  const amazonRows = new Map(db.select().from(repricerListings).all().map((l) => [l.sku, l]));
  const starting = new Set(allRows().map((r) => r.sku));
  const out: WhatnotCandidate[] = [];
  for (const c of linkedCopies()) {
    const mine = (c.ebay ?? c.amazon)!;
    const problem = problemWith(c);
    if (problem === "Already on Whatnot" || starting.has(c.item?.sku ?? "")) continue;
    const e = c.ebay && ebayRows.get(c.ebay.id);
    const a = c.amazon && amazonRows.get(c.amazon.id);
    out.push({
      side: c.ebay ? "ebay" : "amazon",
      id: mine.id,
      sku: c.item?.sku ?? mine.sku,
      title: mine.title,
      condition: mine.condition && bookCondition(mine.condition as BookCondition).label,
      quantity: Math.min(c.ebay?.quantity ?? Infinity, c.amazon?.quantity ?? Infinity, c.item?.quantity ?? Infinity),
      imageUrl: e?.imageUrl ?? a?.imageUrl ?? null,
      ebayPrice: e?.price ?? null,
      amazonPrice: a?.price ?? null,
      problem,
    });
  }
  return out;
}

// ---- Shows ----------------------------------------------------------------------

let openShows: { at: number; shows: whatnot.WhatnotShow[] } | null = null;

async function getShows(maxAgeMs = SHOWS_EVERY_MS / 2): Promise<whatnot.WhatnotShow[]> {
  if (!openShows || Date.now() - openShows.at > maxAgeMs) {
    openShows = { at: Date.now(), shows: await whatnot.listOpenShows() };
  }
  return openShows.shows;
}

let packages: { at: number; list: whatnot.PackageSize[] } | null = null;

async function getPackages(): Promise<whatnot.PackageSize[]> {
  if (!packages || Date.now() - packages.at > 60_000) packages = { at: Date.now(), list: await whatnot.listPackageSizes() };
  return packages.list;
}

export async function overview(): Promise<WhatnotOverview> {
  const configured = whatnot.whatnotConfigured();
  let problem: string | null = null;
  let shows: whatnot.WhatnotShow[] = [];
  let sizes: whatnot.PackageSize[] = [];
  if (configured) {
    try {
      [shows, sizes] = await Promise.all([getShows(), getPackages()]);
    } catch (e) {
      problem = (e as Error).message;
    }
  }
  const open = new Set(shows.map((s) => s.id));
  const inShow = new Map<string, number>();
  const listings: WhatnotOverview["listings"] = [];
  for (const row of allRows()) {
    const item = itemFor(row);
    if (item?.quantity === 0 && row.status === "live") continue; // sold on Whatnot
    const mine = showsOf(row).filter((id) => open.has(id));
    if (row.status === "live") for (const id of mine) inShow.set(id, (inShow.get(id) ?? 0) + 1);
    listings.push({
      productId: row.productId, sku: row.sku, title: row.title, price: row.price, imageUrl: row.imageUrl,
      quantity: item?.quantity ?? 0,
      status: row.status as "draft" | "live" | "removing",
      stuck: row.status === "draft" && row.attempts >= MAX_ATTEMPTS,
      shows: mine.length,
      offers: row.offers,
      editUrl: row.editUrl ?? "https://www.whatnot.com/dashboard/inventory",
      error: item ? row.error : "Taken out of the sale sync, so a sale elsewhere won't take it off Whatnot",
    });
  }
  return {
    configured, problem, settings: getSettings(), packages: sizes, listings, candidates: candidates(),
    shows: shows
      .map((s) => ({ id: s.id, title: s.title, live: s.status === "live", startsAt: s.startsAt, url: s.url, books: inShow.get(s.id) ?? 0 }))
      .sort((a, b) => Number(b.live) - Number(a.live) || (a.startsAt ?? "9").localeCompare(b.startsAt ?? "9")),
  };
}

// ---- Listing a book ----------------------------------------------------------------

interface Book {
  copy: LinkedCopy;
  sku: string;
  title: string;
  quantity: number;
  condition: BookCondition;
  description: string;
  images: string[];
}

// Read live from the marketplaces: our own lists can be up to an hour old, and
// the book may have sold since.
async function readBook(side: BulkSideName, id: string): Promise<Book> {
  const copy = linkedCopies().find((c) => c[side]?.id === id);
  if (!copy) throw new Error(`Not for sale on ${side === "ebay" ? "eBay" : "Amazon"} any more`);
  const problem = problemWith(copy);
  if (problem) throw new Error(problem);
  const { item } = copy;
  if (item && hasPendingPush(item.id)) throw new Error("This book's quantity is still being updated on another marketplace. Try again in a few minutes.");

  let quantity = item?.quantity ?? Infinity;
  let condition = (copy.ebay ?? copy.amazon)!.condition as BookCondition;
  let note = "";
  const images: string[] = [];
  if (copy.ebay) {
    if (!ebay.ebayConnected()) throw new Error("Connect eBay on the Inventory page first");
    quantity = Math.min(quantity, await ebay.getLiveQuantity(copy.ebay.id));
    const row = db.select().from(ebayListings).where(eq(ebayListings.itemId, copy.ebay.id)).get();
    condition = (ebayCondition(row?.condition) as BookCondition | null) ?? condition;
    images.push(...(await getListingPhotos(copy.ebay.id).catch(() => [])));
    if (!images.length && row?.imageUrl) images.push(row.imageUrl);
  }
  if (copy.amazon) {
    if (!amazon.amazonListingConfigured()) throw new Error("Amazon listing isn't set up (AMAZON_SELLER_ID)");
    const offer = await amazon.getOfferDetails(copy.amazon.id);
    if (offer.quantity === null) throw new Error("Amazon didn't say how many you have, so it wasn't listed");
    quantity = Math.min(quantity, offer.quantity);
    note = cleanNoteForEbay(offer.note); // no "ships by Amazon" on Whatnot either
    if (!copy.ebay) condition = (normalizeCondition(offer.conditionType) as BookCondition | null) ?? condition;
    if (!images.length) {
      const row = db.select().from(repricerListings).where(eq(repricerListings.sku, copy.amazon.id)).get();
      images.push(await amazon.coverPhotoUrl(row?.asin ?? null, copy.amazon.isbn ?? ""));
    }
  }
  if (quantity < 1) throw new Error("None left, so it may have just sold");
  if (!images.length) throw new Error("No photo of it was found, and Whatnot needs one");

  const { title, isbn } = (copy.ebay ?? copy.amazon)!;
  const isbn13 = isbn && toIsbn13(isbn);
  return {
    copy, title, quantity, condition,
    sku: item?.sku ?? copy.amazon?.id ?? copy.ebay!.sku ?? `EBAY-${copy.ebay!.id}`,
    images: images.map((url) => url.replace(/^http:/, "https:")),
    description: [title, `Condition: ${bookCondition(condition).label}`, note, isbn13 && `ISBN ${isbn13}`].filter(Boolean).join("\n"),
  };
}

const busy = new Set<string>();

export async function listOnWhatnot(side: BulkSideName, id: string, asked: number, by: string): Promise<void> {
  const price = wholeDollars(asked);
  if (!whatnot.whatnotConfigured()) throw new Error("Whatnot isn't connected (WHATNOT_API_TOKEN)");
  const { packageId } = getSettings();
  if (!packageId) throw new Error("Pick a package size first");
  const key = `${side}:${id}`;
  if (busy.has(key)) throw new Error("Already listing this book");
  busy.add(key);
  try {
    await getShows(); // says so now if the token can't see shows
    const book = await readBook(side, id);
    const taken = inventoryStore.getBySku(book.sku);
    if (taken && taken.id !== book.copy.item?.id) throw new Error(`Another book in the sale sync already uses the SKU ${book.sku}`);
    if (allRows().some((r) => r.sku === book.sku)) throw new Error("Already being put on Whatnot");
    // Saved before Whatnot is asked, so a sale in the meantime is counted.
    inventoryStore.upsert({
      sku: book.sku, title: book.copy.item?.title ?? book.title, quantity: book.quantity,
      ...(book.copy.ebay ? { ebayItemId: book.copy.ebay.id } : {}),
      ...(book.copy.amazon ? { amazonSku: book.copy.amazon.id } : {}),
    });
    let row: WhatnotListingRow;
    try {
      const { id: productId, url: editUrl } = await whatnot.createProduct({
        sku: book.sku, title: book.title, description: book.description, packageId, images: book.images,
        // Whatnot calls Acceptable "Fair" and New "Brand New".
        condition: { new: "Brand New", like_new: "Like New", very_good: "Very Good", good: "Good", acceptable: "Fair" }[book.condition],
      });
      row = db.insert(whatnotListings)
        .values({ productId, editUrl, sku: book.sku, title: book.title, price, imageUrl: book.images[0], createdAt: new Date().toISOString() })
        .returning().get();
    } catch (e) {
      inventoryStore.log("error", `Whatnot listing failed: ${(e as Error).message}`, book.sku);
      throw e;
    }
    inventoryStore.log("info", `Cross-listed to Whatnot at $${price} by ${by}`, book.sku);
    try {
      await finish(row);
    } catch (e) {
      // Usually Whatnot still fetching the photo. keepUp() tries again.
      if (refused(e, 422)) return;
      await takeDownRow(getRow(row.productId) ?? row).catch(() => {});
      throw e;
    }
    if (!getRow(row.productId)) throw new Error("The book sold while it was being listed, so it was taken off Whatnot again");
  } finally {
    busy.delete(key);
  }
}

const finishing = new Set<string>();

// Prices and stocks a draft, puts it on sale and in every show. Safe to repeat
// from any point.
async function finish(row: WhatnotListingRow): Promise<void> {
  if (finishing.has(row.productId)) return;
  finishing.add(row.productId);
  try {
    let item = itemFor(row);
    if (!item) return;
    if (!row.variantId) {
      const variantId = await whatnot.onlyVariant(row.productId);
      // Linked before it can be bought, so a sale elsewhere takes it down.
      inventoryStore.upsert({ sku: item.sku, title: item.title, quantity: item.quantity, whatnotVariantId: variantId });
      patchRow(row.productId, { variantId });
      row = { ...row, variantId };
    }
    item = itemFor(row);
    if (!item) return;
    if (item.quantity < 1) return void (await takeDownRow(row));
    const quantity = item.quantity;
    await whatnot.setVariantDetails(row.productId, row.variantId!, { price: row.price, sku: item.sku });
    await whatnot.setVariantQuantity(row.variantId!, quantity);
    const shows = (await getShows()).slice(0, whatnot.SHOWS_PER_CALL).map((s) => s.id);
    const liveOnly = !getSettings().shop;
    let added = shows;
    try {
      await whatnot.publish(row.productId, shows, liveOnly);
    } catch (e) {
      if (!refused(e, 422) || !shows.length) throw e;
      // One show that won't take it shouldn't keep it off Whatnot.
      await whatnot.publish(row.productId, [], liveOnly);
      added = [];
    }
    patchRow(row.productId, { status: "live", shows: JSON.stringify(added), error: null });
    // Sold, or the count changed, while that was going on.
    const now = itemFor(row);
    if (now && now.quantity !== quantity) await pushQuantity(now);
  } catch (e) {
    if (getRow(row.productId)) {
      const attempts = row.attempts + 1;
      patchRow(row.productId, { attempts, error: (e as Error).message });
      retryAt.set(row.productId, Date.now() + Math.min(attempts, 10) * 60_000);
      if (attempts === MAX_ATTEMPTS) inventoryStore.log("error", `Whatnot won't put it on sale: ${(e as Error).message}`, row.sku);
    }
    throw e;
  } finally {
    finishing.delete(row.productId);
  }
}

// ---- Taking a book off --------------------------------------------------------------

// Called by the sale sync when none are left. Books put on Whatnot some other
// way are only set to 0, since they aren't ours to delete.
export async function takeDown(variantId: string): Promise<"updated" | "ended"> {
  const row = db.select().from(whatnotListings).where(eq(whatnotListings.variantId, variantId)).get();
  if (!row) {
    await whatnot.setVariantQuantity(variantId, 0);
    return "updated";
  }
  await takeDownRow(row);
  return "ended";
}

// Set to 0 first, which stops it selling right away, then deleted. Throws only
// if it can still be bought.
async function takeDownRow(row: WhatnotListingRow): Promise<void> {
  let stillForSale: unknown = null;
  if (row.variantId) {
    try {
      await whatnot.setVariantQuantity(row.variantId, 0);
    } catch (e) {
      stillForSale = e;
    }
  }
  try {
    await whatnot.deleteProduct(row.productId);
    forget(row);
  } catch (e) {
    if (stillForSale) throw stillForSale;
    // Whatnot can refuse to delete one that's in a live show, for example.
    patchRow(row.productId, { status: "removing", error: (e as Error).message });
    retryAt.set(row.productId, Date.now() + 5 * 60_000);
    await whatnot.removeFromAllShows(row.productId).then(
      () => patchRow(row.productId, { shows: "[]" }),
      () => {},
    );
  }
}

function mustGet(productId: string): WhatnotListingRow {
  const row = getRow(productId);
  if (!row) throw new Error("Not on Whatnot any more");
  return row;
}

export async function takeOff(productId: string, by: string): Promise<void> {
  const row = mustGet(productId);
  if (finishing.has(productId)) throw new Error("Still being put on Whatnot. Try again in a moment.");
  await takeDownRow(row);
  inventoryStore.log("info", `Taken off Whatnot by ${by}`, row.sku);
}

export async function changePrice(productId: string, asked: number): Promise<number> {
  const price = wholeDollars(asked);
  const row = mustGet(productId);
  if (row.variantId) await whatnot.setVariantDetails(productId, row.variantId, { price });
  patchRow(productId, { price });
  return price;
}

// Whatnot's API has no Accept Offers setting, so it's switched on there by hand
// and ticked off here.
export function markOffersOn(productId: string): void {
  mustGet(productId);
  patchRow(productId, { offers: true });
}

export async function retry(productId: string): Promise<void> {
  const row = mustGet(productId);
  if (row.status !== "draft") return;
  patchRow(productId, { attempts: 0 });
  await finish({ ...row, attempts: 0 });
}

// ---- Keeping every book in every show --------------------------------------------------

const retryAt = new Map<string, number>(); // product, or "product|show", to when to try again
const due = (key: string) => (retryAt.get(key) ?? 0) <= Date.now();
let running = false;

// Finishes drafts and removals, and adds each book to the shows it isn't in
// yet, so a show scheduled later gets them all. A book is added to a show only
// once: one you take out of a show by hand stays out.
export async function keepUp(): Promise<void> {
  if (running || !whatnot.whatnotConfigured()) return;
  running = true;
  try {
    const rows = allRows();
    if (!rows.length) return;
    const shows = (await getShows()).map((s) => s.id);
    const open = new Set(shows);
    for (const { productId } of rows) {
      const row = getRow(productId); // may have sold since the round began
      if (!row || !due(productId)) continue;
      if (row.status === "removing") {
        await takeDownRow(row).catch(() => {});
      } else if (row.status === "draft") {
        if (row.attempts >= MAX_ATTEMPTS) continue;
        await finish(row).catch(() => {});
      } else if (itemFor(row)?.quantity) {
        await addMissingShows(row, shows, open);
      }
    }
  } catch (e) {
    const message = (e as Error).message;
    if (message !== lastError) inventoryStore.log("error", `Could not update Whatnot shows: ${message}`); // once, not every minute
    lastError = message;
    return;
  } finally {
    running = false;
  }
  lastError = null;
}
let lastError: string | null = null;

async function addMissingShows(row: WhatnotListingRow, shows: string[], open: Set<string>): Promise<void> {
  const mine = showsOf(row).filter((id) => open.has(id)); // ended shows drop off
  const missing = shows.filter((id) => !mine.includes(id) && due(`${row.productId}|${id}`));
  if (!missing.length) return;
  const add = async (ids: string[]) => {
    await whatnot.addToShows(row.productId, ids);
    mine.push(...ids);
    patchRow(row.productId, { shows: JSON.stringify(mine), error: null });
    await sleep(CALL_GAP_MS);
  };
  for (let i = 0; i < missing.length; i += whatnot.SHOWS_PER_CALL) {
    const ids = missing.slice(i, i + whatnot.SHOWS_PER_CALL);
    try {
      await add(ids);
    } catch (e) {
      if (!refused(e, 404, 409, 422)) throw e; // Whatnot is down or the token is wrong: stop here
      // Find out which show won't take it, and try that one again later.
      for (const id of ids) {
        try {
          if (ids.length === 1) throw e;
          await add([id]);
        } catch (one) {
          if (!refused(one, 404, 409, 422)) throw one;
          retryAt.set(`${row.productId}|${id}`, Date.now() + 30 * 60_000);
          patchRow(row.productId, { error: `Not in every show: ${(one as Error).message}` });
        }
      }
    }
  }
}

async function applyShop(shop: boolean): Promise<void> {
  let failed = 0;
  for (const row of allRows().filter((r) => r.status === "live")) {
    await whatnot.setLiveOnly(row.productId, !shop).catch(() => failed++);
    await sleep(CALL_GAP_MS);
  }
  if (failed) inventoryStore.log("warn", `${failed} Whatnot listings didn't take the new shop setting`);
}

export function startWhatnotShows(): void {
  setInterval(() => void keepUp(), SHOWS_EVERY_MS);
  setTimeout(() => void keepUp(), 15_000);
}
