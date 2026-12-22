// AbeBooks through its Inventory Update API and Order Update API (XML).
// AbeBooks replaces the whole record on every update, so what we sent is kept
// here and sent again in full when the price or quantity changes.
//
// Env: ABEBOOKS_USERNAME (client PIN) and ABEBOOKS_API_KEY. AbeBooks turns API
// access on per seller account.
import { sqlite } from "../storage";

const INVENTORY_URL = process.env.ABEBOOKS_INVENTORY_URL || "https://inventoryupdate.abebooks.com:10027";
const ORDERS_URL = process.env.ABEBOOKS_ORDERS_URL || "https://orderupdate.abebooks.com:10003";
export const MAX_ABEBOOKS_SKU = 32;

export function abebooksConfigured(): boolean {
  return Boolean(process.env.ABEBOOKS_USERNAME && process.env.ABEBOOKS_API_KEY);
}

export interface AbeListing {
  sku: string;
  title: string;
  author: string;
  isbn13: string;
  condition: string; // our condition value
  note: string;
  price: number;
  quantity: number;
}

const CONDITIONS: Record<string, string> = {
  new: "New", like_new: "As New", very_good: "Very Good", good: "Good", acceptable: "Fair",
};

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    // The request says it's ISO-8859-1; anything past ASCII goes as a number.
    .replace(/[^\x20-\x7e]/g, (c) => `&#${c.codePointAt(0)};`);

function login(): string {
  return `<username>${esc(process.env.ABEBOOKS_USERNAME!.trim())}</username><password>${esc(process.env.ABEBOOKS_API_KEY!.trim())}</password>`;
}

function unescape(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function tag(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? unescape(m[1]).trim() : undefined;
}

function blocks(xml: string, name: string): { id: string | null; body: string }[] {
  // The name must end there, so <purchaseOrder> doesn't match <purchaseOrderItem>.
  return Array.from(xml.matchAll(new RegExp(`<${name}(\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g")), (m) => ({
    id: /\bid="([^"]*)"/.exec(m[1] ?? "")?.[1] ?? null,
    body: m[2],
  }));
}

async function post(url: string, xml: string): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=ISO-8859-1" },
    body: `<?xml version="1.0" encoding="ISO-8859-1"?>${xml}`,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (/<requestError/.test(text)) throw new Error(`AbeBooks: ${tag(text, "message") ?? "request refused"}`);
  if (!res.ok) throw new Error(`AbeBooks answered ${res.status}`);
  return text;
}

// Exported for testing.
export function bookXml(l: AbeListing, transaction: "add" | "update" | "delete"): string {
  if (transaction === "delete") {
    return `<Abebook><transactionType>delete</transactionType><vendorBookID>${esc(l.sku)}</vendorBookID></Abebook>`;
  }
  return (
    `<Abebook><transactionType>${transaction}</transactionType><vendorBookID>${esc(l.sku)}</vendorBookID>` +
    (l.author ? `<author>${esc(l.author.slice(0, 700))}</author>` : "") +
    `<title>${esc(l.title.slice(0, 700))}</title>` +
    `<description>${esc(l.note.slice(0, 3500))}</description>` +
    `<bookCondition>${CONDITIONS[l.condition] ?? "Good"}</bookCondition>` +
    `<price currency="USD">${l.price.toFixed(2)}</price>` +
    `<isbn>${esc(l.isbn13)}</isbn>` +
    `<quantity amount="${l.quantity}"/></Abebook>`
  );
}

async function send(l: AbeListing, transaction: "add" | "update" | "delete"): Promise<void> {
  const answer = await post(
    INVENTORY_URL,
    `<inventoryUpdateRequest version="1.0"><action name="bookupdate">${login()}</action>` +
      `<AbebookList>${bookXml(l, transaction)}</AbebookList></inventoryUpdateRequest>`,
  );
  const book = blocks(answer, "Abebook")[0]?.body ?? answer;
  const code = tag(book, "code");
  if (code !== "600") throw new Error(`AbeBooks: ${tag(book, "message") ?? `code ${code ?? "missing"}`}`);
}

function stored(sku: string): AbeListing | null {
  const row = sqlite.prepare("SELECT data FROM abebooks_listings WHERE sku = ?").get(sku) as { data: string } | undefined;
  return row ? (JSON.parse(row.data) as AbeListing) : null;
}

function remember(l: AbeListing): void {
  sqlite
    .prepare("INSERT INTO abebooks_listings (sku, data, updated_at) VALUES (?, ?, ?) ON CONFLICT (sku) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .run(l.sku, JSON.stringify(l), new Date().toISOString());
}

export async function createListing(l: AbeListing): Promise<void> {
  if (l.sku.length > MAX_ABEBOOKS_SKU) {
    throw new Error(`SKU ${l.sku} is ${l.sku.length} characters; AbeBooks allows ${MAX_ABEBOOKS_SKU}`);
  }
  await send(l, "add");
  remember(l);
}

export async function setQuantity(sku: string, quantity: number): Promise<"updated" | "ended"> {
  const l = stored(sku);
  if (!l) throw new Error(`No saved AbeBooks listing for ${sku}`);
  if (quantity <= 0) {
    await send(l, "delete");
    remember({ ...l, quantity: 0 });
    return "ended";
  }
  // It was taken down at 0, so it has to be added again.
  await send({ ...l, quantity }, l.quantity === 0 ? "add" : "update");
  remember({ ...l, quantity });
  return "updated";
}

export async function setPrice(sku: string, price: number): Promise<void> {
  const l = stored(sku);
  if (!l || l.quantity === 0) throw new Error("That book isn't on AbeBooks");
  await send({ ...l, price }, "update");
  remember({ ...l, price });
}

export function listListings(): (AbeListing & { updatedAt: string })[] {
  return (sqlite.prepare("SELECT data, updated_at FROM abebooks_listings ORDER BY updated_at DESC").all() as { data: string; updated_at: string }[])
    .map((r) => ({ ...JSON.parse(r.data), updatedAt: r.updated_at }));
}

// ---- Orders ------------------------------------------------------------------------

export interface AbeOrder {
  id: string;
  placedAt: string;
  status: string;
  total: number | null;
  items: { id: string; sku: string; title: string; status: string }[]; // one line per copy
}

// Exported for testing with a saved answer.
export function parseOrders(xml: string): AbeOrder[] {
  return blocks(xml, "purchaseOrder").flatMap(({ id, body }) => {
    if (!id) return [];
    const itemXml = tag2(body, "purchaseOrderItemList") ?? "";
    const outer = body.replace(itemXml, "");
    const when = tag2(outer, "orderDate") ?? "";
    const n = (name: string) => Number(tag(when, name) ?? 0);
    const placed = n("year") ? new Date(Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"))) : new Date();
    const total = Number(tag(tag2(outer, "orderTotals") ?? "", "total"));
    return [{
      id,
      placedAt: placed.toISOString(),
      status: Array.from(outer.matchAll(/<status(?:\s[^>]*)?>([^<]*)<\/status>/g)).pop()?.[1]?.trim() ?? "",
      total: Number.isFinite(total) && total > 0 ? total : null,
      items: blocks(itemXml, "purchaseOrderItem").map((i) => ({
        id: i.id ?? "",
        sku: tag(i.body, "vendorKey") ?? "",
        title: tag(i.body, "title") ?? "(untitled)",
        status: tag(i.body, "status") ?? "",
      })),
    }];
  });
}

// The raw inside of a tag, still escaped, for reading more tags out of.
function tag2(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1];
}

export async function listNewOrders(): Promise<AbeOrder[]> {
  const out: AbeOrder[] = [];
  for (let offset = 0; ; offset += 500) {
    const xml = await post(
      ORDERS_URL,
      `<orderUpdateRequest version="1.1"><action name="getAllNewOrders">${login()}</action><limit>500</limit><offset>${offset}</offset></orderUpdateRequest>`,
    );
    const page = parseOrders(xml);
    out.push(...page);
    if (page.length < 500) return out;
  }
}

// AbeBooks charges the buyer when an order is marked shipped.
export async function markShipped(orderId: string, carrier: string, tracking: string): Promise<void> {
  if (!/^\d+$/.test(orderId)) throw new Error("Invalid AbeBooks order number");
  const shipping = tracking
    ? `<shipping><company>${esc(carrier.slice(0, 25))}</company><trackingCode>${esc(tracking.slice(0, 200))}</trackingCode></shipping>`
    : "";
  await post(
    ORDERS_URL,
    `<orderUpdateRequest version="1.1"><action name="update">${login()}</action>` +
      `<purchaseOrder id="${orderId}"><status>Shipped</status>${shipping}</purchaseOrder></orderUpdateRequest>`,
  );
}
