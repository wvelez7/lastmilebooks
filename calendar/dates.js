// Calendar days as YYYY-MM-DD text, worked out in UTC so no time zone can shift them.
const ms = s => Date.parse(s + 'T00:00:00Z');
export const addDays = (s, n) => new Date(ms(s) + n * 864e5).toISOString().slice(0, 10);
export const dayOf = s => new Date(ms(s)).getUTCDay();
export const span = (a, b) => Math.round((ms(b) - ms(a)) / 864e5);
export const isDate = s => typeof s === 'string' && /^(19|20)\d\d-\d\d-\d\d$/.test(s) && !isNaN(ms(s)) && addDays(s, 0) === s;
export const isTime = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
