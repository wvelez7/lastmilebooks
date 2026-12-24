import { z } from "zod";

// Bulk actions on ticked books (inventory page and Amazon repricer). The page
// works out every new price first and shows it, so what gets sent is exactly
// what was confirmed. The server then works through the list by itself.

export type BulkKind = "list" | "price" | "min" | "whatnot";
export type BulkSideName = "ebay" | "amazon";
export const SIDE_NAMES: Record<BulkSideName, string> = { ebay: "eBay", amazon: "Amazon" };

export interface BulkSide {
  id: string; // eBay item ID or Amazon SKU
  price: number;
  min: number;
  matchPrice: number | null; // your price if the repricer matched the lowest seller
  allowedMin: number | null; // Seller Central's own limits
  allowedMax: number | null;
}

export interface BulkBook {
  key: string;
  title: string;
  ebay: BulkSide | null;
  amazon: BulkSide | null;
  ebayTwin: boolean; // another line has the same book on eBay already
}

export type BulkAction =
  | { kind: "list"; percent: number } // eBay price: this percent over (or under) the Amazon price
  | { kind: "price"; sides: BulkSideName[]; direction: "lower" | "raise"; unit: "%" | "$"; amount: number }
  | { kind: "min"; sides: BulkSideName[]; how: "match" | "%" | "$"; amount: number };

// One change. For "list", id is the Amazon SKU and from is its Amazon price. For
// "whatnot", side and id say which listing the book is copied from.
export const bulkItemSchema = z.object({
  side: z.enum(["ebay", "amazon"]),
  id: z.string().min(1),
  title: z.string(),
  from: z.number(),
  to: z.number().min(0.99).max(10000),
});
export type BulkItem = z.infer<typeof bulkItemSchema>;
export const bulkInputSchema = z.object({ items: z.array(bulkItemSchema).min(1).max(5000) });

export interface BulkSkip {
  title: string;
  reason: string;
}

const cents = (n: number) => Math.round(n * 100) / 100;

export function planBulk(books: BulkBook[], a: BulkAction): { items: BulkItem[]; skipped: BulkSkip[] } {
  const items: BulkItem[] = [];
  const skipped: BulkSkip[] = [];
  const amountOk = Number.isFinite(a.kind === "list" ? a.percent : a.amount);

  for (const b of books) {
    const skip = (reason: string) => skipped.push({ title: b.title, reason });
    const add = (side: BulkSideName, id: string, from: number, raw: number) => {
      const to = cents(raw);
      if (to < 0.99 || to > 10000) return skip(`${SIDE_NAMES[side]}: the result would be ${to < 0.99 ? "under $0.99" : "over $10,000"}`);
      items.push({ side, id, title: b.title, from, to });
    };

    if (a.kind === "list") {
      if (b.ebay) skip("Already on eBay");
      else if (!b.amazon) skip("Not on Amazon");
      else if (b.ebayTwin) skip("Another listing of this book is already on eBay. If you have a second copy, use its own List on eBay button");
      else if (amountOk) add("ebay", b.amazon.id, b.amazon.price, b.amazon.price * (1 + a.percent / 100));
      continue;
    }

    const sides = a.sides.filter((s) => b[s]);
    if (sides.length === 0) skip(`Not on ${a.sides.map((s) => SIDE_NAMES[s]).join(" or ")}`);
    for (const s of sides) {
      const side = b[s]!;
      const name = SIDE_NAMES[s];
      if (a.kind === "price") {
        if (!amountOk || a.amount <= 0) continue;
        const step = a.unit === "%" ? (side.price * a.amount) / 100 : a.amount;
        const to = cents(side.price + (a.direction === "raise" ? step : -step));
        if (side.allowedMin !== null && to < side.allowedMin) skip(`${name}: Seller Central's minimum is $${side.allowedMin.toFixed(2)}`);
        else if (side.allowedMax !== null && to > side.allowedMax) skip(`${name}: Seller Central's maximum is $${side.allowedMax.toFixed(2)}`);
        else if (Math.abs(to - side.price) < 0.005) skip(`${name}: too small a change`);
        else add(s, side.id, side.price, to);
        continue;
      }
      let to: number;
      if (a.how === "match") {
        if (side.matchPrice === null) {
          skip(`${name}: no other seller found to match`);
          continue;
        }
        to = side.matchPrice;
        if (to >= side.min - 0.005) {
          skip(`${name}: the minimum is already low enough`);
          continue;
        }
      } else {
        if (!amountOk || a.amount <= 0) continue;
        to = side.min - (a.how === "%" ? (side.min * a.amount) / 100 : a.amount);
      }
      // The repricer never goes under Seller Central's minimum, so ours needn't.
      if (side.allowedMin !== null && cents(to) < side.allowedMin) skip(`${name}: Seller Central's own minimum is $${side.allowedMin.toFixed(2)}`);
      else add(s, side.id, side.min, to);
    }
  }
  return { items, skipped };
}

export interface BulkJob {
  id: string;
  kind: BulkKind;
  running: boolean;
  total: number;
  done: number; // tried so far, failures included
  failures: { title: string; side: BulkSideName; error: string }[];
  stopped: "asked" | "restart" | null; // why it ended early
}
