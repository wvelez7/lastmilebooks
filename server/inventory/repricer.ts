// Amazon repricer for books you ship yourself, in place of SmartRepricer's
// "Lowest MF Price" strategy. Each run:
//   1. reads every listing from the GET_MERCHANT_LISTINGS_ALL_DATA report,
//   2. asks Amazon for each book's offers in its condition (20 books a call),
//   3. matches the cheapest other copy in the same condition (the settings can
//      add better conditions or leave out FBA copies), compared with shipping
//      included, kept within the book's min and max,
//   4. sends the new prices to Amazon, but only while switched on; while off
//      it shows what it would do.
// Runs on its own every few hours while switched on (startRepricer).
// Templates (shared/selling.ts) can aim some listings elsewhere, FBA ones
// included. Without any, everything works as above.
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { repricerChanges, repricerListings } from "@shared/schema";
import type { RepricerListingRow } from "@shared/schema";
import {
  NO_CHANGES,
  CONDITION_ORDER,
  DEFAULT_REPRICER_SETTINGS,
  effectiveMinMax,
  normalizeCondition,
  repricerSettingsSchema,
} from "@shared/repricer";
import type { PriceChangeTotals, RepricerChange, RepricerJob, RepricerListing, RepricerSettings } from "@shared/repricer";
import { floorPrice, repricerTemplateSchema, templateFits, templateRunsNow } from "@shared/selling";
import type { RepricerTemplate, RepricerTemplateInput } from "@shared/selling";
import { db, sqlite } from "../storage";
import * as amazon from "./amazon";
import type { ItemOffers } from "./amazon";
import { fetchReportOfType, parseFlatFile } from "./amazonReturns";
import { parseCsv } from "./ebayReport";
import { getScanSettings } from "./listings";
import { costInputs, skuCostMap } from "./selling";
import { inventoryStore } from "./store";
import { isXlsx, readFirstSheet } from "./xlsx";

const SETTINGS_KEY = "repricer_settings";
const LAST_RUN_KEY = "repricer_last_run";

export function getSettings(): RepricerSettings {
  try {
    const saved = JSON.parse(inventoryStore.getState(SETTINGS_KEY) ?? "{}");
    return repricerSettingsSchema.parse({ ...DEFAULT_REPRICER_SETTINGS, ...saved });
  } catch {
    return DEFAULT_REPRICER_SETTINGS;
  }
}

export function saveSettings(s: RepricerSettings): void {
  const was = getSettings().enabled;
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(s));
  if (s.enabled !== was) {
    inventoryStore.log("info", s.enabled ? "Repricer switched on" : "Repricer switched off");
  }
}

// ---- Deciding a price ----------------------------------------------------

const round = (n: number) => Math.round(n * 100) / 100;
const rank = (c: string) => CONDITION_ORDER.indexOf(c as (typeof CONDITION_ORDER)[number]);

export interface Decision {
  target: number | null; // null = leave the price alone
  status: string;
  competitorPrice: number | null;
  competitorLabel: string | null;
  competitors: number;
  buyBoxPrice: number | null;
  hasBuyBox: boolean;
  myShipping: number;
}

function conditionLabel(c: string) {
  return c.replace(/_/g, " ").replace(/^\w/, (x) => x.toUpperCase());
}

// Exported for testing.
export function decidePrice(
  l: Pick<RepricerListing, "condition" | "price" | "minPrice" | "maxPrice" | "minMaxSource" | "openedAt" | "firstPrice"> &
    Partial<Pick<RepricerListing, "amazonMin" | "amazonMax">>,
  item: ItemOffers,
  s: RepricerSettings,
  now = Date.now(),
): Decision {
  // Amazon doesn't always flag our offer, so one with no seller named, at our
  // price in our condition, is taken to be ours. With a seller named it's a
  // rival we already match.
  const flagged = item.offers.find((o) => o.mine);
  const byPrice = flagged
    ? undefined
    : item.offers.find((o) => o.sellerId === null && !o.fba && Math.abs(o.price - l.price) < 0.01 && normalizeCondition(o.condition) === normalizeCondition(l.condition));
  const mine = flagged ?? byPrice;
  item = byPrice ? { ...item, offers: item.offers.map((o) => (o === byPrice ? { ...o, mine: true } : o)) } : item;
  const myShipping = mine?.shipping ?? s.myShipping;
  const base = {
    competitorPrice: null,
    competitorLabel: null,
    competitors: 0,
    buyBoxPrice: item.buyBox ? round(item.buyBox.price + item.buyBox.shipping) : null,
    hasBuyBox: Boolean(mine?.buyBoxWinner),
    myShipping,
  };
  const myCondition = normalizeCondition(l.condition);
  if (!myCondition) return { ...base, target: null, status: "Condition isn't repriced" };
  if (item.error) return { ...base, target: null, status: `Price check failed: ${item.error}` };
  const range = effectiveMinMax(l, s, now);
  // Never outside Seller Central's thresholds, or Amazon deactivates the offer.
  const min = round(Math.max(range.min, l.amazonMin ?? 0));
  const max = round(Math.min(range.max, l.amazonMax ?? Infinity));
  if (min > max) return { ...base, target: null, status: `Min ${min.toFixed(2)} is above max ${max.toFixed(2)}` };
  // Already below the listed price (lowered before that rule): left as it is.
  if (range.source === "listed" && l.price < min - 0.005) {
    return { ...base, target: null, status: `Below your listed price $${min.toFixed(2)}: left as it is` };
  }

  const rivals = item.offers
    .filter((o) => !o.mine && (s.competeWithFba || !o.fba))
    .filter((o) => {
      const c = normalizeCondition(o.condition);
      return c !== null && (s.sameConditionOnly ? c === myCondition : rank(c) <= rank(myCondition));
    })
    .filter((o) => s.minFeedbackPercent === 0 || o.feedbackPercent === null || o.feedbackPercent >= s.minFeedbackPercent)
    .sort((a, b) => a.price + a.shipping - (b.price + b.shipping));
  const lowest = rivals[0];
  const clamp = (p: number) => round(Math.min(max, Math.max(min, p)));

  if (!lowest) {
    const target = s.noCompetition === "max" ? max : clamp(l.price);
    return {
      ...base,
      target,
      status: s.noCompetition === "max" ? "No competition: at max" : target === l.price ? "No competition: kept" : "No competition: moved inside min/max",
    };
  }

  const landed = round(lowest.price + lowest.shipping);
  const wanted = round(landed - myShipping);
  const target = clamp(wanted);
  const label = `${lowest.fba ? "FBA" : "MF"} ${conditionLabel(normalizeCondition(lowest.condition)!)}`;
  return {
    ...base,
    competitorPrice: landed,
    competitorLabel: label,
    competitors: rivals.length,
    target,
    status: wanted < min ? "At min: competitor is lower" : wanted > max ? "At max" : "Matching lowest",
  };
}

// A book at the $120 placeholder is matched by the same rule as any other
// book, up or down, or priced at $144.77 when there's none;
// its min then goes 20% under that price. Seller Central's min/max still apply.
export const PLACEHOLDER_PRICE = 120;
export const NO_COMPETITION_PRICE = 144.77;
export const isPlaceholder = (p: number) => Math.abs(p - PLACEHOLDER_PRICE) < 0.005;

// Exported for testing. null when the book can't be priced (failed check, other condition).
export function placeholderDecision(
  l: Pick<RepricerListing, "condition" | "price" | "openedAt" | "firstPrice"> & Partial<Pick<RepricerListing, "amazonMin" | "amazonMax">>,
  item: ItemOffers,
  s: RepricerSettings,
): (Decision & { newPrice: number; minPrice: number; maxPrice: number }) | null {
  if (item.error || !normalizeCondition(l.condition)) return null;
  const free = decidePrice({ ...l, minPrice: 0.99, maxPrice: 100_000, minMaxSource: "manual" }, item, { ...s, noCompetition: "keep" });
  const none = free.competitorPrice === null;
  const clamp = (p: number) => round(Math.min(l.amazonMax ?? Infinity, Math.max(l.amazonMin ?? 0, p)));
  const newPrice = none ? clamp(NO_COMPETITION_PRICE) : (free.target ?? l.price);
  const minPrice = round(newPrice * 0.8);
  return {
    ...free,
    target: Math.abs(newPrice - l.price) >= 0.01 ? newPrice : null,
    status: `From $120 placeholder: ${newPrice.toFixed(2)} (${none ? "no other sellers" : `matches ${free.competitorLabel}`}), min ${minPrice.toFixed(2)}`,
    newPrice,
    minPrice,
    maxPrice: Math.max(s.defaultMax, newPrice),
  };
}

// ---- Templates --------------------------------------------------------------------

export function listTemplates(): RepricerTemplate[] {
  const rows = sqlite.prepare("SELECT id, data FROM repricer_templates ORDER BY position, id").all() as { id: number; data: string }[];
  return rows.map((r) => ({ id: r.id, ...repricerTemplateSchema.parse(JSON.parse(r.data)) }));
}

// The whole list in order, since the first that fits a book wins.
export function saveTemplates(templates: RepricerTemplateInput[]): RepricerTemplate[] {
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM repricer_templates").run();
    const add = sqlite.prepare("INSERT INTO repricer_templates (position, data) VALUES (?, ?)");
    templates.forEach((t, i) => add.run(i, JSON.stringify(t)));
  })();
  return listTemplates();
}

const AT_FLOOR = "At min: this template's floor";
const pricesFba = () => listTemplates().some((t) => t.enabled && t.channel === "fba");

// Exported for testing. The same offers and min/max as the main rule, but aimed
// where the template says and never under its floor.
export function templateDecision(
  l: Parameters<typeof decidePrice>[0] & { fba: boolean },
  item: ItemOffers,
  t: RepricerTemplateInput,
  s: RepricerSettings,
  buyCost: number | null,
  now: Date,
): Decision {
  // Lets the main rule find our offer, the Buy Box and any failed check.
  const base = decidePrice({ ...l, minPrice: 0.99, maxPrice: 100_000, minMaxSource: "manual", amazonMin: null, amazonMax: null }, item, s, now.getTime());
  const myShipping = l.fba ? 0 : base.myShipping;
  const leave = (status: string): Decision => ({ ...base, myShipping, target: null, status });
  const myCondition = normalizeCondition(l.condition);
  if (item.error || !myCondition) return leave(base.status);
  if (!templateRunsNow(t, now)) return leave("Outside this template's hours");
  const floor = floorPrice(t, costInputs(l.fba ? "fba" : "mf", buyCost, null), getScanSettings());
  if (floor === null) return leave("Needs a buy cost before this template can price it");

  // A min/max typed on the book wins, then the template's own, then the usual one.
  const usual = effectiveMinMax(l, s, now.getTime());
  const own = usual.source === "manual";
  const min = round(Math.max(own ? usual.min : (t.minPrice ?? usual.min), floor, l.amazonMin ?? 0));
  const max = round(Math.min(own ? usual.max : (t.maxPrice ?? Math.max(usual.max, min)), l.amazonMax ?? Infinity));
  if (min > max) return leave(`Min ${min.toFixed(2)} is above max ${max.toFixed(2)}`);
  const clamp = (p: number) => round(Math.min(max, Math.max(min, p)));

  // Unflagged offers at our exact price in our condition are ours (see decidePrice).
  const flagged = item.offers.some((o) => o.mine);
  const isMine = (o: ItemOffers["offers"][number]) =>
    o.mine || (!flagged && o.sellerId === null && o.fba === l.fba && Math.abs(o.price - l.price) < 0.01 && normalizeCondition(o.condition) === myCondition);
  const rivals = item.offers
    .filter((o) => !isMine(o))
    .filter((o) => (t.compareWith === "lowest_mf" ? !o.fba : t.compareWith === "lowest_fba" ? o.fba : true))
    .filter((o) => {
      const c = normalizeCondition(o.condition);
      return c !== null && (s.sameConditionOnly ? c === myCondition : rank(c) <= rank(myCondition));
    })
    .filter((o) => s.minFeedbackPercent === 0 || o.feedbackPercent === null || o.feedbackPercent >= s.minFeedbackPercent)
    .sort((a, b) => a.price + a.shipping - (b.price + b.shipping));

  let landed: number | null = null;
  let label = "";
  if (t.compareWith === "buy_box") {
    if (base.hasBuyBox) return { ...base, myShipping, target: clamp(l.price), status: "You have the Buy Box: kept" };
    landed = base.buyBoxPrice;
    label = "Buy Box";
  } else if (rivals[0]) {
    landed = round(rivals[0].price + rivals[0].shipping);
    label = `${rivals[0].fba ? "FBA" : "MF"} ${conditionLabel(normalizeCondition(rivals[0].condition)!)}`;
  }
  if (landed === null) {
    return { ...base, myShipping, competitorPrice: null, competitorLabel: null, competitors: 0, target: s.noCompetition === "max" ? max : clamp(l.price), status: "Nothing to compare with" };
  }
  const step = t.unit === "%" ? landed * (t.amount / 100) : t.amount;
  const aim = t.direction === "match" ? landed : t.direction === "above" ? landed + step : landed - step;
  const wanted = round(aim - myShipping);
  return {
    ...base,
    myShipping,
    competitorPrice: landed,
    competitorLabel: label,
    competitors: rivals.length,
    target: clamp(wanted),
    status: wanted < min ? (min === round(floor) ? AT_FLOOR : "At min") : wanted > max ? "At max" : `Following the ${label} price`,
  };
}

export interface TemplateReport {
  name: string;
  books: number;
  withBuyBox: number;
  atFloor: number;
  changes30Days: number;
  averagePrice: number | null;
}

export function templateReport(): TemplateReport[] {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const recent = listChanges(100_000).filter((c) => !c.error && c.createdAt >= since);
  const listings = listListings(true);
  return listTemplates().map((t) => {
    const mine = listings.filter((l) => l.templateName === t.name);
    return {
      name: t.name,
      books: mine.length,
      withBuyBox: mine.filter((l) => l.hasBuyBox).length,
      atFloor: mine.filter((l) => l.status === AT_FLOOR).length,
      changes30Days: recent.filter((c) => c.reason.startsWith(`${t.name}: `)).length,
      averagePrice: mine.length ? round(mine.reduce((n, l) => n + l.price, 0) / mine.length) : null,
    };
  });
}

// ---- Listings from Amazon's report ---------------------------------------

// item-condition in the listings report.
const REPORT_CONDITIONS: Record<string, string> = {
  "1": "like_new",
  "2": "very_good",
  "3": "good",
  "4": "acceptable",
  "11": "new",
};

// "2026-10-03 14:21:33 PDT" → ISO; the time zone is ignored, the day is what matters.
function openDate(s: string | undefined): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T]?(\d{2}:\d{2}:\d{2})?/.exec(s ?? "");
  return m ? `${m[1]}T${m[2] ?? "00:00:00"}Z` : null;
}

const isFbaRow = (r: Record<string, string>) => Boolean(r.fulfillmentchannel) && r.fulfillmentchannel.toUpperCase() !== "DEFAULT";

// Exported for testing. Books you ship yourself that are for sale now, plus
// FBA ones when a template prices them (Amazon's report has no FBA stock count).
export function parseListingsReport(text: string, withFba = false) {
  return parseFlatFile(text)
    .filter((r) => (r.status ?? "Active").toLowerCase() === "active")
    .filter((r) => withFba || !isFbaRow(r))
    .map((r) => ({
      sku: r.sellersku,
      asin: r.asin1 || r.productid || "",
      title: r.itemname || r.sellersku,
      condition: REPORT_CONDITIONS[r.itemcondition] ?? (r.itemcondition ? `other_${r.itemcondition}` : null),
      price: Number(r.price),
      quantity: Number(r.quantity) || 0,
      openedAt: openDate(r.opendate),
      fba: isFbaRow(r),
    }))
    .filter((r) => r.sku && r.asin && Number.isFinite(r.price) && r.price > 0 && (r.fba || r.quantity > 0));
}

function saveListings(found: ReturnType<typeof parseListingsReport>): void {
  const seen = new Set(found.map((l) => l.sku));
  db.transaction((tx) => {
    for (const l of found) {
      const existing = tx.select().from(repricerListings).where(eq(repricerListings.sku, l.sku)).get();
      if (existing) {
        tx.update(repricerListings)
          .set({ asin: l.asin, title: l.title, condition: l.condition, price: l.price, quantity: l.quantity, openedAt: l.openedAt, fba: l.fba, active: true })
          .where(eq(repricerListings.sku, l.sku))
          .run();
      } else {
        tx.insert(repricerListings).values({ ...l, firstPrice: l.price, active: true }).run();
      }
    }
    for (const row of tx.select({ sku: repricerListings.sku }).from(repricerListings).where(eq(repricerListings.active, true)).all()) {
      if (!seen.has(row.sku)) tx.update(repricerListings).set({ active: false }).where(eq(repricerListings.sku, row.sku)).run();
    }
  });
}

// Cover photos aren't in Amazon's report, so they're looked up once per book. A
// book with no photo is tried again after a week.
const PHOTO_RETRY_MS = 7 * 86_400_000;
let fillingPhotos = false;

async function fillPhotos(): Promise<void> {
  if (fillingPhotos) return;
  fillingPhotos = true;
  try {
    const cutoff = new Date(Date.now() - PHOTO_RETRY_MS).toISOString();
    const rows = db
      .selectDistinct({ asin: repricerListings.asin })
      .from(repricerListings)
      .where(
        and(
          eq(repricerListings.active, true),
          isNull(repricerListings.imageUrl),
          or(isNull(repricerListings.imageCheckedAt), lt(repricerListings.imageCheckedAt, cutoff)),
        ),
      )
      .all()
      .filter((r) => /^[A-Z0-9]{10}$/.test(r.asin)); // one bad ID would fail its whole call
    for (let i = 0; i < rows.length; i += amazon.PHOTOS_PER_CALL) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1000)); // catalog calls allow 2 a second
      const asins = rows.slice(i, i + amazon.PHOTOS_PER_CALL).map((r) => r.asin);
      const photos = await amazon.coverThumbnails(asins);
      const imageCheckedAt = new Date().toISOString();
      db.update(repricerListings).set({ imageCheckedAt }).where(inArray(repricerListings.asin, asins)).run();
      for (const [asin, imageUrl] of Array.from(photos)) {
        db.update(repricerListings).set({ imageUrl }).where(eq(repricerListings.asin, asin)).run();
      }
    }
  } catch (e) {
    // The rest are picked up after the next listings refresh.
    inventoryStore.log("warn", `Couldn't get book photos from Amazon: ${(e as Error).message}`);
  } finally {
    fillingPhotos = false;
  }
}

const LISTINGS_AT_KEY = "amazon_listings_refreshed_at";

// Refreshes the stored listings without repricing anything; the profit page
// uses it for what your listed books are worth.
export async function refreshListings(): Promise<number> {
  const found = parseListingsReport(await fetchReportOfType("GET_MERCHANT_LISTINGS_ALL_DATA"), pricesFba());
  if (found.length === 0) throw new Error("Amazon's listings report had no books you ship yourself");
  saveListings(found);
  void fillPhotos();
  inventoryStore.setState(LISTINGS_AT_KEY, new Date().toISOString());
  return found.length;
}

// How Amazon's listings report splits up, to explain the repricer's count:
// it only reprices active books you ship yourself that have stock and a price.
export async function reportSummary() {
  const rows = parseFlatFile(await fetchReportOfType("GET_MERCHANT_LISTINGS_ALL_DATA"));
  const counts: Record<string, number> = {};
  const add = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  for (const r of rows) {
    const status = (r.status || "Active").toLowerCase();
    const fba = r.fulfillmentchannel && r.fulfillmentchannel.toUpperCase() !== "DEFAULT";
    const qty = Number(r.quantity) || 0;
    add(`status: ${status}`);
    add(fba ? "channel: FBA (Amazon ships)" : "channel: you ship");
    if (status === "active") {
      if (fba) add("active, FBA (not repriced)");
      else if (qty <= 0) add("active, you ship, no stock (not repriced)");
      else if (!(Number(r.price) > 0)) add("active, you ship, no price (not repriced)");
      else if (!(r.asin1 || r.productid)) add("active, you ship, no ASIN (not repriced)");
      else add("active, you ship, in stock (repriced)");
    }
  }
  return { total: rows.length, counts };
}

export function listingsRefreshedAt(): string | null {
  return inventoryStore.getState(LISTINGS_AT_KEY) ?? null;
}

// ---- A run -----------------------------------------------------------------

const job: RepricerJob = {
  running: false,
  step: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  checked: 0,
  changed: 0,
  failed: 0,
};

export function repricerJob(): RepricerJob {
  return { ...job };
}

export function startRun(): RepricerJob {
  if (!amazon.amazonListingConfigured()) {
    throw new Error("Set AMAZON_SELLER_ID and the Amazon keys on the server first");
  }
  if (!job.running) void run();
  return repricerJob();
}

async function run(): Promise<void> {
  const settings = getSettings();
  Object.assign(job, {
    running: true,
    step: "Getting your listings from Amazon",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    checked: 0,
    changed: 0,
    failed: 0,
  });
  inventoryStore.setState(LAST_RUN_KEY, job.startedAt!);
  try {
    const templates = listTemplates();
    const found = parseListingsReport(await fetchReportOfType("GET_MERCHANT_LISTINGS_ALL_DATA"), pricesFba());
    if (found.length === 0) throw new Error("Amazon's listings report had no books you ship yourself");
    saveListings(found);
    void fillPhotos();
    inventoryStore.setState(LISTINGS_AT_KEY, new Date().toISOString());

    // Seller Central's min/max for every book, so no price goes outside them.
    const unread = new Set<string>();
    const listed = db.select().from(repricerListings).where(eq(repricerListings.active, true)).all();
    for (let i = 0; i < listed.length; i++) {
      job.step = `Reading Amazon's min/max: ${i + 1} of ${listed.length} books`;
      try {
        const state = await amazon.getListingState(listed[i].sku);
        db.update(repricerListings)
          .set({ amazonMin: state.minAllowed, amazonMax: state.maxAllowed })
          .where(eq(repricerListings.sku, listed[i].sku))
          .run();
      } catch {
        unread.add(listed[i].sku);
      }
      await new Promise((r) => setTimeout(r, 220)); // listing calls allow 5 a second
    }

    const rows = db.select().from(repricerListings).where(eq(repricerListings.active, true)).all();
    const offers = new Map<string, ItemOffers>();
    for (const isNew of [false, true]) {
      const asins = Array.from(
        new Set(rows.filter((r) => (r.condition === "new") === isNew && normalizeCondition(r.condition)).map((r) => r.asin)),
      );
      if (asins.length === 0) continue;
      const before = offers.size;
      for (const o of await amazon.getOffersInBatches(asins, isNew, (done) => {
        job.step = `Checking competitors: ${before + done} of ${rows.length} books`;
      })) {
        offers.set(`${isNew}:${o.asin}`, o);
      }
    }

    job.step = settings.enabled ? "Updating prices on Amazon" : "Working out prices (switched off, nothing sent)";
    const now = new Date().toISOString();
    const costs = skuCostMap();
    for (const listed of rows) {
      const row = db.select().from(repricerListings).where(eq(repricerListings.sku, listed.sku)).get() ?? listed;
      // Changed by hand while this check was going: these offers are from before
      // that, so it waits for the next check.
      if (row.changedAt !== listed.changedAt) continue;
      const template = templates.find((t) => templateFits(t, row, new Date(now)));
      if (row.fba && !template) {
        db.update(repricerListings).set({ status: "No FBA template covers this book", templateName: null, targetPrice: null, checkedAt: now }).where(eq(repricerListings.sku, row.sku)).run();
        continue;
      }
      const item = offers.get(`${row.condition === "new"}:${row.asin}`) ?? { asin: row.asin, offers: [], buyBox: null, error: null };
      let d: Decision;
      const placeholder = unread.has(row.sku) || row.fba || !isPlaceholder(row.price) ? null : placeholderDecision(row, item, settings);
      if (placeholder) {
        // The min is set by hand to 20% under the matched price.
        db.update(repricerListings)
          .set({ minPrice: placeholder.minPrice, maxPrice: placeholder.maxPrice, minMaxSource: "manual" })
          .where(eq(repricerListings.sku, row.sku))
          .run();
        d = placeholder;
      } else if (template && !unread.has(row.sku)) {
        const listing = { ...row, minMaxSource: row.minMaxSource as RepricerListing["minMaxSource"] };
        d = templateDecision(listing, item, template, settings, costs[row.sku] ?? null, new Date(now));
      } else {
        d = unread.has(row.sku)
          ? { ...decidePrice({ ...row, minMaxSource: row.minMaxSource as RepricerListing["minMaxSource"] }, item, settings), target: null, status: "Couldn't read Amazon's min/max: left alone" }
          : decidePrice({ ...row, minMaxSource: row.minMaxSource as RepricerListing["minMaxSource"] }, item, settings);
      }
      job.checked++;
      const patch: Partial<RepricerListingRow> = {
        competitorPrice: d.competitorPrice,
        competitorLabel: d.competitorLabel,
        competitors: d.competitors,
        buyBoxPrice: d.buyBoxPrice,
        hasBuyBox: d.hasBuyBox,
        myShipping: d.myShipping,
        targetPrice: d.target,
        status: d.status,
        templateName: template?.name ?? null,
        checkedAt: now,
      };
      if (d.target !== null && Math.abs(d.target - row.price) >= 0.01) {
        job.changed++;
        // Read live, so switching off stops a run that is already going.
        if (getSettings().enabled) {
          let error: string | null = null;
          try {
            await amazon.setOfferPrice(row.sku, d.target);
            patch.price = d.target;
            patch.changedAt = now;
          } catch (e) {
            error = (e as Error).message;
            job.failed++;
          }
          db.insert(repricerChanges)
            .values({
              sku: row.sku,
              title: row.title,
              oldPrice: row.price,
              newPrice: d.target,
              competitorPrice: d.competitorPrice,
              reason: template ? `${template.name}: ${d.status}` : d.status,
              error,
            })
            .run();
          await new Promise((r) => setTimeout(r, 250)); // listings calls allow 5 a second
        }
      }
      db.update(repricerListings).set(patch).where(eq(repricerListings.sku, row.sku)).run();
    }
    if (settings.enabled && job.changed > 0) {
      inventoryStore.log(
        job.failed ? "warn" : "info",
        `Repricer changed ${job.changed - job.failed} Amazon prices${job.failed ? `; ${job.failed} failed` : ""}`,
      );
    }
  } catch (e) {
    job.error = (e as Error).message;
    inventoryStore.log("error", `Repricer failed: ${job.error}`);
  } finally {
    job.running = false;
    job.step = null;
    job.finishedAt = new Date().toISOString();
  }
}

// Every few minutes, run if switched on and the last run is old enough.
// While switched off, the list of books is still refreshed every hour, so new
// listings show up without a run.
const LISTINGS_EVERY_MS = 60 * 60_000;
let refreshingListings = false;

async function refreshListingsIfStale(): Promise<void> {
  const at = listingsRefreshedAt();
  if (refreshingListings || job.running || (at && Date.now() - new Date(at).getTime() < LISTINGS_EVERY_MS)) return;
  refreshingListings = true;
  try {
    await refreshListings();
  } catch (e) {
    inventoryStore.log("warn", `Amazon listings refresh failed: ${(e as Error).message}`);
  } finally {
    refreshingListings = false;
  }
}

export function startRepricer(): void {
  if (!amazon.amazonListingConfigured()) return;
  setTimeout(() => void fillPhotos(), 15_000);
  setTimeout(() => void refreshListingsIfStale(), 60_000);
  setInterval(() => {
    const s = getSettings();
    if (!s.enabled) {
      void refreshListingsIfStale();
      return;
    }
    if (job.running) return;
    const last = inventoryStore.getState(LAST_RUN_KEY);
    if (last && Date.now() - new Date(last).getTime() < s.intervalHours * 3_600_000) return;
    void run();
  }, 5 * 60_000);
}

// ---- What the page shows ---------------------------------------------------

// Successful changes per SKU, for sorting by how much a price has moved.
function changeTotals(): Map<string, PriceChangeTotals> {
  const rows = db
    .select({
      key: repricerChanges.sku,
      changeCount: sql<number>`count(*)`,
      netChange: sql<number>`round(sum(${repricerChanges.newPrice} - ${repricerChanges.oldPrice}), 2)`,
      lastChangedAt: sql<string>`max(${repricerChanges.createdAt})`,
    })
    .from(repricerChanges)
    .where(isNull(repricerChanges.error))
    .groupBy(repricerChanges.sku)
    .all();
  return new Map(rows.map(({ key, ...t }) => [key, t]));
}

// FBA books are left out unless asked for: their stock is Amazon's to count.
export function listListings(withFba = false): RepricerListing[] {
  const totals = changeTotals();
  return db
    .select()
    .from(repricerListings)
    .where(eq(repricerListings.active, true))
    .orderBy(asc(repricerListings.title))
    .all()
    .filter((r) => withFba || !r.fba)
    .map(({ active: _active, imageCheckedAt: _imageCheckedAt, ...r }) => ({
      ...r,
      minMaxSource: r.minMaxSource as RepricerListing["minMaxSource"],
      ...(totals.get(r.sku) ?? NO_CHANGES),
    }));
}

// Every change for one book, newest first, failed attempts included.
export function listHistory(sku: string): RepricerChange[] {
  return db.select().from(repricerChanges).where(eq(repricerChanges.sku, sku)).orderBy(desc(repricerChanges.id)).all();
}

export function listChanges(limit = 300): RepricerChange[] {
  return db.select().from(repricerChanges).orderBy(desc(repricerChanges.id)).limit(limit).all();
}

// A price typed in by hand (inventory page). Checked against Seller Central's
// min/max first, since Amazon deactivates an offer priced outside them. The new
// price becomes the book's listed price, so "never go below the price I listed
// it at" holds it from now on.
export async function setPriceByHand(sku: string, raw: number): Promise<void> {
  const price = Math.round(raw * 100) / 100;
  const row = db.select().from(repricerListings).where(eq(repricerListings.sku, sku)).get();
  if (!row || !row.active) throw new Error("Not one of your active Amazon listings");
  const state = await amazon.getListingState(sku);
  if (state.minAllowed !== null && price < state.minAllowed) {
    throw new Error(`Seller Central's minimum for this book is $${state.minAllowed.toFixed(2)}; Amazon would deactivate it below that`);
  }
  if (state.maxAllowed !== null && price > state.maxAllowed) {
    throw new Error(`Seller Central's maximum for this book is $${state.maxAllowed.toFixed(2)}; Amazon would deactivate it above that`);
  }
  let error: string | null = null;
  try {
    await amazon.setOfferPrice(sku, price);
  } catch (e) {
    error = (e as Error).message;
  }
  db.insert(repricerChanges)
    .values({ sku, title: row.title, oldPrice: row.price, newPrice: price, competitorPrice: row.competitorPrice, reason: "Changed by hand", error })
    .run();
  if (error) throw new Error(error);
  db.update(repricerListings)
    .set({
      price,
      firstPrice: price,
      targetPrice: null,
      status: "Changed by hand",
      changedAt: new Date().toISOString(),
      amazonMin: state.minAllowed,
      amazonMax: state.maxAllowed,
    })
    .where(eq(repricerListings.sku, sku))
    .run();
}

// null for both puts the book back on the automatic min/max.
export function saveMinMax(sku: string, min: number | null, max: number | null): void {
  db.update(repricerListings)
    .set(min === null || max === null ? { minPrice: null, maxPrice: null, minMaxSource: null } : { minPrice: min, maxPrice: max, minMaxSource: "manual" })
    .where(eq(repricerListings.sku, sku))
    .run();
}

export function setMinMax(sku: string, min: number | null, max: number | null): RepricerListing | null {
  saveMinMax(sku, min, max);
  return listListings(true).find((l) => l.sku === sku) ?? null;
}

export class MinMaxFileError extends Error {}

// SmartRepricer's inventory export (.xlsx or .csv): SKU, Min Price, Max Price,
// and, when there, Asin, Product Name and LISTING PRICE so books not seen yet
// still get their min/max. A min/max set by hand on the page is kept.
export function importMinMaxFile(bytes: Buffer): { updated: number; added: number; keptManual: number; skipped: number } {
  let table: string[][];
  try {
    table = isXlsx(bytes) ? readFirstSheet(bytes) : (() => {
      const text = bytes.toString("utf8").replace(/^﻿/, "");
      return text.split(/\r?\n/, 1)[0].includes("\t")
        ? text.split(/\r?\n/).map((l) => l.split("\t"))
        : parseCsv(text.endsWith("\n") ? text : `${text}\n`);
    })();
  } catch (e) {
    throw new MinMaxFileError(`Couldn't read the file: ${(e as Error).message}`);
  }
  const headers = (table[0] ?? []).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const col = (...names: string[]) => headers.findIndex((h) => names.includes(h));
  const [skuCol, minCol, maxCol] = [col("sku", "sellersku"), col("minprice", "min"), col("maxprice", "max")];
  if (skuCol < 0 || minCol < 0 || maxCol < 0) {
    throw new MinMaxFileError("The file needs SKU, Min Price and Max Price columns");
  }
  const [asinCol, titleCol, priceCol] = [col("asin", "asin1"), col("productname", "title", "itemname"), col("listingprice", "price")];
  const money = (s: string | undefined) => {
    const n = Number((s ?? "").replace(/[$,\s]/g, ""));
    return s && Number.isFinite(n) && n > 0 ? n : null;
  };
  const result = { updated: 0, added: 0, keptManual: 0, skipped: 0 };
  db.transaction((tx) => {
    for (const r of table.slice(1)) {
      const sku = (r[skuCol] ?? "").trim();
      const [min, max] = [money(r[minCol]), money(r[maxCol])];
      if (!sku || min === null || max === null || min > max) {
        if (r.some((c) => c.trim())) result.skipped++;
        continue;
      }
      const existing = tx.select().from(repricerListings).where(eq(repricerListings.sku, sku)).get();
      if (existing?.minMaxSource === "manual") {
        result.keptManual++;
      } else if (existing) {
        tx.update(repricerListings).set({ minPrice: min, maxPrice: max, minMaxSource: "file" }).where(eq(repricerListings.sku, sku)).run();
        result.updated++;
      } else {
        // Shown once the next run finds it on Amazon.
        tx.insert(repricerListings)
          .values({
            sku,
            // Excel turns ISBN-style ASINs into numbers and drops the leading zero.
            asin: asinCol >= 0 ? (r[asinCol] ?? "").trim().replace(/^\d{1,9}$/, (a) => a.padStart(10, "0")) : "",
            title: titleCol >= 0 ? (r[titleCol] ?? "").trim() || sku : sku,
            price: (priceCol >= 0 ? money(r[priceCol]) : null) ?? min,
            minPrice: min,
            maxPrice: max,
            minMaxSource: "file",
            active: false,
          })
          .run();
        result.added++;
      }
    }
  });
  inventoryStore.log("info", `Repricer min/max file: ${result.updated + result.added} books, ${result.keptManual} set by hand kept`);
  return result;
}
