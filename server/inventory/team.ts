// Who can use the admin pages. The owner signs in with ADMIN_KEY and can do
// everything; team members sign in with an email and password and reach only
// what the owner ticked. Both arrive in the same x-admin-key header, so every
// page works for either.
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Me, Member, Permission } from "@shared/selling";
import { sqlite } from "../storage";

const SESSION_DAYS = 30;
const TOKEN_PREFIX = "lmbs_";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      actor?: Me;
    }
  }
}

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function sameText(a: string, b: string): boolean {
  // Hashed first, so neither length nor content shows in the timing.
  return crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  return `${salt.toString("hex")}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
}

function passwordMatches(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(crypto.scryptSync(password, Buffer.from(salt, "hex"), 64), Buffer.from(hash, "hex"));
}

// ---- What each address needs -----------------------------------------------------

// First match wins. "any" is every signed-in person; anything not listed is
// for the owner only, so a new page is closed until it's added here.
const RULES: [RegExp, Permission[] | "any", string?][] = [
  [/^\/api\/team\/me$/, "any"],
  [/^\/api\/selling\/basics$/, "any", "GET"],
  [/^\/api\/selling\/presets$/, ["list"]],
  [/^\/api\/scan\/(listings|lookup\/)/, ["scan", "list"], "GET"],
  [/^\/api\/scout\/triggers$/, ["scan"], "GET"],
  [/^\/api\/scout\/(books|summary)/, ["scan"]],
  [/^\/api\/scout\/to-batch$/, ["list"]],
  [/^\/api\/batches/, ["list"]],
  [/^\/api\/batch-items/, ["list"]],
  [/^\/api\/note-phrases$/, ["list"], "GET"],
  [/^\/api\/inventory\/listings\/.*(price|match)$/, ["pricing"]],
  [/^\/api\/inventory\/bulk\/(price|min)$/, ["pricing"]],
  [/^\/api\/inventory\/bulk\/(list|whatnot)$/, ["inventory"]],
  [/^\/api\/inventory\/bulk/, ["inventory", "pricing"]],
  [/^\/api\/inventory\/ebay/, []],
  [/^\/api\/inventory\/whatnot/, ["inventory"]],
  [/^\/api\/inventory/, ["inventory"]],
  [/^\/api\/supplies/, ["inventory"]],
  [/^\/api\/finder/, ["inventory"]],
  [/^\/api\/stock/, ["inventory", "shipments"]],
  // Spends money, so it's its own permission. Any case, as Express matches.
  [/^\/api\/orders\/[^/]+\/label/i, ["labels"]],
  [/^\/api\/orders/, ["orders"]],
  [/^\/api\/amazon\/returns/, ["orders"]],
  [/^\/api\/fba\/settings$/, ["shipments"], "GET"],
  [/^\/api\/fba\/shipments/, ["shipments"]],
  [/^\/api\/(repricer|ebay-repricer)/, ["pricing"]],
  [/^\/api\/(money|refunds)/, ["money"]],
  [/^\/api\/profit/, ["money"]],
  [/^\/api\/goodwill/, ["scan"]],
  [/^\/api\/dashboard$/, ["money"]],
];

export function allowed(me: Me, method: string, path: string): boolean {
  if (me.owner) return true;
  const rule = RULES.find(([re, , m]) => re.test(path) && (!m || m === method));
  if (!rule) return false;
  return rule[1] === "any" || rule[1].some((p) => me.permissions.includes(p));
}

interface MemberRow {
  id: number;
  name: string;
  email: string;
  password: string;
  permissions: string;
  active: number;
  last_seen_at: string | null;
}

export function identify(key: string): Me | null {
  const expected = process.env.ADMIN_KEY;
  if (expected && key && sameText(key, expected)) return { owner: true, name: "Owner", permissions: [] };
  if (!key.startsWith(TOKEN_PREFIX)) return null;
  const row = sqlite
    .prepare(
      `SELECT m.* FROM team_sessions s JOIN team_members m ON m.id = s.member_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND m.active = 1`,
    )
    .get(sha(key), new Date().toISOString()) as MemberRow | undefined;
  if (!row) return null;
  // Once an hour is close enough, and saves a write on every request.
  if (!row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > 3_600_000) {
    sqlite.prepare("UPDATE team_members SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
  }
  return { owner: false, name: row.name, permissions: JSON.parse(row.permissions) };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const me = identify(req.header("x-admin-key") || "");
  if (!me) return res.status(401).json({ error: "unauthorized" });
  if (!allowed(me, req.method, req.path)) {
    return res.status(403).json({ error: "Your login doesn't cover this. Ask the owner to turn it on." });
  }
  req.actor = me;
  next();
}

export function requireOwner(req: Request, res: Response, next: NextFunction) {
  requireAdmin(req, res, () => {
    if (!req.actor?.owner) return res.status(403).json({ error: "Only the owner can do this" });
    next();
  });
}

// ---- Signing in ----------------------------------------------------------------------

const failures = new Map<string, number[]>();
const FAIL_WINDOW = 15 * 60_000;

export class TeamError extends Error {}

export function signIn(email: string, password: string, ip: string): { token: string; me: Me } {
  const now = Date.now();
  const keys = [`e:${email.trim().toLowerCase()}`, `i:${ip}`];
  const recent = (k: string) => (failures.get(k) ?? []).filter((t) => now - t < FAIL_WINDOW);
  if (recent(keys[0]).length >= 8 || recent(keys[1]).length >= 20) {
    throw new TeamError("Too many tries. Wait 15 minutes, then try again.");
  }
  const row = sqlite.prepare("SELECT * FROM team_members WHERE email = ?").get(email.trim().toLowerCase()) as MemberRow | undefined;
  // Always checks a hash, so a wrong email takes as long as a wrong password.
  const ok = passwordMatches(password, row?.password ?? DUMMY_HASH);
  if (!row || !ok || !row.active) {
    if (failures.size > 5000) failures.clear();
    for (const k of keys) failures.set(k, [...recent(k), now]);
    throw new TeamError("That email and password don't match");
  }
  failures.delete(keys[0]);
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
  sqlite.prepare("DELETE FROM team_sessions WHERE expires_at < ?").run(new Date().toISOString());
  sqlite
    .prepare("INSERT INTO team_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)")
    .run(sha(token), row.id, new Date(now + SESSION_DAYS * 86_400_000).toISOString());
  return { token, me: { owner: false, name: row.name, permissions: JSON.parse(row.permissions) } };
}
const DUMMY_HASH = hashPassword(crypto.randomUUID());

export function signOut(key: string): void {
  sqlite.prepare("DELETE FROM team_sessions WHERE token_hash = ?").run(sha(key));
}

// ---- Managing members -------------------------------------------------------------------

export function listMembers(): Member[] {
  return (sqlite.prepare("SELECT * FROM team_members ORDER BY name").all() as MemberRow[]).map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    permissions: JSON.parse(r.permissions),
    active: Boolean(r.active),
    lastSeenAt: r.last_seen_at,
  }));
}

type MemberInput = Omit<Member, "id" | "lastSeenAt">;

function emailTaken(email: string, except = 0): boolean {
  return Boolean(sqlite.prepare("SELECT 1 FROM team_members WHERE email = ? AND id != ?").get(email, except));
}

export function addMember(m: MemberInput, password: string): void {
  if (emailTaken(m.email)) throw new TeamError("Someone already uses that email");
  sqlite
    .prepare("INSERT INTO team_members (name, email, password, permissions, active) VALUES (?, ?, ?, ?, ?)")
    .run(m.name, m.email, hashPassword(password), JSON.stringify(m.permissions), m.active ? 1 : 0);
}

export function updateMember(id: number, m: MemberInput, password?: string): void {
  if (emailTaken(m.email, id)) throw new TeamError("Someone already uses that email");
  sqlite
    .prepare("UPDATE team_members SET name = ?, email = ?, permissions = ?, active = ? WHERE id = ?")
    .run(m.name, m.email, JSON.stringify(m.permissions), m.active ? 1 : 0, id);
  if (password) sqlite.prepare("UPDATE team_members SET password = ? WHERE id = ?").run(hashPassword(password), id);
  // A new password or a switched-off login signs them out everywhere.
  if (password || !m.active) sqlite.prepare("DELETE FROM team_sessions WHERE member_id = ?").run(id);
}

export function removeMember(id: number): void {
  sqlite.prepare("DELETE FROM team_sessions WHERE member_id = ?").run(id);
  sqlite.prepare("DELETE FROM team_members WHERE id = ?").run(id);
}

// ---- API keys (read-only access to batches for your own tools) ------------------------------

export interface ApiKey {
  id: number;
  name: string;
  ending: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function listApiKeys(): ApiKey[] {
  return sqlite
    .prepare("SELECT id, name, ending, created_at AS createdAt, last_used_at AS lastUsedAt FROM api_keys ORDER BY id")
    .all() as ApiKey[];
}

// The key itself is shown once and never stored.
export function createApiKey(name: string): string {
  const key = `lmbk_${crypto.randomBytes(24).toString("base64url")}`;
  sqlite
    .prepare("INSERT INTO api_keys (name, key_hash, ending, created_at) VALUES (?, ?, ?, ?)")
    .run(name, sha(key), key.slice(-4), new Date().toISOString());
  return key;
}

export function deleteApiKey(id: number): void {
  sqlite.prepare("DELETE FROM api_keys WHERE id = ?").run(id);
}

const apiHits = new Map<string, number[]>();

export function requireApiKey(req: Request, res: Response, next: NextFunction) {
  const key = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const hash = sha(key);
  if (!key || !sqlite.prepare("SELECT 1 FROM api_keys WHERE key_hash = ?").get(hash)) {
    return res.status(401).json({ error: "Send a valid key as: Authorization: Bearer <key>" });
  }
  const now = Date.now();
  const hits = (apiHits.get(hash) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= 60) return res.status(429).json({ error: "Limit is 60 requests a minute" });
  apiHits.set(hash, [...hits, now]);
  sqlite.prepare("UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?").run(new Date().toISOString(), hash);
  next();
}
