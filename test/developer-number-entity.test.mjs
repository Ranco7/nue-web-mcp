import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const def=getTools('full').find(x=>x.name==='nue_mcp_search_developer');
const repo='example/project';
const api='https://api.github.com/repos/'+repo;
const readme='https://github.com/'+repo+'/blob/main/README.md';
const hosted='https://api.firecrawl.dev/v2/search/developer';
const original='# Parsing\n\nNested bracket groups are explained in this section [#558].\n'+
  '\nThis also refers to issue 558, nicknamed gh-558.\n\nUse &#9786; for the numeric entity example.';
const source={ id:'readme:'+repo, url:readme, title:'Project README', type:'readme',
  passages:['Nested bracket groups are explained in this section [#558].','Use &#9786; for the numeric entity example.'] };
const caps={limit:2,maxOutputChars:6000,maxUtf8Bytes:6000,maxTokens:6000};

function stub(t) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async (target,init)=>{
    calls.push({target,body:init?.body&&JSON.parse(init.body)});
    if(target===api+'/readme')
      return Response.json({html_url:readme,encoding:'base64',content:Buffer.from(original).toString('base64')});
    if(target===hosted)return Response.json({results:[source],partial:false});
    const m=String(target).match(/\/issues\/(42|558|9786)$/);
    assert.equal(target,api+'/issues/'+m?.[1]);
    const id=Number(m[1]);
    return Response.json({html_url:'https://github.com/'+repo+'/issues/'+id,number:id,title:'A controlled ticket',
      body:'Nested bracket groups remain evidence in this discussion. Use &#9786; as the literal example.'});
  });
  return async options=>{
    calls.length=0;
    const r=await callTool(def,{...caps,repos:[repo],...options});
    assert.equal(r.isError,undefined,r.content[0].text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    assert.ok(r.content[0].text.length<=6000&&Buffer.byteLength(r.content[0].text)<=6000);
    return {out:r.structuredContent,calls:structuredClone(calls)};
  };
}
const targets=calls=>calls.map(x=>x.target);

test('an entity is not a GitHub locator, and an actual later locator still is',async t=>{
  const run=stub(t);
  const query='"&#9786;"';
  const native=await run({query,types:['readme']});
  assert.deepEqual(targets(native.calls),[api+'/readme']);
  assert.deepEqual(native.out.results[0].passages,['&#9786;']);
  for(const options of [{},{sources:['github']},{repos:undefined,sources:['github']}]){
    const indexed=await run({query,...options});
    assert.deepEqual(targets(indexed.calls),[hosted]);
    assert.equal(indexed.calls[0].body.query,query);
    assert.equal(indexed.out.searchStatus.source,'developer_index');
    assert.equal(indexed.out.results[0].match,'indexed');
    assert.equal(indexed.out.results[0].url,readme);
  }
  for (const locator of ['#42', 'issue 42']) {
    const later=await run({query:query+' '+locator,types:['issue']});
    assert.deepEqual(targets(later.calls),[api+'/issues/42']);
    assert.equal(later.out.results[0].url,'https://github.com/'+repo+'/issues/42');
    assert.deepEqual(later.out.results[0].passages,['&#9786;']);
  }
  for (const query of ['#9786;', '&#9786']) {
    const legacy=await run({query,types:['issue']});
    assert.deepEqual(targets(legacy.calls),[api+'/issues/9786']);
    assert.equal(legacy.out.results[0].match,'exact');
  }
});

test('only complete decimal entities are removed from number inference',async t=>{
  const run=stub(t);
  for(const query of ['#558','PR#558','issue (#558)','pull request: #558','issue 558','gh-558',repo+'#558',
    '查 GitHub 工单 #558：nested bracket groups']){
    const {out,calls}=await run({query,types:['readme','doc']});
    assert.deepEqual(targets(calls),[api+'/issues/558']);
    assert.deepEqual(out.searchStatus,{source:'github_exact',state:'filtered'});
  }
  const url=await run({query:'https://github.com/'+repo+'/issues/558',types:['readme']});
  assert.deepEqual(url.calls,[]);
  assert.deepEqual(url.out.searchStatus,{source:'preflight',state:'skipped',reasons:['type_filter']});
});


test('an absent README phrase retains the existing optional index and authorization behavior',async t=>{
  const requests=[];
  let denyNative=false;
  const query='"an absent phrase with &#9786;"';
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    requests.push(url);
    if(url===api+'/readme'){
      if(denyNative)return new Response('README unavailable',{status:503});
      return Response.json({html_url:readme,encoding:'base64',content:Buffer.from(original).toString('base64')});
    }
    assert.equal(url,hosted);
    assert.equal(JSON.parse(init.body).query,query);
    return new Response('developer index not authorized',{status:403});
  });
  const call=()=>callTool(def,{...caps,repos:[repo],types:['readme'],query});
  const partial=await call();
  assert.equal(partial.isError,undefined,partial.content[0].text);
  assert.deepEqual(requests,[api+'/readme',hosted]);
  assert.deepEqual(partial.structuredContent.searchStatus,{source:'github_readme',state:'filtered',developerIndex:'unavailable'});
  assert.equal(partial.structuredContent.partial,true);
  assert.match(partial.structuredContent.warnings[0],/HTTP 403/u);
  denyNative=true;
  requests.length=0;
  const denied=await call();
  assert.equal(denied.isError,true);
  assert.match(denied.content[0].text,/^AUTH: .*HTTP 403/u);
  assert.deepEqual(requests,[api+'/readme',hosted]);
});
