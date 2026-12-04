// Run with jsdom available (same dependency as linalysis-extension/test/metrics.test.js).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const html = fs.readFileSync('company.html','utf8');
const dom = new JSDOM(html, {url:'https://linalysis.net/company.html', runScripts:'outside-only'});
const w = dom.window;
const charts = new Map();
w.Chart = class {
  constructor(canvas, config) { this.canvas = canvas; this.config = config; charts.set(canvas.id,this); }
  destroy() { charts.delete(this.canvas.id); }
  static getChart(canvas) { return charts.get(canvas.id); }
};
w.LINALYSIS_DATA = { dates: [], metrics: {}, meta: {} };
w.eval(fs.readFileSync('stats-helpers.js','utf8'));
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
w.eval(scripts.find(s=>s.includes('function renderCompany()')));
assert.equal(w.document.querySelector('#ch-followers').hidden,true);
assert.match(w.document.querySelector('.collection-note').textContent,/not been collected/);
w.LINALYSIS_DATA = { dates:['2026-12-02','2026-12-04'],metrics:{co_followers:[1234,null],co_clicks:[0,null]},meta:{company_name:'Amphasys'} };
w.dispatchEvent(new w.CustomEvent('linalysisDataReady'));
assert.equal(w.document.querySelector('#co-name').textContent,'Amphasys');
assert.equal(w.document.querySelector('#ch-followers').hidden,false);
assert.equal(charts.get('ch-followers').config.data.datasets[0].pointRadius,3);
assert.match(w.document.querySelector('#kpi-row').textContent,/1,234/);
assert.equal(charts.get('ch-clicks').config.data.datasets[0].data[0],0);
assert.equal(w.document.querySelector('#ch-impressions').hidden,true);
w.dispatchEvent(new w.CustomEvent('linalysisDataReady'));
assert.equal(charts.size,2, 'refresh destroys old charts before rebuilding');
assert.equal(w.document.querySelectorAll('#ch-impressions + .collection-note').length,1);

// Preview/export HTML uses exactly the same richer report data and escapes names.
w.eval(fs.readFileSync('report-data.js','utf8'));
const reportHtml = fs.readFileSync('reports.html','utf8');
const reportScript = [...reportHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes('function buildReport(type)'));
w.eval(reportScript.replace(/renderHistory\(\);\s*$/, ''));
w.LINALYSIS_DATA.meta.company_name = '<img src=x onerror=alert(1)>';
const report = w.ReportData.build('monthly',new w.Date('2026-12-04T12:00:00Z'));
const output = w.reportHtml(report);
assert.match(output,/Metric coverage and trends/);
assert.match(output,/Company impressions/);
assert.match(output,/Never captured/);
assert.match(output,/Comparison unavailable/);
assert.match(output,/&lt;img/);
assert.doesNotMatch(output,/<img src=x/);
dom.window.close();

// A personal-only final row must not erase another metric's monthly chart point.
const dashboard = fs.readFileSync('dashboard.html','utf8');
const dash = new JSDOM(dashboard,{url:'https://linalysis.net/dashboard.html',runScripts:'outside-only'});
const dw=dash.window; const drawn=[];
dw.LINALYSIS_DATA={dates:['2026-12-01','2026-12-04'],metrics:{connections:[100,null],ssi:[null,50]},meta:{}};
dw.eval(fs.readFileSync('stats-helpers.js','utf8'));
dw.Plan={allows:()=>false}; dw.Chart=class {constructor(canvas,config){drawn.push({id:canvas.id,config});} destroy(){} static getChart(){return null;}};
dw.IntersectionObserver=class {constructor(fn){this.fn=fn;} observe(){this.fn([{isIntersecting:true}],this);} disconnect(){}};
dw.eval([...dashboard.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes('function renderDashboardCharts()')));
assert.equal(drawn[0].id,'connChart');
assert.equal(drawn[0].config.data.datasets[0].data[0],100);
assert.equal(drawn[1].id,'ssiChart');
assert.equal(drawn[1].config.data.datasets[0].data[1],50);
assert.equal(drawn[0].config.data.datasets[0].pointRadius,3);
dw.LINALYSIS_DATA.metrics.connections=[100,110];
dw.dispatchEvent(new dw.CustomEvent('linalysisDataReady'));
assert.equal(drawn[2].config.data.datasets[0].data[1],110);
assert.equal(dw.document.querySelector('#indChart').hidden,true);
dash.window.close();
console.log('Company empty/single-point/live refresh and detailed report rendering passed.');
