import type { Express } from "express";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { storage } from "./storage";
import { insertPickupRequestSchema, insertQuickRequestSchema, type PickupRequest } from "@shared/schema";
import { sendPickupRequestEmail, sendTeamAlert } from "./email";
import {
  addPickupToCalendar,
  calendarConfigured,
  retitlePickupOnCalendar,
} from "./calendar";
import { registerInventoryRoutes } from "./inventory/routes";
import { startInventorySync } from "./inventory/sync";
import { startFinderSync } from "./inventory/finderSheet";
import { registerSubscriberRoutes } from "./inventory/subscribers";
import { registerVisitRoutes } from "./inventory/visits";
import { startShopLabels } from "./inventory/labels";
import { registerShopRoutes, startShop } from "./inventory/shop";
import { startWhatnotShows } from "./inventory/whatnotListings";
import { startListingRefresh } from "./inventory/listings";
import { startRepricer } from "./inventory/repricer";
import { startEbayRepricer } from "./inventory/ebayRepricer";
import { startGoodwill } from "./inventory/goodwill";
import { startProfitAutoRefresh } from "./inventory/profit";
import { recoverInterruptedBatches } from "./inventory/batches";
import { recoverInterruptedShipments } from "./inventory/fba";
import { startOrdersAutoSync } from "./inventory/orders";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Submit a new donation pickup request
  app.post("/api/pickup-requests", async (req, res) => {
    const parsed = insertPickupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "validation_failed",
        details: parsed.error.flatten().fieldErrors,
      });
    }
    try {
      const created = await storage.createPickupRequest(parsed.data);
      // Fire-and-forget email; surface status back for ops visibility.
      sendPickupRequestEmail(created)
        .then((r) => storage.markEmailStatus(created.id, r.status))
        .catch((e) => {
          console.error("[email] send error:", e);
          storage.markEmailStatus(created.id, "exception");
        });
      syncPickupToCalendar(created);
      return res.status(201).json({ id: created.id });
    } catch (e) {
      console.error("[pickup-requests] create error:", e);
      return res.status(500).json({ error: "server_error" });
    }
  });

  // Admin: list all submissions (basic shared-secret protection)
  app.get("/api/pickup-requests", async (req, res) => {
    const expected = process.env.ADMIN_KEY;
    const provided =
      (req.query.key as string) ||
      req.header("x-admin-key") ||
      "";
    if (!expected || provided !== expected) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const all = await storage.listPickupRequests();
    return res.json(all);
  });

  // Short "call me back" request from the ad landing page (name, phone, city,
  // boxes). The team phones the donor to book the address and day.
  const quickHits = new Map<string, number[]>();
  app.post("/api/quick-requests", async (req, res) => {
    // Behind Render's proxy req.ip is the proxy, so use the forwarded client.
    const ip = (req.header("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
    const now = Date.now();
    const recent = (quickHits.get(ip) || []).filter((t) => now - t < 3_600_000);
    if (recent.length >= 5) return res.status(429).json({ error: "too_many_requests" });
    quickHits.set(ip, [...recent, now]);

    // Hidden "website" field: people never fill it in, bots often do.
    if (typeof req.body?.website === "string" && req.body.website.trim()) {
      return res.status(201).json({ id: 0 });
    }
    const parsed = insertQuickRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "validation_failed",
        details: parsed.error.flatten().fieldErrors,
      });
    }
    try {
      const created = await storage.createQuickRequest(parsed.data);
      const text = [
        "Someone asked for a free book pickup from the ad page. Call them to book the address and day.",
        "",
        `Name:   ${created.fullName}`,
        `Phone:  ${created.phone}`,
        `City:   ${created.city}`,
        `Boxes:  ${created.numberOfBoxes}`,
        `From:   ${created.source || "website"}`,
        `Sent:   ${new Date(created.createdAt).toLocaleString("en-US", { timeZone: "America/Los_Angeles" })}`,
      ].join("\n");
      sendTeamAlert(`Call back: free book pickup — ${created.fullName} (${created.city})`, text)
        .then((r) => storage.markQuickRequestEmailStatus(created.id, r.status))
        .catch((e) => {
          console.error("[email] quick request:", e);
          storage.markQuickRequestEmailStatus(created.id, "exception");
        });
      return res.status(201).json({ id: created.id });
    } catch (e) {
      console.error("[quick-requests] create error:", e);
      return res.status(500).json({ error: "server_error" });
    }
  });

  app.get("/api/quick-requests", async (req, res) => {
    const expected = process.env.ADMIN_KEY;
    const provided = (req.query.key as string) || req.header("x-admin-key") || "";
    if (!expected || provided !== expected) {
      return res.status(401).json({ error: "unauthorized" });
    }
    return res.json(await storage.listQuickRequests());
  });

  addUpcomingPickupsToCalendar().catch((e) =>
    console.error("[calendar] startup sync:", e)
  );

  // Cross-marketplace inventory sync (admin page at /#/inventory)
  registerInventoryRoutes(app);
  startInventorySync();
  startFinderSync();
  registerShopRoutes(app);
  registerSubscriberRoutes(app);
  registerVisitRoutes(app);
  startShop();
  startShopLabels();
  startWhatnotShows();
  startListingRefresh();
  startRepricer();
  startEbayRepricer();
  startGoodwill();
  startProfitAutoRefresh();
  recoverInterruptedBatches();
  recoverInterruptedShipments();
  startOrdersAutoSync();

  return httpServer;
}

// Fire-and-forget: a calendar failure never fails the pickup request.
async function syncPickupToCalendar(r: PickupRequest): Promise<boolean> {
  try {
    const sameDay = await storage.listPickupsOnDate(r.preferredDate);
    const earlier = sameDay.filter((o) => o.id < r.id);
    const eventId = await addPickupToCalendar(r, earlier);
    if (!eventId) return false;
    await storage.setCalendarEventId(r.id, eventId);
    return true;
  } catch (e) {
    console.error(`[calendar] pickup #${r.id}:`, e);
    return false;
  }
}

// On startup, add upcoming requests that aren't on the calendar yet (ones made
// before the calendar was set up, or whose earlier attempt failed).
async function addUpcomingPickupsToCalendar() {
  if (!calendarConfigured()) return;
  const today = new Date().toISOString().slice(0, 10);

  // Keep titles of upcoming events in the current format ("Pickup – City").
  const onCalendar = await storage.listUpcomingPickupsOnCalendar(today);
  let retitled = 0;
  for (const r of onCalendar) {
    try {
      if (await retitlePickupOnCalendar(r, r.calendarEventId!)) retitled++;
    } catch (e) {
      console.error(`[calendar] retitle pickup #${r.id}:`, e);
    }
  }
  if (onCalendar.length) {
    console.log(`[calendar] updated titles of ${retitled} of ${onCalendar.length} upcoming pickup(s)`);
  }

  const missing = await storage.listUpcomingPickupsMissingFromCalendar(today);
  let added = 0;
  for (const r of missing) if (await syncPickupToCalendar(r)) added++;
  if (missing.length) {
    console.log(`[calendar] added ${added} of ${missing.length} upcoming pickup(s)`);
  }
}
