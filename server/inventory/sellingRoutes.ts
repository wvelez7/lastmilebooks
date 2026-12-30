// Routes for team logins, listing settings, scouting, orders, FBA shipments,
// stock, refunds and money. Who can reach each one is set in team.ts.
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { batchPresetSchema } from "@shared/listing";
import type { AmazonBook } from "@shared/listing";
import {
  expenseSchema,
  fbaSettingsSchema,
  labelPackageSchema,
  listingPrefsSchema,
  memberSchema,
  packedBoxSchema,
  passwordSchema,
  scoutTriggerSchema,
  skuCostPatchSchema,
  supplierSchema,
} from "@shared/selling";
import type { OtherSale } from "@shared/profitReport";
import { toIsbn13 } from "@shared/profit";
import * as abebooks from "./abebooks";
import * as batches from "./batches";
import { BatchError } from "./batches";
import * as fba from "./fba";
import { getScanSettings } from "./listings";
import * as labels from "./labels";
import * as orders from "./orders";
import * as profit from "./profit";
import * as selling from "./selling";
import * as stock from "./stock";
import { inventoryStore } from "./store";
import * as team from "./team";
import * as veeqo from "./veeqo";
import { requireAdmin, requireApiKey, requireOwner } from "./team";

const EXPECTED = [team.TeamError, selling.SellingError, BatchError, fba.FbaError, orders.OrderError, veeqo.VeeqoError];

// Runs a handler and sends what it returns. Problems the person can fix come
// back as a message; anything else goes to the server's error handler.
function handle(fn: (req: Request) => unknown) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json((await fn(req)) ?? { ok: true });
    } catch (e) {
      if (e instanceof z.ZodError) return res.status(400).json({ error: e.issues[0]?.message ?? "Check what you entered" });
      // Marketplace refusals are plain Errors with a message worth showing.
      if (EXPECTED.some((c) => e instanceof c) || (e as Error).constructor === Error) {
        return res.status(400).json({ error: (e as Error).message });
      }
      next(e);
    }
  };
}

const id = (req: Request) => z.coerce.number().int().positive().parse(req.params.id);
const days = (req: Request, fallback: number) => z.coerce.number().int().min(1).max(3650).catch(fallback).parse(req.query.days);

const lookupSchema = z.object({
  amazon: z.custom<AmazonBook | null>((v) => v === null || (typeof v === "object" && typeof (v as AmazonBook).asin === "string")),
  ebayLowest: z.number().nullable(),
  onEbayAlready: z.number().int().min(0),
  title: z.string().nullable(),
});

const scoutedSchema = z.object({
  code: z.string().trim().min(1),
  lookup: lookupSchema,
  verdict: z.enum(["buy", "skip"]),
  decision: z.enum(["buy", "skip"]),
  triggerName: z.string().max(40).nullable(),
  profit: z.number().nullable(),
  buyCost: z.number().min(0).max(100_000),
  supplierId: z.number().int().nullable(),
  quantity: z.number().int().min(1).max(99),
});

// Sales the profit page has no fee data for.
function otherSales(): OtherSale[] {
  const costs = selling.skuCostMap();
  const average = profit.getSettings().bookCost;
  return orders
    .listOrders(3650)
    .filter((o) => (o.platform === "abebooks" || o.platform === "whatnot") && o.status !== "cancelled" && o.total !== null)
    .map((o) => ({
      date: o.placedAt,
      platform: o.platform,
      total: o.total!,
      cost: o.items.reduce((n, i) => n + (costs[i.sku ?? ""] ?? average) * i.quantity, 0),
    }));
}

export function registerSellingRoutes(app: Express) {
  // ---- Signing in ----
  app.post("/api/team/sign-in", handle((req) => {
    const { email, password } = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const ip = (req.header("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
    return team.signIn(email, password, ip);
  }));
  app.post("/api/team/sign-out", handle((req) => team.signOut(req.header("x-admin-key") || "")));
  app.get("/api/team/me", requireAdmin, handle((req) => req.actor));

  app.get("/api/team/members", requireOwner, handle(() => ({ members: team.listMembers(), keys: team.listApiKeys() })));
  app.post("/api/team/members", requireOwner, handle((req) => team.addMember(memberSchema.parse(req.body), passwordSchema.parse(req.body?.password))));
  app.put("/api/team/members/:id", requireOwner, handle((req) =>
    team.updateMember(id(req), memberSchema.parse(req.body), req.body?.password ? passwordSchema.parse(req.body.password) : undefined),
  ));
  app.delete("/api/team/members/:id", requireOwner, handle((req) => team.removeMember(id(req))));
  app.post("/api/api-keys", requireOwner, handle((req) => ({ key: team.createApiKey(z.string().trim().min(1, "Name the key").max(60).parse(req.body?.name)) })));
  app.delete("/api/api-keys/:id", requireOwner, handle((req) => team.deleteApiKey(id(req))));

  // ---- Listing settings ----
  app.get("/api/selling/basics", requireAdmin, handle(() => ({
    prefs: selling.getPrefs(),
    suppliers: selling.listSuppliers(),
    phrases: selling.listPhrases(),
    presets: selling.getPresets(),
    scan: getScanSettings(),
    abebooks: abebooks.abebooksConfigured(),
  })));
  app.put("/api/selling/prefs", requireOwner, handle((req) => selling.savePrefs(listingPrefsSchema.parse(req.body))));
  app.put("/api/selling/presets", requireAdmin, handle((req) => selling.savePresets(z.array(batchPresetSchema).max(50).parse(req.body?.presets))));
  app.put("/api/note-phrases", requireOwner, handle((req) =>
    selling.savePhrases(
      z.array(z.object({ section: z.string().trim().min(1, "Name the section").max(40), text: z.string().trim().min(1, "Enter the phrase").max(300) })).max(200).parse(req.body?.phrases),
    ),
  ));

  // ---- Photos for eBay ----
  app.get("/api/batch-items/:id/photos", requireAdmin, handle((req) => selling.listPhotos(id(req))));
  app.post("/api/batch-items/:id/photos", requireAdmin, handle((req) => {
    const photo = z.string().max(4_000_000, "That photo is too big").regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/, "Use a JPG, PNG or WebP photo").parse(req.body?.photo);
    selling.addPhoto(id(req), photo);
    return selling.listPhotos(id(req));
  }));
  app.delete("/api/batch-items/:id/photos/:photoId", requireAdmin, handle((req) => {
    selling.deletePhotos(id(req), z.coerce.number().int().parse(req.params.photoId));
    return selling.listPhotos(id(req));
  }));
  app.post("/api/batch-items/:id/fba-fee", requireAdmin, handle((req) => batches.refineFbaFee(id(req), getScanSettings())));

  // ---- Scouting ----
  app.get("/api/scout/triggers", requireAdmin, handle(() => selling.getTriggers()));
  app.put("/api/scout/triggers", requireOwner, handle((req) => selling.saveTriggers(z.array(scoutTriggerSchema).max(20).parse(req.body?.triggers))));
  app.get("/api/scout/books", requireAdmin, handle(() => selling.buyList()));
  app.post("/api/scout/books", requireAdmin, handle((req) => {
    const { code, ...b } = scoutedSchema.parse(req.body);
    const isbn13 = toIsbn13(code);
    if (!isbn13) throw new selling.SellingError("Only books with an ISBN can go on the buy list");
    return selling.addScouted({ ...b, isbn13, title: b.lookup.amazon?.title || b.lookup.title || isbn13, scoutedBy: req.actor!.name });
  }));
  app.delete("/api/scout/books/:id", requireAdmin, handle((req) => selling.deleteScouted(id(req))));
  app.get("/api/scout/summary", requireAdmin, handle((req) => selling.scoutSummary(days(req, 30))));
  app.post("/api/scout/to-batch", requireAdmin, handle((req) => {
    const wanted = z.object({ ids: z.array(z.number().int()).min(1, "Pick at least one book"), batchId: z.number().int().nullable() }).parse(req.body);
    const books = selling.buyList().filter((b) => wanted.ids.includes(b.id));
    if (books.length === 0) throw new selling.SellingError("Those books are already in a batch");
    const batchId = wanted.batchId ?? batches.createBatch().id;
    const failed: string[] = [];
    for (const b of books) {
      try {
        batches.addItem(batchId, b.isbn13, selling.scoutedLookup(b.id) as z.infer<typeof lookupSchema>, getScanSettings(), {
          listedBy: b.scoutedBy, buyCost: b.buyCost, supplierId: b.supplierId, quantity: b.quantity,
        });
        selling.markInBatch(b.id, batchId);
      } catch (e) {
        if (!(e instanceof BatchError)) throw e;
        failed.push(`${b.title}: ${e.message}`);
      }
    }
    return { batchId, added: books.length - failed.length, failed };
  }));

  // ---- Orders ----
  app.get("/api/orders", requireAdmin, handle((req) => ({
    orders: orders.listOrders(days(req, 30)), job: orders.ordersJob(), connections: orders.connections(), veeqo: veeqo.veeqoConfigured(),
  })));
  app.post("/api/orders/refresh", requireAdmin, handle(() => orders.startOrdersSync()));
  app.post("/api/orders/:key/ship", requireAdmin, handle((req) => {
    const b = z.object({ carrier: z.string().trim().min(1, "Pick a carrier").max(40), tracking: z.string().trim().min(1, "Enter the tracking number").max(60) }).parse(req.body);
    return orders.markShipped(String(req.params.key), b.carrier, b.tracking);
  }));
  app.post("/api/orders/:key/amazon-ships", requireAdmin, handle((req) => orders.fulfilFromFba(String(req.params.key))));

  // ---- Shipping labels through Veeqo ----
  app.put("/api/veeqo/key", requireOwner, handle((req) =>
    veeqo.saveApiKey(z.string().trim().min(10, "Paste the key from Veeqo").max(500).regex(/^[\x21-\x7e]+$/, "That doesn't look like a Veeqo key").parse(req.body?.key)),
  ));
  app.get("/api/orders/:key/label", requireAdmin, handle((req) => labels.setup(String(req.params.key))));
  app.post("/api/orders/:key/label/rates", requireAdmin, handle((req) => labels.rates(String(req.params.key), labelPackageSchema.parse(req.body))));
  app.post("/api/orders/:key/label/buy", requireAdmin, handle((req) => {
    const b = z.object({ rateId: z.string().min(1).max(300), price: z.number().positive() }).parse(req.body);
    return labels.buyLabel(String(req.params.key), b.rateId, b.price, req.actor!.name);
  }));
  app.post("/api/orders/:key/label/recheck", requireAdmin, handle((req) => labels.recheck(String(req.params.key))));
  app.post("/api/orders/:key/label/link", requireAdmin, handle((req) => labels.labelLink([String(req.params.key)])));
  // One file with several labels. The path keeps it under the labels permission.
  app.post("/api/orders/bulk/label-link", requireAdmin, handle((req) =>
    labels.labelLink(z.array(z.string().min(1).max(200)).min(1, "Pick some orders").max(100, "Print up to 100 labels at a time").parse(req.body?.keys)),
  ));
  // Opened by the browser itself, so the short-lived token stands in for the sign-in.
  app.get("/api/order-label.pdf", async (req, res, next) => {
    try {
      const pdf = await labels.linkedLabel(String(req.query.t ?? ""));
      if (!pdf) return res.status(404).type("text").send("This link has expired. Open the label again from the Orders page.");
      res.set({ "Content-Disposition": 'inline; filename="label.pdf"', "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" }).type("application/pdf").send(pdf);
    } catch (e) {
      if (e instanceof veeqo.VeeqoError) return res.status(502).type("text").send(e.message);
      next(e);
    }
  });

  // ---- FBA shipments ----
  app.get("/api/fba/settings", requireAdmin, handle(() => fba.getSettings()));
  app.put("/api/fba/settings", requireOwner, handle((req) => fba.saveSettings(fbaSettingsSchema.parse(req.body))));
  app.get("/api/fba/shipments", requireAdmin, handle(() => ({
    // Books listed as FBA in each batch, for starting a shipment, and the
    // shipment a batch already went into so it isn't sent twice.
    batches: batches.listBatches().slice(0, 100).map((b) => ({
      id: b.id, name: b.name, books: batches.getBatch(b.id).items.filter((i) => i.fulfillment === "fba" && i.amazonResult?.ok).length,
      sentIn: fba.listShipments().find((s) => s.step !== "cancelled" && s.batchIds.includes(b.id))?.name ?? null,
    })).filter((b) => b.books > 0),
    shipments: fba.listShipments().map((s) => ({
      id: s.id, name: s.name, step: s.step, busy: s.busy, error: s.error, createdAt: s.createdAt, copies: s.items.reduce((n, i) => n + i.quantity, 0),
    })),
  })));
  app.post("/api/fba/shipments", requireAdmin, handle((req) => {
    const b = z.object({ name: z.string().trim().min(1, "Name the shipment").max(40), batchIds: z.array(z.number().int()).min(1, "Pick a batch") }).parse(req.body);
    return fba.createFromBatches(b.name, b.batchIds);
  }));
  app.get("/api/fba/shipments/:id", requireAdmin, handle((req) => fba.getShipment(id(req))));
  app.post("/api/fba/shipments/:id/plan", requireAdmin, handle((req) => fba.sendPlan(id(req))));
  app.post("/api/fba/shipments/:id/packing", requireAdmin, handle((req) => fba.choosePacking(id(req), z.string().nullable().parse(req.body?.optionId ?? null))));
  app.put("/api/fba/shipments/:id/boxes", requireAdmin, handle((req) => fba.saveBoxes(id(req), z.array(packedBoxSchema).max(200).parse(req.body?.boxes))));
  app.post("/api/fba/shipments/:id/boxes/send", requireAdmin, handle((req) => fba.sendBoxes(id(req))));
  app.post("/api/fba/shipments/:id/placements", requireAdmin, handle((req) => fba.reloadPlacements(id(req))));
  app.post("/api/fba/shipments/:id/quote", requireAdmin, handle((req) => {
    const b = z.object({ placementId: z.string().min(1), readyDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the day it'll be ready") }).parse(req.body);
    return fba.quote(id(req), b.placementId, b.readyDate);
  }));
  app.post("/api/fba/shipments/:id/confirm", requireAdmin, handle((req) => {
    const b = z.object({ picks: z.record(z.string(), z.string()), total: z.number().min(0) }).parse(req.body);
    return fba.confirmTransport(id(req), b.picks, b.total);
  }));
  app.post("/api/fba/shipments/:id/refresh", requireAdmin, handle((req) => fba.reloadShipments(id(req))));
  app.get("/api/fba/shipments/:id/labels/:shipmentId", requireAdmin, handle(async (req) => ({ url: await fba.boxLabels(id(req), String(req.params.shipmentId)) })));
  app.post("/api/fba/shipments/:id/tracking/:shipmentId", requireAdmin, handle((req) =>
    fba.saveTracking(id(req), String(req.params.shipmentId), z.record(z.string(), z.string().max(60)).parse(req.body?.tracking)),
  ));
  app.post("/api/fba/shipments/:id/done", requireAdmin, handle((req) => fba.markDone(id(req))));
  app.post("/api/fba/shipments/:id/cancel", requireAdmin, handle((req) => fba.cancel(id(req))));

  // ---- Stock and refunds ----
  app.get("/api/stock", requireAdmin, handle((req) => {
    const costs = selling.skuCostMap();
    const items = inventoryStore.listItems().filter((i) => i.quantity > 0);
    const known = items.filter((i) => costs[i.sku] !== undefined);
    return {
      job: stock.reportsJob(), aged: stock.agedStock(), expiring: stock.expiring(),
      copies: items.reduce((n, i) => n + i.quantity, 0),
      // What the stock cost you is for people who can see money.
      costBasis: req.actor!.owner || req.actor!.permissions.includes("money")
        ? { value: Math.round(known.reduce((n, i) => n + costs[i.sku] * i.quantity, 0) * 100) / 100, missing: items.length - known.length }
        : null,
    };
  }));
  app.post("/api/stock/refresh", requireAdmin, handle(() => stock.startReports()));
  app.get("/api/refunds", requireAdmin, handle(() => ({ job: stock.reportsJob(), leads: stock.refundLeads() })));
  app.post("/api/refunds/refresh", requireAdmin, handle(() => stock.startReports()));
  app.put("/api/refunds/status", requireAdmin, handle((req) => {
    const b = z.object({ key: z.string().min(1).max(200), status: z.enum(["open", "filed", "dismissed"]) }).parse(req.body);
    stock.setLeadStatus(b.key, b.status);
  }));

  // ---- Money ----
  app.get("/api/money", requireAdmin, handle(() => ({
    rows: profit.storedRows(), charges: profit.storedCharges(), settings: profit.getSettings(),
    suppliesPerOrder: profit.suppliesCostPerOrder(), skuCosts: selling.skuCostMap(), costs: selling.listSkuCosts(),
    suppliers: selling.listSuppliers(), expenses: selling.listExpenses(), otherSales: otherSales(),
  })));
  app.post("/api/money/suppliers", requireAdmin, handle((req) => selling.saveSupplier(supplierSchema.parse(req.body))));
  app.put("/api/money/suppliers/:id", requireAdmin, handle((req) => selling.saveSupplier(supplierSchema.parse(req.body), id(req))));
  app.delete("/api/money/suppliers/:id", requireAdmin, handle((req) => selling.deleteSupplier(id(req))));
  app.post("/api/money/expenses", requireAdmin, handle((req) => selling.saveExpense(expenseSchema.parse(req.body))));
  app.put("/api/money/expenses/:id", requireAdmin, handle((req) => selling.saveExpense(expenseSchema.parse(req.body), id(req))));
  app.delete("/api/money/expenses/:id", requireAdmin, handle((req) => selling.deleteExpense(id(req))));
  app.post("/api/money/costs/import", requireAdmin, handle((req) => selling.importCosts(z.string().min(1, "Paste your list first").max(5_000_000).parse(req.body?.text))));
  app.put("/api/money/costs/:sku", requireAdmin, handle((req) => selling.saveSkuCost(z.string().min(1).max(60).parse(req.params.sku), skuCostPatchSchema.parse(req.body))));

  // ---- Read-only API for your own tools ----
  app.get("/api/v1/batches", requireApiKey, handle(() => ({
    batches: batches.listBatches().map(({ id, name, status, createdAt, itemCount }) => ({ id, name, status, createdAt, itemCount })),
  })));
  app.get("/api/v1/batches/:id", requireApiKey, handle((req) => {
    const { defaults: _defaults, items, ...b } = batches.getBatch(id(req));
    return {
      ...b,
      items: items.map((i) => ({
        sku: i.sku, isbn13: i.isbn13, asin: i.amazon?.asin ?? null, title: i.title, condition: i.condition, note: i.note, box: i.box,
        quantity: i.quantity, fulfillment: i.fulfillment, status: i.status, buyCost: i.buyCost, purchasedAt: i.purchasedAt, listedBy: i.listedBy,
        prices: { amazon: i.amazonPrice, ebay: i.ebayPrice, abebooks: i.abebooksPrice },
      })),
    };
  }));
}
