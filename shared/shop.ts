import { z } from "zod";
import type { GarageBook } from "./finder";

// The public shop (/shop): what a book costs, what shipping costs, and which
// books are for sale. Used by the page and, as the final word, by the server.
// Money is in cents.

export const FREE_SHIPPING_FROM = 3000;
// Wes's policy, 2027-01-01: refunds for our mistakes only.
export const RETURNS = "If a book arrives damaged, isn't the one you ordered or isn't as described, email us within 30 days and we'll refund it. We don't take other returns.";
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

// The shop's departments. They come from the sheet's Theme and Subjects columns.
export interface Department { slug: string; name: string; menu?: string; has: (b: ShopBook) => boolean }
const about = (b: ShopBook, ...words: string[]) => b.subjects.toLowerCase().split(/\s*,\s*/).some((s) => words.includes(s));
const CATEGORIES_ELSEWHERE = ["History", "Thriller and mystery", "Historical fiction", "Biography and true crime"];
export const DEPARTMENTS: Department[] = [
  { slug: "thrillers", name: "Thrillers and mystery", menu: "Thrillers", has: (b) => b.category === "Thriller and mystery" },
  { slug: "world-war-2", name: "World War II", has: (b) => about(b, "wwii") },
  { slug: "pacific", name: "War in the Pacific", menu: "Pacific war", has: (b) => about(b, "pacific") },
  { slug: "air-war", name: "Air war", has: (b) => about(b, "air war") },
  { slug: "ships", name: "Ships and submarines", menu: "Ships and subs", has: (b) => about(b, "naval", "submarines") },
  { slug: "historical-fiction", name: "Historical fiction", has: (b) => b.category === "Historical fiction" },
  { slug: "biography", name: "Biography and true crime", menu: "Biography", has: (b) => b.category === "Biography and true crime" },
  { slug: "spies", name: "Spies and the Cold War", menu: "Spies", has: (b) => about(b, "espionage", "cold war") },
  { slug: "history", name: "All history", has: (b) => b.category === "History" },
  { slug: "more", name: "Everything else", has: (b) => !CATEGORIES_ELSEWHERE.includes(b.category) },
];

// ---- Addresses and titles ------------------------------------------------------------------

const slug = (words: string) =>
  words.normalize("NFD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "");

// The number finds the book. The words are for people and search engines.
export const bookPath = (b: Pick<ShopBook, "id" | "title">): string => `/shop/book/${[b.id, slug(b.title)].filter(Boolean).join("-")}`;

const dollars = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
export const SHOP_TITLE = "Shop used books, $5 and under | Last Mile Books";
export const bookPageTitle = (b: ShopBook): string =>
  `${b.title}${b.author ? ` by ${b.author}` : ""}, used${b.format ? ` ${b.format.toLowerCase()}` : ""} ${dollars(b.price)} | Last Mile Books`;
export const listPageTitle = (name: string): string => `${name === "All books" ? "All used books" : `${name}: used books`}, $5 and under | Last Mile Books`;

export interface ShopData {
  open: boolean; // payments are set up
  books: ShopBook[];
}

export const checkoutSchema = z.object({
  books: z.array(z.number().int()).min(1).max(MAX_BOOKS),
  previous: z.string().max(100).nullish(), // the same shopper's last try, which still holds books
});

// The "Get new arrivals" list. What people agree to is saved with each signup.
export const SIGNUP_CONSENT = "By signing up, you agree to get emails about new books from Last Mile Books. You can unsubscribe at any time.";
const email = z.string().trim().toLowerCase().max(254).email();
export const signupSchema = z.object({ email, website: z.string().max(500).optional() });
export const unsubscribeSchema = z.union([z.object({ token: z.string().min(10).max(100) }), z.object({ email })]);

// What sent a visitor: a link's utm_source, or the site they came from.
export const visitSchema = z.object({ source: z.string().max(60).transform((s) => s.toLowerCase().replace(/[^a-z0-9._ -]/g, "").trim() || "direct") });
export interface VisitCounts {
  started: string;
  today: number;
  week: number;
  month: number;
  sources: { source: string; visitors: number }[];
}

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
