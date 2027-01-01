// Orders from every marketplace in one list. Kept without buyers' names or
// addresses: those are read from the marketplace only at the moment an eBay
// order is handed to Amazon to ship.
import type { MarketOrder, OrderLabel, OrderPlatform, OrderStatus } from "@shared/selling";
import { boxFromSku, boxName } from "@shared/listing";
import { sqlite } from "../storage";
import * as abebooks from "./abebooks";
import * as amazon from "./amazon";
import * as ebay from "./ebay";
import { getPrefs } from "./selling";
import { emailTracking } from "./shop";
import { inventoryStore } from "./store";
import { stripeConfigured } from "./stripe";
import * as whatnot from "./whatnot";

interface Row {
  key: string;
  platform: OrderPlatform;
  order_id: string;
  placed_at: string;
  status: OrderStatus;
  total: number | null;
  fba: number;
  items: string;
  mcf: string | null;
}
type Line = { sku: string | null; title: string; quantity: number; box?: string }; // box: only on shop orders, which have no SKU

function save(o: { platform: OrderPlatform; orderId: string; placedAt: string; status: OrderStatus; total: number | null; fba?: boolean; items?: Line[] }): void {
  sqlite
    .prepare(
      `INSERT INTO market_orders (key, platform, order_id, placed_at, status, total, fba, items) VALUES (@key, @platform, @orderId, @placedAt, @status, @total, @fba, @items)
       ON CONFLICT (key) DO UPDATE SET status = excluded.status, total = coalesce(excluded.total, total),
         items = CASE WHEN excluded.items = '[]' THEN items ELSE excluded.items END`,
    )
    .run({ ...o, key: `${o.platform}:${o.orderId}`, fba: o.fba ? 1 : 0, items: JSON.stringify(o.items ?? []) });
}

function find(key: string): Row | undefined {
  return sqlite.prepare("SELECT * FROM market_orders WHERE key = ?").get(key) as Row | undefined;
}

export function findOrder(key: string): Row {
  const row = find(key);
  if (!row) throw new OrderError("Order not found");
  return row;
}

function amazonStatus(o: amazon.AmazonOrder): OrderStatus {
  if (/^cancel/i.test(o.OrderStatus)) return "cancelled";
  if (o.OrderStatus === "Shipped") return "shipped";
  if (o.FulfillmentChannel === "AFN" || !["Unshipped", "PartiallyShipped"].includes(o.OrderStatus)) return "pending";
  return "needs_action";
}

function ebayStatus(o: ebay.EbayOrder): OrderStatus {
  if (o.cancelStatus?.cancelState === "CANCELED") return "cancelled";
  if (o.orderFulfillmentStatus === "FULFILLED") return "shipped";
  return o.orderPaymentStatus && o.orderPaymentStatus !== "PAID" ? "pending" : "needs_action";
}

export interface OrdersJob {
  running: boolean;
  finishedAt: string | null;
  notes: string[];
}
const LAST_KEY = "orders_synced_at";
const job: OrdersJob = { running: false, finishedAt: null, notes: [] };

export function ordersJob(): OrdersJob {
  return { ...job, finishedAt: job.finishedAt ?? inventoryStore.getState(LAST_KEY) ?? null };
}

const amount = (v: string | undefined) => (v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
const DAY = 86_400_000;

async function syncAmazon(since: Date): Promise<void> {
  // Amazon refuses a range that reaches the last two minutes.
  const orders = await amazon.listOrders({ LastUpdatedAfter: since.toISOString() });
  for (const o of orders) {
    if (/^non-amazon/i.test(o.SalesChannel ?? "")) continue; // shows as the eBay order it came from
    save({
      platform: "amazon", orderId: o.AmazonOrderId, placedAt: o.PurchaseDate, status: amazonStatus(o),
      total: amount(o.OrderTotal?.Amount), fba: o.FulfillmentChannel === "AFN",
    });
  }
  // Which books: one call an order, two seconds apart, newest first.
  const missing = sqlite
    .prepare("SELECT order_id FROM market_orders WHERE platform = 'amazon' AND items = '[]' AND status != 'cancelled' ORDER BY placed_at DESC LIMIT 150")
    .all() as { order_id: string }[];
  for (const { order_id } of missing) {
    const lines = await amazon.listOrderItems(order_id);
    sqlite.prepare("UPDATE market_orders SET items = ? WHERE key = ?").run(
      JSON.stringify(lines.map((l) => ({ sku: l.SellerSKU ?? null, title: l.Title ?? "(untitled)", quantity: l.QuantityOrdered }))),
      `amazon:${order_id}`,
    );
    await new Promise((r) => setTimeout(r, 2100));
  }
}

async function syncEbay(since: Date): Promise<void> {
  for (const o of await ebay.listOrdersSince(since)) {
    save({
      platform: "ebay", orderId: o.orderId, placedAt: o.creationDate, status: ebayStatus(o),
      total: amount(o.pricingSummary?.total?.value),
      items: o.lineItems.map((l) => ({ sku: l.sku ?? null, title: l.title, quantity: l.quantity })),
    });
  }
}

async function syncWhatnot(since: Date): Promise<void> {
  for (const o of await whatnot.listOrdersSince(since)) {
    if (!o.created_at) continue;
    const known = find(`whatnot:${o.id}`);
    const items = known && known.items !== "[]"
      ? []
      : (await whatnot.listOrderItems(o.id)).map((l) => ({
          sku: l.purchased_item?.sku ?? null, title: l.purchased_item?.title ?? "(untitled)", quantity: l.quantity,
        }));
    const status: OrderStatus = /cancel|fail/i.test(o.status) ? "cancelled" : /ship|deliver|complete/i.test(o.status) ? "shipped" : "needs_action";
    save({ platform: "whatnot", orderId: o.id, placedAt: o.created_at, status, total: null, items });
  }
}

async function syncAbebooks(): Promise<void> {
  const waiting = await abebooks.listNewOrders();
  for (const o of waiting) {
    const gone = o.items.length > 0 && o.items.every((i) => /cancel|expired|reject/i.test(i.status));
    save({
      platform: "abebooks", orderId: o.id, placedAt: o.placedAt, status: gone ? "cancelled" : "needs_action", total: o.total,
      items: o.items.map((i) => ({ sku: i.sku || null, title: i.title, quantity: 1 })),
    });
  }
  // AbeBooks lists only orders still waiting, so one that's gone was dealt with.
  const open = new Set(waiting.map((o) => o.id));
  for (const r of sqlite.prepare("SELECT order_id FROM market_orders WHERE platform = 'abebooks' AND status = 'needs_action'").all() as { order_id: string }[]) {
    if (!open.has(r.order_id)) sqlite.prepare("UPDATE market_orders SET status = 'shipped' WHERE key = ?").run(`abebooks:${r.order_id}`);
  }
}

export function startOrdersSync(): OrdersJob {
  if (!job.running) void run();
  return ordersJob();
}

async function run(): Promise<void> {
  job.running = true;
  job.notes = [];
  const last = inventoryStore.getState(LAST_KEY);
  const started = new Date();
  // 60 days the first time, then what changed, looking back far enough to see
  // eBay orders that shipped after they were placed.
  const since = new Date(last ? new Date(last).getTime() - 2 * DAY : started.getTime() - 60 * DAY);
  const ebaySince = new Date(Math.min(since.getTime(), started.getTime() - 14 * DAY));
  const parts: [string, boolean, () => Promise<void>][] = [
    ["eBay", ebay.ebayConnected(), () => syncEbay(ebaySince)],
    ["AbeBooks", abebooks.abebooksConfigured(), syncAbebooks],
    ["Whatnot", whatnot.whatnotConfigured(), () => syncWhatnot(ebaySince)],
    ["Amazon", amazon.amazonConfigured(), () => syncAmazon(since)],
  ];
  let failed = false;
  for (const [name, on, fn] of parts) {
    if (!on) continue;
    try {
      await fn();
    } catch (e) {
      failed = true;
      job.notes.push(`${name}: ${(e as Error).message}`);
    }
  }
  await updateMcf().catch((e) => job.notes.push(`Amazon shipping updates: ${(e as Error).message}`));
  // Kept back after a failure, so the next check covers the gap.
  if (!failed) inventoryStore.setState(LAST_KEY, started.toISOString());
  job.running = false;
  job.finishedAt = new Date().toISOString();
}

export function startOrdersAutoSync(): void {
  if (!amazon.amazonConfigured() && !ebay.ebayAppConfigured() && !abebooks.abebooksConfigured() && !whatnot.whatnotConfigured()) return;
  setTimeout(() => startOrdersSync(), 90_000);
  setInterval(() => startOrdersSync(), 20 * 60_000);
}

export function connections(): Record<OrderPlatform, boolean> {
  return {
    amazon: amazon.amazonConfigured(), ebay: ebay.ebayConnected(),
    abebooks: abebooks.abebooksConfigured(), whatnot: whatnot.whatnotConfigured(),
    website: stripeConfigured(),
  };
}

export function listOrders(days: number): MarketOrder[] {
  const boxes = new Map(
    (sqlite.prepare("SELECT sku, box FROM batch_items WHERE box != ''").all() as { sku: string; box: string }[]).map((r) => [r.sku, boxName(r.box)]),
  );
  const stock = inventoryStore.listItems();
  const fbaSkus = new Set(stock.filter((i) => i.fba).map((i) => i.sku));
  // A book can sell under a different SKU on Amazon or AbeBooks.
  const ourSku = new Map(stock.flatMap((i) => [i.amazonSku, i.abebooksSku].flatMap((s) => (s && s !== i.sku ? [[s, i.sku] as const] : []))));
  const boxOf = (sku: string): string | null => {
    const ours = ourSku.get(sku);
    return boxes.get(sku) ?? (ours && boxes.get(ours)) ?? boxFromSku(sku) ?? (ours ? boxFromSku(ours) : null);
  };
  const rows = sqlite
    .prepare("SELECT * FROM market_orders WHERE placed_at >= ? ORDER BY placed_at DESC")
    .all(new Date(Date.now() - days * DAY).toISOString()) as Row[];
  const labels = new Map(
    (sqlite.prepare("SELECT order_key, carrier, tracking, cost FROM order_labels").all() as (OrderLabel & { order_key: string })[]).map(
      ({ order_key, ...l }) => [order_key, l],
    ),
  );
  return rows.map((r) => ({
    label: labels.get(r.key) ?? null,
    key: r.key, platform: r.platform, orderId: r.order_id, placedAt: r.placed_at, status: r.status, total: r.total,
    fba: Boolean(r.fba), mcf: r.mcf,
    items: (JSON.parse(r.items) as Line[]).map((l) => ({
      ...l, box: l.box ? l.box : l.sku ? boxOf(l.sku) : null, fbaStock: Boolean(l.sku && fbaSkus.has(l.sku)),
    })),
  }));
}

export class OrderError extends Error {}

export async function markShipped(key: string, carrier: string, tracking: string): Promise<void> {
  const row = find(key);
  if (!row) throw new OrderError("Order not found");
  if (row.status !== "needs_action") throw new OrderError("That order isn't waiting to ship");
  if (row.platform === "ebay") await ebay.markShipped(await ebay.getOrder(row.order_id), carrier, tracking);
  else if (row.platform === "abebooks") await abebooks.markShipped(row.order_id, carrier, tracking);
  else if (row.platform === "website") void emailTracking(key, carrier, tracking);
  else throw new OrderError("Mark this one shipped where it sold");
  sqlite.prepare("UPDATE market_orders SET status = 'shipped' WHERE key = ?").run(key);
}

// ---- eBay sales shipped by Amazon (Multi-Channel Fulfillment) -----------------------

async function sendToAmazon(order: ebay.EbayOrder): Promise<string> {
  const to = order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  const a = to?.contactAddress;
  if (!to?.fullName || !a?.addressLine1 || !a.postalCode || !a.countryCode) throw new OrderError("eBay didn't give a full address");
  const stock = order.lineItems.map((l) => ({ line: l, item: (l.sku && inventoryStore.getBySku(l.sku)) || inventoryStore.getByEbayItem(l.legacyItemId) }));
  if (stock.some((s) => !s.item?.fba)) throw new OrderError("Not every book in this order is in Amazon's warehouse");
  // The same ID every time, so a repeat can't ship the order twice.
  const id = `EBAY-${order.orderId}`.slice(0, 40);
  await amazon.spRequest("POST", "/fba/outbound/2020-07-01/fulfillmentOrders", "shipping request", {
    marketplaceId: amazon.marketplaceId(),
    sellerFulfillmentOrderId: id,
    displayableOrderId: id,
    displayableOrderDate: order.creationDate,
    displayableOrderComment: "Thank you for your order.",
    shippingSpeedCategory: "Standard",
    destinationAddress: {
      name: to.fullName.slice(0, 50), addressLine1: a.addressLine1,
      ...(a.addressLine2 ? { addressLine2: a.addressLine2 } : {}),
      city: a.city, stateOrRegion: a.stateOrProvince, postalCode: a.postalCode, countryCode: a.countryCode,
      ...(to.primaryPhone?.phoneNumber ? { phone: to.primaryPhone.phoneNumber } : {}),
    },
    items: stock.map((s, i) => ({ sellerSku: s.item!.amazonSku ?? s.item!.sku, sellerFulfillmentOrderItemId: String(i + 1), quantity: s.line.quantity })),
  });
  return id;
}

export async function fulfilFromFba(key: string): Promise<void> {
  const row = find(key);
  if (!row || row.platform !== "ebay") throw new OrderError("Only eBay orders can be handed to Amazon");
  if (row.mcf) throw new OrderError("Amazon already has this order");
  if (row.status !== "needs_action") throw new OrderError("That order isn't waiting to ship");
  const id = await sendToAmazon(await ebay.getOrder(row.order_id));
  sqlite.prepare("UPDATE market_orders SET mcf = ? WHERE key = ?").run(id, key);
  inventoryStore.log("info", `Amazon is shipping eBay order ${row.order_id}`);
}

// Called for each eBay order the sync sees. Never throws: a failure leaves the
// order in the list to be handled by hand.
export async function fulfilFromFbaIfWanted(order: ebay.EbayOrder): Promise<void> {
  if (!getPrefs().autoFulfilFromFba || ebayStatus(order) !== "needs_action") return;
  const key = `ebay:${order.orderId}`;
  if (find(key)?.mcf) return;
  const allFba = order.lineItems.every((l) => ((l.sku && inventoryStore.getBySku(l.sku)) || inventoryStore.getByEbayItem(l.legacyItemId))?.fba);
  if (!allFba) return;
  save({
    platform: "ebay", orderId: order.orderId, placedAt: order.creationDate, status: "needs_action",
    total: amount(order.pricingSummary?.total?.value),
    items: order.lineItems.map((l) => ({ sku: l.sku ?? null, title: l.title, quantity: l.quantity })),
  });
  try {
    await fulfilFromFba(key);
  } catch (e) {
    inventoryStore.log("error", `Amazon couldn't ship eBay order ${order.orderId}: ${(e as Error).message}`);
  }
}

// Passes Amazon's tracking number on to eBay once the book ships.
async function updateMcf(): Promise<void> {
  const rows = sqlite.prepare("SELECT * FROM market_orders WHERE mcf IS NOT NULL AND status = 'needs_action'").all() as Row[];
  for (const r of rows) {
    const page = await amazon.spRequest<{
      payload?: { fulfillmentShipments?: { fulfillmentShipmentStatus?: string; fulfillmentShipmentPackage?: { carrierCode?: string; trackingNumber?: string }[] }[] };
    }>("GET", `/fba/outbound/2020-07-01/fulfillmentOrders/${encodeURIComponent(r.mcf!)}`, "shipping update");
    const shipped = (page.payload?.fulfillmentShipments ?? []).find((s) => s.fulfillmentShipmentStatus === "SHIPPED");
    const pack = shipped?.fulfillmentShipmentPackage?.[0];
    if (pack?.trackingNumber) await markShipped(r.key, pack.carrierCode ?? "Other", pack.trackingNumber);
  }
}
