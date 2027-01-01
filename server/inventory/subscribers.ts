import crypto from "node:crypto";
import type { Express } from "express";
import { signupSchema, SIGNUP_CONSENT, unsubscribeSchema } from "@shared/shop";
import { sqlite } from "../storage";
import { requireOwner } from "./team";

// The shop's "Get new arrivals" list. This only keeps the list: nothing here sends
// email. Every address has its own unsubscribe link, which any email to it must carry.

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS shop_subscribers (
    email TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,      -- in the unsubscribe link
    consent TEXT NOT NULL,           -- the words next to the form when they signed up
    signed_up_at TEXT NOT NULL,
    left_at TEXT
  );
`);

const SITE = (process.env.SITE_URL || "https://lastmilebooks.com").replace(/\/$/, "");

export function registerSubscriberRoutes(app: Express): void {
  const tries = new Map<string, number[]>();
  app.post("/api/shop/signup", (req, res) => {
    const body = signupSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "That doesn't look like an email address. Please check it." });
    // Hidden "website" field: people never fill it in, bots often do.
    if (body.data.website?.trim()) return res.json({ ok: true });
    const ip = (req.header("x-forwarded-for") || "").split(",")[0].trim() || req.ip || "unknown";
    const now = Date.now();
    tries.forEach((times, who) => { if (now - times[times.length - 1] > 3_600_000) tries.delete(who); });
    const recent = (tries.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= 5) return res.status(429).json({ error: "That's a lot of tries. Please wait an hour." });
    tries.set(ip, [...recent, now]);
    // Signing up again after leaving counts as a new yes. The answer never says who was already on the list.
    sqlite
      .prepare(
        `INSERT INTO shop_subscribers (email, token, consent, signed_up_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (email) DO UPDATE SET consent = excluded.consent, signed_up_at = excluded.signed_up_at, left_at = NULL WHERE left_at IS NOT NULL`,
      )
      .run(body.data.email, crypto.randomBytes(18).toString("base64url"), SIGNUP_CONSENT, new Date().toISOString());
    res.json({ ok: true });
  });

  // By the link in an email, or by typing the address on the page.
  app.post("/api/shop/unsubscribe", (req, res) => {
    const body = unsubscribeSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "That doesn't look like an email address. Please check it." });
    const by = "token" in body.data ? "token" : "email";
    const value = "token" in body.data ? body.data.token : body.data.email;
    sqlite.prepare(`UPDATE shop_subscribers SET left_at = ? WHERE ${by} = ? AND left_at IS NULL`).run(new Date().toISOString(), value);
    res.json({ ok: true });
  });

  app.get("/api/shop/subscribers", requireOwner, (_req, res) => {
    const rows = sqlite.prepare("SELECT email, token, signed_up_at FROM shop_subscribers WHERE left_at IS NULL ORDER BY signed_up_at DESC").all() as { email: string; token: string; signed_up_at: string }[];
    res.json(rows.map((r) => ({ email: r.email, signedUpAt: r.signed_up_at, unsubscribe: `${SITE}/shop/unsubscribe/${r.token}` })));
  });
}
