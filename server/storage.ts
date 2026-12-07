import { pickupRequests, quickRequests } from "@shared/schema";
import type { PickupRequest, InsertPickupRequest, QuickRequest, InsertQuickRequest } from "@shared/schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";
import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";

// On Render, point DATABASE_PATH at the persistent disk (see render.yaml);
// the default local file is wiped on every deploy there.
const sqlite = new Database(process.env.DATABASE_PATH || "data.db");
sqlite.pragma("journal_mode = WAL");

// Bootstrap table if it doesn't exist (so we don't require running drizzle-kit push)
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS pickup_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    pickup_address TEXT NOT NULL,
    city TEXT NOT NULL,
    number_of_boxes TEXT NOT NULL,
    preferred_date TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    email_status TEXT NOT NULL DEFAULT 'pending'
  );

  CREATE TABLE IF NOT EXISTS quick_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    city TEXT NOT NULL,
    number_of_boxes TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    email_status TEXT NOT NULL DEFAULT 'pending'
  );

  CREATE TABLE IF NOT EXISTS inventory_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    whatnot_variant_id TEXT,
    ebay_item_id TEXT,
    amazon_sku TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS processed_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sync_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL,
    message TEXT NOT NULL,
    sku TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ebay_listings (
    item_id TEXT PRIMARY KEY,
    sku TEXT,
    title TEXT NOT NULL,
    isbn TEXT,
    price REAL NOT NULL,
    shipping REAL,
    quantity INTEGER NOT NULL DEFAULT 1,
    condition TEXT,
    image_url TEXT,
    url TEXT,
    details_fetched_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ebay_listings_isbn ON ebay_listings (isbn);
  CREATE INDEX IF NOT EXISTS ebay_listings_sku ON ebay_listings (sku);

  CREATE TABLE IF NOT EXISTS supplies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    reorder_at INTEGER NOT NULL DEFAULT 0,
    reorder_quantity INTEGER NOT NULL DEFAULT 1,
    used_per_order INTEGER NOT NULL DEFAULT 0,
    takes_turns INTEGER NOT NULL DEFAULT 0,
    supplier TEXT,
    product_url TEXT,
    unit_cost REAL,
    ordered_quantity INTEGER,
    ordered_at TEXT,
    alerted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS supply_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supply_id INTEGER NOT NULL,
    supply_name TEXT NOT NULL,
    change INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS listing_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    defaults TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS batch_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    sku TEXT NOT NULL,
    isbn13 TEXT NOT NULL,
    title TEXT NOT NULL,
    amazon TEXT,
    ebay_lowest REAL,
    on_ebay_already INTEGER NOT NULL DEFAULT 0,
    box TEXT NOT NULL DEFAULT '',
    label_printed_at TEXT,
    condition TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    quantity INTEGER NOT NULL DEFAULT 1,
    amazon_price REAL,
    ebay_price REAL,
    list_amazon INTEGER NOT NULL,
    list_ebay INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    amazon_result TEXT,
    ebay_result TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS batch_items_batch ON batch_items (batch_id);

  CREATE TABLE IF NOT EXISTS repricer_listings (
    sku TEXT PRIMARY KEY,
    asin TEXT NOT NULL,
    title TEXT NOT NULL,
    condition TEXT,
    price REAL NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    opened_at TEXT,
    first_price REAL,
    min_price REAL,
    max_price REAL,
    min_max_source TEXT,
    competitor_price REAL,
    competitor_label TEXT,
    competitors INTEGER,
    buy_box_price REAL,
    has_buy_box INTEGER NOT NULL DEFAULT 0,
    my_shipping REAL,
    target_price REAL,
    status TEXT,
    checked_at TEXT,
    changed_at TEXT,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS repricer_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL,
    title TEXT NOT NULL,
    old_price REAL NOT NULL,
    new_price REAL NOT NULL,
    competitor_price REAL,
    reason TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ebay_repricer (
    item_id TEXT PRIMARY KEY,
    min_price REAL,
    ebay_price REAL,
    ebay_label TEXT,
    ebay_url TEXT,
    amazon_price REAL,
    amazon_label TEXT,
    competitor_price REAL,
    target_price REAL,
    held INTEGER NOT NULL DEFAULT 0,
    status TEXT,
    checked_at TEXT,
    changed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ebay_repricer_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL,
    title TEXT NOT NULL,
    old_price REAL NOT NULL,
    new_price REAL NOT NULL,
    competitor_price REAL,
    reason TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Columns added after a table was first created, which CREATE TABLE IF NOT
// EXISTS leaves out of existing databases.
function addColumn(table: string, column: string, type: string) {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn("inventory_items", "amazon_sku", "TEXT");
addColumn("supplies", "takes_turns", "INTEGER NOT NULL DEFAULT 0");
addColumn("batch_items", "box", "TEXT NOT NULL DEFAULT ''");
addColumn("ebay_listings", "started_at", "TEXT");
addColumn("batch_items", "label_printed_at", "TEXT");
addColumn("pickup_requests", "photo", "TEXT");
addColumn("pickup_requests", "calendar_event_id", "TEXT");
addColumn("pickup_requests", "full_service", "INTEGER NOT NULL DEFAULT 0");
addColumn("pickup_requests", "custom_date", "INTEGER NOT NULL DEFAULT 0");
addColumn("ebay_repricer", "base_price", "REAL");
addColumn("repricer_listings", "amazon_min", "REAL");
addColumn("repricer_listings", "amazon_max", "REAL");

export const db = drizzle(sqlite);

export interface IStorage {
  createPickupRequest(req: InsertPickupRequest): Promise<PickupRequest>;
  listPickupRequests(): Promise<PickupRequest[]>;
  markEmailStatus(id: number, status: string): Promise<void>;
  listUpcomingPickupsMissingFromCalendar(today: string): Promise<PickupRequest[]>;
  listUpcomingPickupsOnCalendar(today: string): Promise<PickupRequest[]>;
  setCalendarEventId(id: number, eventId: string): Promise<void>;
  listPickupsOnDate(date: string): Promise<PickupRequest[]>;
  createQuickRequest(req: InsertQuickRequest): Promise<QuickRequest>;
  listQuickRequests(): Promise<QuickRequest[]>;
  markQuickRequestEmailStatus(id: number, status: string): Promise<void>;
}

export class DatabaseStorage implements IStorage {
  async createPickupRequest(req: InsertPickupRequest): Promise<PickupRequest> {
    return db.insert(pickupRequests).values(req).returning().get();
  }
  async listPickupRequests(): Promise<PickupRequest[]> {
    return db
      .select()
      .from(pickupRequests)
      .orderBy(desc(pickupRequests.createdAt))
      .all();
  }
  async markEmailStatus(id: number, status: string): Promise<void> {
    db.update(pickupRequests)
      .set({ emailStatus: status })
      .where(eq(pickupRequests.id, id))
      .run();
  }
  async listUpcomingPickupsMissingFromCalendar(today: string): Promise<PickupRequest[]> {
    return db
      .select()
      .from(pickupRequests)
      .where(
        and(
          isNull(pickupRequests.calendarEventId),
          gte(pickupRequests.preferredDate, today)
        )
      )
      .all();
  }
  async listUpcomingPickupsOnCalendar(today: string): Promise<PickupRequest[]> {
    return db
      .select()
      .from(pickupRequests)
      .where(
        and(
          isNotNull(pickupRequests.calendarEventId),
          gte(pickupRequests.preferredDate, today)
        )
      )
      .all();
  }
  async listPickupsOnDate(date: string): Promise<PickupRequest[]> {
    return db
      .select()
      .from(pickupRequests)
      .where(eq(pickupRequests.preferredDate, date))
      .orderBy(pickupRequests.id)
      .all();
  }
  async setCalendarEventId(id: number, eventId: string): Promise<void> {
    db.update(pickupRequests)
      .set({ calendarEventId: eventId })
      .where(eq(pickupRequests.id, id))
      .run();
  }
  async createQuickRequest(req: InsertQuickRequest): Promise<QuickRequest> {
    return db.insert(quickRequests).values(req).returning().get();
  }
  async listQuickRequests(): Promise<QuickRequest[]> {
    return db.select().from(quickRequests).orderBy(desc(quickRequests.createdAt)).all();
  }
  async markQuickRequestEmailStatus(id: number, status: string): Promise<void> {
    db.update(quickRequests).set({ emailStatus: status }).where(eq(quickRequests.id, id)).run();
  }
}

export const storage = new DatabaseStorage();
