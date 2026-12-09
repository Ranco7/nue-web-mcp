import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callTool,getTools} from '../lib/tools.mjs';

const tool = name => getTools('full').find(def => def.name === 'nue_mcp_'+name);
const host = 'records.example.org';
const doc = 'https://'+host+'/public/manual.pdf';
const older = '2026-09-28', newer = '2026-11-04';
const present = 'A current, independent document about a clear printed record.';
const prior = 'The withdrawn old provider excerpt is not a visible result.';
const exa = (url, date = newer, text = present) => ({url, title:'Printed manual', text, publishedDate:date});
const parallel = (url, date = older) => ({url, title:'Archive view', excerpts:[prior], publish_date:date});

// Synthetic replay at the MCP API boundary; there must be no external calls.
function harness(t) {
  let exaRows, parallelRows;
  const calls = [];
  t.mock.method(globalThis,'fetch',async input => {
    const u = String(input);
    calls.push(u);
    assert.ok(['https://mcp.exa.ai/mcp','https://search.parallel.ai/mcp'].includes(u),u);
    return Response.json({result:{structuredContent:{results:u==='https://mcp.exa.ai/mcp' ? exaRows : parallelRows}}});
  });
  return async (a,b,opts={}) => {
    exaRows=a; parallelRows=b; calls.length=0;
    const r=await callTool(tool('search_web'),{query:'printed manual source records',providers:['exa','parallel'],maxProviders:2,
      mode:'auto',limit:5,maxOutputChars:16000,...opts});
    assert.equal(r.isError,undefined,r.content[0].text);
    assert.deepEqual(calls.slice().sort(),['https://mcp.exa.ai/mcp','https://search.parallel.ai/mcp']);
    return r.structuredContent;
  };
}
function oneCurrent(result,url) {
  assert.equal(result.results.length,1);
  const [row]=result.results;
  assert.equal(row.url,url);
  assert.equal(row.id,url);
  assert.equal(row.publishedAt,newer);
  assert.deepEqual(row.providers,['exa']);
  assert.deepEqual(row.sourceRanks,{exa:1});
  assert.equal(row.alternateUrls,undefined);
  assert.equal(row.evidence,undefined);
  assert.ok(!row.snippet.includes(prior));
  return row;
}
function reports(row) {
  return (row.publicationDates ?? []).map(({provider,date,kind})=>[provider,date,kind]).sort();
}

test('tracked date evidence joins once in both orientations and across different tracking IDs',async t=>{
  const lookup=harness(t);
  const expected=[['exa',newer,'provider_reported'],['parallel',older,'provider_reported']];
  const selectors='?review=4%32&check=%2f#part';
  const examples=[
    [doc, doc+'?roistat_visit=002', doc],
    [doc+'?roistat_visit=002',doc,doc],
    [doc+'?roistat_visit=001',doc+'?roistat_visit=002',doc],
    [doc+'?review=4%32&roistat_visit=001&check=%2f#part',doc+'?roistat_visit=002&review=4%32&check=%2f#part',doc+selectors],
    [doc+'?utm_source=supplierA',doc+'?gclid=14',doc],
  ];
  const observed = [];
  for(const [retained,excluded,shown] of examples) {
    const out=await lookup([exa(retained)],[parallel(excluded),parallel(excluded)],{since:'2026-11-01'});
    const row=oneCurrent(out,shown);
    assert.equal(row.snippet,present);
    assert.deepEqual(out.dateFilter.candidateRows,{considered:2,inWindow:1,outsideWindow:1,withoutUsableDate:0});
    assert.equal(out.dateFilter.basis,'provider_reported_publishedAt');
    observed.push([retained,excluded,row.dateConflict,reports(row)]);
  }
  assert.deepEqual(observed,examples.map(([a,b])=>[a,b,true,expected]));
});

test('exact URL witnesses and a contrary date beyond the first six remain visible',async t=>{
  const lookup=harness(t);
  const variants = Array.from({length:6},(_,i)=>parallel(doc+'?roistat_visit='+i,'2026-11-04T00:00:0'+i+'Z'));
  variants.push(parallel(doc,older));
  const out=await lookup([exa(doc)],variants,{since:'2026-11-01'});
  const [row]=out.results;
  assert.equal(row.url,doc);
  assert.equal(row.dateConflict,true);
  assert.equal(row.publicationDates.length,6);
  assert.ok(reports(row).some(([provider,date,kind])=>provider==='parallel'&&date===older&&kind==='provider_reported'));
});

test('the date join is literal beyond the approved cleanup, and does not run for merge mode',async t=>{
  const lookup=harness(t);
  const retained=doc+'?review=4%32&check=%2f#section';
  const tracked=retained.replace('?', '?roistat_visit=123&');
  const controls=[
    [retained,tracked.replace('review=4%32','review=43'),retained],
    [retained,tracked.replace('check=%2f','check=a'),retained],
    [retained,tracked.replace('review=4%32','review=42'),retained],
    [retained,tracked.replace('check=%2f','check=%2F'),retained],
    [retained,doc+'?check=%2f&roistat_visit=123&review=4%32#section',retained],
    [retained,tracked.replace('#section','#other'),retained],
    [retained,tracked.replace('/manual.pdf','/manual.pdf/'),retained],
    [retained,tracked.replace('records.example.org','archives.example.org'),retained],
    [retained,tracked.replace('https:','http:'),retained],
    [retained,tracked.replace('=123','=private-record'),retained],
    [retained,tracked.replace('roistat_visit','ROISTAT_VISIT'),retained],
    [doc+'?sig=A&roistat_visit=1',doc+'?sig=A&roistat_visit=2',doc+'?sig=A&roistat_visit=1'],
    [retained,tracked,retained,{mode:'merge'}],
  ];
  for(const [a,b,shown,opts] of controls) {
    const out=await lookup([exa(a)],[parallel(b)],{since:'2026-11-01',...opts});
    const row=oneCurrent(out,shown);
    assert.equal(row.dateConflict,undefined,b);
    assert.deepEqual(reports(row),[],b);
  }
  const same=oneCurrent(await lookup([exa(retained)],[parallel(retained)],{since:'2026-11-01',mode:'merge'}),retained);
  assert.equal(same.dateConflict,true);
});

test('a synthetic canonical forum citation cannot introduce date evidence from a second hostname',async t=>{
  const lookup=harness(t);
  const original='https://global.v2ex.com/t/421', shown='https://www.v2ex.com/t/421';
  const out=await lookup([exa(original)],[parallel(shown+'?roistat_visit=2')],{since:'2026-11-01'});
  assert.equal(out.results[0].url,shown);
  assert.deepEqual(out.results[0].alternateUrls,[original]);
  assert.equal(out.results[0].dateConflict,undefined);
  const same=await lookup([exa(original)],[parallel(original+'?roistat_visit=2')],{since:'2026-11-01'});
  assert.equal(same.results[0].url,shown);
  assert.equal(same.results[0].dateConflict,true);
});

test('exact locator spelling, domain-filter priority and rejected dates survive combined options', async t=>{
  const lookup=harness(t);
  const target=doc+'?id=18&roistat_visit=407#page=273';
  const neighbour=target.replace('id=18','id=19');
  const foreign=target.replace(host,'other.example.org');
  const oldVariant=target.replace('407','908');
  const query='printed manual site:'+target.slice('https://'.length);
  const raw=[exa(target),exa(neighbour),exa(foreign)];
  const dates={query,since:'2026-11-01'};
  const actual = [];
  for(const domains of [{includeDomains:[host]},{excludeDomains:['other.example.org']},{}]) {
    const out=await lookup(raw,[parallel(oldVariant)],{...dates,...domains});
    const urls=out.results.map(row=>row.url);
    assert.equal(urls.includes(foreign),false);
    assert.equal(urls.includes(neighbour),Object.keys(domains).length>0);
    assert.equal(out.results.some(row=>row.dateConflict),false);
    actual.push(urls.includes(target));
  }
  assert.deepEqual(actual,[true,true,true]);
  for(const domains of [{includeDomains:['other.example.org']},{excludeDomains:[host]}]) {
    const out=await lookup(raw,[parallel(oldVariant)],{...dates,...domains});
    assert.deepEqual(out.results.map(row=>row.url),[foreign]);
    assert.equal(out.results[0].dateConflict,undefined);
  }
});

test('read_output keeps the complete retained body and raw supplier citation, not the discarded body or alias',async t=>{
  const lookup=harness(t);
  const src=doc+'?roistat_visit=903';
  const raw=(present+'\n\n').repeat(75);
  const out=await lookup([exa(src,newer,raw)],[parallel(doc+'?roistat_visit=992')],{since:'2026-11-01'});
  const row=oneCurrent(out,doc);
  assert.equal(row.dateConflict,true);
  assert.ok(out.continuation?.id);
  const saved=await callTool(tool('read_output'),{id:out.continuation.id,maxOutputChars:48000});
  assert.equal(saved.isError,undefined,saved.content[0].text);
  const stored=JSON.parse(saved.structuredContent.text);
  const whole=oneCurrent(stored,doc);
  assert.equal(whole.sourceUrl,src);
  assert.equal(whole.snippet,raw);
  assert.deepEqual(reports(whole),reports(row));
});
