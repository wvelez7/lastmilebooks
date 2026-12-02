// Books Amazon deactivated for a suspected pricing error. A check:
//   1. reads every listing from GET_MERCHANT_LISTINGS_ALL_DATA and keeps the
//      inactive ones we ship ourselves that still have stock,
//   2. asks Amazon why each one is inactive and keeps those with a price issue,
//   3. works out a price that should be accepted: the cheapest other seller in
//      the same or better condition (shipping included), or Amazon's reference
//      price when it names one, never below the book's min.
// Nothing changes until the chosen prices are sent with applyPrices; a
// lower price is what gets Amazon to reinstate the offer.
import { eq } from "drizzle-orm";
import { repricerChanges, repricerListings } from "@shared/schema";
import { CONDITION_ORDER, normalizeCondition } from "@shared/repricer";
import type { RepricerCondition } from "@shared/repricer";
import { db } from "../storage";
import * as amazon from "./amazon";
import type { ItemOffers } from "./amazon";
import { fetchReportOfType, parseFlatFile } from "./amazonReturns";
import { getSettings } from "./repricer";
import { inventoryStore } from "./store";

const REPORT_CONDITIONS: Record<string, RepricerCondition> = {
  "1": "like_new",
  "2": "very_good",
  "3": "good",
  "4": "acceptable",
  "11": "new",
};

export interface ReinstateRow {
  sku: string;
  asin: string;
  title: string;
  condition: RepricerCondition | null;
  price: number;
  issue: string | null; // Amazon's reason, when it's about the price
  issueKind: "above max" | "below min" | "too high" | "other";
  minAllowed: number | null; // Seller Central min price threshold
  maxAllowed: number | null; // Seller Central max price threshold
  referencePrice: number | null; // named in Amazon's message, if any
  competitorPrice: number | null; // cheapest other copy, with shipping
  min: number;
  target: number | null; // null = no price to suggest
  status: string;
}

export interface ReinstateJob {
  running: boolean;
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  inactive: number; // inactive with stock, any reason
  rows: ReinstateRow[]; // the ones with a price issue
  other: { sku: string; title: string; reason: string }[]; // inactive for other reasons
}

let job: ReinstateJob = {
  running: false,
  step: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  inactive: 0,
  rows: [],
  other: [],
};

export function reinstateJob(): ReinstateJob {
  return job;
}

const round = (n: number) => Math.round(n * 100) / 100;
const rank = (c: RepricerCondition) => CONDITION_ORDER.indexOf(c);
const isPriceIssue = (i: { message: string; categories: string[] }) =>
  /pric/i.test(i.message) || i.categories.some((c) => /pric/i.test(c));

// "...reference price of $24.99..." → 24.99
export function referencePriceIn(message: string): number | null {
  const m = /reference[^$]{0,80}\$\s?([\d,]+(?:\.\d{1,2})?)/i.exec(message);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

// Exported for testing.
export function suggest(
  row: { condition: RepricerCondition | null; price: number },
  offers: ItemOffers | undefined,
  referencePrice: number | null,
  min: number,
  myShipping: number,
  competeWithFba: boolean,
): { target: number | null; competitorPrice: number | null; status: string } {
  const rivals = (offers?.offers ?? [])
    .filter((o) => !o.mine && (competeWithFba || !o.fba))
    .filter((o) => {
      const c = normalizeCondition(o.condition);
      return row.condition === null || (c !== null && rank(c) <= rank(row.condition));
    })
    .sort((a, b) => a.price + a.shipping - (b.price + b.shipping));
  const competitorPrice = rivals[0] ? round(rivals[0].price + rivals[0].shipping) : null;
  const candidates: { price: number; why: string }[] = [];
  if (competitorPrice !== null) candidates.push({ price: round(competitorPrice - myShipping), why: "matches the cheapest seller" });
  // Just under Amazon's reference price, so it reads as in range.
  if (referencePrice !== null) candidates.push({ price: round(referencePrice - myShipping - 0.01), why: "under Amazon's reference price" });
  if (!candidates.length) return { target: null, competitorPrice, status: "No other sellers and no reference price: set by hand" };
  const best = candidates.reduce((a, b) => (b.price < a.price ? b : a));
  let target = best.price;
  let status = `Lower to ${best.why}`;
  if (target < min) {
    target = min;
    status = `At its min $${min.toFixed(2)}; ${best.why} would be lower`;
  }
  target = Math.max(0.99, round(target));
  if (target >= row.price - 0.005) return { target: null, competitorPrice, status: "Already at or below the suggested price: check in Seller Central" };
  return { target, competitorPrice, status };
}

export function startCheck(): ReinstateJob {
  if (!amazon.amazonListingConfigured()) throw new Error("Set AMAZON_SELLER_ID and the Amazon keys on the server first");
  if (!job.running) void run();
  return job;
}

async function run(): Promise<void> {
  job = {
    running: true,
    step: "Getting your listings from Amazon",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    inactive: 0,
    rows: [],
    other: [],
  };
  try {
    const settings = getSettings();
    const inactive = parseFlatFile(await fetchReportOfType("GET_MERCHANT_LISTINGS_ALL_DATA"))
      .filter((r) => (r.status ?? "").toLowerCase() === "inactive")
      .filter((r) => !r.fulfillmentchannel || r.fulfillmentchannel.toUpperCase() === "DEFAULT")
      .filter((r) => r.sellersku && (Number(r.quantity) || 0) > 0)
      .map((r) => ({
        sku: r.sellersku,
        asin: r.asin1 || r.productid || "",
        title: r.itemname || r.sellersku,
        condition: REPORT_CONDITIONS[r.itemcondition] ?? null,
        price: Number(r.price),
      }));
    job.inactive = inactive.length;

    const priced: (typeof inactive[number] & {
      issue: string;
      issueKind: ReinstateRow["issueKind"];
      referencePrice: number | null;
      minAllowed: number | null;
      maxAllowed: number | null;
    })[] = [];
    for (let i = 0; i < inactive.length; i++) {
      const r = inactive[i];
      job.step = `Asking Amazon why: ${i + 1} of ${inactive.length} inactive books`;
      try {
        const state = await amazon.getListingState(r.sku);
        const issue = state.issues.find(isPriceIssue);
        if (issue) {
          const kind: ReinstateRow["issueKind"] = /maximum price/i.test(issue.message)
            ? "above max"
            : /minimum price/i.test(issue.message)
              ? "below min"
              : /higher than expected/i.test(issue.message)
                ? "too high"
                : "other";
          if (!(r.price > 0) && state.ourPrice) r.price = state.ourPrice;
          priced.push({
            ...r,
            issue: issue.message,
            issueKind: kind,
            referencePrice: referencePriceIn(issue.message),
            minAllowed: state.minAllowed,
            maxAllowed: state.maxAllowed,
          });
        }
        else job.other.push({ sku: r.sku, title: r.title, reason: state.issues.map((x) => x.message).join(" ") || "No reason given" });
      } catch (e) {
        job.other.push({ sku: r.sku, title: r.title, reason: `Couldn't check: ${(e as Error).message}` });
      }
      await new Promise((res) => setTimeout(res, 220)); // listing calls allow 5 a second
    }

    const offers = new Map<string, ItemOffers>();
    for (const isNew of [false, true]) {
      const asins = Array.from(new Set(priced.filter((r) => (r.condition === "new") === isNew && r.asin).map((r) => r.asin)));
      if (!asins.length) continue;
      for (const o of await amazon.getOffersInBatches(asins, isNew, (done) => {
        job.step = `Checking other sellers: ${done} of ${asins.length} books`;
      })) {
        offers.set(`${isNew}:${o.asin}`, o);
      }
    }

    for (const r of priced) {
      const saved = db.select().from(repricerListings).where(eq(repricerListings.sku, r.sku)).get();
      // A min set by hand or from the SmartRepricer file, else the default.
      const min = saved?.minPrice ?? settings.defaultMin;
      // The report can leave the price blank on an inactive offer.
      if (!(r.price > 0)) r.price = saved?.price ?? 0;
      const s = suggest(r, offers.get(`${r.condition === "new"}:${r.asin}`), r.referencePrice, min, settings.myShipping, true);
      job.rows.push({ ...r, min, ...s });
    }
    inventoryStore.log("info", `Amazon pricing-error check: ${job.rows.length} deactivated for price, ${job.other.length} inactive for other reasons`);
  } catch (e) {
    job.error = (e as Error).message;
    inventoryStore.log("error", `Amazon pricing-error check failed: ${job.error}`);
  } finally {
    job.running = false;
    job.step = null;
    job.finishedAt = new Date().toISOString();
  }
}

// Sends new prices to Amazon and logs each one in the repricer's history.
export async function applyPrices(changes: { sku: string; price: number }[]) {
  const results: { sku: string; price: number; ok: boolean; error?: string }[] = [];
  for (const { sku, price } of changes) {
    const row = job.rows.find((r) => r.sku === sku);
    let error: string | null = null;
    try {
      await amazon.setOfferPrice(sku, round(price));
      db.update(repricerListings).set({ price: round(price), changedAt: new Date().toISOString() }).where(eq(repricerListings.sku, sku)).run();
    } catch (e) {
      error = (e as Error).message;
    }
    db.insert(repricerChanges)
      .values({
        sku,
        title: row?.title ?? sku,
        oldPrice: row?.price ?? 0,
        newPrice: round(price),
        competitorPrice: row?.competitorPrice ?? null,
        reason: "Restored after Amazon deactivated it for a pricing error",
        error,
      })
      .run();
    results.push(error ? { sku, price, ok: false, error } : { sku, price, ok: true });
    await new Promise((res) => setTimeout(res, 250));
  }
  const ok = results.filter((r) => r.ok).length;
  inventoryStore.log("info", `Amazon pricing-error fix: changed ${ok} of ${changes.length} prices`);
  return results;
}
