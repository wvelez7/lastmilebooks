// Bulk actions on ticked books: lists them on eBay or Whatnot, or changes their prices or
// minimums, one at a time. Runs on the server so it carries on when the phone
// locks or the page is closed. One job at a time.
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { ebayListings, repricerListings } from "@shared/schema";
import { SIDE_NAMES } from "@shared/bulk";
import type { BulkItem, BulkJob, BulkKind } from "@shared/bulk";
import { effectiveMinMax } from "@shared/repricer";
import type { RepricerListing } from "@shared/repricer";
import { db } from "../storage";
import { crosslistToEbay } from "./crosslist";
import * as ebayRepricer from "./ebayRepricer";
import * as repricer from "./repricer";
import { inventoryStore } from "./store";
import { listOnWhatnot } from "./whatnotListings";

const JOB_KEY = "bulk_job"; // so a restart can say how far it got
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let job: BulkJob | null = null;
let stopping = false;

const save = () => inventoryStore.setState(JOB_KEY, JSON.stringify(job));

export function bulkJob(): BulkJob | null {
  if (!job) {
    try {
      job = JSON.parse(inventoryStore.getState(JOB_KEY) ?? "null");
    } catch {}
    // Nothing is running yet in this process, so a restart cut it off.
    if (job?.running) {
      Object.assign(job, { running: false, stopped: "restart" });
      save();
    }
  }
  return job;
}

export function stopBulk(): BulkJob | null {
  if (bulkJob()?.running) stopping = true;
  return job;
}

export function startBulk(kind: BulkKind, items: BulkItem[], by: string): BulkJob {
  if (bulkJob()?.running) throw new Error("Another bulk change is still running. Wait for it to finish, or stop it first.");
  stopping = false;
  job = { id: crypto.randomUUID(), kind, running: true, total: items.length, done: 0, failures: [], stopped: null };
  save();
  void run(job, items, by);
  return job;
}

async function run(j: BulkJob, items: BulkItem[], by: string): Promise<void> {
  try {
    for (const item of items) {
      if (stopping) {
        j.stopped = "asked";
        break;
      }
      try {
        await withRetry(() => apply(j.kind, item, by));
      } catch (e) {
        j.failures.push({ title: item.title, side: item.side, error: (e as Error).message });
      }
      j.done++;
      save();
      await sleep(j.kind === "min" ? 0 : 250); // Amazon listing calls allow 5 a second
    }
  } finally {
    j.running = false;
    save();
    const what = { list: "eBay listings", price: "price changes", min: "lowered minimums", whatnot: "Whatnot listings" }[j.kind];
    inventoryStore.log(
      j.failures.length ? "warn" : "info",
      `Bulk ${what} by ${by}: ${j.done - j.failures.length} of ${j.total} done${j.failures.length ? `, ${j.failures.length} failed` : ""}${j.stopped ? ", stopped early" : ""}`,
    );
  }
}

// Amazon turns calls away when they come too fast.
async function withRetry(fn: () => Promise<void>): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await fn();
    } catch (e) {
      if (tries >= 2 || !/^Amazon .* is busy/.test((e as Error).message)) throw e;
      await sleep(5000);
    }
  }
}

async function apply(kind: BulkKind, item: BulkItem, by: string): Promise<void> {
  if (kind === "list") {
    await crosslistToEbay(item.id, item.to, by);
    return;
  }
  if (kind === "whatnot") {
    await listOnWhatnot(item.side, item.id, item.to, by);
    return;
  }
  const price = currentPrice(item);
  if (price === null) throw new Error(`Not on ${SIDE_NAMES[item.side]} anymore`);
  if (kind === "min") return lowerMin(item);
  // The new price was worked out from the old one, so it's only right for that.
  if (Math.abs(price - item.from) >= 0.005) {
    throw new Error(`The price changed to $${price.toFixed(2)} in the meantime, so it was left alone`);
  }
  if (item.side === "ebay") {
    const [r] = await ebayRepricer.applyPrices([{ itemId: item.id, price: item.to }]);
    if (!r.ok) throw new Error(r.error ?? "eBay didn't take the price");
  } else {
    await repricer.setPriceByHand(item.id, item.to);
  }
  fitLimits(item);
}

function currentPrice(item: BulkItem): number | null {
  if (item.side === "ebay") {
    return db.select().from(ebayListings).where(eq(ebayListings.itemId, item.id)).get()?.price ?? null;
  }
  const row = db.select().from(repricerListings).where(eq(repricerListings.sku, item.id)).get();
  return row?.active ? row.price : null;
}

function limits(item: BulkItem): { min: number; max: number } {
  if (item.side === "ebay") {
    return { min: ebayRepricer.currentMin(item.id)!, max: Infinity };
  }
  const row = db.select().from(repricerListings).where(eq(repricerListings.sku, item.id)).get()!;
  return effectiveMinMax({ ...row, minMaxSource: row.minMaxSource as RepricerListing["minMaxSource"] }, repricer.getSettings());
}

function setLimits(item: BulkItem, min: number, max: number): void {
  if (item.side === "ebay") ebayRepricer.saveMin(item.id, min);
  else repricer.saveMinMax(item.id, min, max);
}

function lowerMin(item: BulkItem): void {
  const now = limits(item);
  if (now.min <= item.to + 0.005) return; // already that low
  setLimits(item, item.to, Math.max(now.max, item.to));
}

// A min above the new price, or a max below it, would have the repricer undo it.
function fitLimits(item: BulkItem): void {
  const now = limits(item);
  if (now.min > item.to + 0.005 || now.max < item.to - 0.005) {
    setLimits(item, Math.min(now.min, item.to), Math.max(now.max, item.to));
  }
}
