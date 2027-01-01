import crypto from "node:crypto";
import type { Express } from "express";
import { visitSchema, type VisitCounts } from "@shared/shop";
import { sqlite } from "../storage";
import { requireOwner } from "./team";

// How many people open the shop, and what sent them. One row per visitor per day.
// No cookie and no address is kept: a visitor is a scrambled code made with a secret
// that is replaced every day, so nobody can be followed from one day to the next.
// The page (client/src/lib/visit.ts) leaves out our own devices and anyone who never
// touches it; known bots are also turned away here.

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS shop_visits (
    day TEXT NOT NULL,               -- Pacific, YYYY-MM-DD
    visitor TEXT NOT NULL,
    source TEXT NOT NULL,            -- what sent them first that day
    PRIMARY KEY (day, visitor)
  );
  CREATE TABLE IF NOT EXISTS shop_visit_secret (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    day TEXT NOT NULL,
    secret TEXT NOT NULL,
    started TEXT NOT NULL            -- the first day anything was counted
  );
`);

// "Cubot" is a phone brand.
const BOT = /(?<!cu)bot|crawl|spider|slurp|headless|lighthouse|facebookexternalhit|preview|monitor|curl|wget|python|node-fetch/i;
// New visitors one internet address can add in a day, so a script can't run the count up.
const PER_ADDRESS = 20;

const pacificDay = (daysAgo = 0) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  return new Date(Date.parse(`${today}T12:00:00Z`) - daysAgo * 86_400_000).toISOString().slice(0, 10);
};

function secretFor(day: string): string {
  sqlite
    .prepare(
      `INSERT INTO shop_visit_secret (id, day, secret, started) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET day = excluded.day, secret = excluded.secret WHERE day <> excluded.day`,
    )
    .run(day, crypto.randomBytes(32).toString("hex"), day);
  return (sqlite.prepare("SELECT secret FROM shop_visit_secret").get() as { secret: string }).secret;
}

export function registerVisitRoutes(app: Express): void {
  secretFor(pacificDay());
  let added = { day: "", by: new Map<string, number>() };

  app.post("/api/shop/visit", (req, res) => {
    const body = visitSchema.safeParse(req.body);
    const agent = req.header("user-agent") || "";
    res.status(204).end();
    if (!body.success || !agent || BOT.test(agent)) return;
    const day = pacificDay();
    if (added.day !== day) added = { day, by: new Map() };
    const ip = (req.header("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
    if ((added.by.get(ip) ?? 0) >= PER_ADDRESS) return;
    const visitor = crypto.createHmac("sha256", secretFor(day)).update(`${ip}\n${agent}`).digest("base64url").slice(0, 22);
    const { changes } = sqlite.prepare("INSERT OR IGNORE INTO shop_visits (day, visitor, source) VALUES (?, ?, ?)").run(day, visitor, body.data.source);
    if (changes) added.by.set(ip, (added.by.get(ip) ?? 0) + 1);
  });

  app.get("/api/shop/visits", requireOwner, (_req, res) => {
    const since = (day: string) => (sqlite.prepare("SELECT COUNT(*) AS n FROM shop_visits WHERE day >= ?").get(day) as { n: number }).n;
    const counts: VisitCounts = {
      started: (sqlite.prepare("SELECT started FROM shop_visit_secret").get() as { started: string }).started,
      today: since(pacificDay()),
      week: since(pacificDay(6)),
      month: since(pacificDay(29)),
      sources: sqlite
        .prepare("SELECT source, COUNT(*) AS visitors FROM shop_visits WHERE day >= ? GROUP BY source ORDER BY visitors DESC, source LIMIT 8")
        .all(pacificDay(29)) as VisitCounts["sources"],
    };
    res.json(counts);
  });
}
