import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPublicationReports, publicationReport } from '../lib/publication-dates.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const exact = 'https://sqlite.org/releaselog/3_55_0.html';
const a = '2026-12-07T01:30:00Z', same = '2026-12-06T23:30:00-02:00', other = '2026-12-07T01:30:00+02:00';
const window = { since:'2026-12-07', until:'2026-12-07' };
const def = getTools('full').find(t=>t.name==='nue_mcp_search_web');
const oldSnippet = 'An earlier provider snippet must not bypass the date window.';
const query = 'SQLite 3.55.0 release date';
function harness(t) {
  let source;
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);
    calls.push(url);
    assert.ok(url==='https://mcp.exa.ai/mcp'||url==='https://search.parallel.ai/mcp');
    const rows=source[Number(url.endsWith('parallel.ai/mcp'))];
    return Response.json({result:{structuredContent:{results:rows}}});
  });
  return async (x,y,opts={})=>{
    source=[[{url:exact,title:'SQLite Release 3.55.0 On 2026-12-07',text:'Original release notes for SQLite 3.55.0.',publishedDate:x}],
      [{url:exact,title:'SQLite Release 3.55.0',excerpts:[oldSnippet],publish_date:y}]];
    calls.length=0;
    const r=await callTool(def,{query,mode:'merge',providers:['exa','parallel'],limit:2,maxOutputChars:10000,...opts});
    assert.equal(r.isError,undefined,r.content[0]?.text);
    assert.deepEqual(calls,['https://mcp.exa.ai/mcp','https://search.parallel.ai/mcp']);
    return r.structuredContent;
  };
}
const sources=([x,y])=>[
  { provider:'exa', date:x, kind:'provider_reported' },
  { provider:'parallel', date:y, kind:'provider_reported' },
];
test('UTC date agrees across representations, but cross-window disagreement keeps the excluded report only',async t=>{
  const run=harness(t);
  for(const options of [window,{}]){
    const r=await run(a,same,options);
    const [row]=r.results;
    assert.equal(row.url,exact);
    assert.equal(row.publishedAt,a);
    assert.equal(row.dateConflict,undefined);
    assert.deepEqual(row.providers,['exa','parallel']);
    assert.deepEqual(row.publicationDates,sources([a,same]));
    if(options.since)assert.deepEqual(r.dateFilter.candidateRows,{considered:2,inWindow:2,outsideWindow:0,withoutUsableDate:0});
  }
  const r=await run(a,other,window), [row]=r.results;
  assert.equal(row.dateConflict,true);
  assert.deepEqual(row.publicationDates,sources([a,other]));
  assert.equal(row.publishedAt,a);
  assert.deepEqual(row.providers,['exa']);
  assert.deepEqual(row.sourceRanks,{exa:1});
  assert.equal(row.evidence,undefined);
  assert.ok(!row.snippet.includes(oldSnippet));
  assert.deepEqual(r.dateFilter.candidateRows,{considered:2,inWindow:1,outsideWindow:1,withoutUsableDate:0});
  assert.equal((await run(a,other)).results[0].dateConflict,true);
});

test('calendar-only and explicit UTC reports retain their precision and evidence',async t=>{
  const run=harness(t);
  for(const date of ['2026-12-07','2026-12-07T09:00:00','2026-12','2026-02-30T01:00:00Z']){
    const [row]=(await run(a,date)).results;
    assert.equal(row.dateConflict,undefined,date);
    assert.deepEqual(row.publicationDates,sources([a,date]),date);
  }
  const [calendar]=(await run('2026-12-07','2026-12-06',window)).results;
  assert.equal(calendar.dateConflict,true);
  assert.deepEqual(calendar.publicationDates,sources(['2026-12-07','2026-12-06']));
  const [zero]=(await run(a,undefined,window)).results;
  assert.equal(zero.dateConflict,undefined);
  assert.equal(zero.publicationDates,undefined);
  const [sameUtcDay]=(await run(a,'2026-12-07T22:15:02.004Z',window)).results;
  assert.equal(sameUtcDay.dateConflict,undefined);
  assert.equal(sameUtcDay.publicationDates,undefined);
});

test('explicit compatible spellings, invalid dates and actual conflict witnesses beyond the first six',()=>{
  const allowed=[
    ['2026-12-07 00:30-0200','2026-12-07T02:30:00Z'],
    ['2026-12-06t23:30:00.123-0200','2026-12-07T01:30:00Z'],
    ['2026-12-07T01:30:00-00:00','2026-12-07T01:30:00z'],
    ['2026-01-01T00:30:00+02:00','2025-12-31T22:30:00Z'],
    ['2024-02-29T23:30:00-0200','2024-03-01T01:30:00Z'],
  ];
  for(const [x,y] of allowed){
    const equal={};
    assert.ok(publicationReport('exa',x));
    applyPublicationReports(equal,sources([x,y]));
    assert.equal(equal.dateConflict,undefined,x);
    // Moving only the other timestamp's day makes both actually conflict.
    const different={};
    const next=new Date(Date.parse(y)+86_400_000).toISOString();
    applyPublicationReports(different,sources([x,next]));
    assert.equal(different.dateConflict,true,x);
  }
  for(const x of ['2026-02-29T02:00:00Z','2026-12-00','2026-12-07T24:00Z',
    '2026-12-07T01:30:00+24:00','2026-12-07T01:30:00+01:63','2026-12-07T23:59:60Z']){
    const row={};
    applyPublicationReports(row,sources([x,'2027-01-04T00:00Z']));
    assert.equal(row.dateConflict,undefined,x);
    assert.deepEqual(row.publicationDates,sources([x,'2027-01-04T00:00Z']),x);
  }
  const unclear=Array.from({length:7},(_,i)=>publicationReport('exa',`2026-12-07T0${i}:00:00`));
  const comparisons=sources([a,other]);
  const row={};
  applyPublicationReports(row,[...unclear,...comparisons]);
  assert.equal(row.dateConflict,true);
  assert.equal(row.publicationDates.length,6);
  for(const report of comparisons) assert.ok(row.publicationDates.includes(report));
});

test('new date reports yield to old source text and remain recoverable from an existing archive',async t=>{
  const body='One carefully referenced SQLite note. '.repeat(12);
  const mirror='https://replica.example.org/sqlite/mirror';
  const z='2026-12-06T01:30:00Z', extra='2026-12-06 01:30:00-0200';
  const excluded='This body only belonged to the rejected row. Never revive it in the preview.';
  let legacy=false;
  t.mock.method(performance,'now',()=>42);
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);
    const dir=url==='https://mcp.exa.ai/mcp';
    assert.ok(dir||url==='https://search.parallel.ai/mcp');
    const results=dir?[
      {url:exact,title:'SQLite Release 3.55.0',text:body,publishedDate:a},
      {url:mirror,title:'SQLite mirror documentation',text:'A cross-check has the same operational implications for users.',publishedDate:a},
    ]:[{url:exact,title:'SQLite Release 3.55.0',excerpts:[excluded],publish_date:legacy?z:other},
      ...(legacy?[{url:exact+'?utm_source=extra',title:'SQLite Release 3.55.0',excerpts:[excluded],publish_date:extra}]:[])];
    return Response.json({result:{structuredContent:{results}}});
  });
  const read=getTools('full').find(t=>t.name==='nue_mcp_read_output');
  for (legacy of [false,true]){
    const result=await callTool(def,{query,mode:'merge',providers:['exa','parallel'],maxProviders:2,limit:2,
      maxOutputChars:5000,maxUtf8Bytes:legacy?1408:1119,...(legacy?{}:window)});
    assert.equal(result.isError,undefined,result.content[0]?.text);
    const out=result.structuredContent, [first]=out.results;
    assert.equal(first.url,exact);
    assert.equal(first.snippet,body.trimEnd());
    if(legacy)assert.deepEqual(first.publicationDates,sources([a,z]));
    else assert.equal(first.dateConflict,undefined);
    const saved=await callTool(read,{id:out.continuation.id,maxOutputChars:10000});
    const [archived]=JSON.parse(saved.structuredContent.text).results;
    assert.equal(archived.dateConflict,true);
    assert.deepEqual(archived.publicationDates,[...sources([a,legacy?z:other]),
      ...(legacy?[{date:extra,provider:'parallel',kind:'provider_reported'}]:[])]);
  }
});
