const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const worker = fs.readFileSync('worker/src/index.mjs','utf8');
const bg = fs.readFileSync('linalysis-extension/background.js','utf8');
(async()=>{
  const writes = new Map(); let sentBody, status = 422;
  const env = { RESEND_API_KEY:'test-key', KV:{ put:async(k,v)=>writes.set(k,JSON.parse(v)) } };
  const c = vm.createContext({ Date, console, requireAuth:async()=>({email:'test@example.com'}), readJson:async()=>({type:'monthly'}),
    json:x=>x, err:(code,message,status)=>({code,message,status}),
    fetch:async(url, opts)=>{ sentBody=JSON.parse(opts.body); return {ok:status===200,status}; } });
  vm.runInContext(worker.slice(worker.indexOf('async function reportsSendNow('),worker.indexOf('// ─── Admin ─')),c);
  c.env=env;
  c.reportSnapshot=async()=>({from:'2026-11-04',to:'2026-12-04',metrics:[]});
  c.reportSnapshotHtml=()=>'<h1>Actual metric summary</h1>';
  let result=await vm.runInContext('reportsSendNow({},env)',c);
  assert.equal(result.sent,false);
  assert.equal([...writes.values()].pop().status,'failed');
  assert.match(sentBody.html,/Actual metric summary/);
  status=200;
  result=await vm.runInContext('reportsSendNow({},env)',c);
  assert.equal(result.sent,true);
  assert.equal([...writes.values()].pop().status,'sent');
  delete env.RESEND_API_KEY;
  result=await vm.runInContext('reportsSendNow({},env)',c);
  assert.equal(result.sent,false);
  assert.equal([...writes.values()].pop().status,'unavailable');

  let captured=0, receipts=[], response={inserted:0,updated:0,held:1,errors:['value held back']};
  const b=vm.createContext({ Date, console, _probes:{}, API_BASE:'https://test.invalid',
    getPairing:async()=>({email:'test@example.com',token:'test'}),
    cachedCompanyId:async()=>null, cachedCompanyName:async()=>null, log:async()=>{},
    reportCollect:async r=>receipts.push(r), reportLinkedInStatus:async()=>{}, noteDataCaptured:async()=>captured++,
    fetch:async()=>({ok:true,json:async()=>response}) });
  vm.runInContext(bg.slice(bg.indexOf('async function postMetrics('),bg.indexOf('async function postSSI(')),b);
  result=await vm.runInContext("postMetrics('co_followers', {'Company Followers':1000})",b);
  assert.equal(result.ok,false);
  assert.equal(captured,0,'rejected data must not reset catch-up clock');
  assert.equal(receipts.pop().ok,false);
  response={inserted:1,updated:0,held:0};
  result=await vm.runInContext("postMetrics('co_followers', {'Company Followers':1000})",b);
  assert.equal(result.ok,true);
  assert.equal(captured,1);
  console.log('Rejected capture receipts and email acceptance/failure status passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
