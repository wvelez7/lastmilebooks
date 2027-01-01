import type { BookSize, FinderData, GarageBook, GarageSale } from "@shared/finder";
import { addColumn, sqlite } from "../storage";
import { inventoryStore } from "./store";
import { parseCsv } from "./ebayReport";
import { isXlsx, readFirstSheet } from "./xlsx";
import { readPounds } from "@shared/shop";
import { coverKey, hasNoPicture, isBlank } from "./covers";

// Books in the garage boxes for Whatnot (admin page at /#/finder). They have no
// SKU and aren't listed anywhere, so they're kept apart from inventory_items.
// The list comes from the "Whatnot book inventory" sheet: live from Google Sheets
// once it's connected (finderSheet.ts), or from an uploaded file.

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS garage_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    box TEXT NOT NULL,
    theme TEXT NOT NULL,
    format TEXT NOT NULL,
    size TEXT NOT NULL DEFAULT '',
    subjects TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    listed INTEGER NOT NULL,         -- copies in the last sheet
    sold INTEGER NOT NULL DEFAULT 0, -- sold here but still in that sheet
    UNIQUE (title, author, format, box)
  );
  CREATE TABLE IF NOT EXISTS garage_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    box TEXT NOT NULL,
    price REAL,
    sold_at TEXT NOT NULL,
    synced INTEGER NOT NULL DEFAULT 0, -- moved to the Google Sheet's Sold tab
    sheet_row TEXT                     -- its Inventory row then, so undo can put it back
  );
`);

addColumn("garage_books", "pounds", "REAL"); // null = not in the sheet
addColumn("garage_books", "photo", "TEXT NOT NULL DEFAULT ''");
addColumn("garage_sales", "source", "TEXT NOT NULL DEFAULT ''"); // blank = the finder page, or the shop's order number

const UPLOADED_KEY = "garage_books_uploaded";

export class FinderError extends Error {}

export function finderData(): Pick<FinderData, "books" | "sales" | "uploadedAt"> {
  return {
    books: sqlite
      .prepare("SELECT id, title, author, box, theme, format, size, subjects, notes, listed - sold AS quantity FROM garage_books WHERE listed > sold ORDER BY id")
      .all() as GarageBook[],
    sales: sqlite.prepare("SELECT id, title, author, box, price, sold_at AS soldAt FROM garage_sales ORDER BY id DESC LIMIT 1000").all() as GarageSale[],
    uploadedAt: inventoryStore.getState(UPLOADED_KEY) ?? null,
  };
}

// For the stream display. Covers come from the same address the shop uses.
export function streamBooks(): (GarageBook & { cover: string | null })[] {
  const photos = new Map((sqlite.prepare("SELECT id, photo FROM garage_books WHERE photo != ''").all() as { id: number; photo: string }[]).map((r) => [r.id, r.photo]));
  return finderData().books.map((b) => {
    const photo = photos.get(b.id);
    return { ...b, cover: photo && !hasNoPicture(photo) && !isBlank(photo) ? `/api/shop/covers/${b.id}?v=${coverKey(photo)}` : null };
  });
}

interface Row extends Omit<GarageBook, "id" | "quantity"> {
  listed: number;
  pounds: number | null;
  photo: string;
}

function readFile(bytes: Buffer): string[][] {
  try {
    const text = () => bytes.toString("utf8").replace(/^\uFEFF/, "");
    return isXlsx(bytes) ? readFirstSheet(bytes) : parseCsv(text().endsWith("\n") ? text() : `${text()}\n`);
  } catch (e) {
    throw new FinderError(`Couldn't read the file: ${(e as Error).message}`);
  }
}

function readRows(table: string[][]): Row[] {
  const headers = (table[0] ?? []).map((h) => h.toLowerCase().trim());
  const col = (name: string) => headers.indexOf(name);
  if (col("title") < 0 || col("box") < 0) throw new FinderError("The inventory needs Title and Box columns in its first row.");
  const weight = headers.findIndex((h) => /^(est(\.|imated)? )?weight( ?\(?(lbs?|pounds?|oz|ounces?)\)?)?$/.test(h));
  const photo = headers.findIndex((h) => /^(cover |stock )?(photo|image|cover|picture)( ?\(?(url|link)\)?)?$/.test(h));
  const rows = new Map<string, Row>();
  for (const r of table.slice(1)) {
    const cell = (name: string) => (col(name) < 0 ? "" : (r[col(name)] ?? "").trim());
    const title = cell("title");
    const box = cell("box").toUpperCase();
    if (!title || !box) continue;
    const typed = cell("size").toLowerCase();
    const row: Row = {
      title, box,
      author: cell("author"),
      theme: cell("theme"),
      format: cell("format"),
      size: typed.startsWith("pocket") ? "pocket" : typed.startsWith("full") ? "full" : "",
      subjects: cell("subjects"),
      notes: cell("notes"),
      pounds: weight < 0 ? null : readPounds(r[weight] ?? "", /oz|ounce/.test(headers[weight]) ? "oz" : "lb"),
      photo: photo >= 0 && /^https:\/\/\S+$/.test((r[photo] ?? "").trim()) ? r[photo].trim() : "",
      listed: cell("qty") === "" ? 1 : Math.max(0, Math.trunc(Number(cell("qty")) || 0)),
    };
    const key = JSON.stringify([title, row.author, row.format, box]);
    const same = rows.get(key);
    if (same) same.listed += row.listed;
    else rows.set(key, row);
  }
  if (rows.size === 0) throw new FinderError("No books in the inventory");
  return Array.from(rows.values());
}

// Replaces the list. A book sold here stays sold while the sheet still has it;
// once it's gone from the sheet, a copy added later counts as a new one.
export interface ImportResult { books: number; added: number; removed: number; heldBack: number }

export function importBooks(bytes: Buffer): ImportResult {
  const result = importTable(readFile(bytes));
  inventoryStore.log("info", `Book finder list uploaded: ${result.books} books`);
  return result;
}

export function importTable(table: string[][]): ImportResult {
  const rows = readRows(table);
  type Old = { id: number; title: string; author: string; format: string; box: string; size: BookSize; listed: number; sold: number };
  const result = { books: 0, added: 0, removed: 0, heldBack: 0 };
  sqlite.transaction(() => {
    const old = sqlite.prepare("SELECT id, title, author, format, box, size, listed, sold FROM garage_books").all() as Old[];
    const kept = new Set<number>();
    const insert = sqlite.prepare("INSERT INTO garage_books (title, author, box, theme, format, size, subjects, notes, pounds, photo, listed) VALUES (@title, @author, @box, @theme, @format, @size, @subjects, @notes, @pounds, @photo, @listed)");
    const update = sqlite.prepare("UPDATE garage_books SET theme = @theme, size = @size, subjects = @subjects, notes = @notes, pounds = @pounds, photo = @photo, listed = @listed, sold = @sold WHERE id = @id");
    for (const r of rows) {
      const copies = old.filter((o) => o.title === r.title && o.author === r.author && o.format === r.format);
      const same = copies.find((o) => o.box === r.box);
      // A size set here survives an upload, and follows a book to another box.
      const size = r.size || (same ?? copies.find((o) => o.size))?.size || "";
      if (same) {
        const sold = Math.min(r.listed, Math.max(0, same.sold - Math.max(0, same.listed - r.listed)));
        update.run({ ...r, size, sold, id: same.id });
        kept.add(same.id);
        result.books += r.listed - sold;
        result.heldBack += sold;
      } else {
        insert.run({ ...r, size });
        result.books += r.listed;
        result.added += r.listed;
      }
    }
    const remove = sqlite.prepare("DELETE FROM garage_books WHERE id = ?");
    for (const o of old) {
      if (kept.has(o.id)) continue;
      remove.run(o.id);
      result.removed += o.listed - o.sold;
    }
  })();
  inventoryStore.setState(UPLOADED_KEY, new Date().toISOString());
  return result;
}

export function sellBooks(books: { id: number; price: number | null }[], source = ""): void {
  sqlite.transaction(() => {
    for (const { id, price } of books) {
      const b = sqlite.prepare("UPDATE garage_books SET sold = sold + 1 WHERE id = ? AND listed > sold RETURNING title, author, box").get(id) as
        | { title: string; author: string; box: string }
        | undefined;
      if (!b) throw new FinderError("One of those books is already sold or gone. Nothing was changed; reload and try again.");
      sqlite
        .prepare("INSERT INTO garage_sales (book_id, title, author, box, price, sold_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, b.title, b.author, b.box, price, new Date().toISOString(), source);
    }
  })();
}

export interface StoredSale {
  id: number;
  title: string;
  author: string;
  box: string;
  format: string;
  price: number | null;
  sold_at: string;
  synced: number;
  sheet_row: string | null;
  source: string;
}

const SALE = "SELECT s.*, COALESCE(b.format, '') AS format FROM garage_sales s LEFT JOIN garage_books b ON b.id = s.book_id";

export const getSale = (id: number) => sqlite.prepare(`${SALE} WHERE s.id = ?`).get(id) as StoredSale | undefined;
export const unsyncedSales = () => sqlite.prepare(`${SALE} WHERE s.synced = 0 ORDER BY s.id`).all() as StoredSale[];

export function markSynced(done: { id: number; row: string | null }[]): void {
  const set = sqlite.prepare("UPDATE garage_sales SET synced = 1, sheet_row = ? WHERE id = ?");
  sqlite.transaction(() => done.forEach((d) => set.run(d.row, d.id)))();
}

// `returned` = the copy is back in the sheet, so the next sync adds it.
export function undoSale(id: number, returned = false): boolean {
  return sqlite.transaction(() => {
    const sale = sqlite.prepare("DELETE FROM garage_sales WHERE id = ? RETURNING book_id").get(id) as { book_id: number } | undefined;
    if (!sale) return false;
    if (!returned) sqlite.prepare("UPDATE garage_books SET sold = sold - 1 WHERE id = ? AND sold > 0").run(sale.book_id);
    return true;
  })();
}

export function setSize(ids: number[], size: BookSize): void {
  const set = sqlite.prepare("UPDATE garage_books SET size = ? WHERE id = ?");
  sqlite.transaction(() => ids.forEach((id) => set.run(size, id)))();
}
