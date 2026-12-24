import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const pickupRequests = sqliteTable("pickup_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fullName: text("full_name").notNull(),
  email: text("email").notNull(),
  phone: text("phone").notNull(),
  pickupAddress: text("pickup_address").notNull(),
  city: text("city").notNull(),
  numberOfBoxes: text("number_of_boxes").notNull(),
  preferredDate: text("preferred_date").notNull(),
  notes: text("notes"),
  // Optional photo of the donation, as a data URL (resized in the browser).
  photo: text("photo"),
  // Donor asked us to box the books and carry them out (free), instead of
  // setting boxes out for us.
  fullService: integer("full_service", { mode: "boolean" }).notNull().default(false),
  // None of the offered Tuesday/Wednesday dates worked, so the donor typed in
  // their own date. It still needs confirming with them.
  customDate: integer("custom_date", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  emailStatus: text("email_status").notNull().default("pending"),
  calendarEventId: text("calendar_event_id"), // Google Calendar event, once added
});

// Pickups run on Tuesdays (2) and Wednesdays (3) only.
export const PICKUP_WEEKDAYS = [2, 3];

// A real calendar date written as YYYY-MM-DD.
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isPickupDay(value: string): boolean {
  if (!isIsoDate(value)) return false;
  const day = new Date(`${value}T00:00:00Z`).getUTCDay();
  return PICKUP_WEEKDAYS.includes(day);
}

// The browser resizes photos to about 1600px JPEG (a few hundred KB), so this
// only stops oversized uploads.
export const MAX_PICKUP_PHOTO_CHARS = 4_000_000;

export const insertPickupRequestSchema = createInsertSchema(pickupRequests, {
  fullName: (s) => s.min(2, "Please enter your full name"),
  email: (s) => s.email("Please enter a valid email"),
  // Optional: blank is stored as "".
  phone: (s) =>
    s.trim().refine((v) => v === "" || v.length >= 7, "Please enter a valid phone number"),
  pickupAddress: (s) => s.min(5, "Please enter a street address"),
  city: (s) => s.min(2, "Please enter a city"),
  numberOfBoxes: (s) => s.min(1, "How many boxes?"),
  preferredDate: (s) =>
    s.min(1, "Pick a preferred date").refine(isIsoDate, "Please enter a valid date"),
  photo: (s) =>
    s
      .regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/, "Please upload a JPG or PNG photo")
      .max(MAX_PICKUP_PHOTO_CHARS, "That photo is too large")
      .nullable()
      .optional(),
})
  .omit({ id: true, createdAt: true, emailStatus: true, calendarEventId: true })
  // A date picked from the list must be a Tuesday or Wednesday; a date the
  // donor typed in themselves can be any day.
  .refine((r) => r.customDate || !r.preferredDate || isPickupDay(r.preferredDate), {
    message: "Pickups are only available on Tuesdays and Wednesdays",
    path: ["preferredDate"],
  });

export type InsertPickupRequest = z.infer<typeof insertPickupRequestSchema>;
export type PickupRequest = typeof pickupRequests.$inferSelect;

// Short "call me back" request from the ad landing page: just enough to phone
// the donor and book the street address and day by phone.
export const quickRequests = sqliteTable("quick_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fullName: text("full_name").notNull(),
  phone: text("phone").notNull(),
  city: text("city").notNull(),
  numberOfBoxes: text("number_of_boxes").notNull(),
  source: text("source").notNull().default(""),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  emailStatus: text("email_status").notNull().default("pending"),
});

export const insertQuickRequestSchema = createInsertSchema(quickRequests, {
  fullName: (s) => s.trim().min(2, "Please enter your name").max(100),
  phone: (s) =>
    s.trim().max(30).refine((v) => v.replace(/\D/g, "").length >= 10, "Please enter a phone number we can call"),
  city: (s) => s.trim().min(2, "Please enter your city").max(60),
  numberOfBoxes: (s) => s.trim().min(1, "About how many boxes?").max(30),
  source: (s) => s.trim().max(60).optional(),
}).omit({ id: true, createdAt: true, emailStatus: true });

export type InsertQuickRequest = z.infer<typeof insertQuickRequestSchema>;
export type QuickRequest = typeof quickRequests.$inferSelect;

// ---------------------------------------------------------------------------
// Cross-marketplace inventory sync (Whatnot, eBay and Amazon).
// One row per book. The SKU must match the Whatnot variant SKU and the eBay
// "Custom label" so listings can be matched automatically.
// ---------------------------------------------------------------------------

export const inventoryItems = sqliteTable("inventory_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sku: text("sku").notNull().unique(),
  title: text("title").notNull(),
  quantity: integer("quantity").notNull().default(1),
  whatnotVariantId: text("whatnot_variant_id"),
  ebayItemId: text("ebay_item_id"),
  amazonSku: text("amazon_sku"), // the seller SKU of our offer on Amazon
  abebooksSku: text("abebooks_sku"),
  // Copies are in Amazon's warehouse, so Amazon counts them, not us.
  fba: integer("fba", { mode: "boolean" }).notNull().default(false),

  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// Books put on Whatnot from /#/whatnot. How many are left, and which listings
// come down together, is on the inventory_items row with the same variant.
export const whatnotListings = sqliteTable("whatnot_listings", {
  productId: text("product_id").primaryKey(),
  variantId: text("variant_id"), // null until Whatnot has made it
  sku: text("sku").notNull(),
  title: text("title").notNull(),
  price: real("price").notNull(),
  imageUrl: text("image_url"),
  // "draft": not on sale yet, still being published. "removing": can't be
  // bought any more (0 left), but Whatnot wouldn't delete it yet.
  status: text("status").notNull().default("draft"), // "draft" | "live" | "removing"
  shows: text("shows").notNull().default("[]"), // ids of the shows it was added to
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  editUrl: text("edit_url"), // its page in Whatnot's Seller Hub
  offers: integer("offers", { mode: "boolean" }).notNull().default(false), // marked by hand: Whatnot's API can't turn on Accept Offers
  createdAt: text("created_at").notNull(),
});
export type WhatnotListingRow = typeof whatnotListings.$inferSelect;

// Every sale we have already acted on, so a sale is never applied twice
// (webhook retries, overlapping polls).
export const processedSales = sqliteTable("processed_sales", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // "<platform>:<order id>:<line item id>"
  saleKey: text("sale_key").notNull().unique(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// Human-readable history shown on the inventory admin page.
export const syncEvents = sqliteTable("sync_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  level: text("level").notNull(), // "info" | "warn" | "error"
  message: text("message").notNull(),
  sku: text("sku"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// Small key/value store for poll checkpoints and the eBay refresh token.
export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Every active eBay listing, for the barcode scanner (/#/scan). Separate from
// inventory_items because it includes listings with no SKU and is only ever
// read from eBay, never pushed back.
export const ebayListings = sqliteTable("ebay_listings", {
  itemId: text("item_id").primaryKey(),
  sku: text("sku"),
  title: text("title").notNull(),
  isbn: text("isbn"), // ISBN-13, null if the listing has none
  price: real("price").notNull(),
  shipping: real("shipping"), // what the buyer pays; null = calculated
  quantity: integer("quantity").notNull().default(1),
  condition: text("condition"),
  imageUrl: text("image_url"),
  url: text("url"),
  detailsFetchedAt: text("details_fetched_at"), // ISBN etc. come from a slower per-item call
  startedAt: text("started_at"), // when the listing went live on eBay
  offersAt: text("offers_at"), // when the app made it accept Best Offers
  offersTriedAt: text("offers_tried_at"), // last time eBay refused to
  updatedAt: text("updated_at").notNull(),
});

export type EbayListingRow = typeof ebayListings.$inferSelect;

// Mailers, tape, labels and so on (admin page at /#/supplies). A row with
// used_per_order above 0 goes down by itself with each marketplace order.
// Rows with takes_turns set share orders instead: each order uses the next one,
// for things used interchangeably like two mailer sizes.
export const supplies = sqliteTable("supplies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  quantity: integer("quantity").notNull().default(0),
  reorderAt: integer("reorder_at").notNull().default(0), // low at or below this
  reorderQuantity: integer("reorder_quantity").notNull().default(1),
  usedPerOrder: integer("used_per_order").notNull().default(0),
  takesTurns: integer("takes_turns", { mode: "boolean" }).notNull().default(false),
  supplier: text("supplier"),
  productUrl: text("product_url"),
  unitCost: real("unit_cost"),
  orderedQuantity: integer("ordered_quantity"), // null = nothing on the way
  orderedAt: text("ordered_at"),
  alertedAt: text("alerted_at"), // last low-stock email, cleared once restocked
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const upsertSupplySchema = z.object({
  name: z.string().trim().min(1, "Name is required"),
  quantity: z.number({ message: "Enter how many you have" }).int().min(0),
  reorderAt: z.number({ message: "Enter when to reorder" }).int().min(0),
  reorderQuantity: z.number({ message: "Enter how many to reorder" }).int().min(1, "Reorder at least 1"),
  usedPerOrder: z.number({ message: "Enter how many each order uses" }).int().min(0),
  takesTurns: z.boolean().default(false),
  supplier: z.string().trim().min(1).nullable(),
  productUrl: z
    .string()
    .trim()
    .url("Enter a full link starting with https://")
    .refine((u) => /^https?:\/\//i.test(u), "Enter a full link starting with https://")
    .nullable(),
  unitCost: z.number().min(0).nullable(),
});

export type Supply = typeof supplies.$inferSelect;
export type UpsertSupply = z.infer<typeof upsertSupplySchema>;

export function isLowOnSupply(s: Pick<Supply, "quantity" | "reorderAt">): boolean {
  return s.quantity <= s.reorderAt;
}

// Every change to a supply's count, newest shown first on /#/supplies. The name
// is copied so rows still read right after a supply is renamed or removed.
export const supplyHistory = sqliteTable("supply_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  supplyId: integer("supply_id").notNull(),
  supplyName: text("supply_name").notNull(),
  change: integer("change").notNull(),
  quantity: integer("quantity").notNull(), // count after the change
  reason: text("reason").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type SupplyHistoryRow = typeof supplyHistory.$inferSelect;

// Books scanned for listing (/#/scan, Batch tab). JSON columns hold the
// shapes in shared/listing.ts.
export const listingBatches = sqliteTable("listing_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  status: text("status").notNull().default("open"), // "open" | "listing" | "done"
  defaults: text("defaults").notNull(), // BatchDefaults
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const batchItems = sqliteTable("batch_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchId: integer("batch_id").notNull(),
  seq: integer("seq").notNull(), // the {SEQ} in the SKU
  sku: text("sku").notNull(),
  isbn13: text("isbn13").notNull(),
  title: text("title").notNull(),
  amazon: text("amazon"), // AmazonBook snapshot, null if not on Amazon
  ebayLowest: real("ebay_lowest"),
  onEbayAlready: integer("on_ebay_already").notNull().default(0),
  box: text("box").notNull().default(""), // where the book is stored, for the {BOX} in its SKU
  labelPrintedAt: text("label_printed_at"), // once set, the SKU no longer changes
  condition: text("condition").notNull(),
  note: text("note").notNull().default(""),
  quantity: integer("quantity").notNull().default(1),
  amazonPrice: real("amazon_price"),
  ebayPrice: real("ebay_price"),
  listAmazon: integer("list_amazon", { mode: "boolean" }).notNull(),
  listEbay: integer("list_ebay", { mode: "boolean" }).notNull(),
  status: text("status").notNull().default("pending"), // "pending" | "listed" | "failed"
  amazonResult: text("amazon_result"), // ListResult
  ebayResult: text("ebay_result"),
  fulfillment: text("fulfillment").notNull().default("mf"), // "mf" | "fba"
  buyCost: real("buy_cost"),
  supplierId: integer("supplier_id"),
  purchasedAt: text("purchased_at"), // yyyy-mm-dd
  expiresAt: text("expires_at"),
  listedBy: text("listed_by"),
  fbaFee: real("fba_fee"), // Amazon's own estimate
  restock: integer("restock", { mode: "boolean" }).notNull().default(false), // reuses a live FBA SKU
  listAbebooks: integer("list_abebooks", { mode: "boolean" }).notNull().default(false),
  abebooksPrice: real("abebooks_price"),
  abebooksResult: text("abebooks_result"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type BatchItemRow = typeof batchItems.$inferSelect;
export type ListingBatchRow = typeof listingBatches.$inferSelect;

export const PLATFORMS = ["whatnot", "ebay", "amazon", "abebooks"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const upsertInventoryItemSchema = z.object({
  sku: z.string().trim().min(1, "SKU is required"),
  title: z.string().trim().min(1, "Title is required"),
  quantity: z.number().int().min(0),
  whatnotVariantId: z.string().trim().min(1).nullable().optional(),
  ebayItemId: z.string().trim().regex(/^\d+$/, "eBay item IDs are numbers").nullable().optional(),
  amazonSku: z.string().trim().min(1).max(40).nullable().optional(),
  abebooksSku: z.string().trim().min(1).max(32).nullable().optional(),
  fba: z.boolean().optional(),
});

export type UpsertInventoryItem = z.infer<typeof upsertInventoryItemSchema>;
export type InventoryItem = typeof inventoryItems.$inferSelect;
export type SyncEvent = typeof syncEvents.$inferSelect;

// Amazon repricer (/#/repricer). One row per book you ship yourself, refreshed
// from Amazon's listings report; rows that leave the report stay, inactive,
// so a min/max set by hand comes back if the book is relisted.
export const repricerListings = sqliteTable("repricer_listings", {
  sku: text("sku").primaryKey(),
  asin: text("asin").notNull(),
  title: text("title").notNull(),
  condition: text("condition"), // "good", "very_good", ...
  price: real("price").notNull(),
  quantity: integer("quantity").notNull().default(0),
  openedAt: text("opened_at"),
  firstPrice: real("first_price"), // the price when first seen, for new listings
  minPrice: real("min_price"),
  maxPrice: real("max_price"),
  minMaxSource: text("min_max_source"), // "manual" | "file" | null
  // Seller Central's own min/max price thresholds: Amazon deactivates an offer
  // priced outside them, so the repricer stays inside.
  amazonMin: real("amazon_min"),
  amazonMax: real("amazon_max"),
  competitorPrice: real("competitor_price"), // landed: price plus shipping
  competitorLabel: text("competitor_label"),
  competitors: integer("competitors"),
  buyBoxPrice: real("buy_box_price"),
  hasBuyBox: integer("has_buy_box", { mode: "boolean" }).notNull().default(false),
  myShipping: real("my_shipping"),
  targetPrice: real("target_price"),
  status: text("status"),
  checkedAt: text("checked_at"),
  changedAt: text("changed_at"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  fba: integer("fba", { mode: "boolean" }).notNull().default(false),
  templateName: text("template_name"), // the repricer template that priced it last
  imageUrl: text("image_url"), // Amazon's cover photo
  imageCheckedAt: text("image_checked_at"),
});

export type RepricerListingRow = typeof repricerListings.$inferSelect;

// Every price the repricer changed on Amazon, or tried to.
export const repricerChanges = sqliteTable("repricer_changes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sku: text("sku").notNull(),
  title: text("title").notNull(),
  oldPrice: real("old_price").notNull(),
  newPrice: real("new_price").notNull(),
  competitorPrice: real("competitor_price"),
  reason: text("reason").notNull(),
  error: text("error"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// eBay repricer (/#/ebay-repricer). What the last check found for each eBay
// listing (the listing itself is in ebay_listings), plus a min set by hand.
export const ebayRepricer = sqliteTable("ebay_repricer", {
  itemId: text("item_id").primaryKey(),
  minPrice: real("min_price"),
  basePrice: real("base_price"), // listed price, or the last one set by hand
  ebayPrice: real("ebay_price"),
  ebayLabel: text("ebay_label"),
  ebayUrl: text("ebay_url"),
  amazonPrice: real("amazon_price"),
  amazonLabel: text("amazon_label"),
  competitorPrice: real("competitor_price"),
  targetPrice: real("target_price"),
  held: integer("held", { mode: "boolean" }).notNull().default(false),
  status: text("status"),
  checkedAt: text("checked_at"),
  changedAt: text("changed_at"),
});

export type EbayRepricerRow = typeof ebayRepricer.$inferSelect;

// Every eBay price changed from the repricer, automatically or by hand.
export const ebayRepricerChanges = sqliteTable("ebay_repricer_changes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull(),
  title: text("title").notNull(),
  oldPrice: real("old_price").notNull(),
  newPrice: real("new_price").notNull(),
  competitorPrice: real("competitor_price"),
  reason: text("reason").notNull(),
  error: text("error"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});
