import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpServer } from '../lib/http.mjs';
import { decodeResearchCheckpoint, hasSectionAcquisition } from '../lib/research-checkpoint-proof.mjs';

const searchUrl = 'https://search.example.org/mcp';
const publisher = 'https://docs.example.org';
const archive = publisher + '/archive';
const manual = publisher + '/manual';
const intro = manual + '#intro';
const edit = manual + '#edit';
const queries = ['Lunar archive catalogue', 'Edit the cobalt branch'];
const change = 'A newly printed revision moves all following source offsets.';
const document = ({ revised = false, huge = false, missingIntro = false } = {}) =>
  '<title>Cobalt manual</title><main>' +
  (huge ? '<p>' + 'Previously printed cover text. '.repeat(35000) + '</p>' : '') +
  '<h2 id="' + (missingIntro ? 'old-intro' : 'intro') + '">Introduction</h2>' +
  '<p>The cobalt branch can be edited without losing its introduction.</p>' +
  (revised ? '<p>' + change + '</p>' : '') +
  '<h2 id="edit">Edit the cobalt branch</h2>' +
  '<p>Edit the cobalt branch by choosing a saved checkpoint.</p>' +
  '<h2 id="end">End</h2></main>';
const reply = urls => Response.json({ jsonrpc:'2.0', id:1, result:{ content:[{
  type:'text',text:urls.map(url => 'Title: ' + new URL(url).hash + ' ' + url
    + '\nURL: '+url+'\nHighlights: Lunar archive catalogue and cobalt branch editing.')
    .join('\n\n---\n\n'),
}] } });

async function connect(t, {targets = [intro, edit], respond = () => ({body:document()}), reader} = {}) {
  // MCP requests and all fixture page requests use real loopback HTTP. The
  // private fixture adapter maps only these local test origins, never a user URL.
  const upstreamRequests = [];
  const producer = createServer((req,res)=>{
    upstreamRequests.push(req.url);
    const result = req.url === '/archive' ? {body:'The Lunar archive catalogue lists the current edition.'}
      : respond(req.url,upstreamRequests.filter(url=>url.startsWith('/manual')).length);
    res.writeHead(result.status ?? 200,{ 'content-type':req.url === '/archive'
      ? 'text/plain' : 'text/html', 'cache-control':'public, max-age=120', ...result.headers });
    res.end(result.body);
  });
  await new Promise(resolve => producer.listen(0,'127.0.0.1',resolve));
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis,'fetch',(input,init)=>{
    const target = new URL(input.url ?? input);
    if(target.href===searchUrl){
      const {query} = JSON.parse(init.body).params.arguments;
      return Promise.resolve(reply(query.includes('archive') ? [archive] : targets));
    }
    if(target.origin===publisher)
      return realFetch(new URL(target.pathname+target.search, 'http://127.0.0.1:'+producer.address().port),
        {method:init.method,headers:init.headers,signal:init.signal,redirect:'manual'});
    if(target.hostname==='127.0.0.1') return realFetch(input,init);
    assert.fail('Unexpected fixture request: '+target.href);
  });
  const researchDir = await mkdtemp(join(tmpdir(),'nue-research-documents-'));
  const server = await startHttpServer({
    host:'127.0.0.1',port:0,toolset:'full',authToken:'fixture-only',
    researchDir,search:{providers:['exa'],endpoints:{exa:searchUrl}},fetch:{reader},
  });
  const client = new Client({name:'research-snapshot-probe',version:'1'});
  t.after(async ()=>{
    await client.close();
    await Promise.all([server.server,producer].map(x=>new Promise(resolve=>x.close(resolve))));
    await rm(researchDir,{recursive:true,force:true});
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url),{
    requestInit:{headers:{authorization:'Bearer fixture-only'}},
  }));
  const call = async args=>{
    const r=await client.callTool({name:'nue_mcp_research',arguments:{maxOutputChars:40000,...args}});
    assert.equal(r.isError,undefined,r.content[0]?.text);
    return r.structuredContent;
  };
  const settled = async threadId=>{
    for(let i=0;i<160;i++){
      const state=await call({action:'status',threadId});
      if(state.status!=='running')return state;
      await delay(10);
    }
    assert.fail('Research did not settle');
  };
  const start = async (maxPages=1)=>{
    const {threadId}=await call({action:'start',queries,maxProviders:2,maxPages});
    return settled(threadId);
  };
  const resume = async (threadId,maxPages)=>{
    await call({action:'resume',threadId,...(maxPages!==undefined&&{maxPages})});
    return settled(threadId);
  };
  return {start,resume,upstreamRequests,researchDir};
}
const evidence = (state, url) => {
  const row=state.sources.find(source=>source.url===url);
  assert.equal(row?.passageScope?.kind,'fragment');
  assert.ok(row.passages.length);
  for(const p of row.passages) assert.equal(p.end-p.start,p.text.length);
  return row;
};
const ledger = (state, retryAttempts=0) => ({
  chargedAttempts:state.used.pages, remainingAttempts:0,
  settledAttempts:state.used.pages, unconfirmedAttempts:0, retryAttempts,
  processedCandidates:3, pendingCandidates:0, deduplicatedSources:3,
});

test('same run, same document: one GET after resume, still two anchors and two logical attempts', async t=>{
  const fixture=await connect(t);
  const before=await fixture.start();
  assert.equal(before.status,'budget_exhausted');
  assert.deepEqual(before.used,{providers:2,pages:1});
  const unchanged=await fixture.resume(before.threadId);
  assert.deepEqual(unchanged.pageProgress,before.pageProgress);
  assert.deepEqual(fixture.upstreamRequests,['/archive']);
  const after=await fixture.resume(before.threadId,3);
  assert.equal(after.status,'completed');
  assert.deepEqual(after.used,{providers:2,pages:3});
  assert.deepEqual(after.pageProgress,ledger(after));
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual']);
  assert.notDeepEqual(evidence(after,intro).passageScope,evidence(after,edit).passageScope);
  assert.equal(evidence(after,edit).reader,'direct');
  const saved=await readFile(join(fixture.researchDir,before.threadId+'.json'),'utf8');
  assert.ok(!saved.includes('<main>')&&!saved.includes('batchReuseUntil'), 'snapshot must never enter checkpoint');
  await fixture.start(3); // A second job in the same Node server still needs its own first publisher read.
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/archive','/manual']);
});

test('no-store never replays a publisher body that subsequently changes',async t=>{
  const fixture=await connect(t,{respond:(_,n)=>({body:document({revised:n>1}),headers:{'cache-control':'no-store'}})});
  const state=await fixture.start(3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual']);
  assert.ok(evidence(state,edit).passageScope.start > evidence(state,intro).passageScope.end - 1 + change.length-2);
  assert.deepEqual(state.pageProgress,ledger(state));
});

test('a later resume reads the publisher again, even when the preceding run had fresh public headers',async t=>{
  const fixture=await connect(t,{respond:(_,n)=>({body:document({revised:n>1})})});
  const before=await fixture.start(2);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual']);
  assert.equal(before.status,'budget_exhausted');
  const after=await fixture.resume(before.threadId,3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual']);
  assert.ok(evidence(after,edit).passageScope.start > evidence(before,intro).passageScope.end - 1 + change.length-2);
  assert.deepEqual(after.pageProgress,ledger(after));
});

test('URL query parameters stay separate; publisher variants never share a retained representation',async t=>{
  const urls=[manual+'?edition=a#intro',manual+'?edition=b#edit'];
  const fixture=await connect(t,{targets:urls,respond:url=>({body:document({revised:url.endsWith('=b')})})});
  const state=await fixture.start(3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual?edition=a','/manual?edition=b']);
  assert.ok(evidence(state,urls[1]).passageScope.start > evidence(state,urls[0]).passageScope.end - 1 + change.length-2);
});

test('retry attempts do not read or populate the run-local document slot',async t=>{
  const fixture=await connect(t,{reader:'direct',respond:(_,n)=>n===1
    ? {status:503,body:'Unavailable'}
    : {body:document({revised:n===3})}});
  const before=await fixture.start(2);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual']);
  assert.equal(before.pendingRetries.pages,1);
  const after=await fixture.resume(before.threadId,4);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual','/manual']);
  assert.equal(after.pendingRetries,undefined);
  assert.ok(evidence(after,edit).passageScope.start > evidence(after,intro).passageScope.end - 1 + change.length-2);
  assert.deepEqual(after.pageProgress,ledger(after,1));
});

test('a document over the one-slot size bound is read independently for each anchor',async t=>{
  const fixture=await connect(t,{reader:'direct',respond:()=>({body:document({huge:true})})});
  const state=await fixture.start(3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual']);
  assert.ok(evidence(state,edit).passageScope.start>1_000_000);
  assert.deepEqual(state.pageProgress,ledger(state));
});

test('an unresolved first anchor cannot prime the next anchor in the same run',async t=>{
  const fixture=await connect(t,{reader:'direct',respond:(_,n)=>({
    body:document({missingIntro:n===1,revised:n>1})})});
  const state=await fixture.start(3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual']);
  const fallback = state.sources.find(source => source.requestedUrl === intro);
  assert.equal(fallback.url, manual);
  assert.equal(fallback.fragmentStatus, 'unresolved');
  assert.equal(fallback.passageScope, undefined);
  assert.ok(evidence(state,edit).passages.length);
});

test('a final HTTP 206 is charged but does not prime another anchor or attach pending evidence',async t=>{
  const prefix = '<title>Cobalt manual</title><main>';
  const body = document(), fragment = body.slice(prefix.length, -7);
  const fixture=await connect(t,{reader:'direct',respond:(_,n)=>n===1 ? {
    status:206, body:fragment, headers:{'content-range':'bytes '+prefix.length+'-'+(body.length-8)+'/'+body.length},
  } : {body}});
  const state=await fixture.start(3);
  assert.deepEqual(fixture.upstreamRequests,['/archive','/manual','/manual']);
  assert.equal(state.status,'completed');
  assert.deepEqual(state.used,{providers:2,pages:3});
  assert.equal(state.pageProgress.settledAttempts,3);
  assert.equal(state.pageProgress.deduplicatedSources,2);
  assert.deepEqual(state.errors.map(x=>[x.url,x.code]),[[intro,'PARTIAL_RESPONSE']]);
  assert.deepEqual(state.sources.map(row=>row.url),[archive,edit]);
  assert.equal(evidence(state,edit).reader,'direct');
  const saved=decodeResearchCheckpoint(await readFile(join(fixture.researchDir,state.threadId+'.json'),'utf8'));
  assert.equal(hasSectionAcquisition(saved.sources[1]),true);
  assert.ok(saved.sources.every(row=>row.url!==intro));
});
