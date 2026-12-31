// Archived accounts: kept in full, left out of every "not collecting" report, and never back by themselves.
//   node test/archive.test.js                        (repo worker)
//   WORKER_FILE=/path/to/live.mjs node test/archive.test.js   (a live worker export)
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const file = process.env.WORKER_FILE || path.join(__dirname, '../worker/src/index.mjs');
(async () => {
const worker = (await import(pathToFileURL(file))).default;

let fail = 0;
const check = (name, ok) => { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) fail++; };
const sha = s => createHash('sha256').update(s).digest('hex');
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

const store = new Map();
const KV = {
  async get(k, t) { const v = store.get(k); return v == null ? null : (t === 'json' ? JSON.parse(v) : v); },
  async put(k, v) { store.set(k, String(v)); },
  async delete(k) { store.delete(k); },
  async list({ prefix = '' } = {}) { return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).sort().map(name => ({ name })), list_complete: true }; },
};
const mails = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.resend.com')) { mails.push(JSON.parse(init.body)); return new Response('{"id":"x"}', { status: 200 }); }
  return new Response('{}', { status: 404 });
};
const env = { KV, RL: KV, RESEND_API_KEY: 'test', ADMIN_EMAILS: 'admin@example.com', REPORT_RUN_KEY: 'k' };
const put = (k, v) => store.set(k, JSON.stringify(v));
const session = (email, tok) => put('session:' + sha(tok), { user_email: email, expires_at: new Date(Date.now() + 1e7).toISOString() });
const call = async (method, p, tok, body, headers = {}) => {
  const r = await worker.fetch(new Request('https://api.linalysis.net' + p, { method,
    headers: { ...(tok ? { Cookie: 'linalysis_session=' + tok } : {}), 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined }), env, {});
  return { status: r.status, body: await r.json() };
};
const row = d => ({ captured_at: d, ssi_overall: 70, connections: 1000, invitations: 5, profile_views: 9, search_appearances: 3 });
for (const [email, last] of [['admin@example.com', 1], ['live@example.com', 1], ['dead@example.com', 9], ['done1@example.com', 26], ['done2@example.com', 16]]) {
  put('user:' + email, { email, full_name: email.split('@')[0], linkedin_sub: 's', company_name: 'Co' });
  for (let i = last; i < last + 3; i++) put(`stats:${email}:${day(i)}`, row(day(i)));
  put('ext_checkin:' + email, { version: '0.3.7', at: new Date(Date.now() - last * 86400000).toISOString(), paired: true });
}
session('admin@example.com', 'adm'); session('done1@example.com', 'usr');
const audit = async () => { mails.length = 0; await call('POST', '/api/admin/audit/run-now', 'adm', {}); return mails[0]; };

const before = await audit();
check('before: the finished accounts are reported', /done1@example\.com/.test(before.html) && /done2@example\.com/.test(before.html));

const snapshot = JSON.stringify([...store].filter(([k]) => /done[12]@/.test(k)).sort());
check('a non-admin cannot archive', (await call('POST', '/api/admin/user/archive', 'usr', { email: 'done1@example.com', archived: true })).status === 403);
check('signed out cannot archive', (await call('POST', '/api/admin/user/archive', null, { email: 'done1@example.com', archived: true })).status === 401);
check('unknown account refused', (await call('POST', '/api/admin/user/archive', 'adm', { email: 'nobody@example.com', archived: true })).status === 404);
check('archived must be explicit', (await call('POST', '/api/admin/user/archive', 'adm', { email: 'done1@example.com' })).status === 422);
for (const e of ['done1@example.com', 'done2@example.com']) {
  const r = await call('POST', '/api/admin/user/archive', 'adm', { email: e, archived: true });
  check('archive ' + e, r.status === 200 && !!r.body.archived_at);
}
const again = await call('POST', '/api/admin/user/archive', 'adm', { email: 'done1@example.com', archived: true });
check('archiving twice keeps the first date', again.body.archived_at === JSON.parse(store.get('archived:done1@example.com')).archived_at);
check('nothing of the account is changed or removed', JSON.stringify([...store].filter(([k]) => /done[12]@/.test(k) && !k.startsWith('archived:')).sort()) === snapshot);

const after = await audit();
check('daily email no longer names them', !/done[12]@example\.com/.test(after.html + after.subject));
check('the account that is really down is still reported', /dead@example\.com/.test(after.html));
check('subject counts 1 of 3 down', /1\/3 accounts collected nothing|3 accounts collecting — 1 collected nothing/.test(after.subject));
const rec = JSON.parse(store.get(store.get('audit:daily:latest')));
check('stored audit covers 3 accounts', rec.users_total === 3 && !JSON.stringify(rec).includes('done1@'));

const list = (await call('GET', '/api/admin/users', 'adm')).body.users;
check('admin list still shows them, marked archived', list.length === 5 && list.filter(u => u.archived_at).map(u => u.email).sort().join() === 'done1@example.com,done2@example.com');

// The extension comes back to life: data is stored, the account stays out of the reports.
const ing = await call('POST', '/api/ingest/linkedin', 'usr', { company_id: '123', rows: [{ Date: day(1), SSI: 71, Connections: 1001 }] });
check('an archived account can still store data', ing.status === 200 && store.has(`stats:done1@example.com:${day(1)}`));
check('collecting again does not bring it back', !/done1@example\.com/.test((await audit()).html));

mails.length = 0;
const off = await call('POST', '/api/user/linkedin-status', 'usr', { connected: false, page: 'ssi' });
if (off.status !== 404) check('no disconnection alert for an archived account', off.status === 200 && off.body.alerted === false && mails.length === 0);
const mr = await call('POST', '/api/admin/reports/monthly/run-now?dry=1&force=1', null, {}, { 'X-Report-Key': 'k' });
if (mr.status !== 404) check('monthly report covers 3 accounts', mr.status === 200 && mr.body.accounts === 3 && !JSON.stringify(mr.body).includes('done1@'));

await call('POST', '/api/admin/user/archive', 'adm', { email: 'done2@example.com', archived: false });
check('restore brings it back', /done2@example\.com/.test((await audit()).html));
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
