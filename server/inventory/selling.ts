// Settings and records behind listing: pricing rules, suppliers, condition
// phrases, what each SKU cost, expenses, and the scouting buy list.
import {
  DEFAULT_LISTING_PREFS,
  DEFAULT_NOTE_PHRASES,
  DEFAULT_TRIGGERS,
  inboundCostPerBook,
  listingPrefsSchema,
  scoutTriggerSchema,
} from "@shared/selling";
import type {
  CostInputs,
  Expense,
  ExpenseInput,
  Fulfillment,
  ListingPrefs,
  NotePhrase,
  ScoutTrigger,
  SkuCost,
  Supplier,
  SupplierInput,
} from "@shared/selling";
import { z } from "zod";
import { batchPresetSchema } from "@shared/listing";
import type { BatchPreset } from "@shared/listing";
import { sqlite } from "../storage";
import { inventoryStore } from "./store";

export class SellingError extends Error {}

// ---- Preferences ----------------------------------------------------------------

const PREFS_KEY = "listing_prefs";
const TRIGGERS_KEY = "scout_triggers";
const PRESETS_KEY = "batch_presets";

export function getPrefs(): ListingPrefs {
  try {
    return listingPrefsSchema.parse({ ...DEFAULT_LISTING_PREFS, ...JSON.parse(inventoryStore.getState(PREFS_KEY) ?? "{}") });
  } catch {
    return DEFAULT_LISTING_PREFS;
  }
}

export function savePrefs(p: ListingPrefs): void {
  inventoryStore.setState(PREFS_KEY, JSON.stringify(p));
}

export function getTriggers(): ScoutTrigger[] {
  try {
    return z.array(scoutTriggerSchema).parse(JSON.parse(inventoryStore.getState(TRIGGERS_KEY) ?? ""));
  } catch {
    return DEFAULT_TRIGGERS;
  }
}

export function saveTriggers(t: ScoutTrigger[]): void {
  inventoryStore.setState(TRIGGERS_KEY, JSON.stringify(t));
}

export function getPresets(): BatchPreset[] {
  try {
    return z.array(batchPresetSchema).parse(JSON.parse(inventoryStore.getState(PRESETS_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function savePresets(p: BatchPreset[]): void {
  inventoryStore.setState(PRESETS_KEY, JSON.stringify(p));
}

export function costInputs(fulfillment: Fulfillment, buyCost: number | null, fbaFee: number | null, prefs = getPrefs()): CostInputs {
  return { fulfillment, buyCost, fbaFee: fbaFee ?? prefs.fbaFeeEstimate, inboundCost: inboundCostPerBook(prefs) };
}

// ---- Suppliers ---------------------------------------------------------------------

export function listSuppliers(): Supplier[] {
  return sqlite.prepare("SELECT * FROM suppliers ORDER BY name COLLATE NOCASE").all() as Supplier[];
}

export function supplierCode(id: number | null): string | null {
  if (id === null) return null;
  return (sqlite.prepare("SELECT code FROM suppliers WHERE id = ?").get(id) as { code: string } | undefined)?.code || null;
}

export function saveSupplier(s: SupplierInput, id?: number): Supplier {
  if (id === undefined) {
    const r = sqlite.prepare("INSERT INTO suppliers (name, code, notes) VALUES (?, ?, ?)").run(s.name, s.code, s.notes);
    return { ...s, id: Number(r.lastInsertRowid) };
  }
  if (!sqlite.prepare("UPDATE suppliers SET name = ?, code = ?, notes = ? WHERE id = ?").run(s.name, s.code, s.notes, id).changes) {
    throw new SellingError("Supplier not found");
  }
  return { ...s, id };
}

export function deleteSupplier(id: number): void {
  const used = sqlite
    .prepare("SELECT (SELECT count(*) FROM sku_costs WHERE supplier_id = @id) + (SELECT count(*) FROM batch_items WHERE supplier_id = @id) AS n")
    .get({ id }) as { n: number };
  if (used.n) throw new SellingError(`${used.n} books came from this supplier, so it has to stay`);
  sqlite.prepare("DELETE FROM suppliers WHERE id = ?").run(id);
}

// ---- Condition phrases ----------------------------------------------------------------

const PHRASES_SEEDED = "note_phrases_seeded";

export function listPhrases(): NotePhrase[] {
  // Seeded once, so phrases you delete stay deleted.
  if (!inventoryStore.getState(PHRASES_SEEDED)) {
    savePhrases(DEFAULT_NOTE_PHRASES);
    inventoryStore.setState(PHRASES_SEEDED, "yes");
  }
  return sqlite.prepare("SELECT * FROM note_phrases ORDER BY position, id").all() as NotePhrase[];
}

export function savePhrases(phrases: { section: string; text: string }[]): void {
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM note_phrases").run();
    const add = sqlite.prepare("INSERT INTO note_phrases (section, text, position) VALUES (?, ?, ?)");
    phrases.forEach((p, i) => add.run(p.section, p.text, i));
  })();
}

// ---- What each SKU cost -----------------------------------------------------------------

const COST_COLUMNS = `sku, title, isbn13, buy_cost AS buyCost, supplier_id AS supplierId, purchased_at AS purchasedAt,
  expires_at AS expiresAt, fulfillment, listed_by AS listedBy, listed_at AS listedAt, condition`;

export function listSkuCosts(): SkuCost[] {
  return sqlite.prepare(`SELECT ${COST_COLUMNS} FROM sku_costs ORDER BY listed_at DESC, sku`).all() as SkuCost[];
}

export function getSkuCost(sku: string): SkuCost | null {
  return (sqlite.prepare(`SELECT ${COST_COLUMNS} FROM sku_costs WHERE sku = ?`).get(sku) as SkuCost | undefined) ?? null;
}

export function skuCostMap(): Record<string, number> {
  const rows = sqlite.prepare("SELECT sku, buy_cost AS c FROM sku_costs WHERE buy_cost IS NOT NULL").all() as { sku: string; c: number }[];
  return Object.fromEntries(rows.map((r) => [r.sku, r.c]));
}

// Fields left out keep what was saved.
export function saveSkuCost(sku: string, patch: Partial<Omit<SkuCost, "sku">>): SkuCost {
  const next: SkuCost = {
    title: "", isbn13: null, buyCost: null, supplierId: null, purchasedAt: null, expiresAt: null,
    fulfillment: "mf", listedBy: null, listedAt: null, condition: null,
    ...getSkuCost(sku),
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
    sku,
  };
  sqlite
    .prepare(
      `INSERT INTO sku_costs (sku, title, isbn13, buy_cost, supplier_id, purchased_at, expires_at, fulfillment, listed_by, listed_at, condition)
       VALUES (@sku, @title, @isbn13, @buyCost, @supplierId, @purchasedAt, @expiresAt, @fulfillment, @listedBy, @listedAt, @condition)
       ON CONFLICT (sku) DO UPDATE SET title = @title, isbn13 = @isbn13, buy_cost = @buyCost, supplier_id = @supplierId,
         purchased_at = @purchasedAt, expires_at = @expiresAt, fulfillment = @fulfillment, listed_by = @listedBy,
         listed_at = @listedAt, condition = @condition`,
    )
    .run(next);
  return next;
}

// An FBA SKU already in use for this book in this condition, for restocking.
export function fbaSkuFor(isbn13: string, condition: string): string | null {
  const row = sqlite
    .prepare(
      "SELECT sku FROM sku_costs WHERE isbn13 = ? AND condition = ? AND fulfillment = 'fba' AND listed_at IS NOT NULL ORDER BY listed_at DESC LIMIT 1",
    )
    .get(isbn13, condition) as { sku: string } | undefined;
  return row?.sku ?? null;
}

// Lines of "SKU, cost" (extra columns ignored), as pasted from a spreadsheet.
export function importCosts(text: string): { saved: number; skipped: string[] } {
  const skipped: string[] = [];
  let saved = 0;
  sqlite.transaction(() => {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [sku, cost] = line.split(line.includes("\t") ? "\t" : ",").map((c) => c.trim().replace(/^"|"$/g, ""));
      const n = Number((cost ?? "").replace("$", ""));
      if (!sku || !cost || !Number.isFinite(n) || n < 0) {
        skipped.push(line.slice(0, 60));
        continue;
      }
      saveSkuCost(sku, { buyCost: Math.round(n * 100) / 100 });
      saved++;
    }
  })();
  return { saved, skipped };
}

// ---- Expenses ----------------------------------------------------------------------------

export function listExpenses(): Expense[] {
  return sqlite.prepare("SELECT * FROM expenses ORDER BY date DESC, id DESC").all() as Expense[];
}

export function saveExpense(e: ExpenseInput, id?: number): void {
  if (id === undefined) {
    sqlite
      .prepare("INSERT INTO expenses (date, category, description, amount, repeats, until) VALUES (@date, @category, @description, @amount, @repeats, @until)")
      .run(e);
  } else {
    sqlite
      .prepare("UPDATE expenses SET date = @date, category = @category, description = @description, amount = @amount, repeats = @repeats, until = @until WHERE id = @id")
      .run({ ...e, id });
  }
}

export function deleteExpense(id: number): void {
  sqlite.prepare("DELETE FROM expenses WHERE id = ?").run(id);
}

// ---- Buy list (books scouted) ---------------------------------------------------------------

export interface ScoutedBook {
  id: number;
  isbn13: string;
  title: string;
  verdict: "buy" | "skip"; // what the triggers said
  decision: "buy" | "skip"; // what the person did
  triggerName: string | null;
  profit: number | null;
  buyCost: number;
  supplierId: number | null;
  quantity: number;
  scoutedBy: string;
  batchId: number | null; // the batch it was moved into
  createdAt: string;
}

const SCOUT_COLUMNS = `id, isbn13, title, verdict, decision, trigger_name AS triggerName, profit, buy_cost AS buyCost,
  supplier_id AS supplierId, quantity, scouted_by AS scoutedBy, batch_id AS batchId, created_at AS createdAt`;

export function addScouted(b: Omit<ScoutedBook, "id" | "batchId" | "createdAt"> & { lookup: unknown }): ScoutedBook {
  const r = sqlite
    .prepare(
      `INSERT INTO scouted_books (isbn13, title, verdict, decision, trigger_name, profit, buy_cost, supplier_id, quantity, lookup, scouted_by, created_at)
       VALUES (@isbn13, @title, @verdict, @decision, @triggerName, @profit, @buyCost, @supplierId, @quantity, @lookup, @scoutedBy, @createdAt)`,
    )
    .run({ ...b, lookup: JSON.stringify(b.lookup), createdAt: new Date().toISOString() });
  return sqlite.prepare(`SELECT ${SCOUT_COLUMNS} FROM scouted_books WHERE id = ?`).get(r.lastInsertRowid) as ScoutedBook;
}

export function buyList(): ScoutedBook[] {
  return sqlite
    .prepare(`SELECT ${SCOUT_COLUMNS} FROM scouted_books WHERE decision = 'buy' AND batch_id IS NULL ORDER BY id DESC`)
    .all() as ScoutedBook[];
}

export function scoutedLookup(id: number): unknown {
  const row = sqlite.prepare("SELECT lookup FROM scouted_books WHERE id = ?").get(id) as { lookup: string } | undefined;
  return row ? JSON.parse(row.lookup) : null;
}

export function markInBatch(id: number, batchId: number): void {
  sqlite.prepare("UPDATE scouted_books SET batch_id = ? WHERE id = ?").run(batchId, id);
}

export function deleteScouted(id: number): void {
  sqlite.prepare("DELETE FROM scouted_books WHERE id = ? AND batch_id IS NULL").run(id);
}

export interface ScoutSummary {
  name: string;
  searches: number;
  bought: number;
  profit: number;
  spent: number;
}

export function scoutSummary(days: number): ScoutSummary[] {
  return sqlite
    .prepare(
      `SELECT scouted_by AS name, count(*) AS searches,
         sum(decision = 'buy') AS bought,
         round(coalesce(sum(CASE WHEN decision = 'buy' THEN profit * quantity END), 0), 2) AS profit,
         round(coalesce(sum(CASE WHEN decision = 'buy' THEN buy_cost * quantity END), 0), 2) AS spent
       FROM scouted_books WHERE created_at >= ? GROUP BY scouted_by ORDER BY searches DESC`,
    )
    .all(new Date(Date.now() - days * 86_400_000).toISOString()) as ScoutSummary[];
}

// ---- Your own photos for eBay ------------------------------------------------------------------

export function listPhotos(itemId: number): { id: number; photo: string }[] {
  return sqlite.prepare("SELECT id, photo FROM item_photos WHERE item_id = ? ORDER BY id").all(itemId) as { id: number; photo: string }[];
}

export function addPhoto(itemId: number, photo: string): void {
  if (listPhotos(itemId).length >= 12) throw new SellingError("Up to 12 photos a book");
  sqlite.prepare("INSERT INTO item_photos (item_id, photo) VALUES (?, ?)").run(itemId, photo);
}

export function deletePhotos(itemId: number, id?: number): void {
  if (id === undefined) sqlite.prepare("DELETE FROM item_photos WHERE item_id = ?").run(itemId);
  else sqlite.prepare("DELETE FROM item_photos WHERE item_id = ? AND id = ?").run(itemId, id);
}
