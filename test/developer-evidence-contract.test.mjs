import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const repo='municipal/ledger';
const pr='https://github.com/'+repo+'/pull/42';
const api='https://api.github.com/repos/'+repo+'/issues/42';
const index='https://api.firecrawl.dev/v2/search/developer';
const topic='cobalt export retains field widths';
const trueBody='The '+topic+' in compressed archives.';
const title='Cobalt export retains field widths';
const defaultCap={limit:1,maxOutputChars:2500,maxUtf8Bytes:2500,maxTokens:2500};
const prItem=(body,merged='2026-11-20T12:00:00Z')=>({
  html_url:pr,number:42,title,body,pull_request:{merged_at:merged},
});
const indexItem=passages=>({id:'issue:42',url:pr,title,type:'pull_request',passages});

function intercept(t,respond) {
  const requests=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=String(input);
    assert.ok(url===api||url===index||url.startsWith('https://api.github.com/search/issues?'),'Unexpected network request: '+url);
    assert.equal(new Headers(init?.headers).has('authorization'),false,'fixtures must not use live credentials');
    requests.push({url,...(init?.body&&{body:JSON.parse(init.body)})});
    return Response.json(await respond(url,init));
  });
  return requests;
}

async function mcp(t, platform) {
  const client=new Client({name:'developer-proof',version:'1'});
  if(platform==='node'){
    const server=createServer({toolset:'full',apiKey:''});
    const [frontend,backend]=InMemoryTransport.createLinkedPair();
    await server.connect(backend);
    await client.connect(frontend);
    t.after(async()=>{await client.close();await server.close();});
  }else{
    const token='offline-developer-fixture-token';
    const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:token};
    await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp'),{
      requestInit:{headers:{authorization:'Bearer '+token}},
      fetch:(input,init)=>worker.fetch(new Request(input,init),env),
    }));
    t.after(()=>client.close());
  }
  const call=async(name,args)=>{
    const r=await client.callTool({name:'nue_mcp_'+name,arguments:args});
    assert.ok(!r.isError,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  };
  return {
    invoke:(args,cap=defaultCap)=>call('search_developer',{...cap,...args}),
    read:async id=>{
      let raw='', offset=0;
      do{
        const p=await call('read_output',{id,offset,maxUtf8Bytes:1200});
        assert.equal(p.offset,offset);raw+=p.text;offset=p.nextOffset;
      }while(offset!==undefined);
      return raw;
    },
  };
}

for(const transport of ['node','worker']){
  test(transport+': rejected locator constraints state what was skipped, with no upstream requests',async t=>{
    const requests=intercept(t,()=>assert.fail('Scope rejection should not acquire a provider'));
    const {invoke}=await mcp(t,transport);
    for(const [types,repos,reasons] of [
      [['issue'],[repo],['type_filter']],
      [['pull_request'],['municipal/roads'],['repository_filter']],
      [['readme'],['municipal/roads'],['repository_filter','type_filter']],
    ]){
      const r=await invoke({query:pr+' '+topic,repos,types,limit:1},{
        maxOutputChars:1000,maxUtf8Bytes:1000,maxTokens:1000,
      });
      assert.deepEqual(r,{
        results:[],partial:false,searchStatus:{source:'preflight',state:'skipped',reasons},
      });
    }
    assert.equal(requests.length,0);
  });

  test(transport+': an exact locator survives without unrelated or address-only passages; real text is literal',async t=>{
    let body, merged='2026-11-20T12:00:00Z';
    const requests=intercept(t,url=>{
      assert.equal(url,api);
      return prItem(body,merged);
    });
    const {invoke}=await mcp(t,transport);
    const exact=async query=>{
      const got=await invoke({query,repos:[repo],types:['pull_request']});
      const [row]=got.results;
      assert.deepEqual([row.url,row.title,row.type,row.match],[pr,title,'pull_request','exact']);
      return row.passages;
    };
    body=null;
    assert.deepEqual(await exact(pr+' '+topic),[]);
    body='The archive rotates on Tuesdays at a fixed published time.';
    assert.deepEqual(await exact(pr+' '+topic),[]);
    body='The municipal ledger rotates on Tuesdays; item 42 is part of a housekeeping schedule.';
    assert.deepEqual(await exact(pr+' '+topic),[]);
    assert.deepEqual(await exact(repo+'#42 '+topic),[]);
    assert.deepEqual(await exact('PR 42 '+topic),[]);
    assert.deepEqual(await exact(pr),[]);
    body='The manifest query parameter preview identifies the unrelated annual report.';
    assert.deepEqual(await exact(pr+'?preview=1#manifest '+topic),[]);
    body='General introduction.\n\n'.repeat(150)+trueBody;
    const evidence=await exact(pr+' '+topic);
    assert.ok(evidence.some(p=>p.includes(trueBody)));
    assert.ok(evidence.every(p=>body.includes(p)));
    merged=null;
    const unmerged=await invoke({query:pr+' '+topic,repos:[repo],types:['pull_request']});
    assert.deepEqual(unmerged,{results:[],partial:false,warnings:['The exact pull request is not merged.'],
      searchStatus:{source:'github_exact',state:'filtered'}});
    assert.deepEqual(requests,Array.from({length:9},()=>({url:api})));
  });

  test(transport+': non-lexical opening of a native scoped result is not a passage',async t=>{
    let body='The archive rotates on Tuesdays at a fixed published time.';
    const requests=intercept(t,url=>{
      const actual=new URL(url);
      assert.equal(actual.origin+actual.pathname,'https://api.github.com/search/issues');
      assert.equal(actual.searchParams.get('q'),'repo:'+repo+' is:pr is:merged '+topic);
      return {items:[prItem(body)],incomplete_results:false};
    });
    const {invoke}=await mcp(t,transport);
    const args={query:topic,repos:[repo],types:['pull_request']};
    const without=await invoke(args);
    assert.deepEqual(without.searchStatus,{source:'github_native',state:'nonempty'});
    assert.deepEqual(without.results.map(x=>[x.url,x.match,x.passages]),[[pr,'native',[]]]);
    body=trueBody;
    const matched=await invoke(args);
    assert.deepEqual(matched.results[0].passages,[trueBody]);
    assert.equal(requests.length,2);
  });

  test(transport+': blank index text cannot masquerade as evidence or consume the quote allowance',async t=>{
    let rows=[indexItem(['',{text:' \n\t '},{text:'\u200b\u202a'}])];
    const requests=intercept(t,url=>{
      assert.equal(url,index);
      return {success:true,partial:false,results:rows};
    });
    const {invoke}=await mcp(t,transport);
    const args={query:topic,repos:[repo],types:['pull_request'],sources:['github']};
    const first=await invoke(args);
    assert.deepEqual(first.searchStatus,{source:'developer_index',state:'nonempty'});
    assert.deepEqual(first.results.map(x=>[x.url,x.match,x.passages]),[[pr,'indexed',[]]]);
    const valid=['  The '+topic+'.','第二条真实摘录。','A final source paragraph.  '];
    rows=[indexItem(['\n',valid[0],{text:'\u200b'},{text:valid[1]},'\t',valid[2]])];
    const mixed=await invoke(args);
    assert.deepEqual(mixed.results[0].passages,valid);
    rows=[];
    const empty=await invoke(args);
    rows=[indexItem(['irrelevant due to type'])];
    const filtered=await invoke({...args,types:['issue']});
    assert.deepEqual([empty.searchStatus,filtered.searchStatus],[
      {source:'developer_index',state:'empty'},{source:'developer_index',state:'filtered'},
    ]);
    assert.deepEqual(empty.results,filtered.results);
    assert.deepEqual(empty.warnings,filtered.warnings);
    assert.equal(requests.length,4);
    assert.ok(requests.every(r=>r.body.query===topic&&r.body.k===2));
  });

  test(transport+': truthful paragraphs fit exactly at character and UTF-8 boundaries and survive continuation',async t=>{
    const quotes=['The '+topic+'. '+'校验中文表名。'.repeat(52),
      '中文字段宽度。'.repeat(65),'另一个独立实测段。'.repeat(55)];
    const requests=intercept(t,url=>{
      assert.equal(url,index);
      return {success:true,partial:false,results:[indexItem(quotes)]};
    });
    const {invoke,read}=await mcp(t,transport);
    const args={query:topic,repos:[repo],types:['pull_request'],sources:['github'],limit:1};
    const wide=await invoke(args,{maxOutputChars:10000,maxUtf8Bytes:20000});
    assert.deepEqual(wide.results[0].passages,quotes);
    assert.equal(wide.continuation,undefined);
    const raw=JSON.stringify(wide), charCap=raw.length, byteCap=Buffer.byteLength(raw);
    assert.ok(charCap>1000&&byteCap>charCap);
    assert.deepEqual(await invoke(args,{maxOutputChars:charCap}),wide);
    assert.deepEqual(await invoke(args,{maxUtf8Bytes:byteCap,maxTokens:byteCap}),wide);
    for(const caps of [{maxOutputChars:charCap-1},{maxUtf8Bytes:byteCap-1,maxTokens:byteCap}]){
      const clipped=await invoke(args,caps);
      assert.ok(clipped.continuation);
      const stream=await read(clipped.continuation.id);
      assert.equal(stream,raw);
      assert.ok(JSON.stringify(clipped).length<=(caps.maxOutputChars??24000));
      assert.ok(Buffer.byteLength(JSON.stringify(clipped))<=(caps.maxUtf8Bytes??Infinity));
    }
    assert.equal(requests.length,5);
  });
}
