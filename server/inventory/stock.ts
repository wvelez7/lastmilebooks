// FBA stock that's getting old, and money Amazon may owe you, both from
// Amazon's reports.
import type { RefundLead } from "@shared/selling";
import { fetchReportOfType, parseFlatFile, storedReturns } from "./amazonReturns";
import { amazonConfigured } from "./amazon";
import { storedRows } from "./profit";
import { listSkuCosts, skuCostMap } from "./selling";
import { inventoryStore } from "./store";

export interface AgedStock {
  sku: string;
  title: string;
  available: number;
  days181: number; // copies stored 181 to 270 days
  days271: number; // 271 to 365
  days365: number; // over a year
  storageNextMonth: number | null;
}
export interface Expiring {
  sku: string;
  title: string;
  expiresAt: string;
}

const num = (s: string | undefined) => Number((s ?? "").replace(/[^0-9.-]/g, "")) || 0;

// Exported for testing. Header names lose their punctuation in parseFlatFile.
export function parsePlanning(text: string): AgedStock[] {
  return parseFlatFile(text)
    .map((r) => ({
      sku: r.sku ?? "",
      title: r.productname || r.sku || "",
      available: num(r.available),
      days181: num(r.invage181to270days),
      days271: num(r.invage271to365days) || num(r.invage271to330days) + num(r.invage331to365days),
      days365: num(r.invage365plusdays) || num(r.invage366to455days) + num(r.invage456plusdays),
      storageNextMonth: r.estimatedstoragecostnextmonth ? num(r.estimatedstoragecostnextmonth) : null,
    }))
    .filter((r) => r.sku && r.days181 + r.days271 + r.days365 > 0)
    .sort((a, b) => b.days365 - a.days365 || b.days271 - a.days271 || b.days181 - a.days181);
}

export function expiring(): Expiring[] {
  return listSkuCosts()
    .filter((c) => c.expiresAt)
    .map((c) => ({ sku: c.sku, title: c.title, expiresAt: c.expiresAt! }))
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

// ---- Refund finder ----------------------------------------------------------------------

// Reason codes in Amazon's inventory ledger. Lost and found cancel out.
const LOST = new Set(["M", "5"]);
const FOUND = new Set(["F", "N"]);
const DAMAGED = new Set(["E", "6", "7", "H", "K", "U"]);

interface Ledger { sku: string; title: string; date: string; reason: string; quantity: number }

function isoDay(s: string | undefined): string {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s ?? "");
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  return (s ?? "").slice(0, 10);
}

export function parseLedger(text: string): Ledger[] {
  return parseFlatFile(text)
    .filter((r) => /^adjustments?$/i.test(r.eventtype ?? ""))
    .map((r) => ({ sku: r.msku ?? "", title: r.title ?? "", date: isoDay(r.date), reason: (r.reason ?? "").toUpperCase(), quantity: num(r.quantity) }))
    .filter((r) => r.sku && r.quantity !== 0);
}

interface Paid { sku: string; orderId: string; reason: string; quantity: number; date: string }

export function parseReimbursements(text: string): Paid[] {
  return parseFlatFile(text).map((r) => ({
    sku: r.sku ?? "", orderId: r.amazonorderid ?? "", reason: (r.reason ?? "").toLowerCase(),
    quantity: num(r.quantityreimbursedtotal) || 1, date: isoDay(r.approvaldate),
  }));
}

const DAY = 86_400_000;
// Buyers have 45 days to send a book back, and Amazon takes these claims from
// day 60 to day 120. Warehouse losses must be claimed within 60 days.
export const RETURN_CLAIM = { from: 60, to: 120 };
export const WAREHOUSE_CLAIM_DAYS = 60;

// Exported for testing.
export function findLeads(input: {
  ledger: Ledger[];
  paid: Paid[];
  refunds: { orderId: string; sku: string; title: string; date: string }[]; // FBA orders refunded
  returned: Set<string>; // order IDs whose book came back
  costs: Record<string, number>;
  now: number;
}): Omit<RefundLead, "status">[] {
  const out: Omit<RefundLead, "status">[] = [];
  const estimate = (sku: string, n: number) => (input.costs[sku] === undefined ? null : Math.round(input.costs[sku] * n * 100) / 100);
  const oldest = new Date(input.now - WAREHOUSE_CLAIM_DAYS * DAY).toISOString().slice(0, 10);

  for (const kind of ["lost", "damaged"] as const) {
    const bySku = new Map<string, Ledger[]>();
    for (const l of input.ledger) {
      const mine = kind === "lost" ? LOST.has(l.reason) || FOUND.has(l.reason) : DAMAGED.has(l.reason);
      if (mine) bySku.set(l.sku, [...(bySku.get(l.sku) ?? []), l]);
    }
    for (const [sku, lines] of Array.from(bySku)) {
      const missing = -lines.reduce((n, l) => n + l.quantity, 0);
      const paid = input.paid
        .filter((p) => p.sku === sku && p.reason.includes(kind))
        .reduce((n, p) => n + p.quantity, 0);
      const owed = missing - paid;
      const losses = lines.filter((l) => l.quantity < 0).sort((a, b) => a.date.localeCompare(b.date));
      const since = losses.at(-1)?.date;
      if (owed <= 0 || !since || since < oldest) continue;
      out.push({
        key: `${kind}:${sku}:${since}`, kind, sku, title: lines[0].title || sku, quantity: owed, since, estimate: estimate(sku, owed),
        evidence: `Amazon's ledger shows ${missing} ${kind}${paid ? `, ${paid} already paid for` : ", none paid for"}`,
      });
    }
  }

  const paidOrders = new Set(input.paid.map((p) => p.orderId).filter(Boolean));
  const seen = new Set<string>();
  for (const r of input.refunds) {
    const age = (input.now - new Date(r.date).getTime()) / DAY;
    const key = `not_returned:${r.orderId}:${r.sku}`;
    if (age < RETURN_CLAIM.from || age > RETURN_CLAIM.to || input.returned.has(r.orderId) || paidOrders.has(r.orderId) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key, kind: "not_returned", sku: r.sku, title: r.title, quantity: 1, since: r.date.slice(0, 10), estimate: estimate(r.sku, 1),
      evidence: `Order ${r.orderId} was refunded, with no return and no reimbursement`,
    });
  }
  return out.sort((a, b) => a.since.localeCompare(b.since)); // closest to its deadline first
}

const LEADS_KEY = "refund_leads";
const LEAD_STATUS_KEY = "refund_lead_status";
const AGED_KEY = "fba_aged_stock";
const CHECKED_KEY = "fba_reports_at";

const read = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(inventoryStore.getState(key) ?? "") as T;
  } catch {
    return fallback;
  }
};

export interface ReportsJob { running: boolean; notes: string[]; checkedAt: string | null }
const job = { running: false, notes: [] as string[] };
export const reportsJob = (): ReportsJob => ({ ...job, checkedAt: inventoryStore.getState(CHECKED_KEY) ?? null });

export const agedStock = () => read<AgedStock[]>(AGED_KEY, []);

export function refundLeads(): RefundLead[] {
  const status = read<Record<string, RefundLead["status"]>>(LEAD_STATUS_KEY, {});
  return read<Omit<RefundLead, "status">[]>(LEADS_KEY, []).map((l) => ({ ...l, status: status[l.key] ?? "open" }));
}

export function setLeadStatus(key: string, status: RefundLead["status"]): void {
  inventoryStore.setState(LEAD_STATUS_KEY, JSON.stringify({ ...read(LEAD_STATUS_KEY, {}), [key]: status }));
}

export function startReports(): ReportsJob {
  if (!amazonConfigured()) throw new Error("Amazon isn't connected on the server");
  if (!job.running) void run();
  return reportsJob();
}

async function run(): Promise<void> {
  job.running = true;
  job.notes = [];
  const now = Date.now();
  try {
    try {
      inventoryStore.setState(AGED_KEY, JSON.stringify(parsePlanning(await fetchReportOfType("GET_FBA_INVENTORY_PLANNING_DATA"))));
    } catch (e) {
      job.notes.push(`Aged stock: ${(e as Error).message}`);
    }
    try {
      const end = new Date(now - 2 * DAY); // the ledger runs a day or two behind
      const ledger = parseLedger(await fetchReportOfType("GET_LEDGER_DETAIL_VIEW_DATA", { start: new Date(now - 120 * DAY), end }));
      const paid = parseReimbursements(await fetchReportOfType("GET_FBA_REIMBURSEMENTS_DATA", { start: new Date(now - 180 * DAY), end: new Date(now) }));
      const sales = new Map(storedRows().filter((r) => r.platform === "amazon" && r.kind === "sale" && r.fba).map((r) => [r.orderId, r]));
      const refunds = storedRows()
        .filter((r) => r.platform === "amazon" && r.kind === "refund" && (r.fba || sales.has(r.orderId)))
        .map((r) => ({ orderId: r.orderId, sku: r.sku, title: r.title || sales.get(r.orderId)?.title || r.sku, date: r.date }));
      const returned = new Set(storedReturns().filter((r) => r.channel === "FBA").map((r) => r.orderId));
      // Without the returns report every refund would look like a missing book.
      if (returned.size === 0 && refunds.length) job.notes.push("Refunds with no return aren't checked until FBA returns are loaded on the Returns page.");
      inventoryStore.setState(
        LEADS_KEY,
        JSON.stringify(findLeads({ ledger, paid, refunds: returned.size ? refunds : [], returned, costs: skuCostMap(), now })),
      );
    } catch (e) {
      job.notes.push(`Refund check: ${(e as Error).message}`);
    }
    if (job.notes.length < 2) inventoryStore.setState(CHECKED_KEY, new Date().toISOString());
  } finally {
    job.running = false;
  }
}
