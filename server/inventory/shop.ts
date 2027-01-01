import crypto from "node:crypto";
import fs from "node:fs/promises";
import type { Express, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { checkoutSchema, condition, guessPounds, heldBack, priceFor, shippingFor } from "@shared/shop";
import type { ShopBook, ShopOrderStatus, ShopOrderView } from "@shared/shop";
import type { BookSize } from "@shared/finder";
import { sendCustomerEmail, sendTeamAlert } from "../email";
import { sqlite } from "../storage";
import { coverKey, findBlank, hasNoPicture, savedCover, saveSome, squareCover } from "./covers";
import { sellBooks } from "./finder";
import { syncSheet } from "./finderSheet";
import { inventoryStore } from "./store";
import { registerPins, startPins } from "./pins";
import { registerShopPages, startIndexNow } from "./shopPages";
import * as stripe from "./stripe";
import * as veeqo from "./veeqo";

// The public shop (/shop). It sells the book finder's list, which is the Google
// Sheet. Most books are single copies, so starting a checkout holds them, here,
// until Stripe says it was paid or ran out. Once paid, the books are sold the same
// way the finder page sells them, and the sheet follows.
//
// Stripe is asked about open checkouts every minute and when the buyer comes back,
// so there is no webhook to set up. Names and addresses stay with Stripe: they're
// read when needed and never saved here.

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS shop_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT NOT NULL UNIQUE,         -- in the buyer's order link
    session_id TEXT,
    status TEXT NOT NULL,               -- open, paid or expired
    items TEXT NOT NULL,
    shipping INTEGER NOT NULL,
    total INTEGER NOT NULL,
    problem TEXT NOT NULL DEFAULT '',   -- titles that were gone by the time it was paid
    veeqo_id INTEGER,
    told INTEGER NOT NULL DEFAULT 0,    -- team and buyer emailed
    tracking_sent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shop_orders_status ON shop_orders (status);
`);

interface Item {
  id: number;
  title: string;
  author: string;
  format: string;
  box: string;
  price: number;
  pounds: number;
  gone?: boolean; // had already sold when this was paid, so it isn't shipped
}
interface Order {
  id: number;
  token: string;
  session_id: string | null;
  status: ShopOrderStatus;
  items: string;
  shipping: number;
  total: number;
  problem: string;
  veeqo_id: number | null;
  told: number;
  tracking_sent: string;
  created_at: string;
}

class ShopError extends Error {
  constructor(message: string, readonly status = 400, readonly gone: number[] = []) {
    super(message);
  }
}

const itemsOf = (o: Order) => JSON.parse(o.items) as Item[];
const toShip = (o: Order) => itemsOf(o).filter((i) => !i.gone);
const numberOf = (o: Pick<Order, "id">) => `LMB-${1000 + o.id}`;
const keyOf = (o: Pick<Order, "id">) => `website:${numberOf(o)}`;
const byToken = (token: string) => sqlite.prepare("SELECT * FROM shop_orders WHERE token = ?").get(token) as Order | undefined;
const byId = (id: number) => sqlite.prepare("SELECT * FROM shop_orders WHERE id = ?").get(id) as Order;
const byKey = (key: string): Order | undefined => {
  const m = /^website:LMB-(\d+)$/.exec(key);
  return m ? byId(Number(m[1]) - 1000) : undefined;
};
const openOrders = () => sqlite.prepare("SELECT * FROM shop_orders WHERE status = 'open'").all() as Order[];
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// ---- What's for sale ----------------------------------------------------------------

// `mine` is the shopper's own unfinished checkout: it doesn't hide its books from them.
// `withHeld` keeps the books in other people's checkouts, at quantity 0.
function booksForSale(mine?: string | null, withHeld = false): (ShopBook & { box: string })[] {
  const held = new Map<number, number>();
  for (const o of openOrders()) if (o.token !== mine) for (const i of itemsOf(o)) held.set(i.id, (held.get(i.id) ?? 0) + 1);
  const rows = sqlite
    .prepare("SELECT id, title, author, box, theme, format, size, subjects, notes, pounds, photo, listed - sold AS quantity FROM garage_books WHERE listed > sold ORDER BY id")
    .all() as { id: number; title: string; author: string; box: string; theme: string; format: string; size: BookSize; subjects: string; notes: string; pounds: number | null; photo: string; quantity: number }[];
  return rows
    .filter((r) => !heldBack(r.notes))
    .map((r) => {
      const pounds = r.pounds ?? guessPounds(r);
      return {
        id: r.id, title: r.title, author: r.author, box: r.box, category: r.theme, format: r.format, subjects: r.subjects,
        condition: condition(r.notes), photo: r.photo && !hasNoPicture(r.photo) ? `/api/shop/covers/${r.id}?v=${coverKey(r.photo)}` : null, price: priceFor(pounds), pounds, quantity: r.quantity - (held.get(r.id) ?? 0),
      };
    })
    .filter((b) => withHeld || b.quantity > 0);
}

// What search engines see. A book in someone's checkout is out of stock, not gone.
const listedBooks = (): ShopBook[] => booksForSale(null, true).map(({ box: _, ...b }) => ({ ...b, quantity: Math.max(0, b.quantity) }));

// ---- Checkout -------------------------------------------------------------------------

const HOLD_SECONDS = 31 * 60; // Stripe's shortest checkout is 30 minutes

// Checks and holds in one step, so two shoppers can't both get the last copy.
const hold = sqlite.transaction((ids: number[]): Order => {
  const books = new Map(booksForSale().map((b) => [b.id, b]));
  const gone: number[] = [];
  const items: Item[] = [];
  for (const id of ids) {
    const b = books.get(id);
    if (!b || b.quantity < 1) {
      gone.push(id);
      continue;
    }
    b.quantity--;
    items.push({ id, title: b.title, author: b.author, format: b.format, box: b.box, price: b.price, pounds: b.pounds });
  }
  if (gone.length) throw new ShopError(gone.length === 1 ? "One of your books was just taken." : `${gone.length} of your books were just taken.`, 409, gone);
  const subtotal = items.reduce((n, i) => n + i.price, 0);
  const shipping = shippingFor(subtotal, items.reduce((n, i) => n + i.pounds, 0));
  const { lastInsertRowid } = sqlite
    .prepare("INSERT INTO shop_orders (token, status, items, shipping, total, created_at) VALUES (?, 'open', ?, ?, ?, ?)")
    .run(crypto.randomBytes(18).toString("base64url"), JSON.stringify(items), shipping, subtotal + shipping, new Date().toISOString());
  return byId(Number(lastInsertRowid));
});

const release = (o: Order) => sqlite.prepare("UPDATE shop_orders SET status = 'expired' WHERE id = ? AND status = 'open'").run(o.id);

async function checkout(ids: number[], previous: string | null | undefined, site: string): Promise<{ url: string; token: string }> {
  if (!stripe.stripeConfigured()) throw new ShopError("Checkout isn't open yet. Please check back soon.", 503);
  const last = previous ? byToken(previous) : undefined;
  if (last?.status === "open") {
    // Their last try still holds these books. Stripe refuses to end one that was paid.
    if (last.session_id) await stripe.expireSession(last.session_id).catch(() => {});
    if ((await settle(last)).status === "paid") return { url: `/shop/order/${last.token}`, token: last.token };
    if (byId(last.id).status === "open") throw new ShopError("Your last checkout is still finishing. Try again in a minute.", 409);
  }
  const order = hold(ids);
  try {
    const session = await stripe.createSession({
      order: numberOf(order),
      lines: itemsOf(order).map((i) => ({ name: i.title, description: [i.author, i.format, "Used"].filter(Boolean).join(" · "), price: i.price })),
      shipping: order.shipping,
      expiresAt: Math.floor(Date.now() / 1000) + HOLD_SECONDS,
      successUrl: `${site}/shop/order/${order.token}`,
      cancelUrl: `${site}/shop`,
    });
    if (!session.url) throw new Error("Stripe gave no payment page");
    sqlite.prepare("UPDATE shop_orders SET session_id = ? WHERE id = ?").run(session.id, order.id);
    return { url: session.url, token: order.token };
  } catch (e) {
    release(order); // the buyer never got a payment page, so it can't be paid
    console.error("[shop] checkout:", e);
    inventoryStore.log("error", `Shop checkout failed: ${(e as Error).message}`);
    throw new ShopError("We couldn't open the payment page. Please try again in a minute.", 502);
  }
}

// ---- Paid ------------------------------------------------------------------------------

// Sells the books and files the order, once. A book that moved boxes meanwhile has a
// new row, so it's found by its title too. One that's truly gone is flagged for a refund.
const markPaid = sqlite.transaction((id: number, total: number): boolean => {
  const o = byId(id);
  if (o.status === "paid") return false;
  const number = numberOf(o);
  const left = sqlite.prepare("SELECT id FROM garage_books WHERE listed > sold AND title = ? AND author = ? AND format = ? ORDER BY id = ? DESC LIMIT 1");
  const items = itemsOf(o);
  for (const i of items) {
    const copy = left.get(i.title, i.author, i.format, i.id) as { id: number } | undefined;
    if (copy) sellBooks([{ id: copy.id, price: i.price / 100 }], number);
    else i.gone = true;
  }
  sqlite.prepare("UPDATE shop_orders SET status = 'paid', total = ?, items = ?, problem = ? WHERE id = ?")
    .run(total, JSON.stringify(items), items.filter((i) => i.gone).map((i) => i.title).join("; "), id);
  const sent = items.filter((i) => !i.gone);
  if (!sent.length) return true; // nothing to ship
  sqlite
    .prepare("INSERT OR IGNORE INTO market_orders (key, platform, order_id, placed_at, status, total, fba, items) VALUES (?, 'website', ?, ?, 'needs_action', ?, 0, ?)")
    .run(keyOf(o), number, new Date().toISOString(), total / 100, JSON.stringify(sent.map((i) => ({ sku: null, title: i.title, quantity: 1, box: i.box }))));
  return true;
});

// Brings one order up to date with Stripe.
async function settle(o: Order): Promise<Order> {
  if (o.status !== "open") return o;
  if (!o.session_id) {
    // The server stopped between the hold and Stripe's answer.
    if (Date.now() - Date.parse(o.created_at) > 120_000) release(o);
    return byId(o.id);
  }
  let s: stripe.CheckoutSession;
  try {
    s = await stripe.getSession(o.session_id);
  } catch (e) {
    // Gone from this Stripe account, as after switching from test to live keys.
    if (e instanceof stripe.StripeError && e.status === 404) release(o);
    return byId(o.id);
  }
  if (s.status === "expired") release(o);
  else if (s.status === "complete" && s.payment_status !== "unpaid" && markPaid(o.id, s.amount_total ?? o.total)) {
    inventoryStore.log("info", `Website order ${numberOf(o)} was paid: ${dollars(s.amount_total ?? o.total)}`);
    void syncSheet().catch(() => {}); // kept and retried
    void afterPaid(o.id);
  }
  return byId(o.id);
}

interface Buyer {
  email: string;
  name: string;
  phone: string | null;
  address: stripe.StripeAddress;
  tax: number;
}
async function buyerOf(o: Order): Promise<Buyer> {
  const s = await stripe.getSession(o.session_id!);
  const to = s.collected_information?.shipping_details;
  if (!to?.address?.line1 || !s.customer_details?.email) throw new ShopError("Stripe has no address for this order");
  return { email: s.customer_details.email, name: to.name || s.customer_details.name || "Customer", phone: s.customer_details.phone, address: to.address, tax: s.total_details?.amount_tax ?? 0 };
}

const making = new Map<number, Promise<number>>();
const unsure = new Map<number, number>(); // Veeqo didn't say whether it made the order, and when

async function makeVeeqoOrder(o: Order): Promise<number> {
  if (Date.now() - (unsure.get(o.id) ?? 0) < 3 * 60_000) throw new veeqo.VeeqoError("Veeqo hasn't confirmed this order yet. Try again in a few minutes", 0);
  const b = await buyerOf(o);
  const items = toShip(o);
  const counts = new Map<number, number>();
  items.forEach((i) => counts.set(i.price, (counts.get(i.price) ?? 0) + 1));
  try {
    const id = await veeqo.createShopOrder({
      number: numberOf(o), email: b.email, name: b.name, phone: b.phone,
      address: { line1: b.address.line1!, line2: b.address.line2, city: b.address.city ?? "", state: b.address.state ?? "", zip: b.address.postal_code ?? "", country: b.address.country ?? "US" },
      lines: Array.from(counts, ([price, quantity]) => ({ price: price / 100, quantity })),
      shipping: o.shipping / 100,
      note: items.map((i) => `${i.title} (box ${i.box})`).join("; "),
    });
    sqlite.prepare("UPDATE shop_orders SET veeqo_id = ? WHERE id = ?").run(id, o.id);
    return id;
  } catch (e) {
    if (e instanceof veeqo.VeeqoError && e.unsure) unsure.set(o.id, Date.now());
    throw e;
  }
}

// The order's ID in Veeqo, making it there if that hasn't worked yet.
export async function veeqoOrderFor(key: string): Promise<number> {
  const o = byKey(key);
  if (!o) throw new veeqo.VeeqoError("Order not found", 0);
  if (o.veeqo_id) return o.veeqo_id;
  const going = making.get(o.id) ?? makeVeeqoOrder(o).finally(() => making.delete(o.id));
  making.set(o.id, going);
  return going;
}

export function shopOrderOunces(key: string): number | null {
  const o = byKey(key);
  return o ? Math.ceil(toShip(o).reduce((n, i) => n + i.pounds, 0.125) * 16) : null;
}

const telling = new Set<number>();

async function afterPaid(id: number): Promise<void> {
  if (telling.has(id) || byId(id).told) return;
  telling.add(id);
  try {
    const o = byId(id);
    const number = numberOf(o);
    const b = await buyerOf(o);
    let label = "Connect Veeqo on the Orders page to buy the label there, or copy the address into Veeqo.";
    if (!toShip(o).length) label = "There is nothing to ship.";
    else if (veeqo.veeqoConfigured()) {
      label = await veeqoOrderFor(keyOf(o)).then(
        () => `It's in Veeqo as ${number}. Buy the label in Veeqo or on the Orders page.`,
        (e: Error) => {
          inventoryStore.log("error", `Website order ${number} isn't in Veeqo: ${e.message}`);
          return `It did NOT reach Veeqo: ${e.message}. Press Buy label on the Orders page to try again, or copy the address into Veeqo.`;
        },
      );
    }
    const a = b.address;
    const address = [b.name, a.line1, a.line2, `${a.city}, ${a.state} ${a.postal_code}`].filter(Boolean).join("\n");
    const items = itemsOf(o);
    const sums = [`Shipping: ${o.shipping === 0 ? "free" : dollars(o.shipping)}`, ...(b.tax ? [`Sales tax: ${dollars(b.tax)}`] : []), `Total paid: ${dollars(o.total)}`];
    const team = await sendTeamAlert(
      `${o.problem ? "REFUND NEEDED: " : ""}Website order ${number}: ${items.length} ${items.length === 1 ? "book" : "books"}, ${dollars(o.total)}`,
      [
        ...(o.problem ? [`These had already sold somewhere else, so refund them in Stripe and let the buyer know: ${o.problem}`, ""] : []),
        "Books to pull:",
        ...toShip(o).map((i) => `- Box ${i.box}: ${i.title}${i.author ? ` by ${i.author}` : ""}${i.format ? ` (${i.format})` : ""}, ${dollars(i.price)}`),
        "", ...sums, "", "Ship to:", address, `Email: ${b.email}`, "", label,
      ].join("\n"),
    );
    // No email service is the same as told. A failed send is tried again in a minute.
    if (!team.ok && team.status !== "no_provider_configured") return;
    sqlite.prepare("UPDATE shop_orders SET told = 1 WHERE id = ?").run(id);
    await sendCustomerEmail(b.email, `Your Last Mile Books order ${number}`, [
      `Hi ${b.name.split(" ")[0]},`, "", "Thanks for your order! We'll pack your books and email you the tracking number when they ship.", "",
      ...items.map((i) => `- ${i.title}${i.author ? ` by ${i.author}` : ""}, ${dollars(i.price)}`), "", ...sums, "", "Shipping to:", address, "",
      ...(o.problem ? [`One thing: we found that we no longer have ${o.problem}. We'll email you about a refund for it.`, ""] : []),
      "Questions? Just reply to this email.", "", "Last Mile Books", "lastmilebooks.com",
    ].join("\n"));
  } catch (e) {
    console.error(`[shop] order ${id}:`, e);
  } finally {
    telling.delete(id);
  }
}

// Called when a label is bought or tracking is typed in. Tells the buyer once for each number.
export async function emailTracking(key: string, carrier: string, tracking: string | null): Promise<void> {
  const o = byKey(key);
  if (!o || !tracking || o.tracking_sent === tracking) return;
  sqlite.prepare("UPDATE shop_orders SET tracking_sent = ? WHERE id = ?").run(tracking, o.id);
  try {
    const b = await buyerOf(o);
    const usps = /usps|media mail|ground advantage|priority/i.test(carrier);
    const sent = await sendCustomerEmail(b.email, `Your books are on the way (order ${numberOf(o)})`, [
      `Hi ${b.name.split(" ")[0]},`, "", "Your books are packed and on their way.", "", `${carrier} tracking number: ${tracking}`,
      ...(usps ? [`https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tracking)}`] : []), "",
      "Tracking can take a day to show its first update.", "", "Happy reading!", "Last Mile Books",
    ].join("\n"));
    if (!sent.ok && sent.status !== "no_provider_configured") throw new Error(sent.status);
  } catch (e) {
    inventoryStore.log("error", `Couldn't email tracking for website order ${numberOf(o)}: ${(e as Error).message}`);
  }
}

// ---- Keeping up ----------------------------------------------------------------------------

async function everyMinute(): Promise<void> {
  for (const o of openOrders()) await settle(o);
  const untold = sqlite.prepare("SELECT id FROM shop_orders WHERE status = 'paid' AND told = 0").all() as { id: number }[];
  for (const { id } of untold) await afterPaid(id);
}

// A refund made in Stripe takes the order off the list to ship. The books aren't put
// back for sale: undo the sale on the finder page for that.
async function findRefunds(): Promise<void> {
  const waiting = sqlite.prepare("SELECT key FROM market_orders WHERE platform = 'website' AND status = 'needs_action'").all() as { key: string }[];
  for (const { key } of waiting) {
    const o = byKey(key);
    if (!o?.session_id) continue;
    const label = sqlite.prepare("SELECT bought_at FROM order_labels WHERE order_key = ?").get(key) as { bought_at: string } | undefined;
    const s = await stripe.getSession(o.session_id).catch(() => null);
    const to = s?.payment_intent?.latest_charge?.refunded ? "cancelled" : label && Date.now() - Date.parse(label.bought_at) > 2 * 86_400_000 ? "shipped" : null;
    if (to) sqlite.prepare("UPDATE market_orders SET status = ? WHERE key = ?").run(to, key);
  }
}

export function startShop(): void {
  let busy = false;
  const run = (fn: () => Promise<void>) => async () => {
    if (!stripe.stripeConfigured() || busy) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      console.error("[shop]", e);
    } finally {
      busy = false;
    }
  };
  setInterval(run(everyMinute), Number(process.env.SHOP_POLL_MS) || 60_000);
  setInterval(run(findRefunds), 20 * 60_000 + 7_000);
  setTimeout(run(everyMinute), 5_000);
  startIndexNow(listedBooks);
  startPins(listedBooks, async (b) => {
    const row = sqlite.prepare("SELECT photo FROM garage_books WHERE id = ?").get(b.id) as { photo: string } | undefined;
    return row?.photo ? savedCover(row.photo) : null;
  });

  // Copies the covers a few at a time, so shoppers rarely wait for one.
  let saving = false;
  setInterval(async () => {
    if (saving) return;
    saving = true;
    try {
      const rows = sqlite.prepare("SELECT photo FROM garage_books WHERE listed > sold AND photo <> '' ORDER BY id").all() as { photo: string }[];
      await saveSome(rows.map((r) => r.photo), 15);
      await findBlank(rows.map((r) => r.photo), 200);
    } catch (e) {
      console.error("[covers]", e);
    } finally {
      saving = false;
    }
  }, 60_000);
}

// ---- Addresses ------------------------------------------------------------------------------

function view(o: Order): ShopOrderView {
  const items = itemsOf(o);
  return {
    status: o.status, number: numberOf(o), items: items.map(({ title, author, price }) => ({ title, author, price })),
    subtotal: items.reduce((n, i) => n + i.price, 0), shipping: o.shipping, total: o.total, problem: Boolean(o.problem),
  };
}

export function registerShopRoutes(app: Express): void {
  const route = (fn: (req: Request) => unknown) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      if (e instanceof ShopError) return res.status(e.status).json({ error: e.message, gone: e.gone });
      if (e instanceof z.ZodError) return res.status(400).json({ error: "That cart couldn't be read. Reload the page and try again." });
      next(e);
    }
  };
  registerPins(app);
  registerShopPages(app, listedBooks);
  app.get("/api/shop", route(() => ({ open: stripe.stripeConfigured() })));
  app.get("/api/shop/books", route((req) => ({
    open: stripe.stripeConfigured(),
    books: booksForSale(typeof req.query.mine === "string" ? req.query.mine : null).map(({ box: _, ...b }) => b),
  })));

  app.get("/api/shop/covers/:id", async (req, res) => {
    const row = sqlite.prepare("SELECT photo FROM garage_books WHERE id = ?").get(Number(req.params.id)) as { photo: string } | undefined;
    if (!row?.photo) return res.sendStatus(404);
    try {
      const file = await savedCover(row.photo);
      if (!file) return res.sendStatus(404);
      // The address changes when the sheet's photo does.
      res.set("Cache-Control", "public, max-age=2592000").type("webp").send(await fs.readFile(file));
    } catch {
      res.set("Cache-Control", "no-store").redirect(row.photo); // the browser may have better luck
    }
  });

  // The cover on a white square. Google Shopping wants at least 500 by 500 pixels.
  app.get("/api/shop/pictures/:file", async (req, res) => {
    const row = sqlite.prepare("SELECT photo FROM garage_books WHERE id = ?").get(parseInt(String(req.params.file), 10)) as { photo: string } | undefined;
    const file = row?.photo ? await savedCover(row.photo).catch(() => undefined) : null;
    if (!file) return res.sendStatus(file === null ? 404 : 503);
    res.set("Cache-Control", "public, max-age=2592000").type("jpeg").send(await squareCover(file));
  });

  // Each try holds books for half an hour, so one visitor gets a limited number.
  const tries = new Map<string, number[]>();
  app.post("/api/shop/checkout", route((req) => {
    const body = checkoutSchema.parse(req.body);
    const ip = (req.header("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
    const now = Date.now();
    tries.forEach((times, who) => { if (now - times[times.length - 1] > 3_600_000) tries.delete(who); });
    const recent = (tries.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= 15) throw new ShopError("That's a lot of tries. Please wait an hour, or email us and we'll help.", 429);
    tries.set(ip, [...recent, now]);
    const site = process.env.SITE_URL?.replace(/\/$/, "") || `${process.env.NODE_ENV === "production" ? "https" : req.protocol}://${req.get("host")}`;
    return checkout(body.books, body.previous, site);
  }));

  app.get("/api/shop/orders/:token", route(async (req) => {
    const o = byToken(String(req.params.token));
    if (!o) throw new ShopError("We can't find that order.", 404);
    return view(await settle(o));
  }));
}
