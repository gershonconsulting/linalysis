// functions/api/weekly.js: GET /api/weekly, one week's LinkedIn growth for the weekly board.
// Read-only; only the board's signature opens it (_lib/dash-auth.js). Reads the rows the API worker
// writes: stats:<email>:<YYYY-MM-DD>. Growth = last total of the week minus the last total before it.
import { dashAuthorized, weekFrom } from '../_lib/dash-auth.js';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function names(kv, prefix) {
  const out = []; let cursor;
  do { const r = await kv.list({ prefix, cursor }); out.push(...r.keys.map(k => k.name.slice(prefix.length))); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
const total = row => { const n = row == null || row.connections == null || row.connections === '' ? NaN : Number(String(row.connections).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

export async function account(kv, email, w) {
  const days = (await names(kv, `stats:${email}:`)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= w.end).sort();
  const month = new Date(Date.parse(w.end) - 30 * 86400000).toISOString().slice(0, 10);
  if (!days.length || days[days.length - 1] < month) return null;   // not collecting any more
  // Newest first, so a day whose total was not captured falls back to the day before it.
  const last = async list => { for (const d of list.slice(-7).reverse()) { const n = total(await kv.get(`stats:${email}:${d}`, 'json')); if (n != null) return n; } return null; };
  const inWeek = days.filter(d => d >= w.start);
  const [user, now, before] = await Promise.all([kv.get(`user:${email}`, 'json'), last(inWeek), last(days.filter(d => d < w.start))]);
  return { name: (user && user.name) || email, days: inWeek.length, now, gained: now != null && before != null ? now - before : null };
}

export function boardWeek(accounts, w, today = new Date().toISOString().slice(0, 10)) {
  const measured = accounts.filter(a => a.gained != null), silent = accounts.filter(a => !a.days).length;
  const gained = measured.reduce((n, a) => n + a.gained, 0);
  const over = today > w.end;
  return {
    metrics: [
      { label: 'Connections gained', value: measured.length ? gained : null, tone: gained > 0 ? 'green' : 'amber', hint: `${measured.length} of ${accounts.length} accounts measured` },
      { label: 'Accounts collecting', value: accounts.length, tone: 'grey', hint: 'Data in the last 30 days' },
      { label: 'Accounts with no data this week', value: silent, tone: silent ? (over ? 'red' : 'amber') : 'green' },
    ],
    table: { columns: ['Account', 'Gained', 'Connections', 'Days collected'], rows: [...accounts].sort((a, b) => (b.gained ?? -1e9) - (a.gained ?? -1e9)).map(a => [a.name, { v: a.gained, tone: a.gained > 0 ? 'green' : 'grey' }, a.now, { v: a.days, tone: a.days ? 'grey' : 'amber' }]) },
    sourceNote: 'LinkedIn totals collected by the extension',
  };
}

export async function onRequestGet({ request, env }) {
  if (!(await dashAuthorized(request.headers.get('authorization'), 'linalysis'))) return reply({ error: 'Unauthorized' }, 401);
  const w = weekFrom(request.url);
  if (!w) return reply({ error: 'start and end must be a Monday-to-Sunday week' }, 400);
  if (!env.KV) return reply({ error: 'storage unavailable' }, 503);
  try {
    const accounts = (await Promise.all((await names(env.KV, 'user:')).map(e => account(env.KV, e, w)))).filter(Boolean);
    return reply(boardWeek(accounts, w));
  } catch (e) { console.error('dash weekly failed', e && e.message); return reply({ error: 'failed' }, 500); }
}
