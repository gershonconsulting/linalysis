const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
let source = fs.readFileSync(require('node:path').join(__dirname,'../content-metrics.js'),'utf8');
source=source.replace('setTimeout(scrapeAndSend, READY_DELAY_MS);','');
source=source.replace('function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }','function sleep(ms) { return Promise.resolve(); }');
const tail=source.lastIndexOf('})();');
source=source.slice(0,tail)+'window.__test={run:scrapeAndSend,setScraper(fn){scrapeForPage=fn;}};})();';
(async()=>{
  const dom=new JSDOM('<html><body><main>Company analytics</main></body></html>',{url:'https://www.linkedin.com/company/123/admin/analytics/followers/',runScripts:'outside-only'});
  const w=dom.window; let sent;
  w.chrome={storage:{local:{set(){}}},runtime:{onMessage:{addListener(){}},sendMessage:async m=>{
    if(m.type==='linalysis-metrics-result') sent=m.data;
    return {};
  }}};
  w.eval(source); let attempts=0;
  w.__test.setScraper(async()=>++attempts===1?{'Company Followers':1000}:{'Company New Followers':0});
  await w.__test.run();
  assert.equal(attempts,2,'continue after primary while secondary tile hydrates');
  assert.equal(sent['Company Followers'],1000,'later partial response preserves primary');
  assert.equal(sent['Company New Followers'],0,'secondary zero is valid');
  attempts=0;
  w.__test.setScraper(async()=>{attempts++;return {'Company Followers':1000};});
  await w.__test.run();
  assert.equal(attempts,3,'bounded retry on missing secondary field');
  assert.equal(sent['Company Followers'],1000);
  dom.window.close();
  console.log('Partial company capture retries and merge passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
