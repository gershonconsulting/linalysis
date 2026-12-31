// /api/weekly for the weekly board: who may read it, and the figures.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
// The site has no package.json, so the function is copied as an ES module to be loaded here.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-')), fn = path.join(__dirname, '../functions');
fs.mkdirSync(dir + '/api'); fs.mkdirSync(dir + '/_lib'); fs.writeFileSync(dir + '/package.json', '{"type":"module"}');
fs.copyFileSync(fn + '/api/weekly.js', dir + '/api/weekly.js'); fs.copyFileSync(fn + '/_lib/dash-auth.js', dir + '/_lib/dash-auth.js');
const rows = { 'user:a': { name: 'Ana' }, 'user:b': {}, 'user:old': { name: 'Old' },
  'stats:a:2026-12-19': { connections: '1,000' }, 'stats:a:2026-12-20': { connections: null }, 'stats:a:2026-12-26': { connections: 1012 }, 'stats:a:2026-12-27': { ssi_overall: 60 }, 'stats:a:2026-12-28': { connections: 1500 },
  'stats:b:2026-12-18': { connections: 50 }, 'stats:old:2026-09-01': { connections: 5 } };
const KV = { get: async k => rows[k] ?? null, list: async ({ prefix }) => ({ keys: Object.keys(rows).filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }) };
test('weekly feed', async () => {
  const { onRequestGet } = await import(path.join(dir, 'api/weekly.js')), { pass, refused, KEYS_URL, keysResponse } = await import('./dash-pass.mjs');
  globalThis.fetch = async u => { assert.equal(String(u), KEYS_URL); return keysResponse(); };
  const get = (auth, q = 'start=2026-12-21&end=2026-12-27') => onRequestGet({ env: { KV }, request: new Request('https://linalysis.net/api/weekly?' + q, { headers: auth ? { Authorization: auth } : {} }) });
  for (const a of await refused('linalysis')) assert.equal((await get(a)).status, 401, a);
  assert.equal((await get(await pass('linalysis'), '')).status, 400);
  const d = await (await get(await pass('linalysis'))).json();
  assert.deepEqual(d.metrics.map(m => m.value), [12, 2, 1]);   // days without a total are skipped; dormant accounts left out
  assert.equal(d.metrics[0].hint, '1 of 2 accounts measured');
  assert.deepEqual(d.table.rows[0], ['Ana', { v: 12, tone: 'green' }, 1012, { v: 2, tone: 'grey' }]);
  assert.equal(d.table.rows[1][1].v, null);
});
