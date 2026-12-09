import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const repo = 'archive/registry', query = 'registry calendar revisions';
const url = 'https://github.com/'+repo+'/issues/14';
const nativeSearch = 'https://api.github.com/search/issues';
const indexUrl = 'https://api.firecrawl.dev/v2/search/developer';
const rawArgs = { query, repos:[repo], types:['issue'], limit:2 };
const nativeItem = { html_url:url, number:14, title:'Registry calendar revisions', body:'The registry calendar revisions document accepted terms.' };
const validIndex = { id:'index-14', url, title:'Registry calendar revisions', type:'issue', passages:['The registry records calendar revisions.'] };
const invalidIndex = { ...validIndex, url:'https://github.com/another/registry/issues/14' };
const record = (items,flag) => ({ items, ...(flag!==undefined && {incomplete_results:flag}) });
const json = value => Response.json(value);
const capMin = { maxOutputChars:1000, maxUtf8Bytes:1000,maxTokens:1000 };
const normalize = value => ({...value, ...(value.continuation && {continuation:{...value.continuation,id:'fixture-cursor'}})});
function unmark(value) {
  const view=normalize(value);
  if (view.searchStatus) {
    const { githubNativeIncomplete, ...prior } = view.searchStatus;
    view.searchStatus=prior;
  }
  return view;
}
async function harness(t, mode) {
  const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:'native-incomplete-offline-fixture'};
  let gh,idx;
  const requests=[];
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const href=String(input), upstream=new URL(href);
    requests.push({ href, method:init?.method??'GET', body:init?.body?JSON.parse(init.body):undefined });
    if (href===indexUrl) return idx instanceof Response ? idx.clone() : json({success:true,partial:false,...idx});
    assert.equal(upstream.origin,'https://api.github.com');
    assert.ok([new URL(nativeSearch).pathname,'/repos/'+repo+'/issues/14','/repos/'+repo+'/readme'].includes(upstream.pathname),href);
    return gh instanceof Response ? gh.clone() : json(gh);
  });
  const client=new Client({ name:'offline-native-coverage',version:'1' });
  let server;
  if (mode==='node') {
    server=createServer({toolset:'full',apiKey:'',defaultPreset:'none'});
    const [a,b]=InMemoryTransport.createLinkedPair();
    await server.connect(a); await client.connect(b);
  } else {
    await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp/test-coverage'),{
      requestInit:{headers:{authorization:'Bearer '+env.MCP_AUTH_TOKEN}},
      fetch:(u,i)=>worker.fetch(new Request(u,i),env),
    }));
  }
  t.after(async()=>{await client.close();await server?.close();});
  await client.listTools();
  const raw=(name,args)=>client.callTool({name:'nue_mcp_'+name,arguments:args});
  const call=async (name,args)=>{
    const r=await raw(name,args);
    assert.ok(!r.isError,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  };
  async function saved(cursor) {
    const before=requests.length;
    let offset=cursor.offset,text='';
    do {
      const page=await call('read_output',{id:cursor.id,offset,maxOutputChars:1200,maxUtf8Bytes:1080,maxTokens:1000});
      assert.equal(page.offset,offset);
      text+=page.text;
      offset=page.nextOffset;
    } while(offset!==undefined);
    assert.equal(text.length,cursor.totalChars);
    assert.equal(requests.length,before);
    return text;
  }
  function use(native,index) { gh=native; idx=index; requests.length=0; }
  return { use, requests, call, raw, saved };
}

for(const surface of ['node','worker']) {
  test(surface+': only a true scoped search flag on fallthrough annotates already renderable statuses',async t=>{
    const f=await harness(t,surface);
    const indexes=[
      { payload:{results:[]}, state:'empty' },
      { payload:{results:[invalidIndex]}, state:'filtered' },
      { payload:{results:[validIndex],partial:true}, state:'nonempty' },
      { payload:{results:[validIndex]}, state:'nonempty' },
      { payload:new Response('Synthetic fallback outage',{status:503}), unavailable:true },
    ];
    for(const [items,nativeStatus] of [[[],'empty'],[[{...nativeItem,number:123}],'filtered']]) {
      for(const fallback of indexes) {
        f.use(record(items,false),fallback.payload);
        const baseline=await f.call('search_developer',rawArgs), paths=f.requests.slice();
        assert.equal(paths.length,2);
        assert.equal(new URL(paths[0].href).origin+new URL(paths[0].href).pathname,nativeSearch);
        assert.equal(paths[1].href,indexUrl);
        assert.deepEqual(paths[1].body,{ query,k:4,types:['issue'],repos:[repo] });
        assert.deepEqual(baseline.searchStatus,fallback.unavailable?
          {source:'github_native',state:nativeStatus,developerIndex:'unavailable'}:
          {source:'developer_index',state:fallback.state,githubNative:nativeStatus});
        for(const wire of [undefined, 'true', 1, true]) {
          f.use(record(items,wire),fallback.payload);
          const out=await f.call('search_developer',rawArgs);
          assert.deepEqual(f.requests,paths);
          assert.equal(out.searchStatus.githubNativeIncomplete,wire===true?true:undefined);
          assert.deepEqual(unmark(out),baseline);
        }
      }
    }
  });

  test(surface+': no annotation for direct, native usable, README, explicit index, preflight, malformed or unavailable native contracts',async t=>{
    const f=await harness(t,surface);
    f.use(record([nativeItem],true),{results:[]});
    const usable=await f.call('search_developer',rawArgs);
    assert.deepEqual(usable.searchStatus,{source:'github_native',state:'nonempty'});
    assert.equal(usable.partial,true);
    assert.deepEqual(usable.warnings,['GitHub reported incomplete search results.']);
    assert.equal(f.requests.length,1);
    f.use({...nativeItem,incomplete_results:true},{results:[]});
    const exact=await f.call('search_developer',{...rawArgs,query:url});
    assert.equal(exact.searchStatus,undefined);
    assert.equal(exact.partial,false);
    assert.equal(f.requests.length,1);
    f.use(record([],true),{results:[]});
    const skipped=await f.call('search_developer',{...rawArgs,query:url,repos:['other/registry']});
    assert.deepEqual(skipped.searchStatus,{source:'preflight',state:'skipped',reasons:['repository_filter']});
    assert.equal(f.requests.length,0);
    f.use(record([],true),{incomplete_results:true,results:[]});
    const indexed=await f.call('search_developer',{...rawArgs,sources:['github']});
    assert.deepEqual(indexed.searchStatus,{source:'developer_index',state:'empty'});
    assert.equal(f.requests.length,1);
    const readme={html_url:'https://github.com/'+repo+'/blob/main/README.md',encoding:'base64',
      content:Buffer.from('An archive of planted trees.').toString('base64'),incomplete_results:true};
    f.use(readme,{results:[]});
    const readmeFallback=await f.call('search_developer',{...rawArgs,types:['readme']});
    assert.deepEqual(readmeFallback.searchStatus,{source:'developer_index',state:'empty',githubNative:'filtered'});
    assert.equal(f.requests.length,2);
    f.use(new Response('synthetic native outage',{status:503}),{results:[]});
    const unavailable=await f.call('search_developer',rawArgs);
    assert.deepEqual(unavailable.searchStatus,{source:'developer_index',state:'empty',githubNative:'unavailable'});
    f.use(record([],true),{results:'malformed list'});
    const malformed=await f.raw('search_developer',rawArgs);
    assert.equal(malformed.isError,true);
    assert.match(malformed.content[0].text,/no result list/u);
    assert.equal(malformed.structuredContent,undefined);
    f.use(new Response('synthetic native outage',{status:503}),new Response('synthetic index outage',{status:503}));
    const hard=await f.raw('search_developer',rawArgs);
    assert.equal(hard.isError,true);
    assert.equal(hard.structuredContent,undefined);
  });

  test(surface+': existing full-at-edge, compact state and archived bytes receive no budget penalty',async t=>{
    const f=await harness(t,surface);
    const meta={ repos:[{repo,canonicalRepo:repo,sourceDescription:'发布资料。'.repeat(255)}],results:[] };
    f.use(record([],false),meta);
    const old=await f.call('search_developer',{...rawArgs,maxOutputChars:16000});
    const oldRaw=JSON.stringify(old);
    assert.ok(oldRaw.length>1000&&Buffer.byteLength(oldRaw)>oldRaw.length);
    const oldTiny=await f.call('search_developer',{...rawArgs,...capMin});
    assert.ok(oldTiny.continuation);
    assert.equal(await f.saved(oldTiny.continuation),oldRaw);
    f.use(record([],true),meta);
    const newWide=await f.call('search_developer',{...rawArgs,maxOutputChars:16000});
    assert.equal(newWide.searchStatus.githubNativeIncomplete,true);
    const newRaw=JSON.stringify(newWide);
    for(const [budget,base,rich] of [
      ['maxOutputChars',oldRaw.length,newRaw.length],
      ['maxUtf8Bytes',Buffer.byteLength(oldRaw),Buffer.byteLength(newRaw)],
      ['maxTokens',Buffer.byteLength(oldRaw),Buffer.byteLength(newRaw)],
    ]) {
      for(const size of [base,base+1,rich-1,rich,rich+1]) {
        const v=await f.call('search_developer',{...rawArgs,[budget]:size});
        assert.equal(v.continuation,undefined);
        assert.deepEqual(unmark(v),old);
        assert.equal(v.searchStatus.githubNativeIncomplete,size<rich?undefined:true);
      }
    }
    const newTiny=await f.call('search_developer',{...rawArgs,...capMin});
    assert.equal(newTiny.searchStatus.githubNativeIncomplete,true);
    assert.deepEqual(unmark(newTiny),normalize(oldTiny));
    assert.equal(await f.saved(newTiny.continuation),oldRaw);
    assert.equal(await f.saved(oldTiny.continuation),oldRaw);
    const chunked={...meta,results:[{...validIndex,passages:['The registry records calendar revisions.','An archived long report. '.repeat(76)]}]};
    f.use(record([],false),chunked);
    const positive=await f.call('search_developer',{...rawArgs,...capMin});
    assert.ok(positive.continuation);
    assert.equal(positive.searchStatus,undefined);
    f.use(record([],true),chunked);
    const flagged=await f.call('search_developer',{...rawArgs,...capMin});
    assert.deepEqual(normalize(flagged),normalize(positive));
    assert.equal(await f.saved(flagged.continuation),await f.saved(positive.continuation));
  });
}
