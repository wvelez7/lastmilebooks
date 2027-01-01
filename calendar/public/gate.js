const $ = i => document.getElementById(i), form = document.forms[0];
form.addEventListener('submit', async ev => {
  ev.preventDefault(); const b = form.querySelector('.btn'), v = i => $(i).value; b.disabled = true; $('err').hidden = true;
  const body = form.id === 'login' ? { name: v('name'), pass: v('pass') } : { code: v('code'), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, people: [0, 1].map(i => ({ name: v('n' + i), pass: v('p' + i) })) };
  let msg = 'Can\'t reach the calendar. Check your connection.';
  try { const r = await fetch('/api/' + form.id, { method: 'POST', headers: { 'X-Cal': '1' }, body: JSON.stringify(body) }); if (r.ok) return location.replace('/'); msg = (await r.json()).error; } catch {}
  $('err').textContent = msg; $('err').hidden = false; b.disabled = false;
});
