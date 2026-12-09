import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { callTool, getTools } from '../lib/tools.mjs';
import { batchDocuments, BATCH_SECTION_TAPE } from '../lib/batch-documents.mjs';

const def = getTools('full').find(tool => tool.name==='nue_mcp_read_pages');
async function call(args, signal) {
  const answer=await callTool(def,def.input.parse(args),{fetch:{publicOnly:true}},signal);
  assert.equal(answer.isError,undefined,answer.content[0].text);
  return answer.structuredContent.results;
}
const base='https://publisher.example.org/manual?q=1';
const content = (v='') => '<html><head>'+v+'</head><body><main>' + ['alpha','beta','gamma'].map(x=>
  '<h2 id="'+x+'">Heading '+x+' <a href="#'+x+'">#</a></h2><p>'+x+' evidence: a published note here.</p>').join('') +
  '<h2 id="end">End</h2><p>Document reference. '+'Tail text. '.repeat(32)+'</p></main></body></html>';
const stableRows = rows => rows.map(({attempts,...r})=>({...r,attempts:attempts.map(({elapsedMs,reusedDocument,...a})=>a)}));

test('a batch reads one publisher entity across anchors; quotes, offsets and final URLs equal standalone reads',async t=>{
  const cases=['alpha','beta','gamma'].map(x=>base+'#'+x);
  let n=0;
  t.mock.method(globalThis,'fetch',async (input)=>{
    assert.equal(String(input).split('#')[0],base);
    n++;
    await Promise.resolve();
    // The document base can itself contain an anchor. Rendering must remain
    // relative to each individual URL rather than trusting the first representation.
    return new Response(content('<base href="#alpha">'),{headers:{'content-type':'text/html'}});
  });
  const read = (urls) => call({urls,query:'evidence',maxOutputChars:24000});
  const separate=[];
  for(const u of cases) separate.push(...await read([u]));
  assert.equal(n,3);
  const together=await read(cases);
  assert.equal(n,4);
  assert.deepEqual(stableRows(together),stableRows(separate));
  assert.deepEqual(together.map(r=>r.attempts.some(a=>a.reusedDocument)),[false,true,true]);
  for(let i=0;i<cases.length;i++){
    assert.equal(together[i].finalUrl,cases[i]);
    assert.equal(together[i].passageScope.kind,'fragment');
    assert.ok(together[i].passages.some(p=>p.text.includes(['alpha','beta','gamma'][i]+' evidence')));
  }
  await read(cases);
  assert.equal(n,5,'no cross-call cache');
});
test('query parameters and unfragmented URLs stay distinct and redirect targets do not inherit fragment aliases',async t=>{
  const receipt=[];
  const base2=base.replace('q=1','q=2'), other='https://separate.example.org/item', end=base.split('?')[0]+'/v2';
  t.mock.method(globalThis,'fetch',async input=>{
    const uri=String(input).split('#')[0]; receipt.push(uri);
    if(uri===base)return new Response(null,{status:301,headers:{location:end}});
    return new Response(content(),{headers:{'content-type':'text/html'}});
  });
  const rows=await call({urls:[base+'#alpha',base2+'#alpha',base+'#beta',other],reader:'direct'});
  assert.deepEqual(rows.map(r=>r.finalUrl),[end,base2+'#alpha',end,other]);
  assert.deepEqual(receipt.sort(),[base,base2,end,other].sort());
  assert.ok(rows.every(r=>r.text.includes('alpha evidence')));
});
test('failed first publisher response is not inherited by the other section',async t=>{
  let n=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    if(++n===1)return new Response('',{status:503});
    return new Response('Second direct request recovered.',{headers:{'content-type':'text/plain'}});
  });
  const rows=await call({urls:[base+'#alpha',base+'#beta'],reader:'direct'});
  assert.equal(n,2);assert.ok(rows[0].error);
  assert.equal(rows[1].text,'Second direct request recovered.');
  assert.ok(!rows[1].attempts[0].reusedDocument);
});
test('only two potential evidence consumers qualify a shared document for a section tape',async t=>{
  const a=base+'#alpha', b=base+'#%62eta', unscoped=base+'#%3A~%3Atext%3Dbeta';
  const other=base.replace('q=1','q=2'), otherA=other+'#alpha', otherB=other+'#beta';
  const onlyA=[{url:' '+a+' ',query:' "alpha evidence" '}];
  const cases=[
    {name:'explicit query plus a preview',args:{urls:[a,b],sourceQueries:onlyA},urls:[a,b],matches:['alpha',null],scoped:[true,false],tapes:0},
    {name:'preview acquires the shared document first',args:{urls:[b,a],sourceQueries:onlyA},urls:[b,a],matches:[null,'alpha'],scoped:[false,true],tapes:0},
    {name:'deduplicated URLs and intentionally omitted evidence',args:{urls:[a,' '+a+' ',b],sourceQueries:onlyA},urls:[a,b],matches:['alpha',null],scoped:[true,false],tapes:0},
    {name:'top-level fallback and a decoded valid fragment',args:{urls:[a,b],query:' "beta evidence" ',sourceQueries:onlyA},urls:[a,b],matches:['alpha','beta'],scoped:[true,true],tapes:1},
    {name:'top-level fallback does not qualify an unscoped text fragment',args:{urls:[a,unscoped],query:'"beta evidence"',sourceQueries:onlyA},urls:[a,unscoped],matches:['alpha','beta'],scoped:[true,false],tapes:0},
    {name:'two queried rows from different physical URLs',args:{urls:[a,b,otherA,otherB],sourceQueries:[...onlyA,{url:otherA,query:'"alpha evidence"'}]},urls:[a,b,otherA,otherB],matches:['alpha',null,'alpha',null],scoped:[true,false,true,false],tapes:0,requests:2},
  ];
  const defineProperty=Object.defineProperty;
  for(const {name,args,urls,matches,scoped,tapes,requests=1} of cases) await t.test(name,async t=>{
    let reads=0,slots=0;
    t.mock.method(globalThis,'fetch',async input=>{
      assert.ok([base,other].includes(String(input).split('#',1)[0]));
      reads++;
      return new Response(content(),{headers:{'content-type':'text/html','cache-control':'public,max-age=300'}});
    });
    t.mock.method(Object,'defineProperty',(target,key,attributes)=>{
      if(key===BATCH_SECTION_TAPE)slots++;
      return defineProperty(target,key,attributes);
    });
    const rows=await call({...args,reader:'direct',maxOutputChars:12000});
    assert.equal(reads,requests);
    assert.deepEqual(rows.map(r=>r.url),urls);
    assert.deepEqual(rows.map(r=>Boolean(r.attempts[0].reusedDocument)),
      requests===1?[false,true]:[false,true,false,true]);
    assert.deepEqual(rows.map(r=>r.passageScope?.kind==='fragment'),scoped);
    for(const [i,row] of rows.entries()){
      if(matches[i])assert.equal(row.passages[0]?.text,matches[i]+' evidence');
      else { assert.ok(row.text.includes('alpha evidence'));assert.equal(row.passages,undefined); }
    }
    assert.equal(slots,tapes);
  });
  assert.equal(def.input.safeParse({urls:[a,b],query:'"beta evidence"',sourceQueries:[{url:a,query:'  '}]}).success,false);
});

test('a short-lived subscriber cannot cancel the first acquisition or gain time beyond its own abort',async ()=>{
  const a=base+'#alpha', b=base+'#beta', group=batchDocuments([a,b]);
  const ca=new AbortController(), cb=new AbortController();
  let finish; const lead=group.get(a)(a,ca.signal,()=>new Promise(r=>{finish=r;}));
  const follower=group.get(b)(b,cb.signal,()=>assert.fail('aborted subscriber retried'));
  cb.abort();
  await assert.rejects(follower,e=>e.code==='ABORTED');
  assert.equal(ca.signal.aborted,false);
  finish({text:'ok'});
  assert.deepEqual(await lead,{document:{text:'ok'},from:a});
});
test('tool caller cancellation still aborts both rows without sending another request',async t=>{
  let started, n=0;
  const pending=new Promise(r=>{started=r;});
  const c=new AbortController();
  t.mock.method(globalThis,'fetch',async (_,o)=>{n++; started(); await sleep(60000,null,{signal:o.signal});});
  const p=callTool(def,{urls:[base+'#alpha',base+'#beta'],reader:'direct'}, {},c.signal);
  await pending; c.abort();
  const reply=await p;
  assert.equal(reply.isError,true); assert.match(reply.content[0].text,/ABORTED/);
  assert.equal(n,1);
});
test('an unreadable HTTP 200 is not reused as a second anchor’s failed direct attempt',async t=>{
  let n=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    if(++n===1)return new Response('<html><title>Access denied</title><p>Checking your browser</p></html>',{headers:{'content-type':'text/html'}});
    return new Response(content(),{headers:{'content-type':'text/html'}});
  });
  const rows=await call({urls:[base+'#alpha',base+'#beta'],reader:'direct',query:'evidence'});
  assert.equal(n,2);assert.ok(rows[0].error);
  assert.equal(rows[1].passageScope.kind,'fragment');
  assert.ok(!rows[1].attempts[0].reusedDocument);
});
test('publisher opt-outs, personalized variants and partial responses are not replayed',async t=>{
  const flags=[
    {headers:{'cache-control':'max-age=20, private="cookie"'}},
    {headers:{'cache-control':'no-store'}},
    {headers:{pragma:'no-cache'}},
    {headers:{vary:'Accept-Encoding, Cookie'}},
    {headers:{'set-cookie':'test=value'}},
    {headers:{},status:206},
  ];
  let active, hits=0;
  t.mock.method(globalThis,'fetch',async()=>new Response('fresh document number '+(++hits),{
    headers:{'content-type':'text/plain',...active.headers},status:active.status??200}));
  for(const flag of flags){
    active=flag; hits=0;
    const rows=await call({urls:['a','b','c','d'].map(s=>base+'#'+s),reader:'direct'});
    assert.equal(hits,4);
    assert.equal(new Set(rows.map(r=>r.text)).size,4);
    assert.ok(rows.every(r=>!r.attempts[0].reusedDocument));
  }
});
test('a private redirect disables sharing even when the final response looks public',async t=>{
  const dest=base.split('?')[0]+'/next';let starts=0,ends=0;
  t.mock.method(globalThis,'fetch',async input=>{
    if(String(input).split('#')[0]===base){
      starts++;
      return new Response(null,{status:302,headers:{location:dest,'cache-control':'no-cache'}});
    }
    ends++;
    return new Response('redirected content '+ends,{headers:{'content-type':'text/plain'}});
  });
  const rows=await call({urls:[base+'#s1',base+'#s2'],reader:'direct'});
  assert.equal(starts,2);assert.equal(ends,2);
  assert.equal(new Set(rows.map(r=>r.text)).size,2);
});
test('publisher freshness limits, including age on receipt, govern reuse without changing source reads',async t=>{
  let active, hits;
  t.mock.method(globalThis,'fetch',async()=>new Response('publisher edition '+(++hits),{
    headers:{'content-type':'text/plain',...active}}));
  const past = new Date(Date.now()-90000).toUTCString();
  for(const [headers,requests] of [
    [{'cache-control':'max-age=0'},2],
    [{'cache-control':'max-age=20, s-maxage="4"',age:'4'},2],
    [{'cache-control':'max-age=30',age:'60'},2],
    [{'cache-control':'max-age=30',date:past},2],
    [{expires:past},2],
    [{'cache-control':'unused="x,max-age=40,y"',expires:past},2],
    [{'cache-control':'max-age=60',age:'1',expires:past},1],
  ]){
    active=headers; hits=0;
    const rows=await call({urls:[base+'#a',base+'#b'],reader:'direct'});
    assert.equal(hits,requests,JSON.stringify(headers));
    assert.equal(Boolean(rows[1].attempts[0].reusedDocument), requests===1);
  }
});
test('equivalent encoded fragment spellings still identify the actual reused attempt',async t=>{
  let n=0;
  t.mock.method(globalThis,'fetch',async()=>{n++;return new Response('Source text.',{headers:{'content-type':'text/plain'}});});
  const urls=[base+'#café',base+'#caf%C3%A9'];
  const rows=await call({urls,reader:'direct'});
  assert.equal(n,1);
  assert.deepEqual(rows.map(r=>r.url),urls);
  assert.equal(rows[0].finalUrl,rows[1].finalUrl);
  assert.deepEqual(rows.map(r=>!!r.attempts[0].reusedDocument),[false,true]);
});
test('no-store headers release peers before the first response body finishes',async t=>{
  let second, finish, hits=0;
  const independent=new Promise(r=>{second=r;});
  t.mock.method(globalThis,'fetch',async ()=>{
    if(++hits>1){second(); return new Response('independent response',{headers:{'content-type':'text/plain'}});}
    return new Response(new ReadableStream({start(controller){
      finish=()=>{controller.enqueue(new TextEncoder().encode('slow body'));controller.close();};
    }}),{headers:{'cache-control':'no-store','content-type':'text/plain'}});
  });
  const all=call({urls:[base+'#a',base+'#b'],reader:'direct'});
  let timer;
  try {
    await Promise.race([independent,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('second publisher read was blocked on a private body')),1000);
    })]);
  } finally { clearTimeout(timer); finish(); }
  const rows=await all;
  assert.deepEqual(rows.map(r=>r.text),['slow body','independent response']);
  assert.equal(hits,2);
});
