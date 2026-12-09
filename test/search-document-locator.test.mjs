import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callTool,getTools} from '../lib/tools.mjs';
import {withReturnedCoverage} from '../lib/routing.mjs';
const tool=getTools('full').find(t=>t.name==='nue_mcp_search_web');
function mock(t, urls){
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(String(url),'https://mcp.exa.ai/mcp');
    calls.push(JSON.parse(init.body).params.arguments);
    return Response.json({result:{structuredContent:{results:urls.map((url,i)=>({url,title:'Publisher record '+i,text:'Source document.'}))}}});
  });
  return calls;
}
async function find(target,options={}){
  const query='source record site:'+target;
  const r=await callTool(tool,{query,providers:['exa'],maxProviders:1,limit:5,...options});
  assert.equal(r.isError,undefined,r.content[0].text); return r.structuredContent;
}
test('literal PDF section preserves only the exact fragment, and reports an exact locator rather than a path subtree',async t=>{
  const host='records.example.org', base='https://'+host+'/manual.pdf', want=base+'#page=273';
  const calls=mock(t,[base,base+'#page=272',want,'https://records.example.org.invalid/manual.pdf#page=273',base+'?edition=2#page=273']);
  const r=await find(host+'/manual.pdf#page=273');
  assert.deepEqual(r.results.map(x=>x.url),[want]);
  assert.deepEqual(r.coverage.urlScope,{host,locator:'/manual.pdf#page=273',returnedMatches:1});
  assert.deepEqual(withReturnedCoverage(r.coverage,[],'source record').urlScope,{host,locator:'/manual.pdf#page=273',returnedMatches:0});
  assert.equal(r.coverage.answerAssessment,'not_assessed');
  assert.deepEqual(calls.map(c=>c.query),['source record site:'+host+'/manual.pdf#page=273']);
});
test('opaque law selectors are not reordered or broadened; query-only document may have a fragment, trailing slash in selector is data',async t=>{
  const host='records.example.org', base='https://'+host+'/law', suffix='?id=18&sig=Ab%2FC/', target=base+suffix+'#note';
  const calls=mock(t,[base+'?id=17&sig=Ab%2FC/',base+'?sig=Ab%2FC/&id=18',base+'/extra'+suffix,target,base+'?id=18&sig=Ab%2FC']);
  const r=await find(host+'/law'+suffix);
  assert.deepEqual(r.results.map(x=>x.url),[target]);
  assert.deepEqual(r.coverage.urlScope,{host,locator:'/law'+suffix,returnedMatches:1});
  assert.deepEqual((await find(host+'/law'+suffix+'#other')).results,[]);
  assert.deepEqual((await find(host+'/law'+suffix+'#note')).results.map(x=>x.url),[target]);
  assert.deepEqual((await find(host+'/law?id=18')).results,[]);
  assert.equal(calls.length,4);
});
test('plain subtree, lexical-only coverage, and explicit option priority remain intact',async t=>{
  const base='https://records.example.org',urls=[base+'/docs/v1?q=ok#jump',base+'/docs-other', 'https://other.example.net/docs#jump'];
  mock(t,urls);
  const r=await find('records.example.org/docs/');
  assert.deepEqual(r.results.map(x=>x.url),[urls[0]]);
  assert.deepEqual(r.coverage.urlScope,{host:'records.example.org',pathPrefix:'/docs',returnedMatches:1});
  const override=await find('records.example.org/docs/v1?q=ok',{includeDomains:['other.example.net']});
  assert.deepEqual(override.results.map(x=>x.url),[urls[2]]);
  assert.deepEqual(override.coverage.urlScope,{host:'other.example.net',returnedMatches:1});
});
test('an explicitly supplied parameter survives in the citation as well as the scope count',async t=>{
  const target='records.example.org/manual?id=3&utm_source=corpus';
  mock(t,['https://'+target,'https://records.example.org/manual?id=3']);
  const r=await find(target);
  assert.deepEqual(r.results.map(x=>[x.id,x.url]),[['https://'+target,'https://'+target]]);
  assert.equal(r.coverage.urlScope.returnedMatches,1);
});
