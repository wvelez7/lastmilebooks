import express from "express";
import type { Express, Response } from "express";
import crypto from "node:crypto";
import { upsertInventoryItemSchema, upsertSupplySchema } from "@shared/schema";
import { repricerTemplateSchema } from "@shared/selling";
import { scanSettingsSchema, toIsbn13 } from "@shared/profit";
import { repricerSettingsSchema } from "@shared/repricer";
import { goodwillInputSchema, goodwillSettingsSchema } from "@shared/goodwill";
import * as goodwill from "./goodwill";
import { z } from "zod";
import {
  batchDefaultsSchema,
  batchItemPatchSchema,
  DEFAULT_BATCH_DEFAULTS,
  listingSettingsSchema,
  longestSku,
  MAX_SKU_LENGTH,
} from "@shared/listing";
import type { AmazonBook } from "@shared/listing";
import { inventoryStore } from "./store";
import * as batches from "./batches";
import { BatchError } from "./batches";
import * as supplies from "./supplies";
import * as finder from "./finder";
import * as finderSheet from "./finderSheet";
import { photoReady, readPhoto } from "./finderPhoto";
import { streamGenres } from "@shared/stream";
import { connectSchema, photoSchema, sellSchema, sizeSchema } from "@shared/finder";
import * as whatnot from "./whatnot";
import * as whatnotListings from "./whatnotListings";
import { whatnotSettingsSchema } from "@shared/whatnot";
import * as ebay from "./ebay";
import * as amazon from "./amazon";
import * as amazonReturns from "./amazonReturns";
import * as repricer from "./repricer";
import * as amazonReinstate from "./amazonReinstate";
import * as amazonOffers from "./amazonOffers";
import * as ebayRepricer from "./ebayRepricer";
import { listInventory, matchLowest } from "./inventoryMarket";
import { crosslistToEbay, previewCrosslist } from "./crosslist";
import { bulkJob, startBulk, stopBulk } from "./bulk";
import { bulkInputSchema } from "@shared/bulk";
import { rememberUnlinked } from "./links";
import { matchInputSchema, priceInputSchema } from "@shared/inventoryMarket";
import { ebayRepricerSettingsSchema, priceChangeSchema } from "@shared/ebayRepricer";
import * as profit from "./profit";
import { profitSettingsSchema } from "@shared/profitReport";
import * as listings from "./listings";
import { parseActiveListingsReport, ReportError } from "./ebayReport";
import * as dashboard from "./dashboard";
import { abebooksConfigured } from "./abebooks";
import { getPrefs, skuCostMap } from "./selling";
import { registerSellingRoutes } from "./sellingRoutes";
import { requireAdmin } from "./team";
import { handleWhatnotOrder, importListings, pushQuantity, runSyncOnce } from "./sync";

// Must exactly match the endpoint URL entered in the eBay developer portal.
const EBAY_DELETION_ENDPOINT =
  process.env.EBAY_DELETION_ENDPOINT || "https://lastmilebooks.com/api/ebay/account-deletion";

// OAuth `state` values for eBay connect, valid for 10 minutes.
const ebayStates = new Map<string, number>();

export function registerInventoryRoutes(app: Express) {
  registerSellingRoutes(app);

  app.get("/api/inventory", requireAdmin, (_req, res) => {
    res.json({
      status: {
        whatnot: whatnot.whatnotConfigured(),
        whatnotWebhook: Boolean(process.env.WHATNOT_WEBHOOK_SECRET),
        ebayApp: ebay.ebayAppConfigured(),
        ebay: ebay.ebayConnected(),
      },
      items: inventoryStore.listItems(),
      events: inventoryStore.listEvents(),
    });
  });

  // Every book listed on eBay or Amazon, one line per book (inventory page).
  app.get("/api/inventory/listings", requireAdmin, (_req, res) => {
    res.json(listInventory());
  });

  // A price typed in by hand on the inventory page.
  app.put("/api/inventory/listings/ebay/:itemId/price", requireAdmin, async (req, res) => {
    const parsed = priceInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a price from $0.99 to $10,000" });
    const [result] = await ebayRepricer.applyPrices([{ itemId: String(req.params.itemId), price: parsed.data.price }]);
    if (!result.ok) return res.status(400).json({ error: result.error ?? "eBay didn't take the price" });
    res.json({ price: result.price });
  });

  // "Match Lowest Price" on the inventory page.
  app.post("/api/inventory/listings/match", requireAdmin, async (req, res) => {
    const parsed = matchInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Which book?" });
    try {
      res.json({ results: await matchLowest(parsed.data.key) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // "List on eBay" for a book that's only on Amazon: first what would be listed, then listing it.
  app.get("/api/inventory/listings/amazon/:sku/crosslist", requireAdmin, async (req, res) => {
    try {
      res.json(await previewCrosslist(String(req.params.sku)));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/inventory/listings/amazon/:sku/crosslist", requireAdmin, async (req, res) => {
    const parsed = priceInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a price from $0.99 to $10,000" });
    try {
      res.json(await crosslistToEbay(String(req.params.sku), parsed.data.price, req.actor!.name));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.put("/api/inventory/listings/amazon/:sku/price", requireAdmin, async (req, res) => {
    const parsed = priceInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a price from $0.99 to $10,000" });
    try {
      await repricer.setPriceByHand(String(req.params.sku), parsed.data.price);
      res.json({ price: parsed.data.price });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Bulk actions on ticked books: start one, see how far it is, stop it.
  app.get("/api/inventory/bulk", requireAdmin, (_req, res) => {
    res.json({ job: bulkJob() });
  });

  app.post("/api/inventory/bulk/stop", requireAdmin, (_req, res) => {
    res.json({ job: stopBulk() });
  });

  for (const kind of ["list", "price", "min", "whatnot"] as const) {
    app.post(`/api/inventory/bulk/${kind}`, requireAdmin, (req, res) => {
      const parsed = bulkInputSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Pick up to 5,000 books, with prices from $0.99 to $10,000" });
      try {
        res.status(202).json({ job: startBulk(kind, parsed.data.items, req.actor!.name) });
      } catch (e) {
        res.status(409).json({ error: (e as Error).message });
      }
    });
  }

  // Books on Whatnot and the shows they're in (/#/whatnot).
  app.get("/api/inventory/whatnot", requireAdmin, async (_req, res) => {
    res.json(await whatnotListings.overview());
  });

  app.put("/api/inventory/whatnot/settings", requireAdmin, async (req, res) => {
    const parsed = whatnotSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Pick a package size" });
    whatnotListings.saveSettings(parsed.data);
    res.json({ settings: parsed.data });
  });

  app.put("/api/inventory/whatnot/listings/:productId/price", requireAdmin, async (req, res) => {
    const parsed = priceInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a price from $0.99 to $10,000" });
    try {
      res.json({ price: await whatnotListings.changePrice(String(req.params.productId), parsed.data.price) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/inventory/whatnot/listings/:productId/retry", requireAdmin, async (req, res) => {
    try {
      await whatnotListings.retry(String(req.params.productId));
      res.status(204).end();
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/inventory/whatnot/listings/:productId/offers-on", requireAdmin, (req, res) => {
    try {
      whatnotListings.markOffersOn(String(req.params.productId));
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.delete("/api/inventory/whatnot/listings/:productId", requireAdmin, async (req, res) => {
    try {
      await whatnotListings.takeOff(String(req.params.productId), req.actor!.name);
      res.status(204).end();
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Add or edit a book, then push its quantity everywhere it's listed.
  app.post("/api/inventory/items", requireAdmin, async (req, res) => {
    const parsed = upsertInventoryItemSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "validation_failed", details: parsed.error.flatten().fieldErrors });
    }
    const item = inventoryStore.upsert(parsed.data);
    inventoryStore.log("info", `Saved by hand: quantity ${item.quantity}`, item.sku);
    const pushed = await pushQuantity(item);
    res.json({ item, pushed });
  });

  app.delete("/api/inventory/items/:id", requireAdmin, (req, res) => {
    const item = inventoryStore.getById(Number(req.params.id));
    if (!item) return res.status(404).json({ error: "not_found" });
    inventoryStore.deleteItem(item.id);
    rememberUnlinked(item);
    inventoryStore.log("info", "Removed from sync (listings left as they are)", item.sku);
    res.status(204).end();
  });

  app.post("/api/inventory/import", requireAdmin, async (_req, res) => {
    try {
      res.json(await importListings());
    } catch (e) {
      inventoryStore.log("error", `Import failed: ${(e as Error).message}`);
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.post("/api/inventory/sync", requireAdmin, async (_req, res) => {
    await runSyncOnce();
    res.status(204).end();
  });

  // Returns the eBay sign-in URL; the page sends the browser there.
  app.post("/api/inventory/ebay/connect", requireAdmin, (_req, res) => {
    if (!ebay.ebayAppConfigured()) {
      return res.status(400).json({ error: "Set EBAY_CLIENT_ID, EBAY_CLIENT_SECRET and EBAY_RU_NAME first" });
    }
    const state = crypto.randomUUID();
    ebayStates.set(state, Date.now() + 10 * 60 * 1000);
    res.json({ url: ebay.authorizeUrl(state) });
  });

  // eBay redirects here (the RuName's "auth accepted" URL) after sign-in.
  app.get("/api/inventory/ebay/callback", async (req, res) => {
    const state = String(req.query.state || "");
    const code = String(req.query.code || "");
    const expires = ebayStates.get(state);
    ebayStates.delete(state);
    if (!code || !expires || expires < Date.now()) {
      return res.redirect("/?ebay=failed#/inventory");
    }
    try {
      await ebay.exchangeCode(code);
      inventoryStore.log("info", "eBay account connected");
      res.redirect("/?ebay=connected#/inventory");
    } catch (e) {
      inventoryStore.log("error", `eBay connect failed: ${(e as Error).message}`);
      res.redirect("/?ebay=failed#/inventory");
    }
  });

  // Barcode scanner (admin page at /#/scan). Profit is worked out on the page
  // from these numbers, so changing a setting updates it instantly.
  app.get("/api/scan/listings", requireAdmin, (_req, res) => {
    res.json({
      status: listings.listingStatus(),
      settings: listings.getScanSettings(),
      listings: listings.listAllListings(),
    });
  });

  app.get("/api/scan/lookup/:code", requireAdmin, async (req, res) => {
    const code = String(req.params.code).trim();
    const isbn13 = toIsbn13(code);
    const found = listings.findListings(code);
    let market: ebay.EbayMarketOffer[] = [];
    let similar: ebay.EbayMarketOffer[] = []; // same title, maybe another edition
    let marketError: string | null = null;
    const marketFailed = (e: unknown) => {
      marketError = (e as Error).message;
      inventoryStore.log("warn", `eBay price search failed: ${marketError}`);
    };
    let amazonBook: amazon.AmazonBook | null = null;
    let amazonError: string | null = null;
    await Promise.all([
      // Not one of ours: show what the book is going for instead.
      (async () => {
        if (found.length > 0 || !ebay.ebayAppConfigured() || !/^\d{8,14}$/.test(code)) return;
        try {
          market = await ebay.searchMarket(isbn13 ?? code);
          if (market.length === 0 && isbn13) market = await ebay.searchMarketByIsbnText(isbn13, ebayRepricer.isbn10(isbn13));
        } catch (e) {
          marketFailed(e);
        }
      })(),
      // Checked even when it's on eBay, since it might be worth more on Amazon.
      (async () => {
        if (!isbn13 || !amazon.amazonConfigured()) return;
        try {
          amazonBook = await amazon.lookupBook(isbn13);
        } catch (e) {
          amazonError = (e as Error).message;
          inventoryStore.log("warn", `Amazon price check failed: ${amazonError}`);
        }
      })(),
    ]);
    // Many older books are on eBay with no ISBN anywhere. Waits for the title.
    const book = amazonBook as amazon.AmazonBook | null;
    if (found.length === 0 && market.length === 0 && !marketError && isbn13 && book?.title && ebay.ebayAppConfigured()) {
      try {
        similar = await ebay.searchSimilar(book.title, book.author ?? null);
      } catch (e) {
        marketFailed(e);
      }
    }
    res.json({
      code,
      listings: found,
      market,
      similar,
      marketError,
      marketAvailable: ebay.ebayAppConfigured(),
      amazon: amazonBook,
      amazonError,
      amazonAvailable: amazon.amazonConfigured() && isbn13 !== null,
      canList: { amazon: amazon.amazonListingConfigured(), ebay: ebay.ebayListingConfigured(), abebooks: abebooksConfigured() },
      // A scanned SKU label, when checking a book before shipping it.
      skuCheck: isbn13 ? null : batches.checkSku(code),
    });
  });

  // ---- Listing batches (Batch tab on /#/scan) ----
  const sendBatchError = (res: Response, e: unknown) => {
    if (e instanceof BatchError) return res.status(400).json({ error: e.message });
    throw e;
  };

  app.get("/api/batches", requireAdmin, (_req, res) => {
    res.json({
      batches: batches.listBatches(),
      settings: batches.getListingSettings(),
      requireBuyCost: getPrefs().requireBuyCost,
      canList: { amazon: amazon.amazonListingConfigured(), ebay: ebay.ebayListingConfigured(), abebooks: abebooksConfigured() },
    });
  });

  app.post("/api/batches", requireAdmin, (req, res) => {
    const parsed = batchDefaultsSchema.safeParse(req.body?.defaults ?? DEFAULT_BATCH_DEFAULTS);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    res.json(batches.createBatch(parsed.data));
  });

  app.get("/api/batches/:id", requireAdmin, (req, res) => {
    try {
      res.json(batches.getBatch(Number(req.params.id)));
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.put("/api/batches/:id", requireAdmin, (req, res) => {
    const parsed = z
      .object({ name: z.string().trim().min(1).max(80).optional(), defaults: batchDefaultsSchema.optional() })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    try {
      res.json(batches.updateBatch(Number(req.params.id), parsed.data));
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.delete("/api/batches/:id", requireAdmin, (req, res) => {
    try {
      batches.deleteBatch(Number(req.params.id));
      res.json({ ok: true });
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  // The page sends what its lookup found, so the book isn't looked up twice.
  const scanInfoSchema = z.object({
    code: z.string().trim().min(1),
    amazon: z.custom<AmazonBook | null>((v) => v === null || (typeof v === "object" && typeof (v as AmazonBook).asin === "string")),
    ebayLowest: z.number().nullable(),
    onEbayAlready: z.number().int().min(0),
    title: z.string().nullable(),
  });

  app.post("/api/batches/:id/items", requireAdmin, (req, res) => {
    const parsed = scanInfoSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { code, ...info } = parsed.data;
    try {
      const item = batches.addItem(Number(req.params.id), code, info, listings.getScanSettings(), { listedBy: req.actor!.name });
      res.json(item);
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.put("/api/batch-items/:id", requireAdmin, (req, res) => {
    const parsed = batchItemPatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    try {
      res.json(batches.updateItem(Number(req.params.id), parsed.data));
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  // The page prints labels itself (DYMO runs on the computer), then reports it.
  app.post("/api/batch-items/:id/label-printed", requireAdmin, (req, res) => {
    try {
      res.json(batches.markLabelPrinted(Number(req.params.id)));
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.delete("/api/batch-items/:id", requireAdmin, (req, res) => {
    try {
      batches.deleteItem(Number(req.params.id));
      res.json({ ok: true });
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.post("/api/batches/:id/list", requireAdmin, (req, res) => {
    try {
      res.json(batches.startListing(Number(req.params.id)));
    } catch (e) {
      sendBatchError(res, e);
    }
  });

  app.put("/api/listing-settings", requireAdmin, (req, res) => {
    const parsed = listingSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    // A typical long SKU must fit Amazon's limit; a book whose SKU still comes
    // out too long is refused when scanned.
    const longest = longestSku(parsed.data.skuTemplate);
    if (longest.length > MAX_SKU_LENGTH) {
      return res.status(400).json({
        error: `That pattern makes SKUs like ${longest} (${longest.length} characters); Amazon allows ${MAX_SKU_LENGTH}`,
      });
    }
    batches.saveListingSettings(parsed.data);
    const applied = req.body?.applyToUnlisted === true ? batches.applyPatternToUnlisted() : null;
    res.json({ ...parsed.data, applied });
  });

  app.put("/api/scan/settings", requireAdmin, (req, res) => {
    const parsed = scanSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "validation_failed", details: parsed.error.flatten().fieldErrors });
    }
    listings.saveScanSettings(parsed.data);
    res.json(parsed.data);
  });

  // Seller Hub report upload, for when the eBay API isn't available. Replaces
  // the whole list, so an empty or unrecognized file changes nothing.
  app.post(
    "/api/scan/import",
    requireAdmin,
    express.text({ type: "text/csv", limit: "25mb" }),
    (req, res) => {
      const shipping = req.query.shipping === undefined ? null : Number(req.query.shipping);
      if (shipping !== null && (!Number.isFinite(shipping) || shipping < 0)) {
        return res.status(400).json({ error: "Enter a valid shipping amount" });
      }
      if (listings.isRefreshing()) {
        return res.status(409).json({ error: "A refresh is running. Try again in a few minutes." });
      }
      try {
        const report = parseActiveListingsReport(typeof req.body === "string" ? req.body : "", shipping);
        if (report.listings.length === 0) {
          return res.status(400).json({ error: "No listings found in this file. Nothing was changed." });
        }
        listings.importReport(report.listings);
        res.json({
          imported: report.listings.length,
          skipped: report.skipped,
          withIsbn: report.listings.filter((l) => l.isbn).length,
        });
      } catch (e) {
        if (e instanceof ReportError) return res.status(400).json({ error: e.message });
        throw e;
      }
    },
  );

  // Starts in the background: the first run reads every listing one by one.
  app.post("/api/scan/refresh", requireAdmin, (_req, res) => {
    if (!ebay.ebayConnected()) return res.status(400).json({ error: "Connect eBay on the inventory page first" });
    void listings.refreshListings();
    res.status(202).json({ refreshing: true });
  });

  // Amazon returns (admin page at /#/returns). ?days= limits the summary to
  // returns in the last that many days; rows are always the full stored set.
  app.get("/api/amazon/returns", requireAdmin, (req, res) => {
    const days = Number(req.query.days) || undefined;
    const rows = amazonReturns.storedReturns();
    res.json({
      connected: amazon.amazonConfigured(),
      job: amazonReturns.returnsJob(),
      uploadedAt: inventoryStore.getState("amazon_returns_uploaded") ?? null,
      summary: amazonReturns.summarizeReturns(rows, amazonReturns.storedSales(), days),
      rows,
    });
  });

  app.post(
    "/api/amazon/returns/upload",
    requireAdmin,
    express.text({ type: "text/plain", limit: "25mb" }),
    (req, res) => {
      try {
        res.json(amazonReturns.importReturnsFile(typeof req.body === "string" ? req.body : ""));
      } catch (e) {
        if (e instanceof amazonReturns.ReturnsFileError) return res.status(400).json({ error: e.message });
        throw e;
      }
    },
  );

  app.post("/api/amazon/returns/refresh", requireAdmin, (_req, res) => {
    try {
      res.status(202).json(amazonReturns.startReturnsRefresh());
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Profit dashboard (admin page at /#/profit). The page does the totals so
  // cost changes show at once; this hands it every stored row.
  app.get("/api/profit", requireAdmin, (_req, res) => {
    res.json({
      amazonConnected: amazon.amazonConfigured(),
      ebayConnected: ebay.ebayConnected(),
      job: profit.profitJob(),
      settings: profit.getSettings(),
      suppliesPerOrder: profit.suppliesCostPerOrder(),
      rows: profit.storedRows(),
      charges: profit.storedCharges(),
      listed: profit.listedInventory(),
      scan: listings.getScanSettings(),
      skuCosts: skuCostMap(),
    });
  });

  app.put("/api/profit/settings", requireAdmin, (req, res) => {
    const parsed = profitSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid settings" });
    profit.saveSettings(parsed.data);
    res.json(parsed.data);
  });

  app.post("/api/profit/refresh", requireAdmin, (_req, res) => {
    try {
      res.status(202).json(profit.startProfitRefresh());
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Main admin dashboard (/#/admin): a summary of every admin page.
  app.get("/api/dashboard", requireAdmin, async (_req, res) => {
    res.json(await dashboard.dashboardSummary());
  });

  // ShopGoodwill buying helper (admin page at /#/goodwill). Listings are
  // pasted in; the app never contacts ShopGoodwill (its terms forbid bots).
  // Profit is worked out on the page from these numbers.
  const goodwillState = () => ({
    listings: goodwill.listListings(),
    settings: goodwill.getSettings(),
    costs: goodwill.sellingCosts(),
    markets: goodwill.marketsAvailable(),
  });
  const goodwillBody = goodwillInputSchema.extend({ id: z.string().trim().regex(/^\d{4,12}$/).nullable().optional() });

  app.get("/api/goodwill", requireAdmin, (_req, res) => {
    res.json(goodwillState());
  });

  app.put("/api/goodwill/settings", requireAdmin, (req, res) => {
    const parsed = goodwillSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid settings" });
    goodwill.saveSettings(parsed.data);
    res.json(goodwillState());
  });

  app.post("/api/goodwill/listings", requireAdmin, (req, res) => {
    const parsed = goodwillBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid listing" });
    const { id, ...input } = parsed.data;
    const isbns = input.isbns.map(toIsbn13);
    if (isbns.some((i) => i === null)) return res.status(400).json({ error: "One of the ISBNs isn't valid" });
    goodwill.addListing(id ?? null, { ...input, isbns: Array.from(new Set(isbns as string[])) });
    res.json(goodwillState());
  });

  app.put("/api/goodwill/listings/:id", requireAdmin, (req, res) => {
    const parsed = goodwillInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid listing" });
    const isbns = parsed.data.isbns.map(toIsbn13);
    if (isbns.some((i) => i === null)) return res.status(400).json({ error: "One of the ISBNs isn't valid" });
    if (!goodwill.editListing(String(req.params.id), { ...parsed.data, isbns: Array.from(new Set(isbns as string[])) })) {
      return res.status(404).json({ error: "Listing not found" });
    }
    res.json(goodwillState());
  });

  app.post("/api/goodwill/listings/:id/recheck", requireAdmin, (req, res) => {
    if (!goodwill.recheck(String(req.params.id))) return res.status(404).json({ error: "Listing not found" });
    res.json(goodwillState());
  });

  app.delete("/api/goodwill/listings/:id", requireAdmin, (req, res) => {
    goodwill.deleteListing(String(req.params.id));
    res.json(goodwillState());
  });

  app.post("/api/goodwill/clear-ended", requireAdmin, (_req, res) => {
    goodwill.clearEnded();
    res.json(goodwillState());
  });

  // eBay repricer (admin page at /#/ebay-repricer).
  app.get("/api/ebay-repricer", requireAdmin, (_req, res) => {
    res.json({
      configured: ebay.ebayConnected(),
      amazonConfigured: amazon.amazonConfigured(),
      settings: ebayRepricer.getSettings(),
      job: ebayRepricer.repricerJob(),
      listings: ebayRepricer.listListings(),
      changes: ebayRepricer.listChanges(),
    });
  });

  app.put("/api/ebay-repricer/settings", requireAdmin, (req, res) => {
    const parsed = ebayRepricerSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid settings" });
    ebayRepricer.saveSettings(parsed.data);
    res.json(ebayRepricer.getSettings());
  });

  app.post("/api/ebay-repricer/run", requireAdmin, (req, res) => {
    const limit = z.coerce.number().int().min(1).max(5000).optional().catch(undefined).parse(req.body?.limit);
    try {
      res.status(202).json(ebayRepricer.startRun(limit));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/ebay-repricer/apply", requireAdmin, async (req, res) => {
    const parsed = z.array(priceChangeSchema).min(1).max(1000).safeParse(req.body?.changes);
    if (!parsed.success) return res.status(400).json({ error: "changes must be [{ itemId, price }]" });
    res.json({ results: await ebayRepricer.applyPrices(parsed.data) });
  });

  app.post("/api/ebay-repricer/min-percent", requireAdmin, (req, res) => {
    const parsed = z
      .object({ itemIds: z.array(z.string().regex(/^\d+$/)).min(1).max(5000), percent: z.number().gt(0).lt(100) })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Pick listings and a percent between 0 and 100" });
    res.json({ updated: ebayRepricer.setMinPercentBelow(parsed.data.itemIds, parsed.data.percent) });
  });

  app.get("/api/ebay-repricer/listings/:itemId/history", requireAdmin, (req, res) => {
    res.json(ebayRepricer.listHistory(String(req.params.itemId)));
  });

  app.put("/api/ebay-repricer/listings/:itemId/min", requireAdmin, (req, res) => {
    const parsed = z.object({ min: z.number().min(0.99).max(10000).nullable() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a min of at least $0.99" });
    const listing = ebayRepricer.setMin(String(req.params.itemId), parsed.data.min);
    if (!listing) return res.status(404).json({ error: "Listing not found" });
    res.json(listing);
  });

  // Amazon repricer (admin page at /#/repricer).
  app.get("/api/repricer", requireAdmin, (_req, res) => {
    res.json({
      configured: amazon.amazonListingConfigured(),
      settings: repricer.getSettings(),
      job: repricer.repricerJob(),
      listingsAt: repricer.listingsRefreshedAt(),
      listings: repricer.listListings(true),
      changes: repricer.listChanges(),
      templates: repricer.listTemplates(),
      templateReport: repricer.templateReport(),
    });
  });

  app.put("/api/repricer/templates", requireAdmin, (req, res) => {
    const parsed = z.array(repricerTemplateSchema).max(50).safeParse(req.body?.templates);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const names = parsed.data.map((t) => t.name);
    if (new Set(names).size < names.length) return res.status(400).json({ error: "Give each template its own name" });
    if (parsed.data.some((t) => t.startHour >= t.endHour)) return res.status(400).json({ error: "The start hour must be before the end hour" });
    res.json({ templates: repricer.saveTemplates(parsed.data) });
  });

  app.put("/api/repricer/settings", requireAdmin, (req, res) => {
    const parsed = repricerSettingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    if (parsed.data.defaultMin > parsed.data.defaultMax) {
      return res.status(400).json({ error: "The default min is above the default max" });
    }
    repricer.saveSettings(parsed.data);
    res.json(parsed.data);
  });

  // Starts in the background; a run takes about 10 minutes for 1,000 books.
  app.post("/api/repricer/run", requireAdmin, (_req, res) => {
    try {
      res.status(202).json(repricer.startRun());
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // Books Amazon deactivated for a suspected pricing error.
  app.get("/api/repricer/reinstate", requireAdmin, (_req, res) => {
    res.json(amazonReinstate.reinstateJob());
  });

  app.post("/api/repricer/reinstate/check", requireAdmin, (_req, res) => {
    try {
      res.status(202).json(amazonReinstate.startCheck());
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.post("/api/repricer/reinstate/apply", requireAdmin, async (req, res) => {
    const parsed = z
      .array(z.object({ sku: z.string().min(1).max(60), price: z.number().min(0.99).max(10000) }))
      .min(1)
      .max(1000)
      .safeParse(req.body?.changes);
    if (!parsed.success) return res.status(400).json({ error: "changes must be [{ sku, price }]" });
    res.json({ results: await amazonReinstate.applyPrices(parsed.data) });
  });

  // Re-send Amazon offers, optionally with a new Seller Central minimum.
  app.get("/api/repricer/amazon-offers", requireAdmin, (_req, res) => {
    res.json(amazonOffers.offerJob());
  });

  app.post("/api/repricer/amazon-offers", requireAdmin, (req, res) => {
    const parsed = z
      .object({
        skus: z.array(z.string().min(1).max(60)).min(1).max(5000).nullable().default(null),
        minAllowed: z.number().min(0.99).max(10000).nullable().default(null),
        dryRun: z.boolean().default(true),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Send { skus?, minAllowed?, dryRun }" });
    try {
      res.status(202).json(amazonOffers.start(parsed.data));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  app.get("/api/repricer/report-summary", requireAdmin, async (_req, res) => {
    try {
      res.json(await repricer.reportSummary());
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.get("/api/repricer/listings/:sku/amazon", requireAdmin, async (req, res) => {
    try {
      res.json(await amazon.getListingRaw(String(req.params.sku)));
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.get("/api/repricer/listings/:sku/history", requireAdmin, (req, res) => {
    res.json(repricer.listHistory(String(req.params.sku)));
  });

  app.put("/api/repricer/listings/:sku/minmax", requireAdmin, (req, res) => {
    const parsed = z
      .object({ min: z.number().positive().nullable(), max: z.number().positive().nullable() })
      .refine((v) => (v.min === null) === (v.max === null), "Enter both a min and a max, or clear both")
      .refine((v) => v.min === null || v.max === null || v.min <= v.max, "The min is above the max")
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const listing = repricer.setMinMax(String(req.params.sku), parsed.data.min, parsed.data.max);
    if (!listing) return res.status(404).json({ error: "not_found" });
    res.json(listing);
  });

  app.post(
    "/api/repricer/minmax",
    requireAdmin,
    express.raw({ type: "application/octet-stream", limit: "25mb" }),
    (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "Empty file" });
      try {
        res.json(repricer.importMinMaxFile(req.body));
      } catch (e) {
        if (e instanceof repricer.MinMaxFileError) return res.status(400).json({ error: e.message });
        throw e;
      }
    },
  );

  // Books in the garage boxes (admin page at /#/finder). FinderError messages are written for the person.
  const finderRoute = (fn: (req: express.Request) => unknown) => async (req: express.Request, res: Response, next: express.NextFunction) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      if (e instanceof z.ZodError) return res.status(400).json({ error: e.issues[0]?.message });
      if (e instanceof finder.FinderError) return res.status(400).json({ error: e.message });
      next(e);
    }
  };
  const syncQuietly = () => finderSheet.syncSheet().catch(() => {}); // kept and retried; the page shows the problem

  // The stream display (/#/live) has no sign-in, so it gets genres, authors, titles and covers only.
  app.get("/api/stream", finderRoute(() => ({ genres: streamGenres(finder.streamBooks()) })));

  app.get("/api/finder", requireAdmin, finderRoute(() => ({ ...finder.finderData(), sheet: finderSheet.sheetStatus(), photos: photoReady() })));

  app.post("/api/finder/upload", requireAdmin, express.raw({ type: "application/octet-stream", limit: "10mb" }), finderRoute((req) => {
    if (finderSheet.sheetStatus().url) throw new finder.FinderError("The list comes from your Google Sheet now, so there's nothing to upload.");
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new finder.FinderError("Empty file");
    return finder.importBooks(req.body);
  }));

  app.put("/api/finder/sheet", requireAdmin, finderRoute(async (req) => {
    await finderSheet.connectSheet(connectSchema.parse(req.body).link);
    return { ok: true };
  }));

  app.post("/api/finder/sync", requireAdmin, finderRoute(async () => {
    await finderSheet.syncSheet();
    return { ok: true };
  }));

  app.post("/api/finder/photo", requireAdmin, finderRoute(async (req) => {
    const seen = await readPhoto(photoSchema.parse(req.body).photo);
    return { seen };
  }));

  app.post("/api/finder/sold", requireAdmin, finderRoute(async (req) => {
    finder.sellBooks(sellSchema.parse(req.body).books);
    await syncQuietly();
    return { waiting: finderSheet.sheetStatus().waiting };
  }));

  app.delete("/api/finder/sold/:id", requireAdmin, finderRoute(async (req) => {
    if (!(await finderSheet.undoSaleInSheet(Number(req.params.id)))) throw new finder.FinderError("That sale was already undone");
    return { ok: true };
  }));

  app.put("/api/finder/size", requireAdmin, finderRoute((req) => {
    const { ids, size } = sizeSchema.parse(req.body);
    finder.setSize(ids, size);
    return { ok: true };
  }));

  // Shipping supplies (admin page at /#/supplies). Any stock change can cross a
  // reorder point, so each route below re-checks and emails in the background.
  app.get("/api/supplies", requireAdmin, (_req, res) => {
    res.json({
      // Where orders are counted from, when each was last read, and how long
      // without a check means something is wrong.
      sources: dashboard.orderSources(),
      supplies: supplies.listSupplies(),
      history: supplies.listSupplyHistory(),
    });
  });

  app.post("/api/supplies", requireAdmin, (req, res) => {
    const parsed = upsertSupplySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.errors[0].message });
    const supply = supplies.createSupply(parsed.data);
    void supplies.alertLowSupplies();
    res.status(201).json(supply);
  });

  app.put("/api/supplies/:id", requireAdmin, (req, res) => {
    const parsed = upsertSupplySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.errors[0].message });
    const supply = supplies.updateSupply(Number(req.params.id), parsed.data);
    if (!supply) return res.status(404).json({ error: "not_found" });
    void supplies.alertLowSupplies();
    res.json(supply);
  });

  app.delete("/api/supplies/:id", requireAdmin, (req, res) => {
    if (!supplies.deleteSupply(Number(req.params.id))) return res.status(404).json({ error: "not_found" });
    res.status(204).end();
  });

  app.post("/api/supplies/:id/adjust", requireAdmin, (req, res) => {
    const by = req.body?.by;
    if (!Number.isInteger(by)) return res.status(400).json({ error: "by must be a whole number" });
    const supply = supplies.adjustSupply(Number(req.params.id), by);
    if (!supply) return res.status(404).json({ error: "not_found" });
    void supplies.alertLowSupplies();
    res.json(supply);
  });

  app.post("/api/supplies/:id/order", requireAdmin, (req, res) => {
    const supply = supplies.markOrdered(Number(req.params.id));
    if (!supply) return res.status(404).json({ error: "not_found" });
    inventoryStore.log("info", `Ordered ${supply.orderedQuantity} of ${supply.name}`);
    res.json(supply);
  });

  app.delete("/api/supplies/:id/order", requireAdmin, (req, res) => {
    const supply = supplies.cancelOrder(Number(req.params.id));
    if (!supply) return res.status(404).json({ error: "not_found" });
    void supplies.alertLowSupplies();
    res.json(supply);
  });

  app.post("/api/supplies/:id/receive", requireAdmin, (req, res) => {
    const supply = supplies.markReceived(Number(req.params.id));
    if (!supply) return res.status(409).json({ error: "Nothing on order for this supply" });
    inventoryStore.log("info", `Received ${supply.name}; ${supply.quantity} in stock`);
    void supplies.alertLowSupplies();
    res.json(supply);
  });

  // eBay requires this before Production keys work. GET proves we own the URL;
  // POST is a notice that some eBay member closed their account. We keep no
  // buyer data, so there's nothing to delete and the notice is just acknowledged.
  app.get("/api/ebay/account-deletion", (req, res) => {
    const code = req.query.challenge_code;
    const token = process.env.EBAY_VERIFICATION_TOKEN;
    if (!token) return res.status(503).json({ error: "EBAY_VERIFICATION_TOKEN is not set" });
    if (typeof code !== "string" || !code) return res.status(400).json({ error: "challenge_code is required" });
    const hash = crypto.createHash("sha256").update(code).update(token).update(EBAY_DELETION_ENDPOINT);
    res.status(200).json({ challengeResponse: hash.digest("hex") });
  });

  app.post("/api/ebay/account-deletion", (_req, res) => {
    res.status(204).end();
  });

  // Whatnot webhook (orders.created / orders.updated). Optional: polling
  // catches every sale anyway, this just makes it near-instant.
  app.post("/api/webhooks/whatnot", (req, res) => {
    const raw = req.rawBody;
    if (!Buffer.isBuffer(raw) || !whatnot.verifyWebhook(raw, req.headers)) {
      return res.status(400).end();
    }
    res.status(204).end(); // Whatnot times out at 5s; do the work afterwards

    const event = req.body as { type?: string; data?: { id?: string; status?: string } };
    const orderId = event.data?.id;
    if (!orderId) return;
    if (event.type === "orders.created" || event.type === "orders.updated") {
      if (event.data?.status === "cancelled" && inventoryStore.hasSale(`whatnot:order:${orderId}`)) {
        inventoryStore.log(
          "warn",
          `Whatnot order ${orderId} was cancelled after the sync delisted it. Relist by hand if the book is back on the shelf.`,
        );
        return;
      }
      handleWhatnotOrder(orderId).catch((e) =>
        inventoryStore.log("error", `Whatnot webhook for order ${orderId} failed: ${(e as Error).message}`),
      );
    }
  });
}
