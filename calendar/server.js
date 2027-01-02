// A private calendar with its own sign-in. It runs as its own process beside the site (see server/privateCalendar.ts) and shares nothing with it but the disk.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { makeGoogle } from './google.js';
import { shopKey, readFile, fromPlaid, guess as guessCat } from './money.js';
import { makePlaid } from './plaid.js';
import { addDays, dayOf, span, isDate, isTime } from './dates.js';

const google = makeGoogle(process.env), plaid = makePlaid(process.env), DATA = process.env.DATA_DIR || './data', PUB = path.join(import.meta.dirname, 'public');
const PROD = process.env.NODE_ENV === 'production', COOKIE = PROD ? '__Host-cal' : 'cal', YEAR = 365 * 864e5;
const PHOTOS = path.join(DATA, 'photos'), MAX_PHOTO = 8e6, MAX_TOTAL = 3e8, SPARE = 2e8; // the disk is shared with the site, so leave it plenty
fs.mkdirSync(PHOTOS, { recursive: true });
const db = new Database(path.join(DATA, 'calendar.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, pass TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user INTEGER NOT NULL, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chores(id TEXT PRIMARY KEY, title TEXT NOT NULL, who INTEGER NOT NULL, days TEXT NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done(chore TEXT NOT NULL REFERENCES chores(id) ON DELETE CASCADE, day TEXT NOT NULL, who INTEGER NOT NULL, PRIMARY KEY(chore, day));
CREATE TABLE IF NOT EXISTS habits(id TEXT PRIMARY KEY, title TEXT NOT NULL, who INTEGER NOT NULL, per INTEGER NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kept(habit TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE, day TEXT NOT NULL, who INTEGER NOT NULL, PRIMARY KEY(habit, who, day));
CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY, title TEXT NOT NULL, who INTEGER NOT NULL, target INTEGER NOT NULL, n INTEGER NOT NULL, unit TEXT NOT NULL, due TEXT NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meals(day TEXT PRIMARY KEY, title TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS recipes(id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, items TEXT NOT NULL, notes TEXT NOT NULL, link TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groceries(id TEXT PRIMARY KEY, title TEXT NOT NULL, got INTEGER NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS countdowns(id TEXT PRIMARY KEY, title TEXT NOT NULL, day TEXT NOT NULL, yearly INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY, title TEXT NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS budgets(id TEXT PRIMARY KEY, book INTEGER NOT NULL, title TEXT NOT NULL, cents INTEGER NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS spending(id TEXT PRIMARY KEY, book INTEGER NOT NULL, cat TEXT REFERENCES budgets(id) ON DELETE SET NULL, cents INTEGER NOT NULL, note TEXT NOT NULL, day TEXT NOT NULL, who INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bills(id TEXT PRIMARY KEY, book INTEGER NOT NULL, title TEXT NOT NULL, cents INTEGER NOT NULL, cat TEXT REFERENCES budgets(id) ON DELETE SET NULL, day INTEGER NOT NULL, who INTEGER NOT NULL, store TEXT NOT NULL, last TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stores(book INTEGER NOT NULL, k TEXT NOT NULL, cat TEXT NOT NULL REFERENCES budgets(id) ON DELETE CASCADE, PRIMARY KEY(book, k));
CREATE TABLE IF NOT EXISTS banks(id TEXT PRIMARY KEY, token TEXT NOT NULL, name TEXT NOT NULL, inst TEXT NOT NULL, who INTEGER NOT NULL, book INTEGER NOT NULL, cursor TEXT NOT NULL, seen INTEGER NOT NULL, ready INTEGER NOT NULL, err TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accts(id TEXT PRIMARY KEY, bank TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE, name TEXT NOT NULL, mask TEXT NOT NULL, book INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS links(token TEXT PRIMARY KEY, who INTEGER NOT NULL, book INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gone(ref TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, cap TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL);`);
// per is how many times a week a chore is due on whichever days suit, or 0 when it has set days.
if (!db.pragma('table_info(chores)').some(c => c.name === 'per')) db.exec('ALTER TABLE chores ADD COLUMN per INTEGER NOT NULL DEFAULT 0');
// src is where an entry came from: '' typed in, bank (Plaid), file or bill. store is the name the bank gave, ref is the bank's record of it (p: from Plaid, f: from a download), and acct is the linked account.
if (!db.pragma('table_info(recipes)').some(c => c.name === 'mins')) db.exec('ALTER TABLE recipes ADD COLUMN mins INTEGER NOT NULL DEFAULT 0');
for (const c of ['by', 'link']) if (!db.pragma('table_info(photos)').some(x => x.name === c)) db.exec(`ALTER TABLE photos ADD COLUMN "${c}" TEXT NOT NULL DEFAULT ''`);
for (const c of ['src', 'store', 'ref', 'acct']) if (!db.pragma('table_info(spending)').some(x => x.name === c)) db.exec(`ALTER TABLE spending ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
const all = (q, ...a) => db.prepare(q).all(...a), one = (q, ...a) => db.prepare(q).get(...a), run = (q, ...a) => db.prepare(q).run(...a);
const id = () => crypto.randomBytes(9).toString('base64url'), sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DEFAULTS = { names: ['', ''], cols: [0, 1, 2], look: 'auto', idle: 5, sleep: ['20:30', '07:00'], photo: true, wx: true, place: null, tz: 'America/Los_Angeles', cals: [] };
const conf = () => { const r = one("SELECT v FROM settings WHERE k='main'"); return { ...DEFAULTS, ...(r ? JSON.parse(r.v) : {}) }; };
const setConf = c => run("INSERT INTO settings VALUES('main',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify(c));

class Bad extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const need = (ok, msg, code = 400) => { if (!ok) throw new Bad(code, msg); };
const text = (v, max, what, empty = false) => { need(typeof v === 'string', `${what} is missing.`); v = v.trim(); need((empty || v) && v.length <= max, `${what} must be ${empty ? 'at most' : '1 to'} ${max} characters.`); return v; };
const whole = (v, lo, hi, what) => { need(Number.isInteger(v) && v >= lo && v <= hi, `${what} is not valid.`); return v; };

/* passwords and sessions */
const scrypt = promisify(crypto.scrypt), OPT = { N: 32768, r: 8, p: 1, maxmem: 1e8 };
const hash = async p => { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + (await scrypt(p, s, 32, OPT)).toString('hex'); };
const DUMMY = await hash(id());
const check = async (p, h) => { const [s, k] = h.split(':'); return crypto.timingSafeEqual(await scrypt(p, Buffer.from(s, 'hex'), 32, OPT), Buffer.from(k, 'hex')); };
const passOk = p => { need(typeof p === 'string' && p.length >= 10 && p.length <= 200, 'Passwords need at least 10 characters.'); return p; };
const fails = new Map();   // name -> times of recent wrong guesses, counted before the check so parallel guesses can't slip past
const guess = (k, max) => { const t = Date.now(), l = (fails.get(k) || []).filter(x => t - x < 9e5); need(l.length < max, 'Too many tries. Wait 15 minutes and try again.', 429); l.push(t); fails.set(k, l); };
const cookie = (v, age) => `${COOKIE}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${PROD ? '; Secure' : ''}`;
const newSession = (res, user) => { const t = crypto.randomBytes(32).toString('base64url'); run('INSERT INTO sessions VALUES(?,?,?)', sha(t), user, Date.now()); run('DELETE FROM sessions WHERE seen<?', Date.now() - YEAR); res.setHeader('Set-Cookie', cookie(t, YEAR / 1000)); };
const tokenOf = req => (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
function session(req, res) {
  const t = tokenOf(req); if (!t) return null;
  const s = one('SELECT * FROM sessions WHERE hash=?', sha(t)); if (!s || Date.now() - s.seen > YEAR) return null;
  if (Date.now() - s.seen > 864e5) { run('UPDATE sessions SET seen=? WHERE hash=?', Date.now(), s.hash); res.setHeader('Set-Cookie', cookie(t, YEAR / 1000)); }
  return s;
}

/* live updates */
const live = new Map(); let version = Date.now();
const bump = () => { version++; for (const [r] of live) r.write(`data: ${version}\n\n`); };
setInterval(() => { for (const [r] of live) r.write(': hi\n\n'); }, 25000).unref();
const hangUp = keep => { for (const [r, h] of live) if (h !== keep) { r.end(); live.delete(r); } };

/* events kept here, for anyone without a Google calendar connected */
function localEvents(from, to) {
  const out = [];
  for (const r of all('SELECT * FROM events')) {
    const e = JSON.parse(r.v), days = e.days || 0;
    for (let d = e.rep ? addDays(from, -days) : e.date; d <= to; d = addDays(d, 1)) {
      const hit = d === e.date || d > e.date && (e.rep === 'weekly' && dayOf(d) === dayOf(e.date) || e.rep === 'monthly' && d.slice(8) === e.date.slice(8));
      if (hit && !e.skip?.includes(d) && addDays(d, days) >= from) out.push({ src: 'local', id: r.id, who: e.who, title: e.title, where: e.where, all: e.all, start: e.start, end: e.end, rep: e.rep, date: d, endDate: addDays(d, days) });
      if (!e.rep) break;
    }
  }
  return out;
}
function eventIn(b) {
  const e = { title: text(b.title, 200, 'The name'), where: text(b.where ?? '', 200, 'The place', true), who: whole(b.who, 0, 2, 'Who'), all: !!b.all, rep: b.rep || '', date: b.date, endDate: b.endDate || b.date, start: '', end: '' };
  need(isDate(e.date) && isDate(e.endDate) && e.endDate >= e.date && span(e.date, e.endDate) <= 60, 'Check the days.');
  need(['', 'weekly', 'monthly'].includes(e.rep), 'Repeat is not valid.');
  if (!e.all) { need(isTime(b.start) && isTime(b.end) && (e.endDate > e.date || b.end > b.start), 'The end time must be after the start.'); e.start = b.start; e.end = b.end; }
  return e;
}
const store = e => ({ title: e.title, where: e.where, who: e.who, all: e.all, rep: e.rep, date: e.date, days: span(e.date, e.endDate), start: e.start, end: e.end });
const addLocal = e => run('INSERT INTO events VALUES(?,?)', id(), JSON.stringify(store(e)));
const writable = async (c, who) => { for (const x of c.cals) if (x.who === who && await google.writable(x.id)) return x; };
const create = async (e, c) => { const cal = await writable(c, e.who); if (cal) await google.insert(cal.id, e, c.tz); else addLocal(e); };
const getLocal = i => { const r = one('SELECT v FROM events WHERE id=?', String(i)); need(r, 'That event is gone. Someone may have deleted it.', 404); return JSON.parse(r.v); };
const putLocal = (i, e) => run('UPDATE events SET v=? WHERE id=?', JSON.stringify(e), i);

async function saveEvent(b, c) {
  const e = eventIn(b), o = b.old; if (!o) return create(e, c);
  need(isDate(o.date), 'That event is not valid.'); const series = o.scope === 'all';
  if (o.src === 'google') {
    const cal = c.cals.find(x => x.id === o.cal); need(cal, 'That calendar is no longer connected.', 404);
    const to = e.who === cal.who ? cal : await writable(c, e.who);
    need(to, 'Connect a Google calendar for them first, or make a new event.'); need(to === cal || series || !o.series, 'To give a repeating event to someone else, choose "Every one".');
    return google.update(cal.id, to.id, o, e, c.tz);
  }
  const x = getLocal(o.id);
  if (x.rep && !series) { await create({ ...e, rep: '' }, c); return putLocal(o.id, { ...x, skip: [...(x.skip || []), o.date] }); }
  const n = store(e);
  if (x.rep) { const by = span(o.date, e.date); n.date = addDays(x.date, by); n.rep = x.rep; n.skip = (x.skip || []).map(d => addDays(d, by)); }
  putLocal(o.id, n);
}
async function dropEvent(o, c) {
  need(isDate(o.date), 'That event is not valid.');
  if (o.src === 'google') { need(c.cals.some(x => x.id === o.cal), 'That calendar is no longer connected.', 404); return google.remove(o.cal, o.scope === 'all' && o.series || o.id); }
  const x = getLocal(o.id); if (x.rep && o.scope !== 'all') putLocal(o.id, { ...x, skip: [...(x.skip || []), o.date] }); else run('DELETE FROM events WHERE id=?', String(o.id));
}

/* habits: per is how many days a week, and 7 means every day. A habit for both has separate ticks for each person. */
const todayIn = tz => new Date().toLocaleDateString('en-CA', { timeZone: tz });
// Days in a row for an everyday habit, otherwise weeks in a row that reached the target. Today, or this week, can't break a run until it is over.
function streak(days, per, t) {
  let n = 0;
  if (per === 7) { for (let d = days.has(t) ? t : addDays(t, -1); days.has(d); d = addDays(d, -1)) n++; return n; }
  const met = s => [0, 1, 2, 3, 4, 5, 6].filter(i => days.has(addDays(s, i))).length >= per, s = addDays(t, -dayOf(t));
  if (met(s)) n++; for (let w = addDays(s, -7); met(w); w = addDays(w, -7)) n++; return n;
}
function habits(t) {
  const since = addDays(t, -8);
  return all('SELECT * FROM habits ORDER BY pos').map(h => {
    const by = [0, 1].map(w => h.who === w || h.who === 2 ? new Set(all('SELECT day FROM kept WHERE habit=? AND who=?', h.id, w).map(x => x.day)) : null);
    return { id: h.id, title: h.title, who: h.who, per: h.per, done: by.map(s => s ? [...s].filter(d => d >= since) : []), run: by.map(s => s ? streak(s, h.per, t) : 0) };
  });
}
/* dinners and groceries */
// Adding something already on the list doesn't list it twice, and puts it back if it was checked off.
function addGroceries(list) {
  need(Array.isArray(list) && list.length <= 50, 'That is too many at once.'); const l = list.map(x => text(x, 80, 'Each item'));
  need(one('SELECT count(*) n FROM groceries').n + l.length <= 300, 'The list is full. Clear the checked items first.');
  // "Rice (2 lb)" is the same item as "Rice", unless both are still to buy with different amounts
  const bare = t => t.toLowerCase().replace(/ \([^()]*\)$/, '');
  for (const x of l) {
    const k = all('SELECT id,title,got FROM groceries'), had = k.find(y => y.title.toLowerCase() === x.toLowerCase()) || k.find(y => bare(y.title) === bare(x) && (y.got || bare(y.title) === y.title.toLowerCase() || bare(x) === x.toLowerCase()));
    if (had) run('UPDATE groceries SET got=0, title=? WHERE id=?', had.title.toLowerCase() === x.toLowerCase() ? had.title : had.got || bare(had.title) === had.title.toLowerCase() && bare(x) !== x.toLowerCase() ? x : had.title, had.id); else run('INSERT INTO groceries SELECT ?,?,0,coalesce(max(pos),0)+1 FROM groceries', id(), x);
  }
}
const saveMeal = db.transaction(b => { need(isDate(b.day), 'That day is not valid.'); const t = text(b.title, 120, 'Dinner', true); if (t) run('INSERT INTO meals VALUES(?,?) ON CONFLICT(day) DO UPDATE SET title=excluded.title', b.day, t); else run('DELETE FROM meals WHERE day=?', b.day); addGroceries(b.buy ?? []); });
// The last full week, Sunday to Saturday. Each row is one number per person.
function recap(t) {
  const from = addDays(t, -dayOf(t) - 7), to = addDays(from, 6), list = all('SELECT id,who,per FROM habits'), kept = (h, w) => one('SELECT count(*) n FROM kept WHERE habit=? AND who=? AND day>=? AND day<=?', h, w, from, to).n;
  return { from, to, chores: [0, 1].map(w => one('SELECT count(*) n FROM done WHERE who=? AND day>=? AND day<=?', w, from, to).n),
    habits: [0, 1].map(w => list.filter(h => h.who === w || h.who === 2).reduce((a, h) => [a[0] + Math.min(h.per, kept(h.id, w)), a[1] + h.per], [0, 0])),
    spent: one('SELECT coalesce(sum(cents),0) n FROM spending WHERE book=0 AND day>=? AND day<=?', from, to).n, top: all('SELECT b.title,sum(s.cents) cents FROM spending s JOIN budgets b ON b.id=s.cat WHERE s.book=0 AND s.day>=? AND s.day<=? GROUP BY b.id HAVING sum(s.cents)>0 ORDER BY 2 DESC LIMIT 3', from, to) };
}
async function state(q, me) {
  const from = q.get('from'), to = q.get('to'); need(isDate(from) && isDate(to) && from <= to && span(from, to) < 100, 'Those dates are not valid.');
  const month = q.get('month') || ''; need(!month || isDate(month + '-01'), 'That month is not valid.');
  const c = conf(), g = await google.list(c.cals, from, to, c.tz), t = todayIn(c.tz);
  payBills(t);
  const since = addDays(new Date().toISOString().slice(0, 10), -40), ticks = {};
  for (const d of all('SELECT * FROM done WHERE day>=?', since)) (ticks[d.chore] ||= {})[d.day] = d.who;
  return { ...c, version, me, google: google.email(), cals: g.cals, events: [...localEvents(from, to), ...g.events],
    chores: all('SELECT * FROM chores ORDER BY pos').map(x => ({ id: x.id, title: x.title, who: x.who, days: JSON.parse(x.days), per: x.per, done: ticks[x.id] || {} })),
    habits: habits(t), goals: all('SELECT id,title,who,target,n,unit,due FROM goals ORDER BY pos'),
    meals: Object.fromEntries(all('SELECT * FROM meals WHERE day>=? AND day<=?', addDays(t, -1), addDays(t, 14)).map(x => [x.day, x.title])), past: all('SELECT title FROM meals GROUP BY lower(title) ORDER BY max(day) DESC LIMIT 10').map(x => x.title), groceries: all('SELECT id,title,got FROM groceries ORDER BY pos'),
    money: [0, 1].map(k => ({ total: one('SELECT CASE WHEN min(cents)>0 THEN sum(cents) ELSE 0 END n FROM budgets WHERE book=?', k).n, spent: one('SELECT coalesce(sum(cents),0) n FROM spending WHERE book=? AND day>=? AND day<=?', k, t.slice(0, 8) + '01', t.slice(0, 8) + '31').n, sort: one("SELECT count(*) n FROM spending WHERE book=? AND cat IS NULL AND src<>'' AND day>=?", k, t.slice(0, 8) + '01').n })), // 0 is the household, 1 the business
    recap: recap(t), recipes: all('SELECT id,title,kind,mins FROM recipes ORDER BY title COLLATE NOCASE'), rules: all('SELECT id,title FROM rules ORDER BY pos'),
    countdowns: all('SELECT id,title,day,yearly FROM countdowns WHERE yearly=1 OR day>=?', t), ...(month ? { month, budgets: all('SELECT id,book,title,cents FROM budgets ORDER BY pos'), bills: all('SELECT id,book,title,cents,cat,day,who FROM bills ORDER BY day,title'), usual: usual(t), bank: { on: plaid.on, left: Math.max(0, 10 - (conf().linked || 0)), banks: all('SELECT id,name,who,seen,ready,err FROM banks ORDER BY at').map(b => ({ ...b, accts: all('SELECT id,name,mask,book FROM accts WHERE bank=? ORDER BY name', b.id) })) }, spending: all('SELECT id,book,cat,cents,note,day,who,src,store FROM spending WHERE day>=? AND day<=? ORDER BY day DESC,at DESC', month + '-01', month + '-31') } : {}),
    photos: all('SELECT id,cap,"by",link FROM photos ORDER BY at,id').map(p => ({ id: p.id, cap: p.cap, by: p.by, link: p.link, src: '/photo/' + p.id })) };
}
const choreIn = b => {
  const per = whole(b.per ?? 0, 0, 6, 'How often'), days = per ? [] : b.days; need(per || Array.isArray(days) && days.length && days.every(d => Number.isInteger(d) && d >= 0 && d < 7), 'Pick at least one day.');
  return [text(b.title, 120, 'The chore'), whole(b.who, 0, 2, 'Who'), JSON.stringify([...new Set(days)].sort()), per];
};
const habitIn = b => [text(b.title, 120, 'The habit'), whole(b.who, 0, 2, 'Who'), whole(b.per, 1, 7, 'How often')];
const goalIn = b => { const target = whole(b.target, 1, 1e7, 'The target'); need(b.due === '' || isDate(b.due), 'The date is not valid.'); return [text(b.title, 120, 'The goal'), whole(b.who, 0, 2, 'Who'), target, whole(b.n, 0, target, 'The amount done so far'), text(b.unit ?? '', 20, 'The unit', true), b.due]; };
const upsert = (t, cols, v, i, gone) => { if (i) need(run(`UPDATE ${t} SET ${cols.map(c => c + '=?').join(',')} WHERE id=?`, ...v, String(i)).changes, gone, 404); else run(`INSERT INTO ${t}(id,${cols.join(',')}) VALUES(?${',?'.repeat(cols.length)})`, id(), ...v); };
function spendIn(b) {
  const cat = b.cat || null, book = whole(b.book, 0, 1, 'Which budget'); need(isDate(b.day), 'That day is not valid.'); need(!cat || one('SELECT 1 FROM budgets WHERE id=? AND book=?', String(cat), book), 'That category is gone.', 404);
  return [book, cat, b.cents < 0 && b.id && one('SELECT cents FROM spending WHERE id=?', String(b.id))?.cents < 0 ? whole(b.cents, -1e9, -1, 'The amount') : whole(b.cents, 1, 1e9, 'The amount'), text(b.note ?? '', 120, 'The note', true), b.day, whole(b.who, 0, 2, 'Who')];
}
/* favorite meals. items is a list of [ingredient, amount], and a planned dinner with the same name opens its recipe */
function recipeIn(b) {
  need(Array.isArray(b.items) && b.items.length <= 60, 'That is too many ingredients.'); const items = b.items.map(x => { need(Array.isArray(x), 'Each ingredient is not valid.'); return [text(x[0], 80, 'Each ingredient'), text(x[1] ?? '', 60, 'Each amount', true)]; });
  const link = text(b.link ?? '', 500, 'The link', true); need(!link || /^https?:\/\/[^\s]+$/i.test(link), 'The link should start with https://.'); return [text(b.title, 120, 'The meal'), text(b.kind ?? '', 40, 'The type', true), JSON.stringify(items), text(b.notes ?? '', 5000, 'The notes', true), link, whole(b.mins ?? 0, 0, 1440, 'Minutes')];
}
const sameMeal = (title, not = '') => all('SELECT title FROM recipes WHERE id<>?', not).some(x => x.title.toLowerCase() === title.toLowerCase());
const RC = ['title', 'kind', 'items', 'notes', 'link', 'mins'];
// fills only the days that are still open, so a dinner someone picked is never replaced
const saveWeek = db.transaction(b => { need(Array.isArray(b.days) && b.days.length <= 14, 'Those days are not valid.'); for (const x of b.days) { need(isDate(x?.day), 'That day is not valid.'); run('INSERT OR IGNORE INTO meals VALUES(?,?)', x.day, text(x.title, 120, 'Dinner')); } const l = b.buy ?? []; need(Array.isArray(l) && l.length <= 200, 'That is too many groceries at once.'); for (let i = 0; i < l.length; i += 50) addGroceries(l.slice(i, i + 50)); });
const addRecipes = db.transaction(l => { need(Array.isArray(l) && l.length <= 200, 'That is too many at once.'); need(one('SELECT count(*) n FROM recipes').n + l.length <= 1000, 'There is no room for more meals.'); for (const b of l) { const v = recipeIn(b); if (!sameMeal(v[0])) upsert('recipes', RC, v); } });

/* budget categories: one of each name in a budget */
const sameCat = (book, title, not = '') => all('SELECT id,title FROM budgets WHERE book=? AND id<>?', book, not).some(x => x.title.trim().toLowerCase() === title.toLowerCase());
const addCat = (book, title, cents) => run('INSERT INTO budgets(id,book,title,cents,pos) SELECT ?,?,?,?,coalesce(max(pos),0)+1 FROM budgets', id(), book, title, cents);
const starters = db.transaction(() => { for (const t of ['Groceries', 'Eating out', 'Gas', 'Rent or mortgage', 'Utilities', 'Shopping', 'Fun']) if (!sameCat(0, t)) addCat(0, t, 0); });
// Repeats made before that was checked: the first one keeps everything the others had, and the highest monthly limit.
db.transaction(() => {
  const first = new Map();
  for (const b of all('SELECT * FROM budgets ORDER BY pos,rowid')) {
    const k = b.book + b.title.trim().toLowerCase(), keep = first.get(k); if (!keep) { first.set(k, b.id); continue; }
    for (const t of ['spending', 'bills', 'stores']) run(`UPDATE ${t} SET cat=? WHERE cat=?`, keep, b.id);
    run('UPDATE budgets SET cents=max(cents,?) WHERE id=?', b.cents, keep); run('DELETE FROM budgets WHERE id=?', b.id);
  }
})();

/* spending that adds itself: linked banks, bank downloads, and monthly bills */
const NEAR = 5; // the same purchase can have days a little apart in different places
const sortOut = (book, store, kind) => store ? one('SELECT cat FROM stores WHERE book=? AND k=?', book, shopKey(store))?.cat || guessCat(store, all('SELECT id,title FROM budgets WHERE book=? ORDER BY pos', book), kind) : null;
const addSpend = (x, at = Date.now()) => run('INSERT INTO spending(id,book,cat,cents,note,day,who,at,src,store,ref,acct) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', id(), x.book, x.cat === undefined ? sortOut(x.book, x.store, x.kind) : x.cat, x.cents, x.note ?? x.store, x.day, x.who, at, x.src, x.store, x.ref || '', x.acct || '');
const around = (book, day, q, ...a) => all(`SELECT * FROM spending WHERE book=? AND day>=? AND day<=? AND ${q}`, book, addDays(day, -NEAR), addDays(day, NEAR), ...a).sort((a, b) => Math.abs(span(a.day, day)) - Math.abs(span(b.day, day)));
const alike = (x, store) => { const k = shopKey(store); return !!k && (shopKey(x.store) === k || shopKey(x.note) === k); };
// Saving an entry teaches where its store belongs, and sorts that store's other waiting entries too.
const learn = (book, store, cat) => { const k = shopKey(store); if (!k || !cat) return; run('INSERT INTO stores VALUES(?,?,?) ON CONFLICT(book,k) DO UPDATE SET cat=excluded.cat', book, k, cat); for (const x of all("SELECT id,store FROM spending WHERE book=? AND cat IS NULL AND store<>''", book)) if (shopKey(x.store) === k) run('UPDATE spending SET cat=? WHERE id=?', cat, x.id); };
const setCents = (x, r) => run('UPDATE spending SET cents=?,day=?,note=CASE WHEN note=store THEN ? ELSE note END,store=?,ref=?,acct=? WHERE id=?', r.cents, r.day, r.store, r.store, r.ref, r.acct, x.id);

const byRef = ref => one('SELECT * FROM spending WHERE ref=?', ref), isGone = ref => one('SELECT 1 FROM gone WHERE ref=?', ref);
// Forget a bank record: what it added goes away, and anything typed in, uploaded or billed stays.
const unhook = x => x.src === 'bank' ? run('DELETE FROM spending WHERE id=?', x.id) : run("UPDATE spending SET ref='',acct='' WHERE id=?", x.id);
const applyBank = db.transaction((bank, got) => {
  for (const a of got.accounts) if (['depository', 'credit'].includes(a.type)) run('INSERT INTO accts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,mask=excluded.mask', a.account_id, bank.id, String(a.name || 'Account').slice(0, 60), String(a.mask || '').slice(-4), bank.book);
  const book = Object.fromEntries(all('SELECT id,book FROM accts WHERE bank=?', bank.id).map(a => [a.id, a.book]));
  for (const t of [...got.added, ...got.modified]) {
    const ref = 'p:' + t.transaction_id, was = t.pending_transaction_id && 'p:' + t.pending_transaction_id, b = book[t.account_id], f = fromPlaid(t), had = byRef(ref) || was && byRef(was);
    if (was && isGone(was)) run('INSERT OR IGNORE INTO gone VALUES(?)', ref);
    if (!f || !(b >= 0) || isGone(ref)) { if (had) unhook(had); continue; }
    const r = { ...f, ref, acct: t.account_id, book: b, who: bank.who, src: 'bank' }; if (had) { setCents(had, r); continue; }
    const x = around(b, r.day, "(ref='' OR ref LIKE 'f:%')").find(y => y.cents === r.cents && (y.src !== 'file' || alike(y, r.store)) || y.src === 'bill' && y.ref === '' && alike(y, r.store));
    if (x) run('UPDATE spending SET cents=?,ref=?,acct=?,store=? WHERE id=?', r.cents, ref, r.acct, x.store || r.store, x.id); else addSpend(r);
  }
  for (const t of got.removed) { const x = byRef('p:' + t.transaction_id); if (x) unhook(x); }
  run("UPDATE banks SET cursor=?,seen=?,ready=?,err='' WHERE id=?", got.cursor, Date.now(), got.ready ? 1 : 0, bank.id);
});
const busy = new Set();
async function syncBank(i) {
  const bank = one('SELECT * FROM banks WHERE id=?', i); if (!bank || busy.has(i)) return; busy.add(i);
  try { const got = await plaid.sync(plaid.open(bank.token), bank.cursor); if (one('SELECT cursor FROM banks WHERE id=?', i)?.cursor === bank.cursor) applyBank(bank, got); }
  catch (e) { if (!e.friendly) console.error('bank sync:', e.message); run('UPDATE banks SET err=?,seen=? WHERE id=?', e.signin ? 'signin' : 'down', Date.now(), i); }
  finally { busy.delete(i); }
  bump();
}
// Finish any sign-ins at Plaid that are done. Returns a message for the person, if there is one.
async function finishLinks() {
  let note = ''; if (busy.has('links')) return note; busy.add('links');
  try {
    run('DELETE FROM links WHERE at<?', Date.now() - 6 * 36e5);
    for (const l of all('SELECT * FROM links')) for (const r of await plaid.results(plaid.open(l.token))) {
      const inst = r.institution?.institution_id || '', same = all('SELECT b.name,a.name n,a.mask m FROM banks b JOIN accts a ON a.bank=b.id WHERE b.inst=?', inst).some(a => (r.accounts || []).some(y => y.mask && y.mask === a.m && y.name === a.n));
      const got = await plaid.exchange(r.public_token), c = conf(); setConf({ ...c, linked: (c.linked || 0) + 1 }); run('DELETE FROM links WHERE token=?', l.token);
      if (same) { await plaid.remove(got.access_token).catch(() => {}); note = 'That account was already linked, so the second copy was removed.'; continue; }
      run("INSERT INTO banks VALUES(?,?,?,?,?,?,'',0,0,'',?) ON CONFLICT(id) DO NOTHING", got.item_id, plaid.seal(got.access_token), String(r.institution?.name || 'Your bank').slice(0, 60), inst, l.who, l.book, Date.now()); note = 'Bank linked. Your purchases will show up in a few minutes.'; await syncBank(got.item_id);
    }
  } finally { busy.delete('links'); }
  return note;
}
// New purchases reach Plaid one to four times a day, so every 3 hours is plenty. A new link is checked each minute until its history is in.
async function checkBanks() {
  if (!plaid.on) return; const now = Date.now(); if (one('SELECT 1 FROM links')) await finishLinks();
  for (const b of all("SELECT id,seen,ready,err,at FROM banks WHERE err<>'signin'")) if (now - b.seen > (b.ready || b.err ? 108e5 : now - b.at < 36e5 ? 5e4 : 18e5)) await syncBank(b.id);
}
setInterval(() => checkBanks().catch(e => console.error('bank check:', e.message)), 6e4).unref(); setTimeout(() => checkBanks().catch(e => console.error('bank check:', e.message)), 5000).unref();
const setAcct = db.transaction((a, book) => {
  const was = one('SELECT * FROM accts WHERE id=?', a); need(was, 'That account is no longer linked.', 404); if (was.book === book) return null; run('UPDATE accts SET book=? WHERE id=?', book, a);
  for (const x of all('SELECT * FROM spending WHERE acct=?', a)) if (book < 0) unhook(x); else run('UPDATE spending SET book=?,cat=? WHERE id=?', book, sortOut(book, x.store), x.id);
  if (was.book >= 0) return null; run("UPDATE banks SET cursor='' WHERE id=?", was.bank); return was.bank; // read it all again, to bring back what was left out
});
const fromFile = db.transaction((book, who, t) => {
  let f; try { f = readFile(t); } catch (e) { throw new Bad(400, e.message); } need(f.rows.length <= 5000, 'That file is too long. Download a shorter stretch of time.');
  const at = Date.now(), here = new Set(f.rows.map(r => r.ref)), used = new Set(), todo = []; let had = 0, fixed = 0;
  // An entry Plaid already has keeps Plaid's record of it.
  const take = (x, r) => { used.add(x.id); if (!x.ref.startsWith('p:')) run('UPDATE spending SET ref=?,cents=?,store=? WHERE id=?', r.ref, r.cents, x.store || r.store, x.id); };
  for (const r of f.rows) {
    if (isGone(r.ref) || byRef(r.ref)) { had++; continue; }
    const same = around(book, r.day, 'cents=?', r.cents).filter(x => !used.has(x.id) && (!x.ref.startsWith('f:') || x.day === r.day && !here.has(x.ref) && alike(x, r.store)));
    const x = same.find(y => alike(y, r.store)) || same[0]; if (x) { take(x, r); had++; } else todo.push(r);
  }
  let added = 0; // a bill can come to a different amount than planned
  for (const r of todo) { const x = around(book, r.day, "ref='' AND src='bill'").find(y => !used.has(y.id) && alike(y, r.store)); if (x) { take(x, r); fixed++; } else { addSpend({ ...r, book, who, src: 'file' }, at); added++; } }
  return { ok: true, batch: at, added, had, fixed, income: f.income, moves: f.moves, bad: f.bad };
});
const payBills = db.transaction(t => {
  const m = t.slice(0, 7), end = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
  for (const b of all('SELECT * FROM bills WHERE last<?', m)) {
    const day = `${m}-${String(Math.min(b.day, end)).padStart(2, '0')}`; if (day > t) continue; run('UPDATE bills SET last=? WHERE id=?', m, b.id);
    if (around(b.book, day, "src IN ('bank','file')").some(x => x.cents === b.cents || alike(x, b.store || b.title))) continue; // the bank told us first
    addSpend({ book: b.book, cat: b.cat, cents: b.cents, note: b.title, store: b.store, day, who: b.who, src: 'bill' });
  }
});
function billIn(b) { const v = spendIn({ ...b, day: '2000-01-01', note: b.title }); return [v[0], text(b.title, 60, 'The bill'), v[2], v[1], whole(b.day, 1, 31, 'The day of the month'), v[5]]; }
// What each category usually comes to, from up to three months before this one that have any spending.
function usual(t) {
  const m = t.slice(0, 7), months = all('SELECT DISTINCT book, substr(day,1,7) m FROM spending WHERE day<? AND day>=?', m, addDays(m + '-01', -85).slice(0, 7)), n = [0, 1].map(k => months.filter(x => x.book === k).length);
  return Object.fromEntries(all('SELECT cat,book,sum(cents) c FROM spending WHERE cat IS NOT NULL AND day<? AND day>=? GROUP BY cat', m, addDays(m + '-01', -85).slice(0, 7)).map(x => [x.cat, Math.round(x.c / n[x.book])]));
}
async function saveSettings(b) {
  const c = conf(), n = { ...c };
  need(Array.isArray(b.names) && b.names.length === 2, 'Names are missing.'); n.names = b.names.map(x => text(x, 20, 'Each name')); need(n.names[0].toLowerCase() !== n.names[1].toLowerCase(), 'The two names must be different.');
  need(Array.isArray(b.cols) && b.cols.length === 3, 'Colors are missing.'); n.cols = b.cols.map(x => whole(x, 0, 5, 'Color'));
  need(['auto', 'day', 'evening'].includes(b.look), 'Look is not valid.'); n.look = b.look; n.idle = whole(b.idle, 0, 120, 'Photo delay');
  if (b.sleep !== undefined) { const s = b.sleep; need(s === null || Array.isArray(s) && s.length === 2 && s.every(x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x)), 'The sleep times are not valid.'); need(!s || s[0] !== s[1], 'Sleep and wake times must be different.'); n.sleep = s; }
  n.photo = !!b.photo; n.wx = !!b.wx;
  const p = b.place; need(p === null || p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180, 'The town is not valid.'); n.place = p && { name: text(p.name, 120, 'The town'), lat: p.lat, lon: p.lon };
  need(Array.isArray(b.cals) && b.cals.length <= 10, 'Too many calendars.'); n.cals = b.cals.map(x => ({ id: text(x.id, 200, 'Each calendar address'), who: whole(x.who, 0, 2, 'Who') }));
  need(new Set(n.cals.map(x => x.id)).size === n.cals.length, 'The same calendar is listed twice.');
  for (const x of n.cals) if (!c.cals.some(y => y.id === x.id)) { const e = await google.test(x.id); need(!e, e); }
  setConf(n); run("UPDATE users SET login='#' || id"); n.names.forEach((x, i) => run('UPDATE users SET login=? WHERE id=?', x.toLowerCase(), i)); // people sign in with the name shown
}

/* requests */
const body = (req, max) => new Promise((ok, no) => { const l = []; let n = 0; req.on('data', d => { n += d.length; if (n > max) { no(new Bad(413, 'That is too large.')); req.resume(); l.length = 0; } else l.push(d); }); req.on('end', () => ok(Buffer.concat(l))); req.on('error', no); });
const json = async req => { try { const v = JSON.parse(await body(req, 1e5)); need(v && typeof v === 'object', 'Bad request.'); return v; } catch (e) { if (e instanceof Bad) throw e; throw new Bad(400, 'Bad request.'); } };
const kind = b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? 'image/jpeg' : b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png' : b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp' : null;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const files = new Map(fs.readdirSync(PUB).map(f => { const b = fs.readFileSync(path.join(PUB, f)); return ['/' + f, { b, type: TYPES[path.extname(f)], tag: `"${sha(b).slice(0, 16)}"` }]; }));
const page = (req, res, f) => { const x = files.get(f); res.setHeader('ETag', x.tag); res.setHeader('Cache-Control', f.endsWith('.woff2') ? 'public, max-age=2592000' : 'no-cache'); if (req.headers['if-none-match'] === x.tag) { res.writeHead(304); return res.end(); } res.writeHead(200, { 'Content-Type': x.type }); res.end(x.b); };
const send = (res, v, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(v)); };

async function handle(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname, m = req.method;
  res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  if (PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (p === '/healthz') { one('SELECT 1'); return send(res, { ok: true }); }
  if (p === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /\n'); }
  const s = session(req, res), fresh = !one('SELECT 1 FROM users');
  if (m === 'GET' && p === '/') return page(req, res, s ? '/app.html' : fresh ? '/setup.html' : '/login.html');
  if (m === 'GET' && files.has(p) && !p.endsWith('.html')) return page(req, res, p);
  // Browsers can't add this header from another site without permission, which is never given.
  if (m !== 'GET') need(req.headers['x-cal'] === '1', 'Bad request.', 403);

  if (m === 'POST' && p === '/api/setup') {
    need(fresh, 'This calendar is already set up.', 403); const code = process.env.SETUP_CODE || ''; need(code.length >= 12, 'The setup code has not been set on the server.', 503);
    const b = await json(req); guess('setup', 10); need(typeof b.code === 'string' && crypto.timingSafeEqual(Buffer.from(sha(b.code.trim())), Buffer.from(sha(code))), 'That setup code is not right.', 403);
    need(Array.isArray(b.people) && b.people.length === 2, 'Both people are needed.'); const names = b.people.map(x => text(x.name, 20, 'Each name')), logins = names.map(x => x.toLowerCase()); need(logins[0] !== logins[1], 'The two names must be different.');
    const h = []; for (const x of b.people) h.push(await hash(passOk(x.pass))); let tz = DEFAULTS.tz; try { new Intl.DateTimeFormat('en', { timeZone: b.tz }); if (b.tz) tz = b.tz; } catch {}
    need(!one('SELECT 1 FROM users'), 'This calendar is already set up.', 403); h.forEach((x, i) => run('INSERT INTO users VALUES(?,?,?)', i, logins[i], x)); setConf({ ...conf(), names, tz }); newSession(res, 0); return send(res, { ok: true });
  }
  if (m === 'POST' && p === '/api/login') {
    const b = await json(req), login = String(b.name ?? '').trim().toLowerCase(), r = one('SELECT * FROM users WHERE login=?', login), k = r ? 'u' + r.id : 'other'; guess(k, 10);
    const ok = await check(String(b.pass ?? '').slice(0, 200), r ? r.pass : DUMMY); need(ok && r, 'That name and password don\'t match.', 403); fails.delete(k); newSession(res, r.id); return send(res, { ok: true });
  }
  need(s, 'Please sign in.', 401);
  if (m === 'GET' && p === '/api/state') return send(res, await state(u.searchParams, s.user));
  if (m === 'GET' && p === '/api/live') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }); res.write(`data: ${version}\n\n`); live.set(res, s.hash); res.on('close', () => live.delete(res)); return; }
  const part = p.split('/');
  if (m === 'GET' && p === '/api/recipes') return send(res, all('SELECT id,title,kind,items,mins FROM recipes').map(x => ({ ...x, items: JSON.parse(x.items) })));
  if (m === 'GET' && part[2] === 'recipes' && part[3]) { const x = one('SELECT * FROM recipes WHERE id=?', part[3]); need(x, 'That meal is gone.', 404); return send(res, { ...x, items: JSON.parse(x.items) }); }
  if (m === 'GET' && part[1] === 'photo' && part.length === 3) { const x = one('SELECT * FROM photos WHERE id=?', part[2]); need(x, 'Not found.', 404); const b = await fs.promises.readFile(path.join(PHOTOS, x.id)); res.writeHead(200, { 'Content-Type': x.type, 'Cache-Control': 'private, max-age=604800' }); return res.end(b); }
  if (m === 'POST' && p === '/api/photos') {
    const q = k => u.searchParams.get(k) || '', cap = text(q('cap'), 80, 'The name', true) || 'Photo', by = text(q('by'), 160, 'The credit', true), link = text(q('link'), 500, 'The link', true); need(!link || /^https:\/\/[^\s]+$/.test(link), 'The link should start with https://.');
    const used = one('SELECT coalesce(sum(size),0) n FROM photos').n, b = await body(req, MAX_PHOTO), type = kind(b); need(type, 'That file is not a photo this can show.'); need(used + b.length <= MAX_TOTAL, 'Photo storage is full. Delete some first.', 413); const d = await fs.promises.statfs(DATA); need(d.bavail * d.bsize - b.length > SPARE, 'The disk is nearly full, so photos are paused.', 413);
    const i = id(); await fs.promises.writeFile(path.join(PHOTOS, i), b); run('INSERT INTO photos(id,cap,type,size,at,"by",link) VALUES(?,?,?,?,?,?,?)', i, cap, type, b.length, Date.now(), by, link);
  } else if (m === 'POST' && part[2] === 'photos' && part[3]) { const b = await json(req); need(run('UPDATE photos SET cap=? WHERE id=?', text(b.cap ?? '', 80, 'The name', true) || 'Photo', part[3]).changes, 'That photo is gone.', 404); }
  else if (m === 'DELETE' && part[2] === 'photos' && part[3]) { const x = one('SELECT id FROM photos WHERE id=?', part[3]); need(x, 'That photo is already gone.', 404); run('DELETE FROM photos WHERE id=?', x.id); await fs.promises.rm(path.join(PHOTOS, x.id), { force: true }); }
  else if (m === 'POST' && p === '/api/events') await saveEvent(await json(req), conf());
  else if (m === 'POST' && p === '/api/events/delete') await dropEvent(await json(req), conf());
  else if (m === 'POST' && p === '/api/chores') { const b = await json(req), v = choreIn(b); if (b.id) need(run('UPDATE chores SET title=?,who=?,days=?,per=? WHERE id=?', ...v, String(b.id)).changes, 'That chore is gone.', 404); else run('INSERT INTO chores(id,title,who,days,per,pos) SELECT ?,?,?,?,?,coalesce(max(pos),0)+1 FROM chores', id(), ...v); }
  else if (m === 'DELETE' && part[2] === 'chores' && part[3]) run('DELETE FROM chores WHERE id=?', part[3]);
  else if (m === 'POST' && p === '/api/done') { const b = await json(req); need(isDate(b.day), 'That day is not valid.'); need(one('SELECT 1 FROM chores WHERE id=?', String(b.chore)), 'That chore is gone.', 404); if (b.who === null) run('DELETE FROM done WHERE chore=? AND day=?', String(b.chore), b.day); else run('INSERT INTO done VALUES(?,?,?) ON CONFLICT(chore,day) DO UPDATE SET who=excluded.who', String(b.chore), b.day, whole(b.who, 0, 1, 'Who')); }
  else if (m === 'POST' && p === '/api/habits') { const b = await json(req), v = habitIn(b); if (b.id) need(run('UPDATE habits SET title=?,who=?,per=? WHERE id=?', ...v, String(b.id)).changes, 'That habit is gone.', 404); else run('INSERT INTO habits SELECT ?,?,?,?,coalesce(max(pos),0)+1 FROM habits', id(), ...v); }
  else if (m === 'DELETE' && part[2] === 'habits' && part[3]) run('DELETE FROM habits WHERE id=?', part[3]);
  else if (m === 'POST' && p === '/api/kept') { const b = await json(req), h = one('SELECT who FROM habits WHERE id=?', String(b.habit)), w = whole(b.who, 0, 1, 'Who'); need(h, 'That habit is gone.', 404); need(h.who === 2 || h.who === w, 'That habit belongs to the other person.'); need(isDate(b.day) && b.day <= addDays(todayIn(conf().tz), 1), 'That day is not valid.'); if (b.on) run('INSERT OR IGNORE INTO kept VALUES(?,?,?)', String(b.habit), b.day, w); else run('DELETE FROM kept WHERE habit=? AND day=? AND who=?', String(b.habit), b.day, w); }
  else if (m === 'POST' && p === '/api/goals') { const b = await json(req), v = goalIn(b); if (b.id) need(run('UPDATE goals SET title=?,who=?,target=?,n=?,unit=?,due=? WHERE id=?', ...v, String(b.id)).changes, 'That goal is gone.', 404); else run('INSERT INTO goals SELECT ?,?,?,?,?,?,?,coalesce(max(pos),0)+1 FROM goals', id(), ...v); }
  else if (m === 'DELETE' && part[2] === 'goals' && part[3]) run('DELETE FROM goals WHERE id=?', part[3]);
  else if (m === 'POST' && p === '/api/step') { const b = await json(req); need(b.by === 1 || b.by === -1, 'That step is not valid.'); need(run('UPDATE goals SET n=max(0,min(target,n+?)) WHERE id=?', b.by, String(b.goal)).changes, 'That goal is gone.', 404); }
  else if (m === 'POST' && p === '/api/week') saveWeek(await json(req));
  else if (m === 'POST' && p === '/api/meals') saveMeal(await json(req));
  else if (m === 'POST' && p === '/api/recipes') { const b = await json(req); if (b.add) addRecipes(b.add); else { const v = recipeIn(b); need(!sameMeal(v[0], String(b.id || '')), 'You already have a meal with that name.'); upsert('recipes', RC, v, b.id, 'That meal is gone.'); } }
  else if (m === 'DELETE' && part[2] === 'recipes' && part[3]) run('DELETE FROM recipes WHERE id=?', part[3]);
  else if (m === 'POST' && p === '/api/groceries') { const b = await json(req); if (b.id) need(run('UPDATE groceries SET title=? WHERE id=?', text(b.title, 80, 'The item'), String(b.id)).changes, 'That item is gone.', 404); else db.transaction(addGroceries)(b.add); }
  else if (m === 'POST' && p === '/api/got') { const b = await json(req); need(run('UPDATE groceries SET got=? WHERE id=?', b.got ? 1 : 0, String(b.id)).changes, 'That item is gone.', 404); }
  else if (m === 'POST' && p === '/api/groceries/clear') run('DELETE FROM groceries WHERE got=1');
  else if (m === 'DELETE' && part[2] === 'groceries' && part[3]) run('DELETE FROM groceries WHERE id=?', part[3]);
  else if (m === 'POST' && p === '/api/countdowns') { const b = await json(req); need(isDate(b.day), 'That day is not valid.'); upsert('countdowns', ['title', 'day', 'yearly'], [text(b.title, 80, 'The name'), b.day, b.yearly ? 1 : 0], b.id, 'That countdown is gone.'); }
  else if (m === 'POST' && p === '/api/rules') { const b = await json(req), v = [text(b.title, 140, 'The rule')]; if (b.id) upsert('rules', ['title'], v, b.id, 'That rule is gone.'); else upsert('rules', ['title', 'pos'], [...v, one('SELECT coalesce(max(pos),0)+1 n FROM rules').n]); }
  else if (m === 'POST' && p === '/api/budgets') { const b = await json(req), v = [text(b.title, 60, 'The category'), whole(b.cents, 0, 1e9, 'The amount')]; const was = b.id && one('SELECT book FROM budgets WHERE id=?', String(b.id)); need(!b.id || was, 'That category is gone.', 404); const book = was ? was.book : whole(b.book, 0, 1, 'Which budget'); need(!sameCat(book, v[0], String(b.id || '')), 'You already have a category with that name.'); if (was) upsert('budgets', ['title', 'cents'], v, b.id, 'That category is gone.'); else addCat(book, ...v); }
  else if (m === 'POST' && p === '/api/starters') starters();
  else if (m === 'POST' && p === '/api/bills') { const b = await json(req), v = billIn(b), cols = ['book', 'title', 'cents', 'cat', 'day', 'who']; if (b.id) upsert('bills', cols, v, b.id, 'That bill is gone.'); else { const x = b.from ? one('SELECT store,day FROM spending WHERE id=?', String(b.from)) : null; upsert('bills', [...cols, 'store', 'last'], [...v, x?.store || '', x ? x.day.slice(0, 7) : '']); } }
  else if (m === 'POST' && p === '/api/sort') { const b = await json(req), x = one('SELECT * FROM spending WHERE id=?', String(b.id)); need(x, 'That entry is gone.', 404); need(one('SELECT 1 FROM budgets WHERE id=? AND book=?', String(b.cat), x.book), 'That category is gone.', 404); db.transaction(() => { run('UPDATE spending SET cat=? WHERE id=?', b.cat, x.id); learn(x.book, x.store, b.cat); })(); }
  else if (m === 'POST' && p === '/api/link') {
    const b = await json(req), bank = b.bank ? one('SELECT token FROM banks WHERE id=?', String(b.bank)) : null; need(!b.bank || bank, 'That bank is no longer linked.', 404); need(bank || (conf().linked || 0) < 10, 'All 10 free bank links have been used.');
    const back = `${PROD ? 'https' : 'http'}://${req.headers.host}/?bank=1#budget`, got = await plaid.link(s.user, back, bank && plaid.open(bank.token)); if (!bank) run('INSERT INTO links VALUES(?,?,?,?)', plaid.seal(got.link_token), s.user, whole(b.book, 0, 1, 'Which budget'), Date.now()); return send(res, { url: got.hosted_link_url });
  }
  else if (m === 'POST' && p === '/api/linked') { const note = await finishLinks(); for (const x of all("SELECT id FROM banks WHERE err='signin'")) await syncBank(x.id); bump(); return send(res, { ok: true, note }); }
  else if (m === 'POST' && p === '/api/acct') { const b = await json(req), again = setAcct(String(b.id), whole(b.book, -1, 1, 'Which budget')); if (again) await syncBank(again); }
  else if (m === 'DELETE' && part[2] === 'banks' && part[3]) { const x = one('SELECT token FROM banks WHERE id=?', part[3]); need(x, 'That bank is no longer linked.', 404); try { await plaid.remove(plaid.open(x.token)); } catch (e) { if (e.plaid && !/ITEM_NOT_FOUND|INVALID_ACCESS_TOKEN/.test(e.plaid) || /answer/.test(e.message)) throw e; } run('DELETE FROM banks WHERE id=?', part[3]); }
  else if (m === 'POST' && p === '/api/upload') { const out = fromFile(whole(Number(u.searchParams.get('book')), 0, 1, 'Which budget'), s.user, (await body(req, 4e6)).toString('utf8')); bump(); return send(res, out); }
  else if (m === 'DELETE' && part[2] === 'upload' && part[3]) run("DELETE FROM spending WHERE src='file' AND at=?", Number(part[3]));
  else if (m === 'DELETE' && part[2] === 'spending' && part[3]) { run("INSERT OR IGNORE INTO gone SELECT ref FROM spending WHERE id=? AND ref<>''", part[3]); run('DELETE FROM spending WHERE id=?', part[3]); }
  else if (m === 'POST' && p === '/api/spending') { const b = await json(req), v = spendIn(b); if (b.id) upsert('spending', ['book', 'cat', 'cents', 'note', 'day', 'who'], v, b.id, 'That entry is gone.'), learn(v[0], one('SELECT store FROM spending WHERE id=?', String(b.id)).store, v[1]); else upsert('spending', ['book', 'cat', 'cents', 'note', 'day', 'who', 'at'], [...v, Date.now()]); }
  else if (m === 'DELETE' && ['countdowns', 'rules', 'budgets', 'bills'].includes(part[2]) && part[3]) run(`DELETE FROM ${part[2]} WHERE id=?`, part[3]);
  else if (m === 'POST' && p === '/api/settings') await saveSettings(await json(req));
  else if (m === 'POST' && p === '/api/password') { const b = await json(req), r = one('SELECT * FROM users WHERE id=?', s.user), k = 'p' + s.user; passOk(b.next); guess(k, 10); need(await check(String(b.now ?? ''), r.pass), 'Your current password is not right.', 403); fails.delete(k); run('UPDATE users SET pass=? WHERE id=?', await hash(b.next), s.user); run('DELETE FROM sessions WHERE user=? AND hash<>?', s.user, s.hash); hangUp(s.hash); return send(res, { ok: true }); }
  else if (m === 'POST' && p === '/api/logout') { run('DELETE FROM sessions WHERE hash=?', s.hash); res.setHeader('Set-Cookie', cookie('', 0)); return send(res, { ok: true }); }
  else throw new Bad(404, 'Not found.');
  bump(); send(res, { ok: true });
}
const server = http.createServer((req, res) => handle(req, res).catch(e => {
  const known = e instanceof Bad || e.friendly; if (!known) console.error(new Date().toISOString(), req.method, req.url.split('?')[0], e.message);
  if (res.headersSent) return res.end(); send(res, { error: known ? e.message : 'Something went wrong. Try again.' }, known ? e.code || 502 : 500);
}));
const at = process.env.SOCKET || Number(process.env.PORT || 3000); if (process.env.SOCKET) fs.rmSync(at, { force: true });
server.listen(at, () => console.log('Calendar running on', process.env.SOCKET ? 'its socket' : 'port ' + server.address().port));
process.on('disconnect', () => process.exit(0)); // the site has stopped
process.on('SIGTERM', () => { for (const [r] of live) r.end(); server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); });
