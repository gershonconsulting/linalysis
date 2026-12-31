// ─── Linalysis Worker patch 2026-12-31 — archived accounts ───
// The API worker (linalysis-api) has no deploy workflow and its live code holds patches that are not in
// worker/src/index.mjs, so this patches an export of the LIVE script, never the repo copy.
//   node deploy/worker-archive-2026-12-31.js live.mjs patched.mjs
//   WORKER_FILE=$PWD/patched.mjs node test/archive.test.js
// Each anchor must match exactly once, otherwise nothing is written. The result goes in through
// Cloudflare > linalysis-api > Edit code. Bindings and secrets are not touched.
const fs = require('fs');
const edits = [
 [
  "  if (r('GET',  '/api/admin/users'))           return adminListUsers(req, env);\n",
  "  if (r('GET',  '/api/admin/users'))           return adminListUsers(req, env);\n  if (r('POST', '/api/admin/user/archive'))    return adminUserArchive(req, env);\n"
 ],
 [
  "async function adminListUsers(req, env) {\n",
  "// ─── Archived accounts (2026-12-31) ─────────────────────────────────\n// A finished client is ARCHIVED, never purged: every stats row, token and setting stays. Presence of\n// the key archived:<email> is the whole state, so restoring is deleting that one key. It lives apart\n// from user:<email> on purpose: ingest, check-ins and sign-ins rewrite the user record, and none of\n// them can undo an archive, so an account that starts collecting again does not return to the reports.\n// Archived accounts are left out of the daily collection email, the monthly reports and the LinkedIn\n// disconnection alerts.\nasync function archivedEmails(env) {\n  try {\n    return new Set((await listAll(env.KV, 'archived:')).map(k => k.name.slice('archived:'.length)));\n  } catch (e) { return new Set(); } // a storage hiccup must report too much, never too little\n}\nasync function activeUserKeys(env) {\n  const [keys, archived] = await Promise.all([listAll(env.KV, 'user:'), archivedEmails(env)]);\n  return keys.filter(k => !archived.has(k.name.slice('user:'.length)));\n}\n\n// POST /api/admin/user/archive {email, archived: true|false}\nasync function adminUserArchive(req, env) {\n  try {\n    const admin = await requireAdmin(req, env);\n    const body = await readJson(req);\n    const email = String(body.email || '').trim().toLowerCase();\n    if (!email) return err('missing_email', 'Provide {email: \"...\"}', 422);\n    if (typeof body.archived !== 'boolean') return err('missing_archived', 'Provide {archived: true} or {archived: false}', 422);\n    if (!(await env.KV.get('user:' + email, 'json'))) return err('user_missing', 'No such user: ' + email, 404);\n    if (!body.archived) {\n      await env.KV.delete('archived:' + email);\n      return json({ ok: true, email, archived_at: null });\n    }\n    const prev = await env.KV.get('archived:' + email, 'json');\n    const rec = prev || { archived_at: new Date().toISOString(), archived_by: admin.email };\n    if (!prev) await env.KV.put('archived:' + email, JSON.stringify(rec));\n    return json({ ok: true, email, archived_at: rec.archived_at });\n  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }\n}\n\nasync function adminListUsers(req, env) {\n"
 ],
 [
  "      const checkin = await env.KV.get('ext_checkin:' + email, 'json');\n      return {\n        email: u.email,\n",
  "      const checkin = await env.KV.get('ext_checkin:' + email, 'json');\n      const arch = await env.KV.get('archived:' + email, 'json');\n      return {\n        email: u.email,\n        archived_at: arch ? arch.archived_at : null,\n"
 ],
 [
  "async function runDailyDataAudit(env) {\n  const userKeys = await listAll(env.KV, 'user:');\n",
  "async function runDailyDataAudit(env) {\n  const userKeys = await activeUserKeys(env);\n"
 ],
 [
  "    if (shouldAlert) alert = await sendDisconnectAlert(env, user, origin, detail);\n",
  "    const archived = shouldAlert && !!(await env.KV.get('archived:' + user.email));\n    if (shouldAlert && !archived) alert = await sendDisconnectAlert(env, user, origin, detail);\n"
 ],
 [
  "alerted: !!shouldAlert, delivery: alert });",
  "alerted: shouldAlert && !archived, delivery: alert });"
 ],
 [
  "    'li_at:' + email,\n  ];\n",
  "    'li_at:' + email,\n    'archived:' + email,\n  ];\n"
 ],
 [
  "  const userKeys = await listAll(env.KV, 'user:');\n  const extLatest = await latestExtVersion(env);\n  const accounts = [];\n  for (const k of userKeys) {\n    try { accounts.push(await mrLoad",
  "  const userKeys = await activeUserKeys(env); // archived accounts are left out\n  const extLatest = await latestExtVersion(env);\n  const accounts = [];\n  for (const k of userKeys) {\n    try { accounts.push(await mrLoad"
 ]
];
const [, , from, to] = process.argv;
let s = fs.readFileSync(from, 'utf8');
if (s.includes('/api/admin/user/archive')) throw new Error('ABORT: patch already applied');
for (const [a, b] of edits) {
  const n = s.split(a).length - 1;
  if (n !== 1) throw new Error('ABORT (nothing written): anchor found ' + n + 'x: ' + a.slice(0, 60));
  s = s.replace(a, () => b);
}
fs.writeFileSync(to, s);
console.log('patched', s.length);
