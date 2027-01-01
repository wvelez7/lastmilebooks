// Runs the real server against stand-ins for Google and the weather service.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-')), { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const g = { calls: [], events: {
  one: { id: 'one', summary: 'Dentist', start: { dateTime: '2027-01-05T14:00:00-08:00' }, end: { dateTime: '2027-01-05T15:00:00-08:00' } },
  trip: { id: 'trip', summary: 'Trip', start: { date: '2027-01-08' }, end: { date: '2027-01-11' } },
  gift: { id: 'gift', summary: 'Buy ring', visibility: 'private', start: { dateTime: '2027-01-06T12:00:00-08:00' }, end: { dateTime: '2027-01-06T13:00:00-08:00' } },
  s_1: { id: 's_1', recurringEventId: 's', summary: 'Yoga', start: { dateTime: '2027-01-12T17:30:00-08:00' }, end: { dateTime: '2027-01-12T18:30:00-08:00' } } },
  s: { id: 's', summary: 'Yoga', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'], start: { dateTime: '2026-06-02T17:30:00-07:00' }, end: { dateTime: '2026-06-02T18:30:00-07:00' } } };
const fake = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
  const u = new URL(q.url, 'http://x'), s = (v, c = 200) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(v)); };
  if (u.pathname === '/token') return s({ access_token: 't', expires_in: 3600 });
  const [, , c, , e] = u.pathname.split('/').map(decodeURIComponent); if (c === 'secret@x.com') return s({}, 404);
  if (q.method === 'GET' && !e) return s({ summary: c, accessRole: c.startsWith('view') ? 'reader' : 'writer', items: c.startsWith('sam') ? Object.values(g.events) : [] });
  if (q.method === 'GET') return s(e === 's' ? g.s : g.events[e] || {});
  g.calls.push({ m: q.method, c, e, b: b && JSON.parse(b), q: Object.fromEntries(u.searchParams) }); if (q.method === 'DELETE') { r.writeHead(204); return r.end(); } s({});
}); });
await new Promise(r => fake.listen(0, '127.0.0.1', r)); const F = 'http://127.0.0.1:' + fake.address().port;
const env = { PATH: process.env.PATH, PORT: '0', DATA_DIR: dir, SETUP_CODE: 'correct-horse-battery', GOOGLE_API: F, GOOGLE_TOKEN_URL: F + '/token', GOOGLE_KEY: Buffer.from(JSON.stringify({ client_email: 'cal@svc', private_key: privateKey })).toString('base64') };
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
test('data and sign-ins survive a restart', async () => { kid.kill(); await new Promise(r => kid.on('exit', r)); await boot(); const s = await look(); assert.equal(s.names[1], 'Ann'); assert.equal(s.chores.length, 1); });
test('names, passwords, signing out and guessing', async () => {
  const other = {}; await call(other, 'POST', '/api/login', { name: 'Sam', pass: 'long-password-1' }); assert.equal((await call(sam, 'POST', '/api/password', { now: 'bad', next: 'another-password' })).s, 403); assert.equal((await call(sam, 'POST', '/api/password', { now: 'long-password-1', next: 'another-password' })).s, 200);
  assert.equal((await call(other, 'GET', R)).s, 401); assert.equal((await call(sam, 'GET', R)).s, 200); await call(sam, 'POST', '/api/settings', { ...person, names: ['Samuel', 'Sam'] }); assert.equal((await call({}, 'POST', '/api/login', { name: 'samuel', pass: 'another-password' })).s, 200);
  const gone = { c: ann.c }; await call(ann, 'POST', '/api/logout', {}); assert.equal((await call(gone, 'GET', R)).s, 401);
  const tries = await Promise.all(Array.from({ length: 14 }, () => call({}, 'POST', '/api/login', { name: 'sam', pass: 'guess' }))); assert.equal(tries.filter(t => t.s === 429).length, 4);
});
