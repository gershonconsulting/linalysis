const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({ window: {} });
for (const f of ['stats-helpers.js', 'report-data.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), context);
const S = context.window.Stats;
assert.equal(S.latest('connections'), null);
assert.equal(S.sliceSeries('connections', 30).dates.length, 0);
assert.equal(context.window.ReportData.build('monthly'), null);

// A sparse company account, with personal snapshots arriving on different days.
// Synthetic fixture: no customer production data is embedded in tests.
context.window.LINALYSIS_DATA = {
  dates: ['2026-10-01','2026-11-10','2026-11-20','2026-11-30','2026-12-04'],
  metrics: { connections: [100,110,null,130,null], co_followers: [null,1000,null,1020,null],
    co_clicks: [null,null,null,0,null], co_visitors: [null,12,null,null,null] },
  meta: { company_name: 'Amphasys' }
};
assert.equal(S.latest('co_followers'), 1020, 'latest company value survives a personal-only day');
assert.equal(S.delta('co_followers',30).change, 20);
assert.equal(S.delta('co_clicks',30), null, 'one zero observation is not zero growth');
assert.equal(S.growthVelocity('co_followers',30), 1, 'velocity uses 20 calendar days, not array indices');
assert.equal(JSON.stringify(S.rollingAverage([10,null,20],3)), '[10,null,15]');
assert.equal(S.bestEver('ssi').max.value, null);
assert.equal(S.monthlyAggregates('co_followers')[0].value, 1020);
assert.equal(S.anomalies('co_followers').length, 0, 'gaps do not create anomalies');
const now = new Date('2026-12-04T12:00:00Z');
const report = context.window.ReportData.build('monthly', now);
assert.match(report.title, /Amphasys/);
assert.equal(report.period.from,'2026-11-04', 'range uses dates, not number of rows');
assert.equal(report.metrics.length,13);
const followers = report.metrics.find(m=>m.key==='co_followers');
assert.equal(followers.change,20);
assert.equal(followers.count,2);
assert.equal(report.metrics.find(m=>m.key==='co_clicks').value,0);
assert.equal(report.metrics.find(m=>m.key==='co_impressions').status,'missing');
const weekly = context.window.ReportData.build('weekly',now);
assert.equal(weekly.metrics.find(m=>m.key==='co_visitors').status,'stale');
assert.equal(weekly.metrics.find(m=>m.key==='co_followers').change,null);

vm.runInContext(fs.readFileSync('worker/monthly-report-block.js','utf8'),context);
assert.equal(vm.runInContext("mrDelta({first:{x:{d:1,v:10}},last:{x:{d:1,v:10}}},'x')",context),null);
const emailRows = vm.runInContext("mrCompanyRows({series:{company_followers:[1000,null,1020]},first:{company_followers:{d:10,v:1000}},last:{company_followers:{d:30,v:1020}}})",context);
assert.equal(emailRows.length,6);
assert.match(emailRows[0][1],/2 capture/);
assert.match(emailRows[1][1],/Not collected/);

const worker = fs.readFileSync('worker/src/index.mjs','utf8');
vm.runInContext(worker.slice(worker.indexOf('const COLLECTION_SOURCES ='),worker.indexOf('const REPORT_FROM_DEFAULT')) +
  worker.slice(worker.indexOf('function computePages('),worker.indexOf('\nfunction fieldCount(')), context);
const audit = vm.runInContext("computePages({}, {pages:{co_visitors:{ok:false,error:'No admin access',url:'https://www.linkedin.com/company/no-access/'}}})",context);
assert.equal(audit.find(p=>p.page==='co_visitors').reason,'No admin access');
assert.equal(audit.find(p=>p.page==='co_visitors').state,'failed');
console.log('Report coverage, sparse analytics, monthly company summary and audit receipts passed.');
