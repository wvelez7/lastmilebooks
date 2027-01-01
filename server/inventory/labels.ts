// Buying and printing shipping labels through Veeqo, from the Orders page.
// Veeqo keeps the order, the address and the payment; it also sends the tracking
// number to the marketplace. Only the shipment, price and tracking are kept here.
import crypto from "node:crypto";
import { PDFDocument } from "pdf-lib";
import type { LabelPackage, LabelRate, LabelSetup, OrderLabel } from "@shared/selling";
import { sqlite } from "../storage";
import { findOrder, OrderError } from "./orders";
import { emailTracking, shopOrderOunces, veeqoOrderFor } from "./shop";
import { inventoryStore } from "./store";
import * as veeqo from "./veeqo";

interface LabelRow {
  order_key: string;
  shipment_id: number;
  carrier: string;
  tracking: string | null;
  cost: number | null;
  bought_at: string;
}

const row = (key: string) => sqlite.prepare("SELECT * FROM order_labels WHERE order_key = ?").get(key) as LabelRow | undefined;

const tracking = (s: veeqo.VeeqoShipment) => (typeof s.tracking_number === "string" ? s.tracking_number : s.tracking_number?.tracking_number) || null;

function charge(s: veeqo.VeeqoShipment): number | null {
  const n = parseFloat(String(s.outbound_label_charges?.value ?? ""));
  return Number.isFinite(n) ? n : null;
}

function keep(key: string, s: veeqo.VeeqoShipment, carrier: string, cost: number | null): OrderLabel {
  sqlite
    .prepare(
      `INSERT INTO order_labels (order_key, shipment_id, carrier, tracking, cost, bought_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (order_key) DO UPDATE SET shipment_id = excluded.shipment_id, carrier = excluded.carrier, tracking = excluded.tracking, cost = excluded.cost, bought_at = excluded.bought_at`,
    )
    .run(key, s.id, carrier, tracking(s), cost, new Date().toISOString());
  void emailTracking(key, carrier, tracking(s)); // only for our own shop's orders
  return { carrier, tracking: tracking(s), cost };
}

// ---- Matching our order to Veeqo's -------------------------------------------------

const skusOf = (items: { sku: string | null; quantity: number }[]) =>
  items.map((i) => `${i.sku?.trim().toLowerCase()}×${i.quantity}`).sort().join("|");

// By order number, or for eBay and Amazon by the books in it, when exactly one
// waiting order from that marketplace has the same ones and isn't another order
// we know.
async function match(key: string): Promise<veeqo.VeeqoOrder> {
  const order = findOrder(key);
  if (order.platform === "website") return veeqo.getOrder(await veeqoOrderFor(key));
  const from = (v: veeqo.VeeqoOrder) => v.channel?.type_code.startsWith(order.platform);
  const strict = order.platform === "ebay" || order.platform === "amazon";
  const byNumber = (await veeqo.searchOrders(order.order_id)).filter(
    (v) => (v.number === order.order_id || v.sales_record_number === order.order_id) && (!strict || from(v)),
  );
  if (byNumber.length === 1) return veeqo.getOrder(byNumber[0].id);
  if (byNumber.length > 1) throw new OrderError("Veeqo has more than one order with this number. Ship it in Veeqo");

  const items = JSON.parse(order.items) as { sku: string | null; quantity: number }[];
  if (strict && items.length > 0 && items.every((i) => i.sku)) {
    const known = sqlite.prepare("SELECT 1 FROM market_orders WHERE order_id = ?");
    const same = (await veeqo.ordersToShip()).filter(
      (v) =>
        from(v) && !known.get(v.number) &&
        skusOf(v.allocations.flatMap((a) => a.line_items.map((l) => ({ sku: l.sellable?.sku_code ?? null, quantity: l.quantity })))) === skusOf(items),
    );
    if (same.length === 1) return veeqo.getOrder(same[0].id);
  }
  throw new OrderError("Veeqo doesn't have this order yet. New orders can take a few minutes to reach it");
}

// Two ways of saying the same size, so a label is quoted in the units Veeqo uses.
const OUNCES: Record<string, number> = { oz: 1, lb: 16, lbs: 16, g: 1 / 28.349523125, kg: 35.27396195 };
const INCHES: Record<string, number> = { inches: 1, in: 1, cm: 1 / 2.54, mm: 1 / 25.4 };
const round = (n: number) => Math.round(n * 100) / 100;
function factor(table: Record<string, number>, unit: string): number {
  const f = table[unit.toLowerCase()];
  if (!f) throw new OrderError(`Veeqo measures this package in ${unit}, which isn't supported here. Ship it in Veeqo`);
  return f;
}

function toOurs(p: veeqo.VeeqoPackage): LabelPackage {
  const oz = factor(OUNCES, p.weight_unit);
  const inch = factor(INCHES, p.dimensions_unit);
  return { weight: round(p.weight * oz), length: round(p.depth * inch), width: round(p.width * inch), height: round(p.height * inch) };
}

// ---- Steps on the page ------------------------------------------------------------

type Ready = { order: veeqo.VeeqoOrder; allocation: veeqo.VeeqoAllocation };

// Reads the order fresh. If it already has a label, that's kept and returned
// instead, so nobody pays twice.
async function open(key: string): Promise<Ready | { label: OrderLabel }> {
  const ours = findOrder(key);
  if (ours.fba || ours.mcf) throw new OrderError("Amazon is shipping this one");
  const order = await match(key);
  const live = order.allocations;
  const done = live.filter((a) => a.shipment);
  if (live.length > 1) throw new OrderError("Veeqo is sending this order in more than one package. Ship it in Veeqo");
  if (done.length) {
    const s = done[0].shipment!;
    return { label: keep(key, s, s.service_carrier_name || s.sub_carrier_id || s.service_name || "Veeqo", charge(s)) };
  }
  if (order.status !== "awaiting_fulfillment") throw new OrderError(`Veeqo has this order as "${order.status.replace(/_/g, " ")}", so it can't be shipped yet`);
  if (!live.length) throw new OrderError("Veeqo hasn't set stock aside for this order. Open it in Veeqo first");
  if (ours.status !== "needs_action") throw new OrderError("That order isn't waiting to ship");
  return { order, allocation: live[0] };
}

export async function setup(key: string): Promise<LabelSetup> {
  const got = await open(key);
  if ("label" in got) return { ...got, veeqoNumber: null, shipTo: null, package: null };
  const { order, allocation: a } = got;
  return {
    label: null,
    veeqoNumber: order.number,
    shipTo: [order.deliver_to?.city, order.deliver_to?.state].filter(Boolean).join(", ") || null,
    package: a.allocation_package
      ? toOurs(a.allocation_package)
      : { weight: a.total_weight && a.weight_unit ? round(a.total_weight * factor(OUNCES, a.weight_unit)) : shopOrderOunces(key), length: null, width: null, height: null },
  };
}

// The rates last shown for each order. Only one of these can be bought.
const quotes = new Map<string, { allocationId: number; rates: Map<string, veeqo.VeeqoRate> }>();

export async function rates(key: string, wanted: { weight: number; length: number; width: number; height: number }): Promise<{ rates: LabelRate[] }> {
  const got = await open(key);
  if ("label" in got) throw new OrderError("This order already has a label. Close this and print it");
  const a = got.allocation;
  const saved = a.allocation_package;
  const same = saved && Object.entries(toOurs(saved)).every(([k, v]) => v === wanted[k as keyof typeof wanted]);
  if (!same) {
    const inUnits = (weightUnit: string, sizeUnit: string) => {
      const oz = factor(OUNCES, weightUnit);
      const inch = factor(INCHES, sizeUnit);
      return { weight: round(wanted.weight / oz), width: round(wanted.width / inch), height: round(wanted.height / inch), depth: round(wanted.length / inch) };
    };
    const units = [saved?.weight_unit ?? "oz", saved?.dimensions_unit ?? "inches"] as const;
    // A carrier's own box or envelope chosen in Veeqo stays when only the weight changed.
    const ours = saved && toOurs(saved);
    const sameBox = ours && ours.length === wanted.length && ours.width === wanted.width && ours.height === wanted.height;
    const box = sameBox && saved.package_id && saved.package_provider ? { package_id: saved.package_id, package_provider: saved.package_provider } : {};
    const now = await veeqo.savePackage(a.id, { ...inUnits(...units), ...box });
    // A first package takes the account's own units, whatever we assumed.
    if (now.weight_unit !== units[0] || now.dimensions_unit !== units[1]) await veeqo.savePackage(a.id, inUnits(now.weight_unit, now.dimensions_unit));
  }
  const list = (await veeqo.getRates(a.id)).filter((r) => !r.hidden && Number(r.total_net_charge) > 0 && veeqo.freeExtras(r));
  if (!list.length) throw new OrderError("Veeqo has no rates for this package. Check the weight and size");
  quotes.set(key, { allocationId: a.id, rates: new Map(list.map((r) => [r.name, r])) });
  return {
    rates: list
      .map((r) => ({ id: r.name, title: r.title, price: Number(r.total_net_charge), arrives: r.delivery_promise_date, days: r.expected_delivery_days }))
      .sort((x, y) => x.price - y.price),
  };
}

const buying = new Set<string>();
// Orders where Veeqo didn't say whether it bought the label, and when.
const unsure = new Map<string, number>();
const SETTLE_MS = Number(process.env.VEEQO_SETTLE_MS) || 3 * 60_000;

export async function buyLabel(key: string, rateId: string, price: number, buyer: string): Promise<OrderLabel> {
  if (buying.has(key)) throw new OrderError("This label is already being bought");
  if (Date.now() - (unsure.get(key) ?? 0) < SETTLE_MS) {
    throw new OrderError("Veeqo hasn't confirmed the last try yet. Wait a few minutes so you don't pay twice");
  }
  buying.add(key);
  try {
    const quote = quotes.get(key);
    const rate = quote?.rates.get(rateId);
    if (!quote || !rate || Number(rate.total_net_charge) !== price) throw new OrderError("That price is out of date. Get rates again");
    if (rate.expires_at && new Date(rate.expires_at).getTime() < Date.now()) throw new OrderError("That price has expired. Get rates again");
    // Someone may have shipped it in Veeqo since the rates were shown.
    const now = await open(key);
    if ("label" in now) throw new OrderError("This order already got a label in Veeqo. Nothing was charged here");
    if (now.allocation.id !== quote.allocationId) throw new OrderError("This order changed in Veeqo. Get rates again");
    // One try for each quote, whatever happens.
    quotes.delete(key);
    let bought: veeqo.VeeqoShipment;
    try {
      bought = await veeqo.buyRate(quote.allocationId, rate);
      if (!bought.id) throw new veeqo.VeeqoError("Veeqo's answer couldn't be read", 200, true);
    } catch (e) {
      if (!(e instanceof veeqo.VeeqoError) || !e.unsure) throw e;
      unsure.set(key, Date.now());
      const after = await open(key).catch(() => null);
      if (after && "label" in after) return after.label;
      inventoryStore.log("error", `Veeqo didn't confirm a label for order ${key}`);
      throw new OrderError("Veeqo didn't confirm the label, so it may or may not have been bought. Check this order in Veeqo before trying again");
    }
    const label = keep(key, bought, rate.title, charge(bought) ?? price);
    inventoryStore.log("info", `${buyer} bought a $${(label.cost ?? price).toFixed(2)} ${rate.title} label for order ${key}`);
    return label;
  } finally {
    buying.delete(key);
  }
}

// After a label was cancelled in Veeqo, so the order can get another.
export async function recheck(key: string): Promise<{ label: OrderLabel | null }> {
  const had = row(key);
  if (!had) return { label: null };
  const order = await match(key);
  const s = order.allocations.find((a) => a.shipment)?.shipment;
  if (s) return { label: s.id === had.shipment_id ? { carrier: had.carrier, tracking: tracking(s) ?? had.tracking, cost: had.cost } : keep(key, s, s.service_carrier_name || "Veeqo", charge(s)) };
  sqlite.prepare("DELETE FROM order_labels WHERE order_key = ?").run(key);
  return { label: null };
}

// A shop order's label can also be bought in Veeqo itself. Finding it here sends the
// buyer their tracking number and stops the order waiting to ship. It also picks up
// a tracking number that came after the label did.
async function findShopLabels(): Promise<void> {
  const waiting = sqlite
    .prepare(
      `SELECT m.key, l.order_key IS NOT NULL AS labelled FROM market_orders m
       JOIN shop_orders s ON m.key = 'website:LMB-' || (1000 + s.id)
       LEFT JOIN order_labels l ON l.order_key = m.key
       WHERE m.status = 'needs_action' AND s.veeqo_id IS NOT NULL AND l.tracking IS NULL`,
    )
    .all() as { key: string; labelled: number }[];
  for (const { key, labelled } of waiting) {
    if (buying.has(key)) continue;
    try {
      if (!labelled) {
        await open(key);
        continue;
      }
      const { label } = await recheck(key);
      if (!label?.tracking) continue;
      sqlite.prepare("UPDATE order_labels SET tracking = ? WHERE order_key = ?").run(label.tracking, key);
      await emailTracking(key, label.carrier, label.tracking);
    } catch {
      // Shown when someone opens the order, and tried again next time.
    }
  }
}

export function startShopLabels(): void {
  if (!veeqo.veeqoConfigured()) return;
  setTimeout(() => {
    veeqo.prepareShop().then(
      () => console.log("[shop] Veeqo is ready for website orders"),
      (e: Error) => {
        console.error("[shop] Veeqo isn't ready for website orders:", e.message);
        inventoryStore.log("error", `Veeqo isn't ready for website orders: ${e.message}`);
      },
    );
  }, 15_000);
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    await findShopLabels().catch((e) => console.error("[shop] labels:", e));
    busy = false;
  }, Number(process.env.SHOP_LABEL_MS) || 10 * 60_000);
}

// ---- Printing -----------------------------------------------------------------------

// A phone prints a real page, not a download, and a page can't send the sign-in
// header. So a signed-in person gets a link that works for ten minutes.
const LINK_MS = 10 * 60_000;
const links = new Map<string, { labels: { key: string; shipmentId: number }[]; until: number }>();

export function labelLink(keys: string[]): { url: string } {
  const wanted = keys.map((key) => {
    const had = row(key);
    if (!had) throw new OrderError(`Order ${findOrder(key).order_id} has no label yet`);
    return { key, shipmentId: had.shipment_id };
  });
  links.forEach((l, t) => { if (l.until < Date.now()) links.delete(t); });
  const token = crypto.randomBytes(24).toString("base64url");
  links.set(token, { labels: wanted, until: Date.now() + LINK_MS });
  return { url: `/api/order-label.pdf?t=${token}` };
}

// Several labels become one file, in the order asked for. They're fetched one by
// one, so a missing label is named rather than quietly left out.
export async function linkedLabel(token: string): Promise<Buffer | null> {
  const link = links.get(token);
  if (!link || link.until <= Date.now()) return null;
  if (link.labels.length === 1) return veeqo.labelPdf(link.labels[0].shipmentId);
  const all = await PDFDocument.create();
  for (const { key, shipmentId } of link.labels) {
    try {
      const one = await PDFDocument.load(await veeqo.labelPdf(shipmentId));
      (await all.copyPages(one, one.getPageIndices())).forEach((p) => all.addPage(p));
    } catch (e) {
      const why = e instanceof veeqo.VeeqoError ? e.message : "The label file couldn't be read";
      throw new veeqo.VeeqoError(`Nothing to print yet, because of the label for order ${findOrder(key).order_id}. ${why}. You can untick that order and print the rest.`, 200);
    }
  }
  return Buffer.from(await all.save());
}
