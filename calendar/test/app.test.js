// Runs the real server against stand-ins for Google and the weather service.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-')), { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const g = { plaid: { calls: [] }, calls: [], events: {
  one: { id: 'one', summary: 'Dentist', start: { dateTime: '2027-01-05T14:00:00-08:00' }, end: { dateTime: '2027-01-05T15:00:00-08:00' } },
  trip: { id: 'trip', summary: 'Trip', start: { date: '2027-01-08' }, end: { date: '2027-01-11' } },
  gift: { id: 'gift', summary: 'Buy ring', visibility: 'private', start: { dateTime: '2027-01-06T12:00:00-08:00' }, end: { dateTime: '2027-01-06T13:00:00-08:00' } },
  s_1: { id: 's_1', recurringEventId: 's', summary: 'Yoga', start: { dateTime: '2027-01-12T17:30:00-08:00' }, end: { dateTime: '2027-01-12T18:30:00-08:00' } } },
  s: { id: 's', summary: 'Yoga', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'], start: { dateTime: '2026-06-02T17:30:00-07:00' }, end: { dateTime: '2026-06-02T18:30:00-07:00' } } };
const fake = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
  const u = new URL(q.url, 'http://x'), s = (v, c = 200) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(v)); };
  if (u.pathname.startsWith('/plaid/')) { const q2 = JSON.parse(b); g.plaid.calls.push([u.pathname.slice(6), q2, q.headers['plaid-secret']]); const v = g.plaid.answer(u.pathname.slice(6), q2); return s(v, v.error_code ? 400 : 200); }
  if (u.pathname === '/token') return s({ access_token: 't', expires_in: 3600 });
  const [, , c, , e] = u.pathname.split('/').map(decodeURIComponent); if (c === 'secret@x.com') return s({}, 404);
  if (q.method === 'GET' && !e) return s({ summary: c, accessRole: c.startsWith('view') ? 'reader' : 'writer', items: c.startsWith('sam') ? Object.values(g.events) : [] });
  if (q.method === 'GET') return s(e === 's' ? g.s : g.events[e] || {});
  g.calls.push({ m: q.method, c, e, b: b && JSON.parse(b), q: Object.fromEntries(u.searchParams) }); if (q.method === 'DELETE') { r.writeHead(204); return r.end(); } s({});
}); });
await new Promise(r => fake.listen(0, '127.0.0.1', r)); const F = 'http://127.0.0.1:' + fake.address().port;
const env = { PATH: process.env.PATH, PORT: '0', DATA_DIR: dir, SETUP_CODE: 'correct-horse-battery', PLAID_API: F + '/plaid', PLAID_CLIENT_ID: 'id', PLAID_SECRET: 'plaid-secret-x', GOOGLE_API: F, GOOGLE_TOKEN_URL: F + '/token', GOOGLE_KEY: Buffer.from(JSON.stringify({ client_email: 'cal@svc', private_key: privateKey })).toString('base64') };
let kid, B; const boot = () => new Promise(r => { kid = spawn(process.execPath, ['calendar/server.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] }); kid.stdout.on('data', d => { const m = /port (\d+)/.exec(d); if (m) { B = 'http://127.0.0.1:' + m[1]; r(); } }); });
await boot(); test.after(() => { kid.kill(); fake.close(); fake.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
const call = async (jar, m, p, b, h = { 'X-Cal': '1' }) => { const r = await fetch(B + p, { method: m, headers: { ...h, ...(jar?.c ? { Cookie: jar.c } : {}) }, body: b && (Buffer.isBuffer(b) ? b : JSON.stringify(b)) }); const k = r.headers.get('set-cookie'); if (k && jar) jar.c = k.split(';')[0]; const t = await r.text(); let j; try { j = JSON.parse(t); } catch {} return { s: r.status, j, t, h: r.headers }; };
const sam = {}, ann = {}, R = '/api/state?from=2026-12-25&to=2027-02-14', look = async (j = sam) => (await call(j, 'GET', R)).j, ev = async t => (await look()).events.filter(e => e.title === t);
const person = { names: ['Sam', 'Ann'], cols: [0, 1, 2], look: 'auto', idle: 5, photo: true, wx: true, place: null, cals: [] }, E = { title: 'Dinner', who: 2, where: '', rep: '', all: false, date: '2027-01-04', start: '18:00', end: '19:00' };

test('nothing is readable before signing in', async () => {
  for (const p of [R, '/api/live', '/photo/x']) assert.equal((await call(null, 'GET', p)).s, 401);
  for (const p of ['/app.html', '/../calendar/server.js', '/calendar.db', '/%2e%2e/server.js']) assert.notEqual((await call(null, 'GET', p)).s, 200);
  const r = await call(null, 'GET', '/'); assert.match(r.t, /Setup code/); assert.match(r.h.get('x-robots-tag'), /noindex/); assert.match((await call(null, 'GET', '/robots.txt')).t, /Disallow: \//);
});
test('setup needs the code and works once', async () => {
  const people = [{ name: 'Sam', pass: 'long-password-1' }, { name: 'Ann', pass: 'long-password-2' }];
  assert.equal((await call({}, 'POST', '/api/setup', { code: 'wrong', people })).s, 403);
  assert.equal((await call({}, 'POST', '/api/setup', { code: 'correct-horse-battery', people: [people[0], { name: 'Ann', pass: 'short' }] })).s, 400);
  const r = await call(sam, 'POST', '/api/setup', { code: 'correct-horse-battery', people, tz: 'America/Los_Angeles' }); assert.equal(r.s, 200); assert.match(r.h.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  assert.equal((await call({}, 'POST', '/api/setup', { code: 'correct-horse-battery', people })).s, 403);
  const page = (await call(null, 'GET', '/')).t; assert.match(page, /Sign in/); assert.doesNotMatch(page, /Sam|Ann/);
});
test('sign-in, and requests from other sites', async () => {
  assert.equal((await call({}, 'POST', '/api/login', { name: 'ann', pass: 'nope' })).s, 403); assert.equal((await call(ann, 'POST', '/api/login', { name: ' ANN ', pass: 'long-password-2' })).s, 200);
  assert.equal((await look(ann)).me, 1); assert.equal((await call(sam, 'POST', '/api/chores', { title: 'x', who: 0, days: [1] }, {})).s, 403);
});
test('events kept here: add, repeat, change one, change all, delete', async () => {
  assert.equal((await call(sam, 'POST', '/api/events', { ...E, end: '17:00' })).s, 400); assert.equal((await call(sam, 'POST', '/api/events', { ...E, date: '2027-02-31' })).s, 400);
  await call(sam, 'POST', '/api/events', { ...E, rep: 'weekly' }); let l = await ev('Dinner'); assert.deepEqual(l.map(e => e.date), ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01', '2027-02-08']);
  const old = (e, scope) => ({ src: e.src, id: e.id, date: e.date, scope });
  await call(sam, 'POST', '/api/events', { ...E, title: 'Late dinner', date: '2027-01-12', start: '20:00', end: '21:00', old: old(l[1], 'one') }); assert.equal((await ev('Dinner')).length, 5); assert.equal((await ev('Late dinner'))[0].date, '2027-01-12');
  await call(sam, 'POST', '/api/events', { ...E, date: '2027-01-19', old: old(l[2], 'all') }); assert.deepEqual((await ev('Dinner')).map(e => e.date), ['2027-01-05', '2027-01-19', '2027-01-26', '2027-02-02', '2027-02-09']);
  await call(sam, 'POST', '/api/events/delete', old((await ev('Dinner'))[0], 'one')); assert.equal((await ev('Dinner')).length, 4); await call(sam, 'POST', '/api/events/delete', old((await ev('Dinner'))[0], 'all')); assert.equal((await ev('Dinner')).length, 0);
});
test('a change reaches the other person live', async () => {
  const a = new AbortController(), r = await fetch(B + '/api/live', { headers: { Cookie: ann.c }, signal: a.signal }), rd = r.body.getReader(), first = new TextDecoder().decode((await rd.read()).value);
  await call(sam, 'POST', '/api/chores', { title: 'Dishes', who: 2, days: [1, 5] }); const next = new TextDecoder().decode((await rd.read()).value); assert.notEqual(first, next); a.abort();
  const c = (await look(ann)).chores[0], day = new Date().toISOString().slice(0, 10); await call(ann, 'POST', '/api/done', { chore: c.id, day, who: 1 }); assert.equal((await look()).chores[0].done[day], 1); await call(sam, 'POST', '/api/done', { chore: c.id, day, who: null }); assert.deepEqual((await look()).chores[0].done, {});
});
test('a chore can be due on any day of the week', async () => {
  const get = async () => (await look()).chores.find(c => c.title === 'Mop'); assert.equal((await call(sam, 'POST', '/api/chores', { title: 'Mop', who: 2, days: [], per: 0 })).s, 400); assert.equal((await call(sam, 'POST', '/api/chores', { title: 'Mop', who: 2, per: 7 })).s, 400);
  await call(sam, 'POST', '/api/chores', { title: 'Mop', who: 2, days: [3], per: 1 }); let c = await get(); assert.deepEqual([c.per, c.days], [1, []]);
  await call(sam, 'POST', '/api/chores', { id: c.id, title: 'Mop', who: 2, days: [3], per: 0 }); c = await get(); assert.deepEqual([c.per, c.days], [0, [3]]); await call(sam, 'DELETE', '/api/chores/' + c.id);
});
test('habits: ticks for each person, and runs', async () => {
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), ago = n => { const d = new Date(t + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); }, get = async x => (await look()).habits.find(h => h.title === x);
  assert.equal((await call(sam, 'POST', '/api/habits', { title: 'Read', who: 2, per: 8 })).s, 400); await call(sam, 'POST', '/api/habits', { title: 'Read', who: 2, per: 7 }); await call(sam, 'POST', '/api/habits', { title: 'Run', who: 0, per: 2 });
  const read = (await get('Read')).id, runs = (await get('Run')).id, tick = (habit, n, who, on = true) => call(sam, 'POST', '/api/kept', { habit, day: ago(n), who, on });
  for (const n of [1, 2, 3, 5]) await tick(read, n, 0); let h = await get('Read'); assert.deepEqual(h.run, [3, 0]); assert.deepEqual(h.done[1], []);
  await tick(read, 0, 0); await tick(read, 0, 0); await tick(read, 0, 1); assert.deepEqual((await get('Read')).run, [4, 1]); await tick(read, 0, 0, false); assert.deepEqual((await get('Read')).run, [3, 1]);
  const d = new Date(t + 'T12:00:00Z').getUTCDay(); for (const n of [d + 1, d + 2, d + 8, d + 9, d + 15]) await tick(runs, n, 0); assert.equal((await get('Run')).run[0], 2);
  assert.equal((await tick(runs, 0, 1)).s, 400); assert.equal((await tick(read, -3, 0)).s, 400); assert.equal((await tick('nope', 0, 0)).s, 404);
  await call(sam, 'DELETE', '/api/habits/' + runs); assert.equal(await get('Run'), undefined);
});
test('goals count up and stop at the target', async () => {
  const G = { title: 'Books', who: 1, target: 2, n: 0, unit: 'books', due: '2027-12-31' }, get = async () => (await look()).goals[0];
  for (const bad of [{ target: 0 }, { n: 3 }, { due: 'soon' }, { title: ' ' }, { target: 1.5 }]) assert.equal((await call(sam, 'POST', '/api/goals', { ...G, ...bad })).s, 400);
  await call(sam, 'POST', '/api/goals', G); const goal = (await get()).id, step = by => call(ann, 'POST', '/api/step', { goal, by }); await step(-1); assert.equal((await get()).n, 0); for (let i = 0; i < 3; i++) await step(1); assert.equal((await get()).n, 2); assert.equal((await step(5)).s, 400);
  await call(sam, 'POST', '/api/goals', { ...G, id: goal, target: 10, n: 4, due: '' }); const g = await get(); assert.deepEqual([g.target, g.n, g.due], [10, 4, '']);
});
test('dinners and groceries', async () => {
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), list = async () => (await look(ann)).groceries.map(g => g.title + (g.got ? '*' : ''));
  assert.equal((await call(sam, 'POST', '/api/meals', { day: 'soon', title: 'x' })).s, 400); assert.equal((await call(sam, 'POST', '/api/meals', { day: t, title: 'Lost', buy: [''] })).s, 400); assert.deepEqual((await look()).meals, {});
  await call(sam, 'POST', '/api/meals', { day: t, title: 'Tacos', buy: ['Beef', 'Salsa'] }); assert.equal((await look(ann)).meals[t], 'Tacos'); assert.deepEqual(await list(), ['Beef', 'Salsa']);
  const beef = (await look()).groceries[0].id; await call(ann, 'POST', '/api/got', { id: beef, got: 1 }); assert.deepEqual(await list(), ['Beef*', 'Salsa']); await call(ann, 'POST', '/api/groceries', { add: ['beef', 'SALSA', 'Milk'] }); assert.deepEqual(await list(), ['Beef', 'Salsa', 'Milk']);
  await call(ann, 'POST', '/api/groceries', { id: beef, title: 'Chicken' }); await call(ann, 'POST', '/api/got', { id: beef, got: 1 }); await call(sam, 'POST', '/api/groceries/clear', {}); assert.deepEqual(await list(), ['Salsa', 'Milk']); assert.equal((await call(sam, 'POST', '/api/got', { id: beef, got: 1 })).s, 404);
  await call(sam, 'POST', '/api/meals', { day: t, title: '' }); assert.deepEqual((await look()).meals, {});
});
test('a week of dinners', async () => {
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), on = i => new Date(Date.parse(t) + i * 864e5).toISOString().slice(0, 10), list = async () => (await look(ann)).groceries.map(g => g.title + (g.got ? '*' : ''));
  const had = (await look()).groceries; for (const g of had) await call(sam, 'DELETE', '/api/groceries/' + g.id);
  await call(sam, 'POST', '/api/meals', { day: on(3), title: 'Ours' }); const buy = ['Rice (2 lb)', ...Array.from({ length: 60 }, (_, i) => 'Thing ' + i)];
  assert.equal((await call(sam, 'POST', '/api/week', { days: [{ day: on(3), title: 'Other' }, { day: on(4), title: 'Soup' }], buy })).s, 200); const m = (await look()).meals; assert.equal(m[on(3)], 'Ours'); assert.equal(m[on(4)], 'Soup'); assert.equal((await list()).length, 61);
  assert.equal((await call(sam, 'POST', '/api/week', { days: [{ day: on(5), title: 'Late' }, { day: 'x', title: 'Bad' }] })).s, 400); assert.equal((await look()).meals[on(5)], undefined);
  for (const g of (await look()).groceries.slice(1)) await call(sam, 'DELETE', '/api/groceries/' + g.id); const add = x => call(sam, 'POST', '/api/groceries', { add: [x] });
  await add('rice'); assert.deepEqual(await list(), ['Rice (2 lb)']); await add('Rice (1 lb)'); assert.deepEqual(await list(), ['Rice (2 lb)', 'Rice (1 lb)']); await call(sam, 'DELETE', '/api/groceries/' + (await look()).groceries[1].id);
  await call(sam, 'POST', '/api/got', { id: (await look()).groceries[0].id, got: 1 }); await add('Rice (3 lb)'); assert.deepEqual(await list(), ['Rice (3 lb)']);
  await call(sam, 'POST', '/api/recipes', { title: 'Quick soup', items: [['Beans', '1 can']], mins: 20 }); const r = (await call(ann, 'GET', '/api/recipes')).j.find(x => x.title === 'Quick soup'); assert.deepEqual([r.mins, r.items], [20, [['Beans', '1 can']]]); await call(sam, 'DELETE', '/api/recipes/' + r.id);
});
test('favorite meals', async () => {
  const add = b => call(sam, 'POST', '/api/recipes', { title: 'Tacos', items: [['Beef', '1 lb'], ['Salsa', '']], ...b }), list = async () => (await look(ann)).recipes; for (const bad of [{ title: '' }, { items: 'x' }, { items: [['']] }, { link: 'javascript:alert(1)' }]) assert.equal((await add(bad)).s, 400);
  await add({ link: 'https://x.test/a', notes: 'Cook it' }); assert.equal((await add({ title: 'tacos' })).s, 400); const id = (await list())[0].id, full = async () => (await call(ann, 'GET', '/api/recipes/' + id)).j; assert.deepEqual((await full()).items, [['Beef', '1 lb'], ['Salsa', '']]); assert.equal((await call(null, 'GET', '/api/recipes/' + id)).s, 401);
  await call(sam, 'POST', '/api/recipes', { add: [{ title: 'TACOS', items: [] }, { title: 'Soup', items: [], kind: 'Soups' }] }); assert.deepEqual((await list()).map(r => r.title), ['Soup', 'Tacos']); await add({ id, title: 'Fish tacos' }); assert.equal((await full()).title, 'Fish tacos'); await call(sam, 'DELETE', '/api/recipes/' + id); assert.equal((await call(ann, 'GET', '/api/recipes/' + id)).s, 404);
});
test('every button has something to do', () => {
  const at = f => fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8'), js = at('app.js'), i = js.indexOf('const act={'), acts = js.slice(i, js.indexOf("document.addEventListener('click'", i));
  const used = new Set([...(js + at('app.html')).matchAll(/data-a="(\w+)"|nb\('a','(\w+)'/g)].map(m => m[1] || m[2])); assert.ok(used.size > 20);
  assert.deepEqual([...used].filter(u => !new RegExp('[{,\\s]' + u + '\\s*[:(,]').test(acts)), []);
});
test('sleep hours', async () => {
  const set = sleep => call(sam, 'POST', '/api/settings', { ...person, sleep }), now = async () => (await look()).sleep; assert.deepEqual(await now(), ['20:30', '07:00']);
  for (const bad of ['x', ['20:30'], ['24:00', '07:00'], ['07:00', '07:00']]) assert.equal((await set(bad)).s, 400);
  await set(['21:00', '06:30']); await set(undefined); assert.deepEqual(await now(), ['21:00', '06:30']); await set(null); assert.equal(await now(), null); await set(['20:30', '07:00']);
});
test('countdowns and the budget', async () => {
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), m = async x => (await call(ann, 'GET', R + '&month=' + x)).j;
  assert.equal((await call(sam, 'POST', '/api/countdowns', { title: 'x', day: '' })).s, 400); await call(sam, 'POST', '/api/countdowns', { title: 'Trip', day: t }); await call(sam, 'POST', '/api/countdowns', { title: 'Old', day: '2020-01-01' }); await call(sam, 'POST', '/api/countdowns', { title: 'Birthday', day: '1990-03-04', yearly: true });
  let s = await look(); assert.deepEqual(s.countdowns.map(c => c.title).sort(), ['Birthday', 'Trip']); await call(sam, 'DELETE', '/api/countdowns/' + s.countdowns[0].id); assert.equal((await look()).countdowns.length, 1);
  assert.equal(s.budgets, undefined); await call(sam, 'POST', '/api/budgets', { book: 0, title: 'Groceries', cents: 60000 }); const cat = (await m('2027-01')).budgets[0].id, spend = b => call(sam, 'POST', '/api/spending', { book: 0, cents: 4550, cat, note: 'Market', day: '2027-01-31', who: 2, ...b });
  for (const bad of [{ cents: 0 }, { cents: 1.5 }, { day: '2027-02-30' }, { who: 3 }]) assert.equal((await spend(bad)).s, 400); assert.equal((await spend({ cat: 'nope' })).s, 404); assert.equal((await spend({ book: 1 })).s, 404); await spend({ book: 1, cat: null, cents: 700, day: t }); assert.deepEqual((await look()).money, [{ total: 60000, spent: 0, sort: 0 }, { total: 0, spent: 700, sort: 0 }]); await call(sam, 'DELETE', '/api/spending/' + (await m(t.slice(0, 7))).spending[0].id); await spend(); await spend({ day: '2027-02-01' });
  s = await m('2027-01'); assert.deepEqual(s.spending.map(x => [x.cents, x.cat, x.day]), [[4550, cat, '2027-01-31']]); await spend({ id: s.spending[0].id, cents: 5000 }); assert.equal((await m('2027-01')).spending[0].cents, 5000); assert.equal((await call(sam, 'GET', R + '&month=x')).s, 400);
  await call(sam, 'DELETE', '/api/budgets/' + cat); s = await m('2027-01'); assert.deepEqual([s.budgets.length, s.spending[0].cat], [0, null]); for (const x of ['2027-01', '2027-02']) for (const y of (await m(x)).spending) await call(sam, 'DELETE', '/api/spending/' + y.id);
});
const LA = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), book = async m => (await call(ann, 'GET', R + '&month=' + m)).j, brief = s => s.spending.map(x => [x.day.slice(8), x.cents, x.note, s.budgets.find(b => b.id === x.cat)?.title || '']).sort();
test('bank downloads, sorting and bills', async () => {
  const up = (t, b = 0) => call(sam, 'POST', '/api/upload?book=' + b, Buffer.from(t)); for (const c of (await book('2026-11')).budgets) await call(sam, 'DELETE', '/api/budgets/' + c.id);
  for (const t of ['Groceries', 'Fun']) await call(sam, 'POST', '/api/budgets', { book: 0, title: t, cents: 0 }); const fun = (await book('2026-11')).budgets[1].id;
  await call(sam, 'POST', '/api/spending', { book: 0, cents: 1250, cat: null, note: 'lunch', day: '2026-11-04', who: 0 });
  const csv = 'Account,x\n"Date","Description","Amount"\n11/05/2026,"POS PURCHASE TRADER JOE\'S #123 CARLSBAD CA 1234","-$45.10"\n11/05/2026,"LUNCH SPOT, INC",(12.50)\n11/06/2026,GAME HUT 4455,-20.00\n11/06/2026,GAME HUT 4455,-20.00\n11/07/2026,PAYROLL,2000.00\n11/08/2026,ONLINE TRANSFER TO SAVINGS,-300\n11/09/2026,ZELLE TRANSFER TO PAT,-15\nbad,x,-1\n';
  for (const bad of ['hello', 'Date,Description,Amount\n11/05/2026,x,5\n']) assert.equal((await up(bad)).s, 400);
  let j = (await up(csv)).j; assert.deepEqual([j.added, j.had, j.income, j.moves, j.bad], [4, 1, 1, 1, 1]); assert.deepEqual(brief(await book('2026-11')), [['04', 1250, 'lunch', ''], ['05', 4510, 'Trader Joe\'s Carlsbad', 'Groceries'], ['06', 2000, 'Game Hut', ''], ['06', 2000, 'Game Hut', ''], ['09', 1500, 'Zelle Transfer To Pat', '']]);
  j = (await up(csv)).j; assert.deepEqual([j.added, j.had], [0, 5]);
  const hut = (await book('2026-11')).spending.find(x => x.note === 'Game Hut'); await call(ann, 'POST', '/api/sort', { id: hut.id, cat: fun }); assert.equal((await book('2026-11')).spending.filter(x => x.cat === fun).length, 2);
  await call(sam, 'DELETE', '/api/spending/' + hut.id); assert.equal((await up(csv)).j.added, 0);
  const ofx = '<OFX><ACCTID>9<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261120120000<TRNAMT>-8.00<FITID>1<NAME>GAME HUT 9</STMTTRN><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261106<TRNAMT>-20.00<FITID>2<NAME>GAME HUT 4455</STMTTRN></OFX>';
  j = (await up(ofx)).j; assert.deepEqual([j.added, j.had], [1, 1]); assert.equal((await book('2026-11')).spending.find(x => x.cents === 800).cat, fun); await call(sam, 'DELETE', '/api/upload/' + j.batch); assert.ok(!(await book('2026-11')).spending.some(x => x.cents === 800));
  const t = LA(), d = +t.slice(8), m = t.slice(0, 7); assert.equal((await call(sam, 'POST', '/api/bills', { book: 0, title: 'x', cents: 5, day: 32, who: 2 })).s, 400); await call(sam, 'POST', '/api/bills', { book: 0, title: 'Power Co', cents: 9000, cat: fun, day: d, who: 2 });
  await look(); let s = await book(m); const paid = () => s.spending.filter(x => x.note === 'Power Co'); assert.deepEqual(paid().map(x => x.cents), [9000]); await call(sam, 'DELETE', '/api/spending/' + paid()[0].id); s = await book(m); assert.equal(paid().length, 0); await call(sam, 'DELETE', '/api/bills/' + s.bills[0].id);
});
test('a linked bank', async () => {
  const t = LA(), m = t.slice(0, 7), A = { account_id: 'a1', name: 'Checking', mask: '1111', type: 'depository' }, P = (i, amount, merchant_name, primary, x) => ({ transaction_id: i, account_id: 'a1', amount, date: t, merchant_name, name: merchant_name, pending: false, personal_finance_category: { primary, detailed: primary }, ...x });
  let page = {}, done = false, login = false; g.plaid.answer = (p, b) => { if (p === '/link/token/create') return { link_token: 'lt', hosted_link_url: 'https://secure.plaid.com/hl/x' }; if (p === '/link/token/get') return { link_sessions: done ? [{ results: { item_add_results: [{ public_token: 'pub', institution: { institution_id: 'ins_1', name: 'Test CU' }, accounts: [A] }] } }] : [{}] }; if (p === '/item/public_token/exchange') return { access_token: 'access-very-secret', item_id: 'i' + g.plaid.calls.filter(c => c[0] === p).length };
    if (p === '/transactions/sync') return login ? { error_code: 'ITEM_LOGIN_REQUIRED' } : { added: [], modified: [], removed: [], next_cursor: 'c', has_more: false, transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE', accounts: [A, { ...A, account_id: 'a2', mask: '2222' }], ...(b.cursor && b.cursor !== 'half' ? page : page.first?.[b.cursor || ''] || page) }; return {}; };
  await call(sam, 'POST', '/api/spending', { book: 0, cents: 777, cat: null, note: 'typed', day: t, who: 1 }); assert.equal((await call(null, 'POST', '/api/link', { book: 0 })).s, 401);
  assert.match((await call(sam, 'POST', '/api/link', { book: 0 })).j.url, /plaid/); const made = g.plaid.calls[0]; assert.deepEqual([made[1].products, made[1].hosted_link.completion_redirect_uri, made[2]], [['transactions'], B + '/?bank=1#budget', 'plaid-secret-x']);
  await call(sam, 'POST', '/api/linked', {}); assert.equal((await book(m)).bank.banks.length, 0); done = true;
  page = { first: { '': { added: [P('1', 30, 'Aldi', 'FOOD_AND_DRINK'), P('2', 7.77, 'Kiosk', 'GENERAL_MERCHANDISE'), P('3', 500, 'Card pay', 'LOAN_PAYMENTS', { personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } })], next_cursor: 'half', has_more: true }, half: { added: [P('4', -900, 'Job', 'INCOME'), P('5', -5, 'Aldi', 'FOOD_AND_DRINK'), P('6', 40, 'Diner', 'FOOD_AND_DRINK', { pending: true })], next_cursor: 'c', has_more: false } } };
  assert.match((await call(sam, 'POST', '/api/linked', {})).j.note, /linked/); let s = await book(m); const bank = async () => (s = await book(m)).spending.filter(x => x.src !== 'file').map(x => [x.cents, x.note]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(await bank(), [[-500, 'Aldi'], [777, 'typed'], [3000, 'Aldi'], [4000, 'Diner']]); assert.ok(!JSON.stringify(s).includes('secret')); assert.equal(s.bank.left, 9); for (const f of ['calendar.db', 'calendar.db-wal']) assert.ok(!fs.readFileSync(path.join(dir, f)).includes('access-very-secret'));
  // the pending meal posts with a tip, keeping its category; a removed charge goes away; and a failed sign-in asks for a new one
  const din = s.spending.find(x => x.note === 'Diner'), cat = s.budgets[1].id; await call(sam, 'POST', '/api/sort', { id: din.id, cat }); page = { first: { '': { added: [P('7', 48, 'Diner', 'FOOD_AND_DRINK', { pending_transaction_id: '6' })], removed: [{ transaction_id: '6' }, { transaction_id: '1' }, { transaction_id: '2' }] } } };
  login = true; const resync = async () => { await call(sam, 'POST', '/api/acct', { id: 'a2', book: -1 }); await call(sam, 'POST', '/api/acct', { id: 'a2', book: 0 }); };
  await resync(); s = await book(m); assert.equal(s.bank.banks[0].err, 'signin'); assert.equal((await bank()).length, 4); login = false; await call(sam, 'POST', '/api/link', { bank: s.bank.banks[0].id }); assert.equal(g.plaid.calls.at(-1)[1].access_token, 'access-very-secret');
  done = false; await call(sam, 'POST', '/api/linked', {}); assert.deepEqual(await bank(), [[-500, 'Aldi'], [777, 'typed'], [4800, 'Diner']]); assert.deepEqual([s.bank.banks[0].err, s.spending.find(x => x.note === 'Diner').cat], ['', cat]);
  await call(sam, 'POST', '/api/acct', { id: 'a1', book: 1 }); assert.equal((await book(m)).spending.find(x => x.note === 'Diner').book, 1);
  done = true; await call(sam, 'POST', '/api/link', { book: 0 }); assert.match((await call(sam, 'POST', '/api/linked', {})).j.note, /already/); s = await book(m); assert.deepEqual([s.bank.banks.length, s.bank.left], [1, 8]); assert.equal(g.plaid.calls.at(-1)[0], '/item/remove');
  await call(sam, 'DELETE', '/api/banks/' + s.bank.banks[0].id); s = await book(m); assert.equal(s.bank.banks.length, 0); assert.ok(s.spending.some(x => x.note === 'Diner'));
});
test('rules', async () => {
  const get = async () => (await look(ann)).rules, add = b => call(sam, 'POST', '/api/rules', b); assert.equal((await add({ title: ' ' })).s, 400); await add({ title: 'One' }); await add({ title: 'Two' }); let l = await get(); assert.deepEqual(l.map(r => r.title), ['One', 'Two']);
  await add({ id: l[0].id, title: 'First' }); await call(ann, 'DELETE', '/api/rules/' + l[1].id); assert.deepEqual((await get()).map(r => r.title), ['First']); assert.equal((await add({ id: l[1].id, title: 'x' })).s, 404);
});
test('photos keep their place and credit', async () => {
  const jpg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(100)]), q = o => '/api/photos?' + new URLSearchParams(o);
  assert.equal((await call(sam, 'POST', q({ cap: 'Porto', link: 'javascript:1' }), jpg)).s, 400); await call(sam, 'POST', q({ cap: 'Porto, Portugal', by: 'A. Person, CC BY 4.0', link: 'https://x.test/p' }), jpg);
  const p = (await look()).photos[0]; assert.deepEqual([p.cap, p.by, p.link], ['Porto, Portugal', 'A. Person, CC BY 4.0', 'https://x.test/p']); await call(sam, 'POST', '/api/photos/' + p.id, { cap: 'Gaia' }); assert.equal((await look()).photos[0].cap, 'Gaia');
  assert.equal((await call(sam, 'POST', '/api/photos/none', { cap: 'x' })).s, 404); await call(sam, 'DELETE', '/api/photos/' + p.id);
});
test('photos are checked and private', async () => {
  assert.equal((await call(sam, 'POST', '/api/photos', Buffer.from('<script>'))).s, 400); assert.equal((await call(sam, 'POST', '/api/photos', Buffer.alloc(9e6, 255))).s, 413);
  const jpg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(100)]); assert.equal((await call(sam, 'POST', '/api/photos', jpg)).s, 200); const p = (await look()).photos[0];
  assert.equal((await call(ann, 'GET', p.src)).h.get('content-type'), 'image/jpeg'); assert.equal((await call(null, 'GET', p.src)).s, 401); assert.equal((await call(sam, 'DELETE', '/api/photos/' + p.id)).s, 200); assert.equal((await call(sam, 'GET', p.src)).s, 404);
});
test('the town for the weather', async () => {
  assert.equal((await call(sam, 'POST', '/api/settings', { ...person, place: { name: 'x', lat: 'a', lon: 1 } })).s, 400); const place = { name: 'Springfield, Illinois', lat: 39.8, lon: -89.6 };
  assert.equal((await call(sam, 'POST', '/api/settings', { ...person, place })).s, 200); assert.deepEqual((await look()).place, place);
});
test('Google calendars', async () => {
  const no = await call(sam, 'POST', '/api/settings', { ...person, cals: [{ id: 'secret@x.com', who: 0 }] }); assert.equal(no.s, 400); assert.match(no.j.error, /Share it with cal@svc/);
  assert.equal((await call(sam, 'POST', '/api/settings', { ...person, cals: [{ id: 'sam@x.com', who: 0 }, { id: 'view@x.com', who: 1 }] })).s, 200);
  const s = await look(), by = i => s.events.find(e => e.id === i); assert.deepEqual([by('one').date, by('one').start, by('one').end, by('one').ro], ['2027-01-05', '14:00', '15:00', false]); assert.deepEqual([by('trip').date, by('trip').endDate, by('trip').all], ['2027-01-08', '2027-01-10', true]);
  assert.equal(by('gift').title, 'Busy'); assert.ok(!JSON.stringify(s).includes('Buy ring')); assert.ok(s.cals[1].ro); assert.ok(!JSON.stringify(s).includes('PRIVATE'));
  const last = () => g.calls.at(-1), old = (e, scope) => ({ src: 'google', cal: e.cal, id: e.id, series: e.series, date: e.date, scope });
  await call(sam, 'POST', '/api/events', { ...E, who: 0, rep: 'weekly' }); assert.deepEqual([last().m, last().b.start, last().b.recurrence], ['POST', { dateTime: '2027-01-04T18:00:00', timeZone: 'America/Los_Angeles' }, ['RRULE:FREQ=WEEKLY']]);
  const n = g.calls.length; await call(sam, 'POST', '/api/events', { ...E, who: 1, title: 'Hers' }); assert.equal(g.calls.length, n); assert.equal((await ev('Hers'))[0].src, 'local');
  await call(sam, 'POST', '/api/events', { ...E, who: 0, title: 'Yoga', date: '2027-01-12', start: '18:00', end: '19:00', old: old(by('s_1'), 'all') }); assert.equal(last().e, 's'); assert.equal(last().b.start.dateTime, '2026-06-02T18:00:00'); assert.equal(last().b.recurrence, undefined);
  assert.equal((await call(sam, 'POST', '/api/events', { ...E, who: 0, date: '2027-01-13', old: old(by('s_1'), 'all') })).s, 400); await call(sam, 'POST', '/api/events', { ...E, who: 0, date: '2027-01-13', old: old(by('s_1'), 'one') }); assert.equal(last().e, 's_1');
  await call(sam, 'POST', '/api/events/delete', old(by('s_1'), 'one')); assert.deepEqual([last().m, last().e], ['DELETE', 's_1']); assert.equal((await call(sam, 'POST', '/api/events', { ...E, who: 0, old: old(by('gift'), 'one') })).s, 403);
});
test('the recap covers the last full week', async () => {
  const t = LA(), sun = new Date(t + 'T12:00:00Z').getUTCDay(), day = n => new Date(Date.parse(t + 'T12:00:00Z') + (n - sun) * 864e5).toISOString().slice(0, 10), was = (await look()).recap, s = await book(day(-1).slice(0, 7)), chore = s.chores[0].id, cat = s.budgets.find(b => b.book === 0);
  assert.deepEqual([was.from, was.to], [day(-7), day(-1)]); for (const n of [-8, -7, -1, 0]) { await call(sam, 'POST', '/api/done', { chore, day: day(n), who: 1 }); await call(sam, 'POST', '/api/spending', { book: 0, cents: 1e6, cat: cat.id, note: 'recap', day: day(n), who: 0 }); }
  const r = (await look()).recap; assert.equal(r.spent - was.spent, 2e6); assert.equal(r.top[0].title, cat.title); assert.equal(r.chores[1], 2); assert.ok(r.habits.every(([k, n]) => k <= n));
});
test('common categories are added once, and old repeats are merged', async () => {
  const m = LA().slice(0, 7), names = async () => (await book(m)).budgets.filter(b => b.book === 0).map(b => b.title); await Promise.all([1, 2, 3].map(() => call(sam, 'POST', '/api/starters', {}))); let l = await names(); assert.equal(l.length, 7); assert.equal(new Set(l).size, 7);
  assert.equal((await call(sam, 'POST', '/api/budgets', { book: 0, title: 'groceries ', cents: 5 })).s, 400); const s = await book(m), gas = s.budgets.find(b => b.title === 'Gas'); assert.equal((await call(sam, 'POST', '/api/budgets', { id: gas.id, title: 'Fun', cents: 5 })).s, 400); assert.equal((await call(sam, 'POST', '/api/budgets', { id: gas.id, title: 'Gas', cents: 5 })).s, 200);
  kid.kill(); await new Promise(r => kid.on('exit', r)); const db = new Database(path.join(dir, 'calendar.db')), n = db.prepare('SELECT count(*) n FROM spending').get().n; db.exec("INSERT INTO budgets VALUES('dup',0,'gas',900,99); INSERT INTO stores VALUES(0,'pump town','dup'); INSERT INTO bills VALUES('bb',0,'b',1,'dup',31,2,'','9999-12'); INSERT INTO spending(id,book,cat,cents,note,day,who,at) VALUES('sp',0,'dup',4321,'x','2026-01-01',0,1)"); db.close(); await boot();
  const after = new Database(path.join(dir, 'calendar.db'), { readonly: true }), g1 = q => after.prepare(q).get(); assert.equal((await names()).length, 7); assert.deepEqual([g1('SELECT count(*) n FROM spending').n, g1("SELECT cat FROM spending WHERE id='sp'").cat, g1("SELECT cat FROM stores WHERE k='pump town'").cat, g1("SELECT cat FROM bills WHERE id='bb'").cat, g1(`SELECT cents FROM budgets WHERE id='${gas.id}'`).cents], [n + 1, gas.id, gas.id, gas.id, 900]); after.close();
});
test('data and sign-ins survive a restart', async () => { kid.kill(); await new Promise(r => kid.on('exit', r)); await boot(); const s = await look(); assert.equal(s.names[1], 'Ann'); assert.equal(s.chores.length, 1); assert.deepEqual([s.habits.length, s.goals[0].n], [1, 4]); });
test('names, passwords, signing out and guessing', async () => {
  const other = {}; await call(other, 'POST', '/api/login', { name: 'Sam', pass: 'long-password-1' }); assert.equal((await call(sam, 'POST', '/api/password', { now: 'bad', next: 'another-password' })).s, 403); assert.equal((await call(sam, 'POST', '/api/password', { now: 'long-password-1', next: 'another-password' })).s, 200);
  assert.equal((await call(other, 'GET', R)).s, 401); assert.equal((await call(sam, 'GET', R)).s, 200); await call(sam, 'POST', '/api/settings', { ...person, names: ['Samuel', 'Sam'] }); assert.equal((await call({}, 'POST', '/api/login', { name: 'samuel', pass: 'another-password' })).s, 200);
  const gone = { c: ann.c }; await call(ann, 'POST', '/api/logout', {}); assert.equal((await call(gone, 'GET', R)).s, 401);
  const tries = await Promise.all(Array.from({ length: 14 }, () => call({}, 'POST', '/api/login', { name: 'sam', pass: 'guess' }))); assert.equal(tries.filter(t => t.s === 429).length, 4);
});
