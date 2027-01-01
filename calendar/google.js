// Google Calendar through a service account: each person shares their calendar with its address, so no one's Google password or sign-in is stored.
import crypto from 'node:crypto';
import { addDays, span } from './dates.js';
export function makeGoogle(env) {
const API = env.GOOGLE_API || 'https://www.googleapis.com/calendar/v3', TOKEN = env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
let key = null;
if (env.GOOGLE_KEY) try { const s = env.GOOGLE_KEY.trim(); key = JSON.parse(s[0] === '{' ? s : Buffer.from(s, 'base64').toString()); if (!key.client_email || !key.private_key) throw 0; } catch { key = null; console.error('GOOGLE_KEY is not a valid service account key'); }
const oops = (msg, code = 502) => Object.assign(new Error(msg), { friendly: true, code });
let tok = { until: 0 };
async function token() {
  if (Date.now() < tok.until) return tok.v;
  const now = Math.floor(Date.now() / 1000), b = o => Buffer.from(JSON.stringify(o)).toString('base64url'), head = b({ alg: 'RS256', typ: 'JWT' }) + '.' + b({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/calendar', aud: TOKEN, iat: now, exp: now + 3600 });
  const r = await fetch(TOKEN, { method: 'POST', signal: AbortSignal.timeout(8000), body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + crypto.sign('RSA-SHA256', Buffer.from(head), key.private_key).toString('base64url') }) });
  if (!r.ok) throw new Error('Google token ' + r.status); const j = await r.json(); tok = { v: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 }; return tok.v;
}
async function call(method, p, q, body) {
  if (!key) throw oops('Google Calendar is not connected yet.', 400);
  let r; try { r = await fetch(`${API}${p}${q ? '?' + new URLSearchParams(q) : ''}`, { method, signal: AbortSignal.timeout(8000), headers: { Authorization: 'Bearer ' + await token(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }); }
  catch (e) { console.error('google', e.message); throw oops('Google Calendar did not answer. Try again in a minute.'); }
  if (r.status === 204) return null; if (r.ok) return r.json();
  console.error('google', method, r.status); if (r.status === 404 || r.status === 410) throw oops('Google can\'t find that. It may have been deleted or no longer shared.', 404); if (r.status === 403) throw oops('Google won\'t allow that. Check that the calendar is shared with "Make changes to events".', 403);
  throw oops('Google Calendar had a problem. Try again in a minute.');
}
const E = encodeURIComponent, cal = i => `/calendars/${E(i)}/events`, info = new Map(), cache = new Map();
// Times come back in the household's zone, so the first 16 letters are the time on the wall.
const wall = t => t.date ? { d: t.date } : { d: t.dateTime.slice(0, 10), t: t.dateTime.slice(11, 16) };
function shape(e, c, ro) {
  const a = wall(e.start), z = wall(e.end), all = !a.t, hide = e.visibility === 'private' || e.visibility === 'confidential'; let endDate = all ? addDays(z.d, -1) : z.d, end = z.t || '';
  if (!all && end === '00:00' && endDate > a.d) { endDate = addDays(endDate, -1); end = '23:59'; } if (endDate < a.d) endDate = a.d;
  return { src: 'google', cal: c.id, id: e.id, series: e.recurringEventId || '', who: c.who, title: hide ? 'Busy' : e.summary || 'Busy', where: hide ? '' : e.location || '', all, date: a.d, endDate, start: a.t || '', end, rep: e.recurringEventId ? 'google' : '', ro: ro || hide || !e.summary || e.locked || !['default', 'fromGmail', undefined].includes(e.eventType) };
}
async function fetchCal(c, from, to, tz) {
  const items = []; let page, role, name;
  do { const j = await call('GET', cal(c.id), { singleEvents: true, maxResults: 2500, timeZone: tz, timeMin: addDays(from, -1) + 'T00:00:00Z', timeMax: addDays(to, 2) + 'T00:00:00Z', ...(page ? { pageToken: page } : {}) }); items.push(...(j.items || [])); page = j.nextPageToken; role = j.accessRole; name = j.summary; } while (page);
  info.set(c.id, { role, name }); return items.filter(e => e.status !== 'cancelled' && e.start && e.eventType !== 'workingLocation');
}
const when = (e, tz) => e.all ? { start: { date: e.date, dateTime: null, timeZone: null }, end: { date: addDays(e.endDate, 1), dateTime: null, timeZone: null } } : { start: { dateTime: `${e.date}T${e.start}:00`, timeZone: tz, date: null }, end: { dateTime: `${e.endDate}T${e.end}:00`, timeZone: tz, date: null } };
const rule = r => r ? ['RRULE:FREQ=' + r.toUpperCase()] : [], clean = w => ({ start: JSON.parse(JSON.stringify(w.start, (k, v) => v ?? undefined)), end: JSON.parse(JSON.stringify(w.end, (k, v) => v ?? undefined)) });
return {
  email: () => key?.client_email || '',
  known: i => !!key && !!info.get(i) && !/reader/i.test(info.get(i).role || 'reader'),
  // What we know about a calendar is lost when idle, so ask again rather than guess.
  async writable(i) { if (key && !info.get(i)) { const e = await this.test(i); if (e) throw oops(e); } return this.known(i); },
  async test(i) { if (!key) return 'Google Calendar is not connected on the server yet.'; try { const j = await call('GET', cal(i), { maxResults: 1 }); info.set(i, { role: j.accessRole, name: j.summary }); return ''; } catch (e) { return e.code === 404 ? `Can't open ${i}. Share it with ${key.client_email} first.` : e.message; } },
  async list(cals, from, to, tz) {
    const out = { cals: [], events: [] }; if (cache.size > 60) cache.clear();
    await Promise.all(cals.map(async c => {
      const k = [c.id, from, to, tz].join('|'); let h = cache.get(k), err = '';
      if (!h || Date.now() - h.at > 24e4) try { h = { at: Date.now(), l: await fetchCal(c, from, to, tz) }; cache.set(k, h); } catch (e) { err = e.message; if (h) h.at = Date.now() - 18e4; }
      const ro = !this.known(c.id); out.cals.push({ ...c, name: info.get(c.id)?.name || c.id, ro, err }); for (const e of h?.l || []) { const s = shape(e, c, ro); if (s.date <= to && s.endDate >= from) out.events.push(s); }
    }));
    out.cals.sort((a, b) => cals.findIndex(c => c.id === a.id) - cals.findIndex(c => c.id === b.id)); return out;
  },
  async insert(i, e, tz) { await call('POST', cal(i), { sendUpdates: 'none' }, { summary: e.title, location: e.where, ...clean(when(e, tz)), recurrence: rule(e.rep) }); cache.clear(); },
  async update(from, to, o, e, tz) {
    const series = o.scope === 'all' && o.series, id = series || o.id, p = `${cal(from)}/${E(id)}`, cur = await call('GET', p, { timeZone: tz }); let w = when(e, tz);
    const s = shape(cur, { id: from, who: 0 }, false); if (s.ro) throw oops('This event can only be changed in Google Calendar.', 403);
    if (series) { // move the whole series by however far this one moved
      const by = span(o.date, e.date); if (by && (cur.recurrence || []).some(r => /BYDAY|BYMONTHDAY|UNTIL|EXDATE|RDATE/.test(r))) throw oops('To move this to another day, choose "Only this one", or change the series in Google Calendar.', 400);
      const d = addDays(s.date, by); w = when({ ...e, date: d, endDate: addDays(d, span(e.date, e.endDate)) }, tz);
    }
    const b = { summary: e.title, location: e.where, ...w }; if (!series && !o.series && e.rep) b.recurrence = rule(e.rep);
    await call('PATCH', p, { sendUpdates: 'none' }, b); if (to !== from) await call('POST', p + '/move', { destination: to, sendUpdates: 'none' }); cache.clear();
  },
  async remove(i, id) { await call('DELETE', `${cal(i)}/${E(id)}`, { sendUpdates: 'none' }); cache.clear(); },
};
}
