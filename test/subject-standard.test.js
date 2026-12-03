// Gershon.AI e-mail subject standard (2026-12-01): TOOL by Gershon.AI - CLIENT - What - el1 · el2
//   node test/subject-standard.test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
let fail = 0;
function check(name, ok) { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) fail++; }

// worker/monthly-report-block.js is a paste-in block (no exports): load it in a sandbox.
const block = fs.readFileSync(path.join(root, 'worker/monthly-report-block.js'), 'utf8');
const ctx = vm.createContext({ console, URL });
vm.runInContext(block + '\n;this.__t = { mrGaSubject, mrClientOf };', ctx);
const { mrGaSubject, mrClientOf } = ctx.__t;

check('estate subject', mrGaSubject('Linalysis', 'All clients', 'November 2026 report', ['⚠ 5/7 accounts collected', '2 dark', ''])
  === 'Linalysis by Gershon.AI - All clients - November 2026 report - ⚠ 5/7 accounts collected · 2 dark');
check('empty parts dropped', mrGaSubject('Linalysis', '', 'X', [null, '']) === 'Linalysis by Gershon.AI - Gershon Consulting - X');
check('client from known e-mail', mrClientOf('amos.lee@meteorbiotech.com', 'Amos Lee') === 'Meteor Biotech');
check('client from known name', mrClientOf('someone@gmail.com', 'Tunahan Cakir') === 'PhiTech');
check('Olivier -> Gershon Consulting', mrClientOf('olivier@attia.com', 'Olivier Attia') === 'Gershon Consulting');
check('company domain fallback', mrClientOf('jane@acme.io', 'Jane Doe') === 'Acme');
check('never a person', mrClientOf('jane@gmail.com', 'Jane Doe') === 'Unknown company');
check('no [Linalysis] prefix left in monthly subjects', !/`\[Linalysis\]/.test(block));

// worker/src/index.mjs and li-health-weekly: no bracket prefix in new subjects.
const health = fs.readFileSync(path.join(root, 'backend/supabase/li-health/functions/li-health-weekly/index.ts'), 'utf8');
check('li-health subject uses gaSubject("Safety", "All clients", ...)', /const subject = gaSubject\("Safety", "All clients", `LinkedIn health \$\{date\}`/.test(health));
check('li-health task number moved to footer', !/const subject = `\[11\]/.test(health) && /Task #11/.test(health));
// worker/src/index.mjs daily collection audit (internal, report@): pure dailyAuditSubject() extracted from source.
const wsrc = fs.readFileSync(path.join(root, 'worker/src/index.mjs'), 'utf8');
const m = wsrc.match(/function dailyAuditSubject\([\s\S]*?\n}\n/);
check('dailyAuditSubject present in worker', !!m);
const actx = vm.createContext({});
vm.runInContext(m[0] + '\n;this.f = dailyAuditSubject;', actx);
const aud = actx.f;
check('audit ok', aud({ reportDate: '2026-12-02', total: 7, didNotRun: 0, problems: 0, up: 12, down: 3, staleExt: 0 })
  === 'Linalysis by Gershon.AI - All clients - Daily collection 2026-12-02 - All 7 accounts collected · 12 metrics up · 3 down');
check('audit incomplete + old ext', aud({ reportDate: '2026-12-02', total: 7, didNotRun: 0, problems: 2, up: 1, down: 0, staleExt: 1 })
  === 'Linalysis by Gershon.AI - All clients - Daily collection 2026-12-02 - ⚠ 2/7 accounts incomplete · 1 metrics up · 0 down · ⚠ 1 on old extension');
check('audit some dark', aud({ reportDate: 'd', total: 7, didNotRun: 2, problems: 2, up: 0, down: 0, staleExt: 0 }).includes(' - ⚠ 2/7 accounts collected nothing · '));
check('audit nothing collected', aud({ reportDate: 'd', total: 3, didNotRun: 3, problems: 3, up: 0, down: 0, staleExt: 0 })
  === 'Linalysis by Gershon.AI - All clients - Daily collection d - ⚠ Nothing collected, the system did not do its daily job');
check('no [Linalysis] bracket prefix in worker audit', !/subject = `\[Linalysis\]/.test(wsrc));
process.exit(fail ? 1 : 0);
