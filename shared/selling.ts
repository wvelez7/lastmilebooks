import { z } from "zod";
import type { AmazonBook } from "./listing";
import type { ScanSettings } from "./profit";

// Rules and settings for listing at scale: pricing rules, condition-note
// phrases, sales-rank alerts, scouting limits, FBA costs and team permissions.
// Everything here is plain calculation, so the server and pages always agree.

const round = (n: number) => Math.round(n * 100) / 100;

// ---- Pricing rules -----------------------------------------------------------

export const PRICE_REFERENCES = [
  { value: "lowest", label: "lowest used offer" },
  { value: "lowest_mf", label: "lowest used, seller ships" },
  { value: "lowest_fba", label: "lowest used FBA offer" },
  { value: "buy_box", label: "used Buy Box" },
  { value: "lowest_new", label: "lowest new offer" },
] as const;

export const pricingRuleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("market"),
    reference: z.enum(["lowest", "lowest_mf", "lowest_fba", "buy_box", "lowest_new"]),
    direction: z.enum(["match", "above", "below"]),
    amount: z.number().min(0).max(1000),
    unit: z.enum(["$", "%"]),
  }),
  z.object({ kind: z.literal("roi"), percent: z.number().min(0).max(5000) }),
  z.object({ kind: z.literal("margin"), percent: z.number().min(0).max(80) }),
  z.object({ kind: z.literal("fixed"), price: z.number().min(0.99).max(10_000) }),
]);
export type PricingRule = z.infer<typeof pricingRuleSchema>;

export type Fulfillment = "mf" | "fba";

export interface CostInputs {
  fulfillment: Fulfillment;
  buyCost: number | null; // null = not entered
  fbaFee: number; // Amazon's pick, pack and ship fee
  inboundCost: number; // getting one copy to Amazon
}

function landedReference(book: AmazonBook, reference: string): number | null {
  const total = (p: { price: number; shipping: number } | null) => (p ? p.price + p.shipping : null);
  if (reference === "lowest_mf") return total(book.lowestUsed);
  if (reference === "lowest_fba") return total(book.lowestUsedFba);
  if (reference === "buy_box") return total(book.buyBoxUsed);
  if (reference === "lowest_new") return total(book.lowestNew);
  const both = [total(book.lowestUsed), total(book.lowestUsedFba)].filter((n): n is number => n !== null);
  return both.length ? Math.min(...both) : total(book.buyBoxUsed);
}

// What it costs you to sell one copy, apart from Amazon's percentage.
function fixedCosts(c: CostInputs, s: ScanSettings): number {
  const own = c.buyCost ?? s.bookCost;
  return c.fulfillment === "fba"
    ? own + s.amazonClosingFee + c.fbaFee + c.inboundCost
    : own + s.amazonClosingFee + s.shippingCost;
}

// The item price a rule gives, or null when the data it needs is missing.
export function applyRule(rule: PricingRule, book: AmazonBook | null, c: CostInputs, s: ScanSettings): number | null {
  // Buyers compare totals; a book you ship has Amazon's shipping charge added.
  const shippingAdded = c.fulfillment === "mf" ? s.amazonShippingCredit : 0;
  const referral = s.amazonReferralPercent / 100;
  let landed: number | null = null;
  if (rule.kind === "fixed") return rule.price;
  if (rule.kind === "market") {
    const reference = book ? landedReference(book, rule.reference) : null;
    if (reference === null) return null;
    const step = rule.unit === "%" ? reference * (rule.amount / 100) : rule.amount;
    landed = rule.direction === "match" ? reference : rule.direction === "above" ? reference + step : reference - step;
  } else {
    const cost = c.buyCost ?? s.bookCost;
    if (rule.kind === "roi") {
      if (cost <= 0) return null; // a return on nothing has no price
      landed = (fixedCosts(c, s) + cost * (rule.percent / 100)) / (1 - referral);
    } else {
      const left = 1 - referral - rule.percent / 100;
      if (left <= 0) return null;
      landed = fixedCosts(c, s) / left;
    }
  }
  return Math.max(0.99, round(landed - shippingAdded));
}

export interface PriceLimits {
  minPrice: number | null;
  maxPrice: number | null;
}

export function priceBook(
  prefs: Pick<ListingPrefs, "pricingRule" | "backupRule" | "fallbackPrice"> & PriceLimits,
  book: AmazonBook | null,
  c: CostInputs,
  s: ScanSettings,
): number | null {
  const wanted =
    applyRule(prefs.pricingRule, book, c, s) ??
    (prefs.backupRule ? applyRule(prefs.backupRule, book, c, s) : null) ??
    prefs.fallbackPrice;
  if (wanted === null) return null;
  return round(Math.min(prefs.maxPrice ?? Infinity, Math.max(prefs.minPrice ?? 0, wanted)));
}

export function describeRule(rule: PricingRule): string {
  if (rule.kind === "fixed") return `Fixed at $${rule.price.toFixed(2)}`;
  if (rule.kind === "roi") return `${rule.percent}% return on what the book cost`;
  if (rule.kind === "margin") return `${rule.percent}% profit margin`;
  const where = PRICE_REFERENCES.find((r) => r.value === rule.reference)!.label;
  if (rule.direction === "match") return `Match the ${where}`;
  const step = rule.unit === "$" ? `$${rule.amount.toFixed(2)}` : `${rule.amount}%`;
  return `${step} ${rule.direction} the ${where}`;
}

// ---- Profit on Amazon with real costs ------------------------------------------

export interface SaleEstimate {
  payout: number; // after Amazon's fees
  cost: number;
  profit: number;
  roi: number | null; // percent; null for free books
}

export function estimateAmazonSale(price: number, c: CostInputs, s: ScanSettings): SaleEstimate {
  const landed = price + (c.fulfillment === "mf" ? s.amazonShippingCredit : 0);
  const cost = c.buyCost ?? s.bookCost;
  const fees = landed * (s.amazonReferralPercent / 100) + s.amazonClosingFee + (c.fulfillment === "fba" ? c.fbaFee : 0);
  const moving = c.fulfillment === "fba" ? c.inboundCost : s.shippingCost;
  const profit = landed - fees - moving - cost;
  return {
    payout: round(landed - fees),
    cost: round(cost),
    profit: round(profit),
    roi: cost > 0 ? Math.round((profit / cost) * 100) : null,
  };
}

// ---- Rank alerts --------------------------------------------------------------

export const rankAlertSchema = z.object({
  maxRank: z.number().int().min(1).max(50_000_000),
  label: z.string().trim().min(1).max(30),
  tone: z.enum(["good", "ok", "bad"]),
  sound: z.boolean(),
});
export type RankAlert = z.infer<typeof rankAlertSchema>;

// The tightest band the rank falls in. A book with no rank matches none.
export function rankAlertFor(rank: number | null, alerts: RankAlert[]): RankAlert | null {
  if (rank === null) return null;
  return [...alerts].sort((a, b) => a.maxRank - b.maxRank).find((a) => rank <= a.maxRank) ?? null;
}

// ---- Listing preferences --------------------------------------------------------

const money = z.number().min(0).max(100_000);

export const listingPrefsSchema = z.object({
  pricingRule: pricingRuleSchema,
  backupRule: pricingRuleSchema.nullable(),
  fallbackPrice: z.number().min(0.99).max(10_000).nullable(), // when there's no data to price from
  minPrice: z.number().min(0.99).max(10_000).nullable(),
  maxPrice: z.number().min(0.99).max(10_000).nullable(),
  requireBuyCost: z.boolean(),
  restrictedToEbay: z.boolean(), // tick eBay when Amazon won't take a book
  reuseFbaSku: z.boolean(), // restocking the same book in FBA keeps its SKU
  openResearch: z.array(z.enum(["amazon", "keepa", "ebay_sold"])), // opened in a new tab on each scan
  rankAlerts: z.array(rankAlertSchema).max(6),
  fbaFeeEstimate: money, // used until Amazon's own estimate comes back
  inboundPerPound: money,
  bookWeightLb: z.number().min(0.05).max(70),
  cleanEbayNotes: z.boolean(), // drop sentences about Amazon, Prime or FBA
  autoCrosslistFba: z.boolean(), // tick eBay on FBA books too
  autoFulfilFromFba: z.boolean(), // an eBay sale of FBA stock ships from Amazon by itself
});
export type ListingPrefs = z.infer<typeof listingPrefsSchema>;

export const DEFAULT_LISTING_PREFS: ListingPrefs = {
  pricingRule: { kind: "market", reference: "lowest", direction: "match", amount: 0, unit: "$" },
  backupRule: null,
  fallbackPrice: null,
  minPrice: null,
  maxPrice: null,
  requireBuyCost: false,
  restrictedToEbay: true,
  reuseFbaSku: true,
  openResearch: [],
  rankAlerts: [
    { maxRank: 100_000, label: "Fast seller", tone: "good", sound: true },
    { maxRank: 1_000_000, label: "Steady", tone: "ok", sound: false },
    { maxRank: 50_000_000, label: "Slow", tone: "bad", sound: false },
  ],
  fbaFeeEstimate: 4,
  inboundPerPound: 0.5,
  bookWeightLb: 1.2,
  cleanEbayNotes: true,
  autoCrosslistFba: false,
  autoFulfilFromFba: false,
};

export function inboundCostPerBook(p: Pick<ListingPrefs, "inboundPerPound" | "bookWeightLb">): number {
  return round(p.inboundPerPound * p.bookWeightLb);
}

// ---- Condition notes ------------------------------------------------------------

export interface NotePhrase {
  id: number;
  section: string; // "Cover", "Pages", ...
  text: string;
  position: number;
}

export const DEFAULT_NOTE_PHRASES: { section: string; text: string }[] = [
  { section: "Overall", text: "Clean copy with light handling wear." },
  { section: "Overall", text: "Solid reading copy with visible wear." },
  { section: "Cover", text: "Light scuffs on the cover." },
  { section: "Cover", text: "Cover has creases and worn corners." },
  { section: "Cover", text: "Dust jacket has small tears." },
  { section: "Cover", text: "No dust jacket." },
  { section: "Pages", text: "Pages are unmarked." },
  { section: "Pages", text: "A few pages have pen or pencil marks." },
  { section: "Pages", text: "Highlighting on several pages." },
  { section: "Pages", text: "Page edges are yellowed." },
  { section: "Binding", text: "Binding is tight." },
  { section: "Binding", text: "Spine is creased but holding." },
  { section: "Extras", text: "Former library book with stamps and stickers." },
  { section: "Extras", text: "Previous owner's name inside." },
  { section: "Extras", text: "Access code or CD not included." },
];

// Adds the phrase, or takes it back out if it's already in the note.
export function toggleNotePhrase(note: string, phrase: string): string {
  const has = note.includes(phrase);
  const next = has ? note.replace(phrase, "") : `${note} ${phrase}`;
  return next.replace(/\s{2,}/g, " ").trim();
}

// eBay buyers shouldn't read about Amazon's shipping. Whole sentences go, so
// what's left still reads properly.
export function cleanNoteForEbay(note: string): string {
  return note
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/\b(amazon|prime|fba|a-to-z|tracking)\b/i.test(sentence))
    .join(" ")
    .trim();
}

// ---- Scouting ---------------------------------------------------------------------

export const scoutTriggerSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().trim().min(1).max(40),
  fulfillment: z.enum(["mf", "fba", "ebay"]),
  maxRank: z.number().int().min(1).nullable(), // null = any rank, or none
  minProfit: z.number().min(-1000).max(10_000),
  minRoi: z.number().min(0).max(10_000).nullable(),
  maxBuyCost: z.number().min(0).nullable(),
  maxUsedOffers: z.number().int().min(0).nullable(),
});
export type ScoutTrigger = z.infer<typeof scoutTriggerSchema>;

export const DEFAULT_TRIGGERS: ScoutTrigger[] = [
  { id: "mf-fast", name: "Ship it myself", fulfillment: "mf", maxRank: 1_500_000, minProfit: 4, minRoi: null, maxBuyCost: null, maxUsedOffers: null },
  { id: "fba-fast", name: "Send to FBA", fulfillment: "fba", maxRank: 1_000_000, minProfit: 4, minRoi: null, maxBuyCost: null, maxUsedOffers: null },
  { id: "ebay", name: "Sell on eBay", fulfillment: "ebay", maxRank: null, minProfit: 5, minRoi: null, maxBuyCost: null, maxUsedOffers: null },
];

export interface ScoutFacts {
  rank: number | null;
  buyCost: number;
  usedOffers: number;
  profit: Record<"mf" | "fba" | "ebay", number | null>;
  restricted: boolean;
}

export interface TriggerResult {
  trigger: ScoutTrigger;
  pass: boolean;
  why: string;
}

export function checkTrigger(t: ScoutTrigger, f: ScoutFacts): TriggerResult {
  const no = (why: string): TriggerResult => ({ trigger: t, pass: false, why });
  const profit = f.profit[t.fulfillment];
  if (profit === null) return no("No price to go on");
  if (t.fulfillment !== "ebay" && f.restricted) return no("Amazon won't let you list it");
  if (t.maxRank !== null && f.rank === null) return no("No sales rank");
  if (t.maxRank !== null && f.rank! > t.maxRank) return no(`Rank is over ${t.maxRank.toLocaleString("en-US")}`);
  if (t.maxBuyCost !== null && f.buyCost > t.maxBuyCost) return no(`Costs over $${t.maxBuyCost.toFixed(2)}`);
  if (t.maxUsedOffers !== null && f.usedOffers > t.maxUsedOffers) return no(`Over ${t.maxUsedOffers} used offers`);
  if (profit < t.minProfit) return no(`Profit $${profit.toFixed(2)} is under $${t.minProfit.toFixed(2)}`);
  // A free book beats any return you could ask for.
  if (t.minRoi !== null && f.buyCost > 0 && (profit / f.buyCost) * 100 < t.minRoi) return no(`Return is under ${t.minRoi}%`);
  return { trigger: t, pass: true, why: `Profit $${profit.toFixed(2)}` };
}

// The passing trigger with the most profit, else null.
export function scoutVerdict(triggers: ScoutTrigger[], f: ScoutFacts): { buy: boolean; best: TriggerResult | null; all: TriggerResult[] } {
  const all = triggers.map((t) => checkTrigger(t, f));
  const best = all
    .filter((r) => r.pass)
    .sort((a, b) => f.profit[b.trigger.fulfillment]! - f.profit[a.trigger.fulfillment]!)[0] ?? null;
  return { buy: best !== null, best, all };
}

// ---- Suppliers and expenses ----------------------------------------------------------

export const supplierSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(80),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .max(6, "Keep the code to 6 characters")
    .regex(/^[A-Z0-9]*$/, "Use only letters and numbers"),
  notes: z.string().trim().max(500).default(""),
});
export type SupplierInput = z.infer<typeof supplierSchema>;
export interface Supplier extends SupplierInput {
  id: number;
}

export const EXPENSE_CATEGORIES = [
  "Software", "Mileage and gas", "Shipping supplies", "Postage", "Rent and storage", "Wages", "Equipment", "Advertising", "Fees", "Other",
] as const;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a date");

export const expenseSchema = z.object({
  date: isoDay,
  category: z.enum(EXPENSE_CATEGORIES),
  description: z.string().trim().max(200).default(""),
  amount: z.number().positive("Enter an amount").max(1_000_000),
  repeats: z.enum(["no", "monthly"]).default("no"), // monthly: counted on the same day each month
  until: isoDay.nullable().default(null),
});
export type ExpenseInput = z.infer<typeof expenseSchema>;
export interface Expense extends ExpenseInput {
  id: number;
}

// Every date an expense falls on between two days, both included.
export function expenseDates(e: ExpenseInput, from: string, to: string): string[] {
  if (e.repeats === "no") return e.date >= from && e.date <= to ? [e.date] : [];
  const end = e.until && e.until < to ? e.until : to;
  const [y, m, d] = e.date.split("-").map(Number);
  const out: string[] = [];
  for (let i = 0; i < 1200; i++) {
    const year = y + Math.floor((m - 1 + i) / 12);
    const month = ((m - 1 + i) % 12) + 1;
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate(); // the 31st falls on a short month's last day
    const date = `${year}-${String(month).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
    if (date > end) break;
    if (date >= from) out.push(date);
  }
  return out;
}

// ---- What each SKU cost you --------------------------------------------------------

export interface SkuCost {
  sku: string;
  title: string;
  isbn13: string | null;
  buyCost: number | null;
  supplierId: number | null;
  purchasedAt: string | null; // yyyy-mm-dd
  expiresAt: string | null;
  fulfillment: Fulfillment;
  listedBy: string | null;
  listedAt: string | null;
  condition: string | null;
}

export const skuCostPatchSchema = z.object({
  title: z.string().trim().max(300).optional(),
  buyCost: money.nullable().optional(),
  supplierId: z.number().int().nullable().optional(),
  purchasedAt: isoDay.nullable().optional(),
  expiresAt: isoDay.nullable().optional(),
});

// ---- Team ---------------------------------------------------------------------------

export const PERMISSIONS = [
  { value: "scan", label: "Scan and scout", meaning: "Look books up and add to the buy list" },
  { value: "list", label: "List books", meaning: "Build batches and put them live" },
  { value: "inventory", label: "Inventory", meaning: "See and change stock" },
  { value: "orders", label: "Orders and returns", meaning: "See orders and returns" },
  { value: "labels", label: "Buy shipping labels", meaning: "Buy postage for orders on your Veeqo account" },
  { value: "shipments", label: "FBA shipments", meaning: "Pack and ship to Amazon, including paid labels" },
  { value: "pricing", label: "Repricers", meaning: "Change prices and repricer rules" },
  { value: "money", label: "Money", meaning: "See costs, profit and refunds" },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["value"];
const permissionValues = PERMISSIONS.map((p) => p.value) as [Permission, ...Permission[]];

export const memberSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(60),
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
  permissions: z.array(z.enum(permissionValues)),
  active: z.boolean().default(true),
});
export const passwordSchema = z.string().min(10, "Use at least 10 characters").max(200);
export interface Member extends z.infer<typeof memberSchema> {
  id: number;
  lastSeenAt: string | null;
}
export interface Me {
  owner: boolean;
  name: string;
  permissions: Permission[];
}

// ---- FBA ------------------------------------------------------------------------------

export const shipFromSchema = z.object({
  name: z.string().trim().min(1, "Enter a contact name").max(50),
  companyName: z.string().trim().max(50).default(""),
  addressLine1: z.string().trim().min(1, "Enter a street address").max(180),
  addressLine2: z.string().trim().max(60).default(""),
  city: z.string().trim().min(1, "Enter a city").max(30),
  stateOrProvinceCode: z.string().trim().toUpperCase().length(2, "Use the two-letter state"),
  postalCode: z.string().trim().min(5, "Enter a ZIP code").max(12),
  countryCode: z.string().trim().toUpperCase().length(2).default("US"),
  phoneNumber: z.string().trim().min(7, "Enter a phone number").max(20),
  email: z.string().trim().email("Enter a valid email").or(z.literal("")).default(""),
});
export type ShipFrom = z.infer<typeof shipFromSchema>;

export const boxSizeSchema = z.object({
  length: z.number().positive().max(48),
  width: z.number().positive().max(48),
  height: z.number().positive().max(48),
});

export const fbaSettingsSchema = z.object({
  addresses: z.array(shipFromSchema).max(10),
  defaultAddress: z.number().int().min(0),
  box: boxSizeSchema,
  boxContents: z.enum(["BOX_CONTENT_PROVIDED", "BARCODE_2D"]),
  labelPage: z.enum(["PackageLabel_Thermal", "PackageLabel_Letter_2", "PackageLabel_Letter_6", "PackageLabel_Plain_Paper"]),
  printFnskuWhilePacking: z.boolean(),
});
export type FbaSettings = z.infer<typeof fbaSettingsSchema>;
export const DEFAULT_FBA_SETTINGS: FbaSettings = {
  addresses: [],
  defaultAddress: 0,
  box: { length: 16, width: 12, height: 12 },
  boxContents: "BOX_CONTENT_PROVIDED",
  labelPage: "PackageLabel_Thermal",
  printFnskuWhilePacking: false,
};

export const packedBoxSchema = z.object({
  groupId: z.string().min(1),
  length: z.number().positive(),
  width: z.number().positive(),
  height: z.number().positive(),
  weight: z.number().min(0),
  items: z.record(z.string(), z.number().int().min(1)), // SKU → copies
});
export type PackedBox = z.infer<typeof packedBoxSchema>;

export interface PlanItem {
  sku: string;
  fnsku: string | null;
  asin: string | null;
  title: string;
  isbn13: string | null;
  quantity: number;
}
export interface PackingGroup {
  id: string;
  items: PlanItem[];
}
export interface PackingChoice {
  id: string;
  groups: number;
  fee: number;
}
export interface PlacementChoice {
  id: string;
  shipmentIds: string[];
  fee: number; // positive = you pay
  destinations: string[];
}
export interface TransportChoice {
  id: string;
  shipmentId: string;
  carrier: string;
  mode: string;
  partnered: boolean;
  cost: number | null;
  needsWindow: boolean;
}
export interface PlanShipment {
  id: string;
  confirmationId: string | null;
  name: string;
  destination: string;
  boxIds: string[];
  partnered: boolean;
}
export type ShipmentStep = "plan" | "packing" | "boxes" | "placement" | "transport" | "labels" | "done" | "cancelled";
export interface FbaShipment {
  id: number;
  name: string;
  step: ShipmentStep;
  busy: string | null; // what's running now
  error: string | null;
  createdAt: string;
  planId: string | null;
  batchIds: number[]; // where the books came from
  items: PlanItem[];
  packingChoices: PackingChoice[];
  groups: PackingGroup[];
  boxes: PackedBox[];
  placements: PlacementChoice[];
  placementId: string | null;
  placementConfirmed: boolean;
  readyDate: string | null;
  transports: TransportChoice[];
  shipments: PlanShipment[];
}

// What's wrong with how the boxes are packed, or null when it can be sent.
export function packingProblem(groups: PackingGroup[], boxes: PackedBox[]): string | null {
  if (boxes.length === 0) return "Add a box";
  for (const [i, b] of Array.from(boxes.entries())) {
    if (Object.keys(b.items).length === 0) return `Box ${i + 1} is empty`;
    if (b.weight <= 0) return `Enter the weight of box ${i + 1}`;
    if (b.weight > 50) return `Box ${i + 1} is over Amazon's 50 lb limit`;
    if (Math.max(b.length, b.width, b.height) > 25) return `Box ${i + 1} has a side over 25 inches`;
  }
  for (const g of groups) {
    for (const item of g.items) {
      const packed = boxes.filter((b) => b.groupId === g.id).reduce((n, b) => n + (b.items[item.sku] ?? 0), 0);
      if (packed < item.quantity) return `${item.quantity - packed} of ${item.title || item.sku} not packed yet`;
      if (packed > item.quantity) return `${packed - item.quantity} too many of ${item.title || item.sku}`;
    }
  }
  return null;
}

// ---- Repricer templates -----------------------------------------------------------------

export const repricerTemplateSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(60),
  enabled: z.boolean(),
  // Which listings it's for. The first enabled template that fits a book wins.
  channel: z.enum(["mf", "fba"]),
  conditions: z.array(z.string()), // empty = all
  skuContains: z.string().trim().max(40),
  minAgeDays: z.number().int().min(0).max(3650),
  maxAgeDays: z.number().int().min(0).max(3650).nullable(),
  // What to aim for.
  compareWith: z.enum(["lowest", "lowest_mf", "lowest_fba", "buy_box"]),
  direction: z.enum(["match", "above", "below"]),
  amount: z.number().min(0).max(1000),
  unit: z.enum(["$", "%"]),
  // Never sell under this. Needs the book's buy cost.
  floor: z.enum(["none", "profit", "roi", "margin"]),
  floorValue: z.number().min(0).max(5000),
  minPrice: z.number().min(0.99).nullable(),
  maxPrice: z.number().min(0.99).nullable(),
  // When it runs: days (0 = Sunday) and hours, Pacific time.
  days: z.array(z.number().int().min(0).max(6)),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(1).max(24),
});
export type RepricerTemplateInput = z.infer<typeof repricerTemplateSchema>;
export interface RepricerTemplate extends RepricerTemplateInput {
  id: number;
}

export function templateFits(
  t: RepricerTemplateInput,
  l: { sku: string; condition: string | null; openedAt: string | null; fba: boolean },
  now: Date,
): boolean {
  if (!t.enabled || (t.channel === "fba") !== l.fba) return false;
  if (t.conditions.length && !t.conditions.includes(l.condition ?? "")) return false;
  if (t.skuContains && !l.sku.toLowerCase().includes(t.skuContains.toLowerCase())) return false;
  const age = l.openedAt ? (now.getTime() - new Date(l.openedAt).getTime()) / 86_400_000 : 0;
  return age >= t.minAgeDays && (t.maxAgeDays === null || age <= t.maxAgeDays);
}

export function templateRunsNow(t: RepricerTemplateInput, now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((p) => p.type === "weekday")!.value);
  const hour = Number(parts.find((p) => p.type === "hour")!.value);
  return t.days.includes(day) && hour >= t.startHour && hour < t.endHour;
}

// The lowest price a floor allows. null when it needs a buy cost we don't have.
export function floorPrice(t: Pick<RepricerTemplateInput, "floor" | "floorValue">, c: CostInputs, s: ScanSettings): number | null {
  if (t.floor === "none") return 0;
  if (c.buyCost === null) return null;
  if (t.floor === "roi") return applyRule({ kind: "roi", percent: t.floorValue }, null, c.buyCost > 0 ? c : { ...c, buyCost: 0.01 }, s);
  if (t.floor === "margin") return applyRule({ kind: "margin", percent: t.floorValue }, null, c, s);
  const landed = (fixedCosts(c, s) + t.floorValue) / (1 - s.amazonReferralPercent / 100);
  return Math.max(0.99, round(landed - (c.fulfillment === "mf" ? s.amazonShippingCredit : 0)));
}

// ---- Orders ------------------------------------------------------------------------------

export type OrderPlatform = "amazon" | "ebay" | "abebooks" | "whatnot" | "website";
export type OrderStatus = "needs_action" | "pending" | "shipped" | "cancelled";
export interface MarketOrder {
  key: string; // platform:orderId
  platform: OrderPlatform;
  orderId: string;
  placedAt: string;
  status: OrderStatus;
  total: number | null;
  fba: boolean; // Amazon ships it
  items: { sku: string | null; title: string; quantity: number; box: string | null; fbaStock: boolean }[];
  mcf: string | null; // the Amazon fulfillment order shipping an eBay sale
  label: OrderLabel | null; // bought through Veeqo
}

export interface OrderLabel {
  carrier: string; // "USPS Media Mail"
  tracking: string | null;
  cost: number | null;
}
// Ounces and inches.
export interface LabelPackage {
  weight: number | null;
  length: number | null;
  width: number | null;
  height: number | null;
}
export interface LabelSetup {
  label: OrderLabel | null; // it already has one, and the rest is empty
  veeqoNumber: string | null;
  shipTo: string | null; // city and state only
  package: LabelPackage | null;
}
export interface LabelRate {
  id: string;
  title: string;
  price: number;
  arrives: string | null;
  days: number | null;
}
const size = (what: string) => z.number({ message: `Enter the ${what}` }).positive(`Enter the ${what}`);
export const labelPackageSchema = z.object({
  weight: size("weight").max(2400, "150 lb is the most a carrier takes"),
  length: size("length").max(108),
  width: size("width").max(108),
  height: size("height").max(108),
});

// ---- Refund finder -------------------------------------------------------------------------

export interface RefundLead {
  key: string;
  kind: "lost" | "damaged" | "not_returned";
  sku: string;
  title: string;
  quantity: number;
  since: string; // yyyy-mm-dd
  estimate: number | null; // buy cost × copies, what Amazon now pays from
  evidence: string;
  status: "open" | "filed" | "dismissed";
}
