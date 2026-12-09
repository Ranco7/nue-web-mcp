import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const known = getTools('full').find(def => def.name === 'nue_mcp_search_web');
const query='field reports from residents using home IPv6';
const A='community.example.org', B='other.example.net', sub='threads.'+A;
const root='https://'+A+'/topic/14', deep='https://'+sub+'/topic/16';
const row=url=>({url,title:'First-hand report about IPv6',text:'I turned on IPv6 and kept this connection running for three weeks.'});
function fixture(t) {
  let proc;
  const requests=[];
  t.mock.method(globalThis, 'fetch', async (input, init)=>{
    assert.equal(String(input),'https://mcp.exa.ai/mcp');
    const args=JSON.parse(init.body).params.arguments;
    requests.push(args);
    const rows=proc(args);
    return Response.json({result:{structuredContent:{results:rows}}});
  });
  return async (options,handler)=>{
    proc=handler;
    requests.length=0;
    const r=await callTool(known,{query,mode:'single',providers:['exa'],maxProviders:1,limit:2,
      timeoutMs:1150,maxOutputChars:4000,maxUtf8Bytes:4000,...options});
    assert.equal(r.isError,undefined,r.content[0]?.text);
    assert.equal(requests.length,1);
    assert.equal(requests[0].numResults,20);
    return {out:r.structuredContent,sent:requests[0].query};
  };
}

test('three equivalent allow expressions find the thread at the same one-provider twenty-candidate window',async t=>{
  const run=fixture(t);
  const offsite=Array.from({length:20},(_,i)=>row('https://offsite.invalid/topic/'+i));
  const handler=({query:q})=>(q.endsWith(' site:'+A)?[row(root),...offsite.slice(1)]:offsite);
  const cases=[
    {includeDomains:[A]},
    {includeDomains:[A,A]},
    {includeDomains:[sub,A]},
    {includeDomains:[A,B],excludeDomains:[B]},
    {includeDomains:['news.'+B,sub,A,A],excludeDomains:[B]},
  ];
  for(const args of cases){
    const {out,sent}=await run(args,handler);
    assert.equal(sent,query+' site:'+A);
    assert.deepEqual(out.results.map(r=>r.url),[root]);
    assert.equal(out.attempts.length,1);
    if(args.includeDomains.length>1)assert.equal(out.coverage.urlScope,undefined);
  }
});

test('a deny child is not its parent, and lookalike suffixes are not descendants', async t=>{
  const run=fixture(t), other='not'+A;
  const all=[row(root),row(deep),row('https://'+B+'/topic/90'),row('https://'+other+'/topic/99')];
  const partial=await run({includeDomains:[A,sub],excludeDomains:[sub]},()=>all);
  assert.equal(partial.sent,query+' site:'+A);
  assert.deepEqual(partial.out.results.map(r=>r.url),[root]);

  for(const [options,urls] of [
    [{includeDomains:[A,other]},[root,deep,all[3].url]],
    [{includeDomains:[A,B],excludeDomains:['sub.'+B]},[root,deep,all[2].url]],
    [{includeDomains:[A,sub],excludeDomains:[A]},[]],
    [{includeDomains:[A,sub],excludeDomains:['example.org']},[]],
  ]){
    const {out,sent}=await run({...options,limit:5},()=>all);
    assert.equal(sent,query);
    assert.deepEqual(out.results.map(r=>r.url),urls);
  }
});

test('only the new multi-domain hint abstains on literal operators and competing source text',async t=>{
  const run=fixture(t);
  for(const raw of [
    'field reports site:'+B,
    'field reports (site:'+A+' OR site:'+B+')',
    'field reports -site:'+B,
    'field reports "site:"',
    'field reports “ｓｉｔｅ：”',
    'field reports ｓｉｔｅ：ｏｔｈｅｒ．ｅｘａｍｐｌｅ．ｎｅｔ/topic',
    'field reports from ｍａｒｋｅｔ。ｏｔｈｅｒ。ｅｘａｍｐｌｅ。ｎｅｔ',
    'field reports -'+B.toUpperCase(),
    'field reports excluding '+B,
    'field reports on '+B,
    'field reports from '+B,
    'field reports via https://'+B+'/topic/a',
    'do not use market.'+B,
    '不要来自 market.'+B+' 的帖子',
    '以 '+B+' 的帖子为来源',
    'field reports Reddit original thread',
    'field reports inurl:'+B,
    'field reports about native or on '+B,
    'field reports on 中文社区, 亲历 Reddit',
  ]){
    const {out,sent}=await run({query:raw,includeDomains:[A,sub]},()=>[row(root)]);
    assert.equal(sent,raw);
    assert.deepEqual(out.results.map(r=>r.url),[root]);
  }
  const neutral='ＩＰｖ６ 开启后的真实体验（原词）';
  assert.equal((await run({query:neutral,includeDomains:[A,sub]},()=>[row(root)])).sent,neutral+' site:'+A);
  const literal='field reports site:'+A+'/topic/14?version=v3#comment';
  assert.equal((await run({query:literal,includeDomains:[A]},()=>[row(root)])).sent,literal+' site:'+A);
});

test('equivalent IDN scopes preserve the legacy request even in unsegmented Chinese', async t=>{
  const run=fixture(t);
  const parent=new URL('https://养猫论坛.中国').hostname;
  const child=new URL('https://问答.养猫论坛.中国').hostname;
  const thread='https://'+child+'/t/521';
  const fallback='https://'+parent+'/t/522';
  for(const raw of [
    '只看问答。养猫论坛。中国的论坛原帖。',
    '只看问答.养猫论坛.中国的论坛原帖。',
    '只看 问答。养猫论坛。中国 的论坛原帖。',
    '普通中文。继续问猫为什么喜欢踩奶。',
  ]){
    const {out,sent}=await run({query:raw,includeDomains:[parent,child]},
      request=>[row(request.query===raw?thread:fallback)]);
    assert.equal(sent,raw);
    assert.deepEqual(out.results.map(r=>r.url),[thread]);
  }
  const raw='只看问答。养猫论坛。中国的论坛原帖。';
  const single=await run({query:raw,includeDomains:[parent]},()=>[row(fallback)]);
  assert.equal(single.sent,raw+' site:'+parent);
  assert.deepEqual(single.out.results.map(r=>r.url),[fallback]);
  const duplicate=await run({query:raw,includeDomains:[parent,parent]},()=>[row(thread)]);
  assert.equal(duplicate.sent,raw);
  assert.deepEqual(duplicate.out.results.map(r=>r.url),[thread]);
});

test('plain DNS roots retain the original bare Unicode query guard', async t=>{
  const run=fixture(t);
  const idnChild=new URL('https://问答.'+A).hostname;
  const idnThread='https://'+idnChild+'/t/521';
  const deny=new URL('https://讨论处.中国').hostname;
  for(const raw of [
    '只看问答。'+A.replaceAll('.','。')+'的论坛原帖。',
    '只看 “问答．养猫论坛．中国” 的论坛原帖',
    '只看 问答-测试.养猫论坛.中国 的论坛原帖',
    '只看 问答‐测试.养猫论坛.中国 的论坛原帖',
    '问答.养猫论坛.中国。查找这篇帖子',
    '不要来自 讨论处。中国 的帖子',
    '只看 https://问答.养猫论坛.中国 的论坛原帖。',
    '只看 '+idnChild+' 的论坛原帖。',
  ]){
    const {out,sent}=await run({query:raw,includeDomains:[A,sub],excludeDomains:[deny]},
      request=>[row(request.query===raw?idnThread:root)]);
    assert.equal(sent,raw);
    assert.deepEqual(out.results.map(r=>r.url),[idnThread]);
  }
  for(const raw of [
    '普通中文。继续问猫为什么喜欢踩奶',
    '正题——猫咪。可以讨论踩奶吗？',
    '这不是来源。继续查猫咪。',
    // An invalid first combining mark must not pass hostname validation.
    '观察 \u0301问答.养猫论坛.中国 的字符串',
  ]){
    const {out,sent}=await run({query:raw,includeDomains:[A,sub]},()=>[row(idnThread)]);
    assert.equal(sent,raw+' site:'+A);
    assert.deepEqual(out.results.map(r=>r.url),[idnThread]);
  }
  // Explicit IDN descendants abstain even when the mathematical root is ASCII.
  // An IDN URL can still be retrieved under a plain structured ASCII scope.
  const ordinary='普通中文。继续问猫为什么喜欢踩奶';
  for(const options of [
    {includeDomains:[A,idnChild]},
    {includeDomains:[A,idnChild],excludeDomains:[idnChild]},
    {includeDomains:[A,deny],excludeDomains:[deny]},
  ]){
    const {out,sent}=await run({query:ordinary,...options},()=>[row(root)]);
    assert.equal(sent,ordinary);
    assert.deepEqual(out.results.map(r=>r.url),[root]);
  }
});

test('new hint never promotes a schema-accepted string that is not an ordinary DNS root', async t=>{
  const run=fixture(t);
  for(const host of ['-community.example.org','community.99','127.0.0.1',
    'a'.repeat(64)+'.example.org']){
    const {out,sent}=await run({includeDomains:[host,'sub.'+host]},()=>[row(root)]);
    assert.equal(sent,query);
    assert.deepEqual(out.results,[]);
  }
});
