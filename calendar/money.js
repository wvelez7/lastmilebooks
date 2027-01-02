// Reads purchases out of bank downloads and what Plaid sends. Nothing here touches the disk or the network.
import crypto from 'node:crypto';
import { isDate } from './dates.js';

const pad = n => String(n).padStart(2, '0');
// "-$1,234.50", "(12.00)" and "12" as whole cents, or null.
export function toCents(v) {
  let s = String(v ?? '').replace(/[$\s]|USD/gi, ''); const neg = /^\(.*\)$/.test(s) || /^-|-$/.test(s); s = s.replace(/[()+-]/g, '');
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) s = s.replace(/,/g, ''); if (!/^(\d+(\.\d{1,2}0*)?|\.\d{1,2})$/.test(s)) return null;
  const c = Math.round(Number(s) * 100); return c > 1e9 ? null : neg ? -c : c;
}
// The store's name without the bank's extra words, card digits, store numbers and order codes.
export function shopName(raw) {
  let s = String(raw ?? '').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
  s = s.replace(/^((pos|debit|credit|visa|card|checkcard|check card|point of sale|purchase|withdrawal|recurring|signature|pin|ach|external|electronic|payment|transaction|online|preauthorized|pre-authorized|authorized|dda|at|to|from)\b[\s:/#*-]*)+/i, '');
  s = s.replace(/^(sq|tst|sp|pp|paypal|py|dd|ic)\s?\*\s?/i, '').replace(/\*.*$/, '').replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, ' ').replace(/\b(card|ending)( in| ending in)? ?[x*#]*\d{2,}/gi, ' ').replace(/[#x]*\d{3,}\S*/gi, ' ').replace(/#\s?\d+/g, ' ');
  s = s.replace(/\s+/g, ' ').replace(/^[\s\-:,.]+|[\s\-:,]+$/g, '').slice(0, 60).trim();
  if (s === s.toUpperCase()) s = s.replace(/(.{4,}) (A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])( US)?$/, '$1'); // the state
  return s && s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s\-&/.])([a-z])/g, (_, a, b) => a + b.toUpperCase()) : s;
}
// What counts as the same store: its first two words, or three where the first says little.
export function shopKey(name) {
  const w = String(name).toLowerCase().replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(x => x && x !== 'the');
  return w.slice(0, /^(san|los|las|la|el|st|city|north|south|new)$/.test(w[0]) ? 3 : 2).join(' ');
}
function cells(t) {
  const rows = [], sep = (t.split('\n', 1)[0].match(/\t/g) || []).length > 1 ? '\t' : ','; let row = [], c = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const x = t[i]; if (q) { if (x === '"') { if (t[i + 1] === '"') { c += x; i++; } else q = false; } else c += x; }
    else if (x === '"') q = true; else if (x === sep) { row.push(c.trim()); c = ''; } else if (x === '\n') { row.push(c.trim()); rows.push(row); row = []; c = ''; } else if (x !== '\r') c += x;
  }
  if (c || row.length) { row.push(c.trim()); rows.push(row); } return rows;
}
function toDay(v) {
  let m = /^(\d{4})-?(\d\d)-?(\d\d)/.exec(v), d = m && `${m[1]}-${m[2]}-${m[3]}`;
  if (!m && (m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d\d)\b/.exec(v))) d = `${m[3].length === 2 ? '20' + m[3] : m[3]}-${pad(m[1])}-${pad(m[2])}`;
  return isDate(d) ? d : null;
}
// Moving money between your own accounts, or paying off a card whose purchases are counted already, isn't spending.
const MOVE = /\btransfer\b|\bxfer\b|\btfr\b|credit card (payment|pmt)|\b(card|crd|cc) (payment|pmt|autopay)\b|\bautopay pymt\b|\bepay\b/i, OWN = /zelle|venmo|cash app/i;
/** Returns { rows: [{ day, cents, store, ref }], income, moves }, or throws an Error with a message to show. */
export function readFile(t) {
  t = String(t).replace(/^\uFEFF/, ''); const raw = []; let income = 0, moves = 0;
  if (/<OFX>/i.test(t)) {
    const acct = /<ACCTID>([^<\r\n]*)/i.exec(t)?.[1] || '';
    for (const b of t.split(/<STMTTRN>/i).slice(1)) {
      const s = b.split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0], g = k => new RegExp(`<${k}>([^<\\r\\n]*)`, 'i').exec(s)?.[1].trim() || '', id = g('FITID');
      raw.push({ day: toDay(g('DTUSER') || g('DTPOSTED')), cents: toCents(g('TRNAMT')), names: [g('NAME'), g('MEMO')], id: id && acct + '|' + id, kind: g('TRNTYPE') });
    }
  } else {
    const rows = cells(t), col = (r, ...l) => { for (const re of l) { const i = r.findIndex(x => re.test(x)); if (i >= 0) return i; } return -1; };
    const top = rows.findIndex(r => col(r, /date/i) >= 0 && col(r, /amount|debit|withdrawal/i) >= 0); if (top < 0) throw Error('That file isn\'t one this can read. Download your transactions as CSV, QFX or OFX.');
    const h = rows[top], day = col(h, /^(transaction|trans\.?) ?date$/i, /^date$/i, /date/i), out = col(h, /^(debit|withdrawal)s?( amount)?$/i, /amount.*(debit|withdrawal)|(debit|withdrawal).*amount/i), inn = col(h, /^(credit|deposit)s?( amount)?$/i, /amount.*(credit|deposit)|(credit|deposit).*amount/i), amt = col(h, /^(transaction )?amount$/i, /^amount/i), type = col(h, /^(transaction )?type$/i, /credit.?debit|debit.?credit|indicator/i), st = col(h, /^status$/i);
    const names = [col(h, /^(description|merchant|payee|name)$/i, /description|merchant|payee/i), col(h, /^memo$/i, /original|memo|statement|extended|detail/i)].filter(i => i >= 0), two = out >= 0 && inn >= 0 && out !== inn;
    const body = rows.slice(top + 1).filter(r => r[day] && !(st >= 0 && /pending/i.test(r[st])));
    for (const r of body) { let c; if (two || amt < 0) { const a = toCents(r[out]), b = inn >= 0 ? toCents(r[inn]) : null; c = a ? -Math.abs(a) : b ? Math.abs(b) : a ?? b; } else { c = toCents(r[amt]); if (c > 0 && type >= 0 && /debit|withdraw|purchase|^dr$/i.test(r[type])) c = -c; } raw.push({ day: toDay(r[day]), cents: c, names: names.map(i => r[i] || ''), kind: '' }); }
    if (raw.length && !raw.some(r => r.cents < 0)) throw Error('Every amount in that file looks like money coming in, so nothing was added. Try the QFX or OFX download.');
  }
  const good = raw.filter(r => r.day && Number.isInteger(r.cents)); if (!good.length) throw Error('There are no transactions in that file.');
  const seen = new Map(), rows = [];
  for (const r of good) {
    if (r.cents >= 0) { if (r.cents) income++; continue; } const all = r.names.join(' ');
    if (MOVE.test(all) && !OWN.test(all) || /^XFER$/i.test(r.kind)) { moves++; continue; }
    const store = r.names.map(shopName).find(Boolean) || '', k = r.id || [r.day, r.cents, r.names.join('|').toLowerCase()].join('|'), n = (seen.get(k) || 0) + 1; seen.set(k, n); if (r.id && n > 1) continue;
    rows.push({ day: r.day, cents: -r.cents, store, ref: 'f:' + crypto.createHash('sha256').update(k + '|' + n).digest('base64url').slice(0, 22) });
  }
  return { rows, income, moves, bad: raw.length - good.length };
}
/** One Plaid transaction as { day, cents, store }, or null when it isn't spending. Refunds have negative cents. */
export function fromPlaid(x) {
  const c = x.personal_finance_category || {}, kind = c.primary || '', what = c.detailed || '', raw = [x.merchant_name, x.name, x.original_description].filter(Boolean).join(' '), cents = Math.round(x.amount * 100);
  if (!cents || !isDate(x.date) || x.iso_currency_code && x.iso_currency_code !== 'USD') return null;
  if (cents < 0 && (!kind || /^(INCOME|TRANSFER|LOAN|BANK_FEES|OTHER)/.test(kind) || MOVE.test(raw))) return null;
  if (!OWN.test(raw) && (/CREDIT_CARD_PAYMENT|^TRANSFER_OUT_(ACCOUNT_TRANSFER|SAVINGS|INVESTMENT)/.test(what) || !kind && MOVE.test(raw))) return null;
  return { day: isDate(x.authorized_date) ? x.authorized_date : x.date, cents, store: x.merchant_name ? String(x.merchant_name).slice(0, 60) : shopName(x.name || x.original_description), kind: what || kind };
}
// A first guess for stores nobody has sorted yet: [stores, Plaid's own category, words to look for in your category names]. The first line that fits wins.
const GUESS = [[/costco gas|shell|chevron|arco\b|mobil|exxon|76 |valero|circle k|sinclair|speedway|fuel|gas station/i, /TRANSPORTATION_GAS/, /^gas\b|fuel|\bcar\b/i], [/grocer|market\b|trader joe|vons|ralphs|albertsons|safeway|kroger|aldi\b|costco|sprouts|whole foods|stater|winco|smart & final|food 4 less/i, /GROCERIES/, /grocer|^food/i],
  [/restaurant|pizza|taco|burger|grill|cafe|coffee|starbucks|mcdonald|chipotle|in-n-out|chick-fil|doordash|grubhub|uber eats|sushi|bbq|kitchen|diner|wendy|subway|panda|bakery/i, /^FOOD_AND_DRINK/, /eating|restaurant|dining|take ?out/i], [/mortgage|apartment|property m/i, /_RENT$|MORTGAGE/, /rent|mortgage|housing/i],
  [/electric|sdge|edison|water dist|water auth|internet|comcast|xfinity|cox comm|spectrum|verizon|t-mobile|at&t|utility/i, /^RENT_AND_UTILITIES/, /utilit|^bills/i], [/netflix|spotify|hulu|disney|cinema|theat|amc |steam|nintendo|playstation|ticketmaster/i, /^ENTERTAINMENT/, /\bfun\b|entertain/i], [/amazon|walmart|target|best buy|ebay|etsy|marshalls|ross\b|tj ?maxx/i, /^GENERAL_MERCHANDISE/, /shopping/i], [/pharmacy|cvs|walgreens|dental|medical|clinic|hospital/i, /^MEDICAL/, /health|medical/i]];
export function guess(store, cats, kind = '') { const at = f => { const g = GUESS.find(f), hit = g && cats.find(x => g[2].test(x.title)); return hit ? hit.id : null; }; return (kind && at(g => g[1].test(kind))) || at(g => g[0].test(store)); }
