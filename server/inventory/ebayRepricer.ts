// eBay repricer. Each check:
//   1. takes the active eBay listings (kept fresh by the listing refresh),
//   2. finds the cheapest other eBay copy of each ISBN (Browse API) and the
//      cheapest Amazon offer in that condition (20 books a call),
//   3. matches the cheapest copy in the same or better condition, compared
//      with shipping included, never below the book's min; big drops are
//      held for approval,
//   4. sends new prices to eBay, but only while switched on.
// Prices can also be changed by hand from the page (applyPrices).
import { desc, eq, isNull, sql } from "drizzle-orm";
import { ebayListings, ebayRepricer, ebayRepricerChanges, repricerListings } from "@shared/schema";
import type { EbayListingRow, EbayRepricerRow } from "@shared/schema";
import { toIsbn13 } from "@shared/profit";
import { CONDITION_LABELS, CONDITION_ORDER, NO_CHANGES, normalizeCondition } from "@shared/repricer";
import type { PriceChangeTotals, RepricerCondition } from "@shared/repricer";
import { DEFAULT_EBAY_REPRICER_SETTINGS, ebayRepricerSettingsSchema, effectiveMin } from "@shared/ebayRepricer";
import type {
  EbayRepricerChange,
  EbayRepricerJob,
  EbayRepricerListing,
  EbayRepricerSettings,
} from "@shared/ebayRepricer";
import { db } from "../storage";
import * as ebay from "./ebay";
import * as amazon from "./amazon";
import type { ItemOffers } from "./amazon";
import { inventoryStore } from "./store";

const SETTINGS_KEY = "ebay_repricer_settings";
const LAST_RUN_KEY = "ebay_repricer_last_run";

export function getSettings(): EbayRepricerSettings {
  try {
    const saved = JSON.parse(inventoryStore.getState(SETTINGS_KEY) ?? "{}");
    return ebayRepricerSettingsSchema.parse({ ...DEFAULT_EBAY_REPRICER_SETTINGS, ...saved });
  } catch {
    return DEFAULT_EBAY_REPRICER_SETTINGS;
  }
}

export function saveSettings(s: EbayRepricerSettings): void {
  const was = getSettings().enabled;
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(s));
  if (s.enabled !== was) {
    inventoryStore.log("info", s.enabled ? "eBay repricer switched on" : "eBay repricer switched off");
  }
}

// ---- Deciding a price ----------------------------------------------------

const round = (n: number) => Math.round(n * 100) / 100;
const rank = (c: RepricerCondition) => CONDITION_ORDER.indexOf(c);

// eBay says "Brand New"; otherwise books use the same names as Amazon.
export function ebayCondition(raw: string | null | undefined): RepricerCondition | null {
  if (/brand\s*new/i.test(raw ?? "")) return "new";
  return normalizeCondition(raw);
}

export interface Rival {
  source: "eBay" | "Amazon";
  price: number;
  shipping: number;
  condition: RepricerCondition | null;
  fba?: boolean;
  url?: string | null;
}

export interface Decision {
  ebay: Rival | null;
  amazon: Rival | null;
  competitorPrice: number | null;
  target: number | null;
  held: boolean;
  status: string;
}

const landed = (r: Rival) => round(r.price + r.shipping);
export function rivalLabel(r: Rival): string {
  const cond = r.condition ? CONDITION_LABELS[r.condition] : "Used";
  return r.source === "Amazon" ? `${r.fba ? "FBA" : "Seller"} ${cond}` : cond;
}

// New books are often listed at a $120 placeholder until they're priced, so
// that price is never used as a starting price and its drop isn't held.
export const PLACEHOLDER_PRICE = 120;
export const isPlaceholder = (p: number | null | undefined) => p != null && Math.abs(p - PLACEHOLDER_PRICE) < 0.005;

// Exported for testing.
export function decidePrice(
  l: Pick<EbayListingRow, "price" | "shipping" | "condition">,
  minPrice: number | null,
  rivals: Rival[],
  s: EbayRepricerSettings,
): Decision {
  const mine = ebayCondition(l.condition);
  // Unknown condition on our side: compare with every copy.
  const fair = rivals
    .filter((r) => mine === null || (r.condition !== null && rank(r.condition) <= rank(mine)))
    .sort((a, b) => landed(a) - landed(b));
  const best = (src: Rival["source"]) => fair.find((r) => r.source === src) ?? null;
  const base = { ebay: best("eBay"), amazon: best("Amazon"), competitorPrice: null, target: null, held: false };
  if (!fair.length) return { ...base, status: "No competition: kept" };

  const myShipping = l.shipping ?? s.shippingEstimate;
  const min = minPrice ?? s.defaultMin;
  // eBay copies are matched after taking off your shipping; Amazon copies are
  // beaten by a further percent, since buyers there don't pay you shipping.
  const wantedFor = (r: Rival) =>
    r.source === "Amazon"
      ? round((landed(r) - myShipping) * (1 - s.amazonDiscountPercent / 100) - s.undercut)
      : round(landed(r) - myShipping - s.undercut);
  const lowest = fair.reduce((a, b) => (wantedFor(b) < wantedFor(a) ? b : a));
  const wanted = wantedFor(lowest);
  const out = { ...base, competitorPrice: landed(lowest) };
  const from =
    lowest.source === "Amazon" && s.amazonDiscountPercent > 0
      ? `${s.amazonDiscountPercent}% under Amazon ${rivalLabel(lowest)}`
      : `${lowest.source} ${rivalLabel(lowest)}`;

  if (wanted >= l.price - 0.005) {
    if (s.allowRaise && wanted - l.price >= 0.01) return { ...out, target: wanted, status: `Raising to ${from}` };
    return { ...out, status: "Already the lowest" };
  }
  let target = wanted;
  let status = lowest.source === "Amazon" && s.amazonDiscountPercent > 0 ? `Pricing ${from}` : `Matching ${from}`;
  if (wanted < min) {
    if (l.price <= min) return { ...out, status: `At min: ${from} is lower` };
    target = min;
    status = `Down to min: ${from} is lower`;
  }
  target = Math.max(0.99, round(target));
  const held = !isPlaceholder(l.price) && target < l.price * (1 - s.holdPercent / 100);
  if (held) status = `Held: ${Math.round((1 - target / l.price) * 100)}% drop needs your OK (${from})`;
  return { ...out, target, held, status };
}

// A book at the $120 placeholder is matched to the cheapest copy in the same
// or better condition, up or down, or priced at $144.77 when there's none;
// its min then goes 20% under that price.
export const NO_COMPETITION_PRICE = 144.77;
// eBay searches per run: 180 an hour stays under eBay's 5,000 a day with
// room left for the scanner.
export const EBAY_SEARCHES_PER_RUN = 180;
export const PLACEHOLDER_MIN_SHARE = 0.8;

// Exported for testing. target is the new price; minPrice the book's new min.
export function placeholderDecision(
  l: Pick<EbayListingRow, "price" | "shipping" | "condition">,
  rivals: Rival[],
  s: EbayRepricerSettings,
): Decision & { newPrice: number; minPrice: number } {
  const d = decidePrice(l, 0.99, rivals, { ...s, allowRaise: true, holdPercent: 100 });
  const none = d.competitorPrice === null;
  const newPrice = none ? NO_COMPETITION_PRICE : (d.target ?? l.price);
  const minPrice = round(newPrice * PLACEHOLDER_MIN_SHARE);
  const why = none ? "no other copies" : d.status.replace(/^(Raising to|Matching|Pricing|Already the lowest)s*/, "").trim() || "matched";
  return {
    ...d,
    target: Math.abs(newPrice - l.price) >= 0.01 ? newPrice : null,
    held: false,
    status: `From $120 placeholder: ${newPrice.toFixed(2)} (${why}), min ${minPrice.toFixed(2)}`,
    newPrice,
    minPrice,
  };
}

// ---- Competitors ---------------------------------------------------------

// Amazon's ASIN for a printed book is its ISBN-10.
export function isbn10(isbn13: string): string | null {
  if (!/^978\d{10}$/.test(isbn13)) return null;
  const body = isbn13.slice(3, 12);
  const sum = body.split("").reduce((n, d, i) => n + Number(d) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return body + (check === 10 ? "X" : String(check));
}

async function ebayRivals(isbn: string, ours: Set<string>): Promise<Rival[]> {
  const market = await ebay.searchMarket(isbn, 20);
  return market
    .filter((o) => !(o.itemId && ours.has(o.itemId)) && o.shipping !== null && o.price > 0)
    .map((o) => ({ source: "eBay", price: o.price, shipping: o.shipping!, condition: ebayCondition(o.condition), url: o.url }));
}

// Our own Amazon listings by ASIN, from the Amazon repricer's copy of them.
export type OwnAmazon = Map<string, { condition: RepricerCondition | null; price: number }[]>;

function ownAmazonListings(): OwnAmazon {
  const out: OwnAmazon = new Map();
  for (const r of db.select().from(repricerListings).where(eq(repricerListings.active, true)).all()) {
    const list = out.get(r.asin) ?? [];
    list.push({ condition: normalizeCondition(r.condition), price: r.price });
    out.set(r.asin, list);
  }
  return out;
}

// Exported for testing. Leaves out our own offers: flagged by Amazon, or, when
// Amazon doesn't say, one of our Amazon listings at that price and condition.
export function amazonRivals(item: ItemOffers | undefined, s: EbayRepricerSettings, own: OwnAmazon = new Map()): Rival[] {
  const ours = own.get(item?.asin ?? "") ?? [];
  const isOurs = (o: ItemOffers["offers"][number]) =>
    o.mine || ours.some((m) => Math.abs(m.price - o.price) < 0.01 && m.condition === normalizeCondition(o.condition));
  return (item?.offers ?? [])
    .filter((o) => !isOurs(o) && (s.competeWithFba || !o.fba))
    .map((o) => ({ source: "Amazon", price: o.price, shipping: o.shipping, condition: normalizeCondition(o.condition), fba: o.fba }));
}

// ---- A run -----------------------------------------------------------------

const job: EbayRepricerJob = {
  running: false,
  step: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  checked: 0,
  changed: 0,
  held: 0,
  failed: 0,
};

export function repricerJob(): EbayRepricerJob {
  return { ...job };
}

// limit: only the most expensive listings, for a quick check.
export function startRun(limit?: number): EbayRepricerJob {
  if (!ebay.ebayConnected()) throw new Error("Connect eBay on the Inventory page first");
  if (!job.running) void run(limit);
  return repricerJob();
}

function readRepricerRow(itemId: string): EbayRepricerRow | undefined {
  return db.select().from(ebayRepricer).where(eq(ebayRepricer.itemId, itemId)).get();
}

function saveRepricerRow(itemId: string, patch: Partial<EbayRepricerRow>): void {
  db.insert(ebayRepricer)
    .values({ itemId, ...patch })
    .onConflictDoUpdate({ target: ebayRepricer.itemId, set: patch })
    .run();
}

async function run(limit?: number): Promise<void> {
  const settings = getSettings();
  Object.assign(job, {
    running: true,
    step: "Reading your eBay listings",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    checked: 0,
    changed: 0,
    held: 0,
    failed: 0,
  });
  if (!limit) inventoryStore.setState(LAST_RUN_KEY, job.startedAt!);
  try {
    const all = db.select().from(ebayListings).orderBy(desc(ebayListings.price)).all();
    const ours = new Set(all.map((l) => l.itemId));
    const rows = all.filter((l) => l.quantity > 0).slice(0, limit ?? Infinity);
    const isbnOf = (l: EbayListingRow) => l.isbn ?? toIsbn13(l.sku ?? "");
    // eBay allows about 5,000 searches a day, so each run searches eBay only
    // for the books searched longest ago and reuses the last eBay price for
    // the rest; Amazon prices are fresh for every book on every run.
    const searchedAt = new Map(db.select().from(ebayRepricer).all().map((r) => [r.itemId, r.searchedAt]));
    const toSearch = new Set(
      rows
        .filter((l) => isbnOf(l))
        .sort((a, b) => (searchedAt.get(a.itemId) ?? "").localeCompare(searchedAt.get(b.itemId) ?? ""))
        .slice(0, EBAY_SEARCHES_PER_RUN)
        .map((l) => l.itemId),
    );

    // Amazon first: 20 books a call, used and new asked for separately.
    const amazonOffers = new Map<string, ItemOffers>();
    const ownAmazon = ownAmazonListings();
    if (settings.compareAmazon && amazon.amazonConfigured()) {
      for (const isNew of [false, true]) {
        const asins = Array.from(
          new Set(
            rows
              .filter((l) => (ebayCondition(l.condition) === "new") === isNew)
              .map((l) => isbn10(isbnOf(l) ?? ""))
              .filter((a): a is string => a !== null),
          ),
        );
        if (!asins.length) continue;
        for (const o of await amazon.getOffersInBatches(asins, isNew, (done) => {
          job.step = `Checking Amazon: ${done} of ${asins.length} ${isNew ? "new" : "used"} books`;
        })) {
          amazonOffers.set(`${isNew}:${o.asin}`, o);
        }
      }
    }

    const now = new Date().toISOString();
    for (let i = 0; i < rows.length; i++) {
      const l = rows[i];
      job.step = `Checking eBay: ${i + 1} of ${rows.length} books`;
      job.checked++;
      const isbn = isbnOf(l);
      const saved = readRepricerRow(l.itemId);
      // The first price seen is the starting price for the percent min, unless
      // it's the placeholder: then the first competitive price is (below).
      let basePrice = saved?.basePrice ?? null;
      if (basePrice == null && !isPlaceholder(l.price)) {
        basePrice = l.price;
        saveRepricerRow(l.itemId, { basePrice });
      }
      if (!isbn) {
        saveRepricerRow(l.itemId, { status: "No ISBN on the listing", targetPrice: null, held: false, checkedAt: now });
        continue;
      }
      let rivals: Rival[];
      try {
        const asin = isbn10(isbn);
        const isNew = ebayCondition(l.condition) === "new";
        const fromAmazon = amazonRivals(asin ? amazonOffers.get(`${isNew}:${asin}`) : undefined, settings, ownAmazon);
        if (toSearch.has(l.itemId)) {
          rivals = [...(await ebayRivals(isbn, ours)), ...fromAmazon];
          saveRepricerRow(l.itemId, { searchedAt: now });
        } else {
          // The cheapest eBay copy found last time, as one rival in our condition.
          rivals = saved?.ebayPrice != null
            ? [{ source: "eBay", price: saved.ebayPrice, shipping: 0, condition: ebayCondition(l.condition), url: saved.ebayUrl }, ...fromAmazon]
            : fromAmazon;
        }
      } catch (e) {
        saveRepricerRow(l.itemId, { status: `Price check failed: ${(e as Error).message}`, targetPrice: null, held: false, checkedAt: now });
        continue;
      }
      let d: Decision;
      if (isPlaceholder(l.price)) {
        const p = placeholderDecision(l, rivals, settings);
        // The matched price is the starting price, and the min is set by hand.
        saveRepricerRow(l.itemId, { basePrice: p.newPrice, minPrice: p.minPrice });
        d = p;
      } else {
        if (basePrice == null || isPlaceholder(basePrice)) {
          // What it would be priced at with no min: the first competitive price.
          const free = decidePrice(l, 0.99, rivals, settings).target;
          if (free !== null) {
            basePrice = free;
            saveRepricerRow(l.itemId, { basePrice });
          }
        }
        const { min } = effectiveMin({ minPrice: saved?.minPrice ?? null, basePrice, price: l.price }, settings);
        d = decidePrice(l, min, rivals, settings);
      }
      const patch: Partial<EbayRepricerRow> = {
        ...(toSearch.has(l.itemId)
          ? { ebayPrice: d.ebay ? landed(d.ebay) : null, ebayLabel: d.ebay ? rivalLabel(d.ebay) : null, ebayUrl: d.ebay?.url ?? null }
          : {}),
        amazonPrice: d.amazon ? landed(d.amazon) : null,
        amazonLabel: d.amazon ? rivalLabel(d.amazon) : null,
        competitorPrice: d.competitorPrice,
        targetPrice: d.target,
        held: d.held,
        status: d.status,
        checkedAt: now,
      };
      if (d.held) job.held++;
      else if (d.target !== null) {
        job.changed++;
        // Read live, so switching off stops a run that is already going.
        if (getSettings().enabled) {
          const [result] = await applyPrices([{ itemId: l.itemId, price: d.target }], d.status);
          if (!result.ok) job.failed++;
          else Object.assign(patch, { targetPrice: null, status: `Changed: ${d.status}`, changedAt: now });
        }
      }
      saveRepricerRow(l.itemId, patch);
    }
    if (settings.enabled && job.changed > 0) {
      inventoryStore.log(
        job.failed ? "warn" : "info",
        `eBay repricer changed ${job.changed - job.failed} prices${job.failed ? `; ${job.failed} failed` : ""}${job.held ? `; ${job.held} held for approval` : ""}`,
      );
    }
  } catch (e) {
    job.error = (e as Error).message;
    inventoryStore.log("error", `eBay repricer failed: ${job.error}`);
  } finally {
    job.running = false;
    job.step = null;
    job.finishedAt = new Date().toISOString();
  }
}

// Every 10 minutes, run if switched on and the last full run is old enough.
export function startEbayRepricer(): void {
  setInterval(() => {
    const s = getSettings();
    if (!s.enabled || job.running || !ebay.ebayConnected()) return;
    const last = inventoryStore.getState(LAST_RUN_KEY);
    if (last && Date.now() - new Date(last).getTime() < s.intervalHours * 3_600_000) return;
    void run();
  }, 10 * 60_000);
}

// ---- Changing prices -------------------------------------------------------

// Sends prices to eBay, logs each one and updates the local copy.
export async function applyPrices(
  changes: { itemId: string; price: number }[],
  reason = "Changed by hand",
): Promise<{ itemId: string; price: number; ok: boolean; error?: string }[]> {
  const results: { itemId: string; price: number; ok: boolean; error?: string }[] = [];
  for (const { itemId, price: raw } of changes) {
    const price = round(raw);
    const listing = db.select().from(ebayListings).where(eq(ebayListings.itemId, itemId)).get();
    let error: string | null = null;
    try {
      if (!listing) throw new Error("Not one of your active eBay listings");
      await ebay.setListingPrice(itemId, price);
      db.update(ebayListings).set({ price }).where(eq(ebayListings.itemId, itemId)).run();
      if (reason === "Changed by hand") {
        // A price set by hand is the new starting price for the percent min.
        saveRepricerRow(itemId, { targetPrice: null, held: false, basePrice: price, status: "Changed by hand", changedAt: new Date().toISOString() });
      }
    } catch (e) {
      error = (e as Error).message;
    }
    if (listing) {
      db.insert(ebayRepricerChanges)
        .values({
          itemId,
          title: listing.title,
          oldPrice: listing.price,
          newPrice: price,
          competitorPrice: readRepricerRow(itemId)?.competitorPrice ?? null,
          reason,
          error,
        })
        .run();
    }
    results.push(error ? { itemId, price, ok: false, error } : { itemId, price, ok: true });
  }
  return results;
}

// Sets each book's min to a percent below its current price, by hand.
export function setMinPercentBelow(itemIds: string[], percent: number): number {
  let n = 0;
  for (const itemId of itemIds) {
    const l = db.select().from(ebayListings).where(eq(ebayListings.itemId, itemId)).get();
    if (!l) continue;
    saveRepricerRow(itemId, { minPrice: Math.max(0.99, round(l.price * (1 - percent / 100))) });
    n++;
  }
  inventoryStore.log("info", `eBay repricer: min set to ${percent}% below the current price on ${n} listings`);
  return n;
}

export function setMin(itemId: string, min: number | null): EbayRepricerListing | null {
  if (!db.select().from(ebayListings).where(eq(ebayListings.itemId, itemId)).get()) return null;
  saveRepricerRow(itemId, { minPrice: min });
  return listListings().find((l) => l.itemId === itemId) ?? null;
}

// ---- What the page shows ---------------------------------------------------

// Successful changes per listing, for sorting by how much a price has moved.
function changeTotals(): Map<string, PriceChangeTotals> {
  const rows = db
    .select({
      key: ebayRepricerChanges.itemId,
      changeCount: sql<number>`count(*)`,
      netChange: sql<number>`round(sum(${ebayRepricerChanges.newPrice} - ${ebayRepricerChanges.oldPrice}), 2)`,
      lastChangedAt: sql<string>`max(${ebayRepricerChanges.createdAt})`,
    })
    .from(ebayRepricerChanges)
    .where(isNull(ebayRepricerChanges.error))
    .groupBy(ebayRepricerChanges.itemId)
    .all();
  return new Map(rows.map(({ key, ...t }) => [key, t]));
}

// Every change for one listing, newest first, failed attempts included.
export function listHistory(itemId: string): EbayRepricerChange[] {
  return db
    .select()
    .from(ebayRepricerChanges)
    .where(eq(ebayRepricerChanges.itemId, itemId))
    .orderBy(desc(ebayRepricerChanges.id))
    .all();
}

export function listListings(): EbayRepricerListing[] {
  const found = new Map(db.select().from(ebayRepricer).all().map((r) => [r.itemId, r]));
  const totals = changeTotals();
  return db
    .select()
    .from(ebayListings)
    .orderBy(desc(ebayListings.price))
    .all()
    .filter((l) => l.quantity > 0)
    .map((l) => {
      const r = found.get(l.itemId);
      return {
        itemId: l.itemId,
        sku: l.sku,
        title: l.title,
        isbn: l.isbn ?? toIsbn13(l.sku ?? ""),
        condition: l.condition,
        price: l.price,
        shipping: l.shipping,
        quantity: l.quantity,
        url: l.url,
        imageUrl: l.imageUrl,
        minPrice: r?.minPrice ?? null,
        basePrice: r?.basePrice ?? null,
        ebayPrice: r?.ebayPrice ?? null,
        ebayLabel: r?.ebayLabel ?? null,
        ebayUrl: r?.ebayUrl ?? null,
        amazonPrice: r?.amazonPrice ?? null,
        amazonLabel: r?.amazonLabel ?? null,
        competitorPrice: r?.competitorPrice ?? null,
        // A target the price already reached (changed on eBay since) is done.
        targetPrice: r?.targetPrice != null && Math.abs(r.targetPrice - l.price) >= 0.01 ? r.targetPrice : null,
        held: r?.held ?? false,
        status: r?.status ?? null,
        checkedAt: r?.checkedAt ?? null,
        changedAt: r?.changedAt ?? null,
        ...(totals.get(l.itemId) ?? NO_CHANGES),
      };
    });
}

export function listChanges(limit = 300): EbayRepricerChange[] {
  return db.select().from(ebayRepricerChanges).orderBy(desc(ebayRepricerChanges.id)).limit(limit).all();
}
