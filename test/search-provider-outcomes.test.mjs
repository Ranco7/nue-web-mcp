import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { webSearch } from '../lib/search.mjs';

const find = name => getTools('full').find(def => def.name === 'nue_mcp_' + name);
const search = find('search_web');
const reader = find('read_output');
const keys = ['exa','parallel','firecrawl','keenable'];
const providerByHost = {
  'mcp.exa.ai':'exa', 'search.parallel.ai':'parallel',
  'api.firecrawl.dev':'firecrawl', 'api.keenable.ai':'keenable',
};
const query = 'river gauge tables';
function source(key, date='2026-09-28T00:00:00Z', text='Publisher series records.') {
  return {
    url:'https://science.example.org/library/'+key, title:'River gauge tables', text,
    publishedDate:date,publish_date:date,publishedAt:date,published_at:date,
    snippet:text,description:text,excerpts:[text],
  };
}
function fixture(t, choose) {
  t.mock.method(performance,'now',()=>42);
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const key=providerByHost[new URL(input).hostname];
    calls.push(key ?? String(input));
    const rows=choose(key,input);
    if(rows instanceof Response)return rows;
    assert.ok(key,String(input));
    if(key==='exa'||key==='parallel') return Response.json({result:{structuredContent:{results:rows}}});
    return Response.json(key==='firecrawl'?{data:{web:rows}}:{results:rows});
  });
  return calls;
}
async function invoke(args={},config) {
  const r=await callTool(search,{query,...args},config);
  assert.equal(r.isError,undefined,r.content[0].text);
  assert.deepEqual(search.output.parse(r.structuredContent),r.structuredContent);
  return r.structuredContent;
}
const outcomes = (withCandidates, empty, failed) => ({withCandidates,empty,failed});

test('the Full tool documents batch outcomes, legacy success votes and preview omissions',()=>{
  assert.match(search.description,/providerOutcomes/);
  assert.match(search.output.shape.providerOutcomes?.description ?? '', /batches/i);
  assert.match(search.output.shape.coverage?.description ?? '', /routing/i);
  assert.match(search.output.shape.attempts?.description ?? '', /preview/i);
});

test('valid zero hits and locally filtered rows are all empty, regardless of legacy routing votes',async t=>{
  let filtered=false;
  const calls=fixture(t,key=>filtered?[source(key)]:[]);
  for (const mode of ['merge','auto']) for (filtered of [false,true]){
    calls.length=0;
    const r=await invoke({mode,providers:keys.slice(),...(filtered&&{since:'2026-11-01'})});
    assert.deepEqual(calls,keys);
    assert.deepEqual(r.results,[]);
    assert.deepEqual(r.skipped,[]);
    assert.equal(r.coverage.provider_coverage.succeeded,mode==='merge'||filtered?4:0);
    assert.equal(r.coverage.successfulProviders,0);
    assert.ok(r.attempts.every(a=>a.outcome==='empty'&&a.count===0&&a.emptyReason===(filtered?'filters':'no_matches')));
    assert.deepEqual(r.providerOutcomes,outcomes(0,4,0));
  }
});

test('empty is distinct from a failure to get a usable reply, despite the same HTTP status on the invalid case',async t=>{
  let noMatches=false;
  const calls=fixture(t,key=>key==='firecrawl' ? Response.json({unexpected:'invalid envelope'}) :
    key==='exa'&&!noMatches ? [source(key)] : []);
  for (const mode of ['merge','auto']){
    calls.length=0;
    const r=await invoke({mode,providers:keys.slice()});
    assert.deepEqual(calls,keys);
    assert.equal(r.results.length,1);
    assert.equal(r.results[0].url,source('exa').url);
    assert.equal(r.attempts[2].code,'INVALID_RESPONSE');
    assert.equal(r.vendor,'Exa');
    assert.equal(r.coverage.provider_coverage.succeeded,mode==='merge'?3:1);
    assert.equal(r.coverage.successfulProviders,1);
    assert.deepEqual(r.providerOutcomes,outcomes(1,2,1));
  }
  noMatches=true;
  await assert.rejects(webSearch(query,{mode:'auto',providers:keys.slice()}),{code:'ALL_VENDORS_FAILED'});
  const unavailable=await callTool(search,{query,mode:'single',providers:['firecrawl']});
  assert.equal(unavailable.isError,true);
  assert.match(unavailable.content[0].text,/^INVALID_RESPONSE:/u);
});

test('reuse and another provider yielding the same URL are two batches, not two ranked rows; skipped sources are excluded',async t=>{
  const row=source('same');
  const referenceCache=new Map([['exa/frozen',{
    rows:[{title:row.title,url:row.url,id:row.url,snippet:row.snippet,sourceRank:1}],excerpts:[],
  }]]);
  const calls=fixture(t,()=>[row]);
  const r=await invoke({providers:['exa','parallel'],maxProviders:2,limit:1},{search:{referenceCache,referenceCacheKey:'frozen'}});
  assert.deepEqual(calls,['parallel']);
  assert.equal(r.attempts[0].cached,true);
  assert.deepEqual(r.skipped,['firecrawl','keenable']);
  assert.equal(r.results.length,1);
  assert.deepEqual(r.results[0].providers,['exa','parallel']);
  assert.deepEqual(r.providerOutcomes,outcomes(2,0,0));
});

test('the extra official-reference attempt is not a search-provider batch, and URL-only reads are not searches',async t=>{
  const git='https://git-scm.com/docs/git-rebase';
  const calls=fixture(t,(key,url)=>key ? new Response('unavailable',{status:503}) :
    new Response('<title>Git - git-rebase Documentation</title><article><p>Rebase branches interactively.</p></article>',{
      headers:{'content-type':'text/html'},
    }));
  const r=await invoke({query:'Git rebase official documentation interactive'});
  assert.deepEqual(r.results[0].providers,['official-reference']);
  assert.equal(r.attempts.at(-1).vendor,'Official command reference');
  assert.equal(r.attempts.at(-1).outcome,'results');
  assert.equal(calls.filter(url=>url===git).length,1);
  assert.equal(r.attempts.length,5);
  assert.deepEqual(r.providerOutcomes,outcomes(0,0,4));
  calls.length=0;
  const direct=await invoke({query:git});
  assert.deepEqual(calls,[git]);
  assert.equal(direct.intent,'url');
  assert.equal(direct.providerOutcomes,undefined);
});

test('new counters have lower priority than already fitting coverage, date and skip fields',async t=>{
  const calls=fixture(t,()=>[source('one','2026-11-02','河流水尺表记录。'.repeat(30))]);
  const args={providers:['exa'],maxProviders:1,limit:1,since:'2026-11-01'};
  const wide=await invoke(args);
  const {providerOutcomes,...prior}=wide;
  const plain=JSON.stringify(prior);
  assert.deepEqual(providerOutcomes,outcomes(1,0,0));
  assert.equal(prior.continuation,undefined);
  assert.ok(prior.coverage && prior.dateFilter && prior.skipReasons && plain.length>=1000);
  for(const cap of [{maxOutputChars:plain.length},{maxUtf8Bytes:Buffer.byteLength(plain)}]){
    const limited=await invoke({...args,...cap});
    assert.deepEqual(limited,prior);
  }
  assert.deepEqual(calls,['exa','exa','exa']);
});

test('a compact preview can show counts even when its attempt list is empty; continuation recovers the attempts unchanged',async t=>{
  const calls=fixture(t,key=>key==='exa' ? Response.json({error:'源站暂时失败 '.repeat(40)},{status:503}) :
    [source(key,null,'Publisher series records. '.repeat(14))]);
  const r=await invoke({mode:'merge',providers:keys.slice(),limit:3,maxOutputChars:2350});
  assert.deepEqual(calls,keys);
  assert.equal(r.results.length,3);
  assert.equal(r.truncation.responseBudget,true);
  assert.equal(r.attempts.length,0);
  assert.deepEqual(r.providerOutcomes,outcomes(3,0,1));
  let offset=0,raw='';
  do {
    const part=await callTool(reader,{id:r.continuation.id,offset,maxUtf8Bytes:1200});
    assert.equal(part.isError,undefined,part.content[0].text);
    raw+=part.structuredContent.text;
    offset=part.structuredContent.nextOffset;
  }while(offset!==undefined);
  assert.equal(raw.length,r.continuation.totalChars);
  const saved=JSON.parse(raw);
  assert.deepEqual(saved.attempts.map(x=>x.outcome),['failed','results','results','results']);
  assert.equal(saved.providerOutcomes,undefined,'diagnostics do not alter existing archive payloads');
});
