// Linked banks, through Plaid (plaid.com/docs). People sign in to their bank on Plaid's own page, so no bank password ever comes here.
import crypto from 'node:crypto';

export function makePlaid(env) {
  const id = (env.PLAID_CLIENT_ID || '').trim(), secret = (env.PLAID_SECRET || '').trim(), base = env.PLAID_API || 'https://production.plaid.com', on = !!(id && secret);
  // Access tokens are stored encrypted, with a key made from the setup code, so a copy of the database alone can't read a bank.
  const key = crypto.hkdfSync('sha256', env.SETUP_CODE || '', '', 'bank tokens', 32), K = Buffer.from(key);
  const oops = (msg, extra) => Object.assign(Error(msg), { friendly: true, ...extra });
  const seal = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', K, iv), b = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); };
  const open = s => { try { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', K, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return d.update(b.subarray(28), undefined, 'utf8') + d.final('utf8'); } catch { throw oops('The setup code on the server changed, so this bank has to be linked again.'); } };
  async function call(path, body) {
    if (!on) throw oops('Plaid isn\'t set up on the server yet.'); let r, j;
    try { r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'PLAID-CLIENT-ID': id, 'PLAID-SECRET': secret }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) }); j = await r.json(); } catch { throw oops('Plaid didn\'t answer. Try again in a few minutes.'); }
    if (r.ok) return j; const code = String(j.error_code || r.status); console.error('plaid', path, code);
    throw oops(/INVALID_API_KEYS|MISSING_FIELDS/.test(code) ? 'Plaid didn\'t accept the keys on the server. Check that the secret is the Production one.' : 'Plaid can\'t do that right now. Try again later.', { plaid: code, signin: /ITEM_LOGIN_REQUIRED|ACCESS_NOT_GRANTED|NO_ACCOUNTS/.test(code) });
  }
  return { on, seal, open,
    link: (who, back, token) => call('/link/token/create', { client_name: 'Our calendar', language: 'en', country_codes: ['US'], user: { client_user_id: 'person-' + who }, hosted_link: { completion_redirect_uri: back }, ...(token ? { access_token: token } : { products: ['transactions'], transactions: { days_requested: 180 } }) }),
    results: async t => ((await call('/link/token/get', { link_token: t })).link_sessions || []).flatMap(s => s.results?.item_add_results || []),
    exchange: t => call('/item/public_token/exchange', { public_token: t }),
    remove: t => call('/item/remove', { access_token: t }),
    // Everything since the cursor. If the bank's data changes partway through, Plaid asks for the whole read again.
    async sync(token, from) {
      for (let tries = 0; ; tries++) {
        const out = { added: [], modified: [], removed: [], accounts: [], cursor: from, ready: false };
        try {
          for (let more = true; more;) { const r = await call('/transactions/sync', { access_token: token, count: 500, ...(out.cursor ? { cursor: out.cursor } : {}) }); for (const k of ['added', 'modified', 'removed']) out[k].push(...(r[k] || [])); out.accounts = r.accounts || out.accounts; out.ready = r.transactions_update_status === 'HISTORICAL_UPDATE_COMPLETE'; out.cursor = r.next_cursor || ''; more = r.has_more; }
          return out;
        } catch (e) { if (e.plaid !== 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' || tries > 2) throw e; }
      }
    } };
}
