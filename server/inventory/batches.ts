import { batchItems, listingBatches } from "@shared/schema";
import type { BatchItemRow, ListingBatchRow } from "@shared/schema";
import {
  batchDefaultsSchema,
  bookCondition,
  buildSku,
  DEFAULT_BATCH_DEFAULTS,
  DEFAULT_LISTING_SETTINGS,
  itemProblem,
  listingSettingsSchema,
  MAX_SKU_LENGTH,
} from "@shared/listing";
import type {
  AmazonBook,
  Batch,
  BatchDefaults,
  BatchDetail,
  BatchItem,
  BatchItemPatch,
  BatchStatus,
  BookCondition,
  ListingSettings,
  ListResult,
  SkuCheck,
} from "@shared/listing";
import { toIsbn13 } from "@shared/profit";
import type { ScanSettings } from "@shared/profit";
import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../storage";
import { inventoryStore } from "./store";
import * as amazon from "./amazon";
import * as ebay from "./ebay";
import * as listings from "./listings";
import * as abebooks from "./abebooks";
import * as selling from "./selling";
import { cleanNoteForEbay, priceBook } from "@shared/selling";

// Batches of scanned books waiting to be listed (/#/scan, Batch tab). Each
// book is priced when scanned, can be changed until it's listed, and on
// listing joins the inventory sync under its SKU.

const SETTINGS_KEY = "listing_settings";
const SEQ_KEY = "sku_seq";

export class BatchError extends Error {}

export function getListingSettings(): ListingSettings {
  try {
    const saved = JSON.parse(inventoryStore.getState(SETTINGS_KEY) ?? "");
    return listingSettingsSchema.parse({ ...DEFAULT_LISTING_SETTINGS, ...saved });
  } catch {
    return DEFAULT_LISTING_SETTINGS;
  }
}

export function saveListingSettings(settings: ListingSettings): void {
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(settings));
}

// Never reused, even after a book is deleted, so no two books share a SKU.
function nextSeq(): number {
  return db.transaction(() => {
    const seq = Number(inventoryStore.getState(SEQ_KEY) ?? "0") + 1;
    inventoryStore.setState(SEQ_KEY, String(seq));
    return seq;
  });
}

function parseJson<T>(text: string | null): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function toItem(row: BatchItemRow): BatchItem {
  return {
    id: row.id,
    batchId: row.batchId,
    sku: row.sku,
    isbn13: row.isbn13,
    title: row.title,
    amazon: parseJson<AmazonBook>(row.amazon),
    ebayLowest: row.ebayLowest,
    onEbayAlready: row.onEbayAlready,
    box: row.box,
    labelPrintedAt: row.labelPrintedAt,
    condition: row.condition as BookCondition,
    note: row.note,
    quantity: row.quantity,
    amazonPrice: row.amazonPrice,
    ebayPrice: row.ebayPrice,
    listAmazon: row.listAmazon,
    listEbay: row.listEbay,
    status: row.status as BatchItem["status"],
    amazonResult: parseJson<ListResult>(row.amazonResult),
    ebayResult: parseJson<ListResult>(row.ebayResult),
    createdAt: row.createdAt,
    fulfillment: row.fulfillment as BatchItem["fulfillment"],
    buyCost: row.buyCost,
    supplierId: row.supplierId,
    purchasedAt: row.purchasedAt,
    expiresAt: row.expiresAt,
    listedBy: row.listedBy,
    fbaFee: row.fbaFee,
    restock: row.restock,
    listAbebooks: row.listAbebooks,
    abebooksPrice: row.abebooksPrice,
    abebooksResult: parseJson<ListResult>(row.abebooksResult),
  };
}

function toBatch(row: ListingBatchRow, itemCount: number): Batch {
  const defaults = batchDefaultsSchema.safeParse(parseJson(row.defaults));
  return {
    id: row.id,
    name: row.name,
    status: row.status as BatchStatus,
    defaults: defaults.success ? defaults.data : DEFAULT_BATCH_DEFAULTS,
    createdAt: row.createdAt,
    itemCount,
  };
}

function getRow(id: number): ListingBatchRow {
  const row = db.select().from(listingBatches).where(eq(listingBatches.id, id)).get();
  if (!row) throw new BatchError("Batch not found");
  return row;
}

export function listBatches(): Batch[] {
  const counts = new Map(
    db
      .select({ batchId: batchItems.batchId, n: sql<number>`count(*)` })
      .from(batchItems)
      .groupBy(batchItems.batchId)
      .all()
      .map((r) => [r.batchId, r.n]),
  );
  return db
    .select()
    .from(listingBatches)
    .orderBy(desc(listingBatches.id))
    .all()
    .map((b) => toBatch(b, counts.get(b.id) ?? 0));
}

export function getBatch(id: number): BatchDetail {
  const items = db.select().from(batchItems).where(eq(batchItems.batchId, id)).orderBy(asc(batchItems.id)).all();
  return { ...toBatch(getRow(id), items.length), items: items.map(toItem) };
}

export function createBatch(defaults: BatchDefaults = DEFAULT_BATCH_DEFAULTS): Batch {
  const now = new Date();
  const name = `Batch ${now.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" })}`;
  const row = db
    .insert(listingBatches)
    .values({ name, status: "open", defaults: JSON.stringify(defaults), createdAt: now.toISOString() })
    .returning()
    .get();
  return toBatch(row, 0);
}

// New defaults apply to books scanned from now on.
export function updateBatch(id: number, patch: { name?: string; defaults?: BatchDefaults }): Batch {
  const row = getRow(id);
  const set: Partial<ListingBatchRow> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.defaults !== undefined) set.defaults = JSON.stringify(patch.defaults);
  if (Object.keys(set).length) db.update(listingBatches).set(set).where(eq(listingBatches.id, id)).run();
  return getBatch(row.id);
}

export function deleteBatch(id: number): void {
  if (getRow(id).status === "listing") throw new BatchError("Wait for the batch to finish listing");
  for (const i of getBatch(id).items) selling.deletePhotos(i.id);
  db.delete(batchItems).where(eq(batchItems.batchId, id)).run();
  db.delete(listingBatches).where(eq(listingBatches.id, id)).run();
}

// ---- Books -------------------------------------------------------------------

type SkuFields = Pick<BatchItemRow, "seq" | "createdAt" | "condition" | "amazonPrice" | "isbn13" | "amazon" | "batchId" | "box"> &
  Partial<Pick<BatchItemRow, "buyCost" | "supplierId" | "purchasedAt" | "listedBy" | "fulfillment">>;

function skuFor(item: SkuFields): string {
  const sku = buildSkuFor(item);
  if (sku.length > MAX_SKU_LENGTH) {
    throw new BatchError(
      `SKU ${sku} is ${sku.length} characters; Amazon allows ${MAX_SKU_LENGTH}. Use a shorter box name or SKU pattern.`,
    );
  }
  return sku;
}

function buildSkuFor(item: SkuFields): string {
  const book = parseJson<AmazonBook>(item.amazon);
  return buildSku(getListingSettings().skuTemplate, {
    box: item.box,
    seq: item.seq,
    scannedAt: item.createdAt,
    condition: item.condition as BookCondition,
    amazonPrice: item.amazonPrice,
    isbn13: item.isbn13,
    asin: book?.asin ?? null,
    batchId: item.batchId,
    buyCost: item.buyCost,
    salesRank: book?.salesRank ?? null,
    supplierCode: selling.supplierCode(item.supplierId ?? null),
    purchasedAt: item.purchasedAt,
    listedBy: item.listedBy,
    fulfillment: item.fulfillment === "fba" ? "fba" : "mf",
  });
}

export interface ScanInfo {
  amazon: AmazonBook | null;
  ebayLowest: number | null;
  onEbayAlready: number;
  title: string | null;
}

// Prices the book from what the scan found and adds it with the batch's
// defaults. Amazon is only ticked when the book can be listed there.
export function addItem(
  batchId: number,
  code: string,
  info: ScanInfo,
  amazonSettings: ScanSettings,
  extra: { listedBy?: string; buyCost?: number | null; supplierId?: number | null; quantity?: number } = {},
): BatchItem {
  const batch = toBatch(getRow(batchId), 0);
  if (batch.status === "listing") throw new BatchError("This batch is listing; start a new one");
  const isbn13 = toIsbn13(code);
  if (!isbn13) throw new BatchError("Only books with an ISBN can be listed");

  const d = batch.defaults;
  const prefs = selling.getPrefs();
  const buyCost = extra.buyCost ?? d.buyCost;
  const amazonPrice = info.amazon
    ? priceBook(prefs, info.amazon, selling.costInputs(d.fulfillment, buyCost, null, prefs), amazonSettings)
    : null;
  const ebayPrice = info.ebayLowest ?? amazonPrice;
  const restricted = info.amazon?.restriction != null;
  const listAmazon = d.amazon && info.amazon !== null && !restricted;
  // Restocking FBA under the same SKU keeps the stock together at Amazon.
  const restockSku = listAmazon && d.fulfillment === "fba" && prefs.reuseFbaSku ? selling.fbaSkuFor(isbn13, d.condition) : null;
  const base = {
    batchId,
    seq: nextSeq(),
    isbn13,
    title: info.amazon?.title || info.title || isbn13,
    amazon: info.amazon ? JSON.stringify(info.amazon) : null,
    ebayLowest: info.ebayLowest,
    onEbayAlready: info.onEbayAlready,
    box: d.box,
    condition: d.condition,
    note: d.note,
    quantity: extra.quantity ?? d.quantity,
    amazonPrice,
    ebayPrice,
    listAmazon,
    listEbay:
      d.ebay ||
      (prefs.restrictedToEbay && d.amazon && restricted) ||
      (prefs.autoCrosslistFba && listAmazon && d.fulfillment === "fba"),
    listAbebooks: d.abebooks,
    abebooksPrice: d.abebooks ? (amazonPrice ?? ebayPrice) : null,
    fulfillment: d.fulfillment as string,
    buyCost,
    supplierId: extra.supplierId ?? d.supplierId,
    purchasedAt: d.purchasedAt,
    listedBy: extra.listedBy ?? null,
    restock: restockSku !== null,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  const row = db.insert(batchItems).values({ ...base, sku: restockSku ?? skuFor(base) }).returning().get();
  return toItem(row);
}

function getItemRow(id: number): BatchItemRow {
  const row = db.select().from(batchItems).where(eq(batchItems.id, id)).get();
  if (!row) throw new BatchError("Book not found");
  return row;
}

// The SKU follows the pattern, so changing the condition or price can change it.
export function updateItem(id: number, patch: BatchItemPatch): BatchItem {
  const row = getItemRow(id);
  if (row.status === "listed") throw new BatchError("Already listed; change it on Amazon or eBay");
  if (getRow(row.batchId).status === "listing") throw new BatchError("Wait for the batch to finish listing");
  const next = { ...row, ...patch };
  if (patch.listAmazon && !row.amazon) throw new BatchError("This book isn't on Amazon");
  // Once listed somewhere, the SKU is how the sync finds it, and once its
  // label is on the book it must match the label, so in both cases it stays.
  const listedSomewhere = [row.amazonResult, row.ebayResult, row.abebooksResult].some((r) => parseJson<ListResult>(r)?.ok);
  if (listedSomewhere && patch.fulfillment && patch.fulfillment !== row.fulfillment) {
    throw new BatchError("Already listed somewhere, so who ships it can't change now");
  }
  if (patch.listAbebooks && row.abebooksPrice === null && patch.abebooksPrice === undefined) {
    patch = { ...patch, abebooksPrice: next.amazonPrice ?? next.ebayPrice };
  }
  // A restock is one book in one condition at Amazon; changing either makes it a new SKU.
  const restock = row.restock && next.fulfillment === "fba" && next.condition === row.condition;
  const keepSku = listedSomewhere || row.labelPrintedAt !== null || restock;
  const updated = db
    .update(batchItems)
    .set({ ...patch, restock, sku: keepSku ? row.sku : skuFor(next) })
    .where(eq(batchItems.id, id))
    .returning()
    .get();
  return toItem(updated);
}

// After the SKU pattern changes: gives every book not yet listed anywhere a
// SKU in the new pattern. Returns how many changed, and any left as they were
// because the new SKU would be too long.
export function applyPatternToUnlisted(): { updated: number; tooLong: string[] } {
  const rows = db.select().from(batchItems).where(sql`${batchItems.status} != 'listed'`).all();
  let updated = 0;
  const tooLong: string[] = [];
  for (const row of rows) {
    if ([row.amazonResult, row.ebayResult, row.abebooksResult].some((r) => parseJson<ListResult>(r)?.ok)) continue;
    if (row.restock) continue; // Amazon already holds stock under this SKU
    if (row.labelPrintedAt) continue; // matches the label on the book
    if (getRow(row.batchId).status === "listing") continue;
    const sku = buildSkuFor(row);
    if (sku.length > MAX_SKU_LENGTH) {
      tooLong.push(row.sku);
      continue;
    }
    if (sku === row.sku) continue;
    db.update(batchItems).set({ sku }).where(eq(batchItems.id, row.id)).run();
    updated++;
  }
  return { updated, tooLong };
}

// Called by the page after DYMO printed the label. From then on the SKU stays
// as printed, even if the price, condition or box changes.
export function markLabelPrinted(id: number): BatchItem {
  getItemRow(id);
  const row = db
    .update(batchItems)
    .set({ labelPrintedAt: new Date().toISOString() })
    .where(eq(batchItems.id, id))
    .returning()
    .get();
  return toItem(row);
}

// For checking a book's label before shipping: what the SKU is, where it's
// listed, and the latest sale recorded for it.
export function checkSku(sku: string): SkuCheck | null {
  const item = db.select().from(batchItems).where(eq(batchItems.sku, sku)).orderBy(desc(batchItems.id)).get();
  const inventory = inventoryStore.getBySku(sku);
  if (!item && !inventory) return null;
  const sale = inventoryStore.lastSale(sku);
  const where = [inventory?.amazonSku && "Amazon", inventory?.ebayItemId && "eBay", inventory?.whatnotVariantId && "Whatnot", inventory?.abebooksSku && "AbeBooks"]
    .filter((w): w is string => Boolean(w));
  return {
    sku,
    title: item?.title ?? inventory!.title,
    box: item?.box || null,
    imageUrl: parseJson<AmazonBook>(item?.amazon ?? null)?.imageUrl ?? null,
    status: sale ? "sold" : where.length ? "listed" : "not_listed",
    where,
    lastSale: sale ? { message: sale.message, at: sale.createdAt } : null,
  };
}

export function deleteItem(id: number): void {
  const row = getItemRow(id);
  if (row.status === "listed") throw new BatchError("Already listed; it's in your inventory now");
  selling.deletePhotos(id);
  db.delete(batchItems).where(eq(batchItems.id, id)).run();
}

// Amazon's real FBA fee for the book, looked up after the scan so scanning
// isn't held up. Rules built on profit are priced again with it.
export async function refineFbaFee(id: number, amazonSettings: ScanSettings): Promise<BatchItem> {
  const row = getItemRow(id);
  const book = parseJson<AmazonBook>(row.amazon);
  if (row.fulfillment !== "fba" || !book || row.status === "listed") return toItem(row);
  const prefs = selling.getPrefs();
  const priceWith = (fee: number | null) => priceBook(prefs, book, selling.costInputs("fba", row.buyCost, fee, prefs), amazonSettings);
  const fee = await amazon.fbaFeeEstimate(book.asin, row.amazonPrice ?? 15);
  if (fee === null) return toItem(getItemRow(id));
  const now = getItemRow(id); // may have been edited while Amazon answered
  const untouched = now.amazonPrice === priceWith(row.fbaFee);
  const amazonPrice = untouched ? priceWith(fee) : now.amazonPrice;
  return toItem(db.update(batchItems).set({ fbaFee: fee, amazonPrice }).where(eq(batchItems.id, id)).returning().get());
}

// ---- Listing -------------------------------------------------------------------

function setResult(id: number, set: Partial<BatchItemRow>): void {
  db.update(batchItems).set(set).where(eq(batchItems.id, id)).run();
}

async function amazonPhoto(sku: string, asin: string): Promise<string | null> {
  try {
    return await amazon.coverPhoto(asin);
  } catch (e) {
    inventoryStore.log("warn", `Couldn't get Amazon's photo: ${(e as Error).message}`, sku);
    return null;
  }
}

// Lists one book where it's ticked and not already listed (so a retry only
// redoes what failed), then adds it to inventory under its SKU.
async function listOne(item: BatchItem): Promise<void> {
  const condition = bookCondition(item.condition);
  const existing = inventoryStore.getBySku(item.sku);
  const started = item.amazonResult?.ok || item.ebayResult?.ok || item.abebooksResult?.ok;
  if (existing && !started && !item.restock) {
    const result = { ok: false, message: `SKU ${item.sku} is already used by another book. Change the SKU pattern.` };
    setResult(item.id, { status: "failed", amazonResult: JSON.stringify(result) });
    return;
  }
  const fba = item.fulfillment === "fba" && item.listAmazon;
  // A restock adds to what's there; a retry of a half-listed book doesn't add twice.
  const quantity = existing ? existing.quantity + (item.restock && !started ? item.quantity : 0) : item.quantity;
  inventoryStore.upsert({ sku: item.sku, title: item.title, quantity, fba });
  let amazonResult = item.amazonResult;
  let ebayResult = item.ebayResult;
  let abebooksResult = item.abebooksResult;

  if (item.listEbay && !ebayResult?.ok) {
    try {
      const photos = selling.listPhotos(item.id).map((p) => p.photo);
      const { itemId, shippingPolicy, photoFrom } = await ebay.createListing({
        sku: item.sku,
        isbn13: item.isbn13,
        title: item.title,
        conditionId: condition.ebayId,
        note: selling.getPrefs().cleanEbayNotes ? cleanNoteForEbay(item.note) : item.note,
        price: item.ebayPrice!,
        quantity: item.quantity,
        photos,
        amazonPhoto: photos.length || !item.amazon ? null : await amazonPhoto(item.sku, item.amazon.asin),
      });
      const url = `https://www.ebay.com/itm/${itemId}`;
      inventoryStore.upsert({ sku: item.sku, title: item.title, quantity, ebayItemId: itemId });
      listings.addListing({
        itemId,
        sku: item.sku,
        title: item.title,
        isbn: item.isbn13,
        price: item.ebayPrice!,
        quantity: item.quantity,
        condition: condition.label,
        url,
      });
      inventoryStore.log("info", `Listed on eBay at $${item.ebayPrice!.toFixed(2)} (item ${itemId})`, item.sku);
      ebayResult = { ok: true, message: `Listed at $${item.ebayPrice!.toFixed(2)}, shipping "${shippingPolicy}"${photoFrom === "you" ? "" : `, ${photoFrom}'s photo`}`, url };
    } catch (e) {
      inventoryStore.log("error", `eBay listing failed: ${(e as Error).message}`, item.sku);
      ebayResult = { ok: false, message: (e as Error).message };
    }
  }

  if (item.listAmazon && !amazonResult?.ok) {
    try {
      await amazon.createOffer({
        sku: item.sku,
        asin: item.amazon!.asin,
        conditionType: condition.amazon,
        note: item.note,
        price: item.amazonPrice!,
        quantity: item.quantity,
        fba,
      });
      inventoryStore.upsert({ sku: item.sku, title: item.title, quantity, amazonSku: item.sku });
      inventoryStore.log("info", `Listed on Amazon at $${item.amazonPrice!.toFixed(2)}`, item.sku);
      amazonResult = {
        ok: true,
        message: `Listed at $${item.amazonPrice!.toFixed(2)}${fba ? ", ready for an FBA shipment" : ""}`,
        url: `https://www.amazon.com/dp/${item.amazon!.asin}`,
      };
    } catch (e) {
      inventoryStore.log("error", `Amazon listing failed: ${(e as Error).message}`, item.sku);
      amazonResult = { ok: false, message: (e as Error).message };
    }
  }

  if (item.listAbebooks && !abebooksResult?.ok) {
    try {
      await abebooks.createListing({
        sku: item.sku,
        title: item.title,
        author: "",
        isbn13: item.isbn13,
        condition: item.condition,
        note: cleanNoteForEbay(item.note),
        price: item.abebooksPrice!,
        quantity: item.quantity,
      });
      inventoryStore.upsert({ sku: item.sku, title: item.title, quantity, abebooksSku: item.sku });
      inventoryStore.log("info", `Listed on AbeBooks at $${item.abebooksPrice!.toFixed(2)}`, item.sku);
      abebooksResult = { ok: true, message: `Listed at $${item.abebooksPrice!.toFixed(2)}` };
    } catch (e) {
      inventoryStore.log("error", `AbeBooks listing failed: ${(e as Error).message}`, item.sku);
      abebooksResult = { ok: false, message: (e as Error).message };
    }
  }

  const wanted = [item.listAmazon && amazonResult, item.listEbay && ebayResult, item.listAbebooks && abebooksResult].filter(
    Boolean,
  ) as ListResult[];
  const allOk = wanted.every((r) => r.ok);
  // Nothing listed anywhere: keep it out of the inventory sync.
  if (!wanted.some((r) => r.ok)) {
    const inv = inventoryStore.getBySku(item.sku);
    if (inv && !inv.ebayItemId && !inv.amazonSku && !inv.abebooksSku && !inv.whatnotVariantId) inventoryStore.deleteItem(inv.id);
    else if (inv && existing) inventoryStore.upsert({ sku: inv.sku, title: inv.title, quantity: existing.quantity });
  } else {
    selling.saveSkuCost(item.sku, {
      title: item.title,
      isbn13: item.isbn13,
      buyCost: item.buyCost ?? undefined,
      supplierId: item.supplierId ?? undefined,
      purchasedAt: item.purchasedAt ?? undefined,
      expiresAt: item.expiresAt ?? undefined,
      fulfillment: fba ? "fba" : "mf",
      listedBy: item.listedBy,
      listedAt: new Date().toISOString(),
      condition: item.condition,
    });
  }
  setResult(item.id, {
    status: allOk ? "listed" : "failed",
    amazonResult: amazonResult ? JSON.stringify(amazonResult) : null,
    ebayResult: ebayResult ? JSON.stringify(ebayResult) : null,
    abebooksResult: abebooksResult ? JSON.stringify(abebooksResult) : null,
  });
}

export interface ListingCheck {
  ready: number;
  problems: { id: number; sku: string; title: string; problem: string }[];
}

function checkMarketplaces(item: BatchItem): string | null {
  if (item.listAmazon && !amazon.amazonListingConfigured()) return "Amazon listing isn't set up (AMAZON_SELLER_ID)";
  if (item.listEbay && !ebay.ebayListingConfigured()) return "eBay listing isn't set up (EBAY_POSTAL_CODE)";
  if (item.listAbebooks && !abebooks.abebooksConfigured()) return "AbeBooks isn't set up (ABEBOOKS_API_KEY)";
  return null;
}

// Starts listing every book that's ready and returns at once; the batch page
// polls for progress. Books with a problem are left for you to fix.
export function startListing(batchId: number): ListingCheck {
  const batch = getBatch(batchId);
  if (batch.status === "listing") throw new BatchError("Already listing");
  const todo = batch.items.filter((i) => i.status !== "listed");
  const requireCost = selling.getPrefs().requireBuyCost;
  const problems = todo.flatMap((i) => {
    const problem = itemProblem(i, requireCost) ?? checkMarketplaces(i);
    return problem ? [{ id: i.id, sku: i.sku, title: i.title, problem }] : [];
  });
  const ready = todo.filter((i) => !problems.some((p) => p.id === i.id));
  if (ready.length === 0) return { ready: 0, problems };

  db.update(listingBatches).set({ status: "listing" }).where(eq(listingBatches.id, batchId)).run();
  void (async () => {
    try {
      for (const item of ready) await listOne(item);
    } catch (e) {
      inventoryStore.log("error", `Batch ${batchId} listing stopped: ${(e as Error).message}`);
    } finally {
      const left = getBatch(batchId).items.some((i) => i.status !== "listed");
      db.update(listingBatches)
        .set({ status: left ? "open" : "done" })
        .where(eq(listingBatches.id, batchId))
        .run();
    }
  })();
  return { ready: ready.length, problems };
}

// A restart mid-listing leaves the rest of the batch pending; let it be listed again.
export function recoverInterruptedBatches(): void {
  db.update(listingBatches).set({ status: "open" }).where(eq(listingBatches.status, "listing")).run();
}
