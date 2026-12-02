// Re-sends our Amazon offers, optionally with a new Seller Central minimum
// price threshold. Each offer is read first and sent back whole (price, max,
// audience and anything else it holds), so only the minimum changes. Sending
// the offer again also gets Amazon to republish one it has stopped showing.
// A book priced under the new minimum is skipped: Amazon would deactivate it.
import { amazonListingConfigured, getListingRaw, setPurchasableOffer } from "./amazon";
import { fetchReportOfType, parseFlatFile } from "./amazonReturns";
import { inventoryStore } from "./store";

export interface OfferResult {
  sku: string;
  title: string;
  price: number | null;
  oldMin: number | null;
  newMin: number | null;
  status: "sent" | "would send" | "skipped" | "failed";
  note: string | null;
  buyable: boolean | null; // when read
}

export interface OfferJob {
  running: boolean;
  dryRun: boolean;
  minAllowed: number | null;
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  total: number;
  results: OfferResult[];
}

let job: OfferJob = {
  running: false,
  dryRun: true,
  minAllowed: null,
  step: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  total: 0,
  results: [],
};

export function offerJob(): OfferJob {
  return job;
}

type Schedule = { schedule?: { value_with_tax?: number }[] }[];
type Offer = Record<string, unknown> & {
  our_price?: Schedule;
  minimum_seller_allowed_price?: Schedule;
  maximum_seller_allowed_price?: Schedule;
};
const value = (s: Schedule | undefined) => s?.[0]?.schedule?.[0]?.value_with_tax ?? null;

// skus: only these (null = every book we ship ourselves with stock).
export function start(opts: { skus: string[] | null; minAllowed: number | null; dryRun: boolean }): OfferJob {
  if (!amazonListingConfigured()) throw new Error("Set AMAZON_SELLER_ID and the Amazon keys on the server first");
  if (!job.running) void run(opts);
  return job;
}

async function run(opts: { skus: string[] | null; minAllowed: number | null; dryRun: boolean }): Promise<void> {
  job = {
    running: true,
    dryRun: opts.dryRun,
    minAllowed: opts.minAllowed,
    step: "Getting your listings",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    total: 0,
    results: [],
  };
  try {
    let books: { sku: string; title: string }[];
    if (opts.skus) {
      books = opts.skus.map((sku) => ({ sku, title: sku }));
    } else {
      books = parseFlatFile(await fetchReportOfType("GET_MERCHANT_LISTINGS_ALL_DATA"))
        .filter((r) => !r.fulfillmentchannel || r.fulfillmentchannel.toUpperCase() === "DEFAULT")
        .filter((r) => r.sellersku && (Number(r.quantity) || 0) > 0)
        .map((r) => ({ sku: r.sellersku, title: r.itemname || r.sellersku }));
    }
    job.total = books.length;
    for (let i = 0; i < books.length; i++) {
      const { sku } = books[i];
      let title = books[i].title;
      job.step = `${opts.dryRun ? "Checking" : "Sending"} ${i + 1} of ${books.length}`;
      const r: OfferResult = { sku, title, price: null, oldMin: null, newMin: null, status: "failed", note: null, buyable: null };
      try {
        const raw = (await getListingRaw(sku)) as {
          summaries?: { status?: string[]; itemName?: string }[];
          attributes?: { purchasable_offer?: Offer[] };
        };
        title = raw.summaries?.[0]?.itemName ?? title;
        r.title = title;
        r.buyable = (raw.summaries?.[0]?.status ?? []).includes("BUYABLE");
        const offer = raw.attributes?.purchasable_offer?.[0];
        r.price = value(offer?.our_price);
        r.oldMin = value(offer?.minimum_seller_allowed_price);
        r.newMin = opts.minAllowed ?? r.oldMin;
        if (!offer || r.price === null) {
          r.status = "skipped";
          r.note = "No offer price on Amazon";
        } else if (r.newMin !== null && r.price < r.newMin - 0.005) {
          r.status = "skipped";
          r.note = `Priced $${r.price.toFixed(2)}, under the $${r.newMin.toFixed(2)} minimum: Amazon would deactivate it`;
        } else if (opts.dryRun) {
          r.status = "would send";
        } else {
          const next: Offer = { ...offer };
          if (opts.minAllowed !== null) next.minimum_seller_allowed_price = [{ schedule: [{ value_with_tax: opts.minAllowed }] }];
          await setPurchasableOffer(sku, next);
          r.status = "sent";
        }
      } catch (e) {
        r.status = "failed";
        r.note = (e as Error).message;
      }
      job.results.push(r);
      await new Promise((res) => setTimeout(res, opts.dryRun ? 220 : 450)); // two listing calls each, 5 a second
    }
    if (!opts.dryRun) {
      const sent = job.results.filter((r) => r.status === "sent").length;
      inventoryStore.log(
        "info",
        `Amazon offers re-sent: ${sent} of ${books.length}${opts.minAllowed !== null ? `, minimum set to $${opts.minAllowed.toFixed(2)}` : ""}`,
      );
    }
  } catch (e) {
    job.error = (e as Error).message;
    inventoryStore.log("error", `Re-sending Amazon offers failed: ${job.error}`);
  } finally {
    job.running = false;
    job.step = null;
    job.finishedAt = new Date().toISOString();
  }
}
