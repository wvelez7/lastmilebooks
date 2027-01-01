import { z } from "zod";
import type { GarageBook } from "./finder";

// The public shop (/#/shop): what a book costs, what shipping costs, and which
// books are for sale. Used by the page and, as the final word, by the server.
// Money is in cents.

export const FREE_SHIPPING_FROM = 3000;
export const MAX_BOOKS = 50; // in one order

// Under 1 lb $3, 1 to 3 lb $4, heavier $5.
export const priceFor = (pounds: number): number => (pounds < 1 ? 300 : pounds <= 3 ? 400 : 500);

// USPS Media Mail from July 12, 2026 (Notice 123): $4.39 for the first pound, then
// about 73.7¢ for each one after, which matches the published table to the cent.
// Two ounces are added for the mailer. An order of $30 or more ships free.
export function shippingFor(subtotal: number, pounds: number): number {
  if (subtotal >= FREE_SHIPPING_FROM || subtotal === 0) return 0;
  const billed = Math.max(1, Math.ceil(Math.round((pounds + 0.125) * 1000) / 1000));
  return Math.round(439 + 73.685 * (billed - 1));
}

// For a book the sheet has no weight for.
export function guessPounds(b: Pick<GarageBook, "format" | "size">): number {
  if (b.format === "Hardcover") return 1.5;
  return b.size === "pocket" ? 0.5 : 0.7;
}

// A weight cell: "1.4", "1.4 lb", "12 oz" or "1 lb 6 oz". A bare number is in the
// heading's unit. Anything else is null, so the guess is used instead.
export function readPounds(cell: string, unit: "lb" | "oz" = "lb"): number | null {
  const t = cell.trim().toLowerCase();
  let n: number;
  if (/^\d*\.?\d+$/.test(t)) n = Number(t) / (unit === "oz" ? 16 : 1);
  else {
    const m = /^(?:(\d*\.?\d+)\s*(?:lbs?|pounds?)\.?)?\s*(?:(\d*\.?\d+)\s*(?:oz|ounces?)\.?)?$/.exec(t);
    if (!m || (!m[1] && !m[2])) return null;
    n = Number(m[1] ?? 0) + Number(m[2] ?? 0) / 16;
  }
  return n > 0 && n <= 70 ? n : null;
}

// ---- Notes written for the team ---------------------------------------------------------

const parts = (notes: string) => notes.split(";").map((n) => n.trim()).filter(Boolean);

// Books the notes say to price by hand or sell with others, so they never go for $3.
const HOLD = /\bcheck (the )?value\b|\blook ?up value\b|\bcheck for a signature\b|\bsell (all|as|together|with)\b/i;
export const heldBack = (notes: string): boolean => HOLD.test(notes);

// What a buyer should know about the copy. The rest of the notes stay private.
const WEAR = /\b(creas|worn\b|wear\b|sticker|stain|torn\b|tear\b|highlight|underlin|writing in|written in|faded|yellow|water(ed|[ -]?stain|[ -]?damage)|damage|missing|no jacket|large print|dot on|ex-library|library copy|volume \d|outdated|dated\b|loose)/i;
export function condition(notes: string): string[] {
  return parts(notes).filter((n) => WEAR.test(n) && !/^(check|look)\b/i.test(n)).map((n) => n[0].toUpperCase() + n.slice(1));
}

// ---- What the page and the server say to each other ---------------------------------------

export interface ShopBook {
  id: number;
  title: string;
  author: string;
  category: string;
  format: string;
  subjects: string;
  condition: string[];
  photo: string | null;
  price: number;
  pounds: number;
  quantity: number;
}

export interface ShopData {
  open: boolean; // payments are set up
  books: ShopBook[];
}

export const checkoutSchema = z.object({
  books: z.array(z.number().int()).min(1).max(MAX_BOOKS),
  previous: z.string().max(100).nullish(), // the same shopper's last try, which still holds books
});

export type ShopOrderStatus = "open" | "paid" | "expired";
export interface ShopOrderView {
  status: ShopOrderStatus;
  number: string;
  items: { title: string; author: string; price: number }[];
  subtotal: number;
  shipping: number;
  total: number;
  problem: boolean; // paid, but a book had already sold
}
