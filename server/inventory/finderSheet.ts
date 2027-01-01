import type { SheetStatus } from "@shared/finder";
import { googleToken, readServiceAccount } from "../google";
import { inventoryStore } from "./store";
import { FinderError, getSale, importTable, markSynced, undoSale, unsyncedSales } from "./finder";
import type { StoredSale } from "./finder";

// Keeps the book finder and the "Whatnot book inventory" Google Sheet the same.
// The sheet is the master list. Every minute, and after each sale:
//   1. books sold here move from its Inventory tab to its Sold tab, then
//   2. the Inventory tab replaces the list here.
// A sale that can't be written (Google down, sheet unshared) stays sold here and
// is tried again on the next run.

const ID_KEY = "finder_sheet_id";
const SYNCED_KEY = "finder_sheet_synced";
const API = process.env.GOOGLE_SHEETS_HOST || "https://sheets.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

const sheetId = () => inventoryStore.getState(ID_KEY) || null;
let problem: string | null = null;

export function sheetStatus(): SheetStatus {
  const id = sheetId();
  return {
    shareWith: readServiceAccount()?.client_email ?? null,
    url: id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : null,
    syncedAt: inventoryStore.getState(SYNCED_KEY) || null,
    problem: id ? problem : null,
    waiting: id ? unsyncedSales().length : 0,
  };
}

function explain(status: number, text: string): string {
  if (/has not been used in project|SERVICE_DISABLED|is disabled/i.test(text)) return "Turn on the Google Sheets API in your Google Cloud project, wait a minute, then sync again.";
  if (/not supported for this document/i.test(text)) return "That's an Excel file. In Google Sheets, choose File, then Save as Google Sheets, and connect the new copy.";
  if (status === 403) return `Google won't let the site in. Share the sheet with ${readServiceAccount()?.client_email} as an Editor.`;
  if (status === 404) return "Google can't find that sheet. Check the link.";
  return `Google Sheets answered with an error (${status}).`;
}

async function call<T>(id: string, path: string, body?: unknown): Promise<T> {
  const sa = readServiceAccount();
  if (!sa) throw new FinderError("The site has no Google sign-in. Set GOOGLE_SERVICE_ACCOUNT_JSON on Render.");
  const res = await fetch(`${API}/v4/spreadsheets/${encodeURIComponent(id)}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${await googleToken(sa, SCOPE)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new FinderError(explain(res.status, await res.text()));
  return (await res.json()) as T;
}

interface Tab {
  id: number;
  rows: string[][];
  col: (name: string) => number;
}

async function readTabs(id: string): Promise<{ inventory: Tab; sold: Tab }> {
  const meta = await call<{ sheets: { properties: { sheetId: number; title: string } }[] }>(id, "?fields=sheets(properties(sheetId,title))");
  const find = (name: string) => {
    const tab = meta.sheets.find((s) => s.properties.title.trim().toLowerCase() === name);
    if (!tab) throw new FinderError(`That sheet has no "${name[0].toUpperCase()}${name.slice(1)}" tab.`);
    return tab.properties;
  };
  const tabs = [find("inventory"), find("sold")];
  const query = tabs.map((t) => `ranges=${encodeURIComponent(`'${t.title.replace(/'/g, "''")}'`)}`).join("&");
  const data = await call<{ valueRanges: { values?: unknown[][] }[] }>(id, `/values:batchGet?${query}`);
  const [inventory, sold] = tabs.map((t, i): Tab => {
    const rows = (data.valueRanges[i].values ?? []).map((r) => r.map((c) => String(c ?? "")));
    const headers = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
    return { id: t.sheetId, rows, col: (name) => headers.indexOf(name) };
  });
  return { inventory, sold };
}

const cell = (t: Tab, r: string[], name: string) => (t.col(name) < 0 ? "" : (r[t.col(name)] ?? "").trim());
const qty = (t: Tab, r: string[]) => (cell(t, r, "qty") === "" ? 1 : Math.trunc(Number(cell(t, r, "qty")) || 0));

function findBook(t: Tab, s: Pick<StoredSale, "title" | "author" | "box" | "format">, taken: Set<number>): number {
  return t.rows.findIndex(
    (r, i) =>
      i > 0 && !taken.has(i) && qty(t, r) > 0 && cell(t, r, "title") === s.title && cell(t, r, "author") === s.author &&
      cell(t, r, "box").toUpperCase() === s.box && (!s.format || cell(t, r, "format") === s.format),
  );
}

// Written as typed values, so Sheets can't turn a title like "1984" into a number.
type Value = string | number | null | { day: string };
const pacificDay = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

function toCell(v: Value) {
  if (v === null || v === "") return {};
  if (typeof v === "number") return { userEnteredValue: { numberValue: v } };
  if (typeof v === "string") return { userEnteredValue: { stringValue: v } };
  const serial = Math.round(Date.parse(`${v.day}T00:00:00Z`) / 86_400_000) + 25_569;
  return { userEnteredValue: { numberValue: serial }, userEnteredFormat: { numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" } } };
}

const addRow = (tab: Tab, values: Record<string, Value>) => ({
  appendCells: {
    sheetId: tab.id,
    rows: [{ values: (tab.rows[0] ?? []).map((h) => toCell(values[h.trim().toLowerCase()] ?? null)) }],
    fields: "userEnteredValue,userEnteredFormat.numberFormat",
  },
});
const deleteRow = (tab: Tab, index: number) => ({
  deleteDimension: { range: { sheetId: tab.id, dimension: "ROWS", startIndex: index, endIndex: index + 1 } },
});
const setQty = (tab: Tab, index: number, n: number) => ({
  updateCells: { start: { sheetId: tab.id, rowIndex: index, columnIndex: tab.col("qty") }, rows: [{ values: [toCell(n)] }], fields: "userEnteredValue" },
});

async function pushSales(id: string, { inventory, sold }: { inventory: Tab; sold: Tab }, sales: StoredSale[]): Promise<void> {
  if (sold.col("title") < 0) throw new FinderError("The Sold tab needs a Title column in its first row.");
  const requests: object[] = [];
  const gone: number[] = [];
  const left = new Map<number, number>(); // copies left in rows with more than one
  const done: { id: number; row: string | null }[] = [];
  for (const s of sales) {
    const at = findBook(inventory, s, new Set(gone));
    let row: string | null = null;
    if (at >= 0) {
      const r = inventory.rows[at];
      row = JSON.stringify(Object.fromEntries((inventory.rows[0] ?? []).map((h, i) => [h.trim().toLowerCase(), r[i] ?? ""])));
      const n = (left.get(at) ?? qty(inventory, r)) - 1;
      left.set(at, n);
      if (n <= 0) gone.push(at);
    }
    requests.push(addRow(sold, { title: s.title, author: s.author, box: s.box, qty: 1, "sale price": s.price, "date sold": { day: pacificDay(s.sold_at) }, notes: s.source ? `Sold in website shop, order ${s.source}` : "Sold in Book finder" }));
    done.push({ id: s.id, row });
  }
  left.forEach((n, at) => { if (n > 0) requests.push(setQty(inventory, at, n)); });
  // From the bottom up, so each delete leaves the rows above it where they were.
  for (const at of gone.sort((a, b) => b - a)) requests.push(deleteRow(inventory, at));
  await call(id, ":batchUpdate", { requests }); // all or nothing
  markSynced(done);
}

// One at a time: two runs reading the same rows could delete the wrong one.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

async function syncNow(id: string): Promise<void> {
  try {
    let tabs = await readTabs(id);
    const sales = unsyncedSales();
    if (sales.length > 0) {
      await pushSales(id, tabs, sales);
      tabs = await readTabs(id);
    }
    importTable(tabs.inventory.rows);
    inventoryStore.setState(SYNCED_KEY, new Date().toISOString());
    problem = null;
  } catch (e) {
    const message = e instanceof FinderError ? e.message : "Couldn't reach Google Sheets. It will try again in a minute.";
    if (message !== problem) inventoryStore.log("error", `Book inventory sheet: ${message}`);
    if (!(e instanceof FinderError)) console.error("[finder] sheet sync:", e);
    problem = message;
    throw new FinderError(message);
  }
}

export const syncSheet = () => inTurn(async () => { const id = sheetId(); if (id) await syncNow(id); });

export function connectSheet(link: string): Promise<void> {
  const id = /\/spreadsheets\/d\/([\w-]{20,})/.exec(link)?.[1] ?? /^\s*([\w-]{20,})\s*$/.exec(link)?.[1];
  if (!id) throw new FinderError("Paste the link to the Google Sheet. It starts with docs.google.com/spreadsheets.");
  return inTurn(async () => {
    const before = sheetId();
    await syncNow(id).catch((e) => {
      // A link that doesn't work never replaces one that does.
      if (before !== id) problem = null;
      throw e;
    });
    inventoryStore.setState(ID_KEY, id);
  });
}

export function undoSaleInSheet(saleId: number): Promise<boolean> {
  return inTurn(async () => {
    const id = sheetId();
    const sale = getSale(saleId);
    if (!sale) return false;
    if (!id || !sale.synced) return undoSale(saleId);
    const { inventory, sold } = await readTabs(id);
    const requests: object[] = [];
    if (sale.sheet_row) {
      const row = JSON.parse(sale.sheet_row) as Record<string, string>;
      const at = findBook(inventory, { ...sale, format: row.format ?? "" }, new Set());
      if (at >= 0 && inventory.col("qty") >= 0 && Number(row.qty) > 1) requests.push(setQty(inventory, at, qty(inventory, inventory.rows[at]) + 1));
      else {
        const added = row["date added"] ?? "";
        const values: Record<string, Value> = { ...row, qty: 1, "date added": /^\d{4}-\d{2}-\d{2}$/.test(added) ? { day: added } : added };
        requests.push(addRow(inventory, values));
      }
    }
    for (let i = sold.rows.length - 1; i > 0; i--) {
      const r = sold.rows[i];
      if (cell(sold, r, "title") === sale.title && cell(sold, r, "box") === sale.box && cell(sold, r, "date sold") === pacificDay(sale.sold_at)) {
        requests.push(deleteRow(sold, i));
        break;
      }
    }
    if (requests.length > 0) await call(id, ":batchUpdate", { requests });
    undoSale(saleId, true);
    await syncNow(id).catch(() => {}); // the undo itself worked; the page shows any problem
    return true;
  });
}

export function startFinderSync(): void {
  setInterval(() => void syncSheet().catch(() => {}), 60_000);
  setTimeout(() => void syncSheet().catch(() => {}), 8_000);
}
