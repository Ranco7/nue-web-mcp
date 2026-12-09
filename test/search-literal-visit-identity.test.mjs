import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const search = getTools('full').find(x=>x.name==='nue_mcp_search_web');
const host='records.example.org', foreign='other.example.org';
const base='https://'+host+'/public/manual.pdf';
const target=base+'?id=18&roistat_visit=407#page=273';
const neighbor=target.replace('407','938'), outside=target.replace(host,foreign);
const utm=target.replace('id=18&','id=18&utm_source=sample&');
const query='printed river gauge tables site:'+target.slice('https://'.length);
const publication=(url, date='2026-11-03', title='Printed river gauge tables') =>
  ({url, title, publishedDate:date, text:'Printed river gauge tables and reading records.'});
const methods={
  'mcp.exa.ai':'exa','search.parallel.ai':'parallel','api.firecrawl.dev':'firecrawl','api.keenable.ai':'keenable',
};
function fixture(t,rows) {
  const requested=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const key=methods[new URL(input).hostname];
    assert.ok(key,String(input));
    requested.push({key, query:JSON.parse(init.body).params?.arguments?.query});
    const results=key==='exa'?rows:[];
    if(key==='exa'||key==='parallel')return Response.json({result:{structuredContent:{results}}});
    return Response.json(key==='firecrawl'?{data:{web:results}}:{results});
  });
  return requested;
}
async function invoke(options={}) {
  const r=await callTool(search,{query,providers:['exa'],maxProviders:1,limit:5,...options});
  assert.equal(r.isError,undefined,r.content[0].text);return r.structuredContent;
}

test('unrelated domain scope must not let tracking identity absorb the exact locator and its date',async t=>{
  const calls=fixture(t,[publication(neighbor,'2026-09-28'),publication(target),publication(outside)]);
  for(const domain of [{includeDomains:[host]},{excludeDomains:[foreign]},
    {includeDomains:[host],excludeDomains:[foreign]}]){
    const r=await invoke(domain);
    assert.deepEqual(r.results.map(row=>row.url),[neighbor,target]);
    assert.deepEqual(r.results.map(row=>row.id),[neighbor,target]);
    assert.deepEqual(r.results.map(row=>row.publishedAt),['2026-09-28','2026-11-03']);
    assert.ok(r.results.every(row=>!row.dateConflict&&!row.alternateUrls));
    assert.equal(r.coverage.returned.entities,2);
  }
  assert.deepEqual(calls.splice(0),[
    {key:'exa',query:query+' site:'+host},{key:'exa',query},{key:'exa',query:query+' site:'+host},
  ]);
  assert.deepEqual((await invoke()).results.map(row=>row.url),[target]);
  assert.deepEqual((await invoke({includeDomains:[foreign]})).results.map(row=>row.url),[outside]);
  assert.deepEqual((await invoke({excludeDomains:[host]})).results.map(row=>row.url),[outside]);
  assert.equal(calls.length,3);
});

test('UTM alias policy survives and the separate sources count during both dispatch and delivery reconstruction',async t=>{
  // A release article enters the separate syndicated regrouping path.
  const release='https://'+host+'/about/news/hydron-1.2.3';
  const calls=fixture(t,[publication(neighbor),publication(utm),publication(target),
    publication(release,undefined,'Hydron v1.2.3 released')]);
  const r=await invoke({maxProviders:4,limit:3,includeDomains:[host]});
  assert.deepEqual(calls.map(x=>x.key),['exa']);
  assert.equal(r.coverage.stopReason,'candidate_sufficient');
  assert.deepEqual(r.results.map(row=>row.url),[neighbor,target,release]);
  const selected=r.results[1];
  assert.equal(selected.alternateUrls,undefined);
  assert.deepEqual(selected.sourceRanks,{exa:2});
  assert.equal(r.attempts[0].candidateEntities.exclusive,3);
});

test('overridden domain scope retains old UTM cleanup even when a tracked alias came first',async t=>{
  const calls=fixture(t,[publication(utm),publication(target),publication(neighbor)]);
  for(const scope of [{includeDomains:[host]},{excludeDomains:[foreign]}]){
    const r=await invoke(scope);
    assert.deepEqual(r.results.map(row=>[row.id,row.url]),[[target,target],[neighbor,neighbor]]);
    assert.equal(r.results[0].alternateUrls,undefined);
    assert.deepEqual(r.results[0].sourceRanks,{exa:1});
  }
  const exact=await invoke({query:'printed river gauge tables site:'+utm.slice('https://'.length)});
  assert.deepEqual(exact.results.map(row=>row.url),[utm],'strict literal scope does not clean old UTM fields');
  assert.equal(calls.length,3);
});

test('single and merge keep query-locator IDs distinct without imposing adaptive site filtering',async t=>{
  const calls=fixture(t,[publication(neighbor,'2026-09-28'),publication(target),publication(outside)]);
  for(const mode of ['single','merge']){
    const r=await invoke({mode});
    assert.deepEqual(r.results.map(row=>row.url),[neighbor,target,outside]);
    assert.ok(r.results.every(row=>!row.dateConflict&&!row.alternateUrls));
    assert.deepEqual(r.results.map(row=>row.publishedAt),['2026-09-28','2026-11-03','2026-11-03']);
    assert.equal(r.coverage.urlScope,undefined);
  }
  assert.deepEqual(calls,[{key:'exa',query},{key:'exa',query}]);
});

test('without an exact locator, ordinary auto results still fold approved visit IDs',async t=>{
  const calls=fixture(t,[publication(neighbor),publication(target)]);
  const r=await invoke({query:'printed river gauge tables',includeDomains:[host]});
  const display=base+'?id=18#page=273';
  assert.deepEqual(r.results.map(row=>[row.id,row.url]),[[display,display]]);
  assert.equal(r.attempts[0].candidateEntities.exclusive,1);
  assert.deepEqual(calls.map(c=>c.key),['exa']);
});
