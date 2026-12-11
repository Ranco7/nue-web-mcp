import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getTools } from '../lib/tools.mjs';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const query='river gauge calibration threshold and uncertainty';
const kept='https://standards.example.org/release/gauge-register';
const dropped='https://archive.example.org/index/registration';
const title='River gauge calibration: threshold and uncertainty';
const supplementary='The uncertainty of the river gauge calibration is 1.25 millimeters. The formal standard describes the uncertainty methodology separately.';
const endpoints={'mcp.exa.ai':'exa','search.parallel.ai':'parallel','api.keenable.ai':'keenable'};
const packets={
  exa:{result:{structuredContent:{results:[{
    url:dropped,title:'Registration of archive inventory',text:'Inventory archive conference notes discuss shipping routes.',
  }]}}},
  parallel:{result:{structuredContent:{results:[{
    url:kept,title,excerpts:['River gauge calibration threshold is 49 millimeters, based on the published measuring guide. '+'保留水尺的正式数据和测量口径。'.repeat(41)],
  }]}}},
  keenable:{results:[{url:kept,title,snippet:supplementary}]},
};
const orders=[['exa','parallel','keenable'],['parallel','exa','keenable']];
const def=getTools('full').find(t=>t.name==='nue_mcp_search_web');
function assertAttribution(schema){
  const {vendor,results}=schema.properties;
  assert.equal(vendor.type,'string');
  assert.ok(!schema.required.includes('vendor'));
  assert.match(vendor.description??'',/first batch in dispatch order/i);
  assert.match(vendor.description??'',/after filtering/i);
  assert.match(vendor.description??'',/not the fastest/i);
  assert.match(vendor.description??'',/results\[\]\.providers/u);
  assert.match(vendor.description??'',/results\[\]\.evidence\[\]\.provider/u);
  const {providers,evidence}=results.items.properties;
  assert.ok(!results.items.required.includes('providers'));
  assert.ok(!results.items.required.includes('evidence'));
  assert.match(providers.description??'',/contributed candidates to this ranked result/i);
  assert.match(evidence.items.properties.provider.description??'',/supplied this additional excerpt/i);
}

async function connect(t,platform){
  const client=new Client({name:'attribution-schema-fixture',version:'1'});
  if(platform==='node'){
    const server=createServer({toolset:'full',apiKey:''});
    const [front,back]=InMemoryTransport.createLinkedPair();
    await server.connect(back);await client.connect(front);
    t.after(async()=>{await client.close();await server.close();});
  } else {
    const token='offline-attribution-fixture';
    const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:token};
    await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp'),{
      requestInit:{headers:{authorization:'Bearer '+token}},
      fetch:(input,init)=>worker.fetch(new Request(input,init),env),
    }));
    t.after(()=>client.close());
  }
  return client;
}

test('static output schema labels search dispatch, ranked rows and supplementary text separately',()=>{
  assertAttribution(z.toJSONSchema(def.output,{target:'draft-7'}));
});

for(const platform of ['node','worker']){
  test(platform+': tools/list documents legacy vendor and per-result/per-excerpt attribution',async t=>{
    t.mock.method(globalThis,'fetch',()=>assert.fail('tools/list should not call a provider'));
    const client=await connect(t,platform);
    const {tools}=await client.listTools();
    assertAttribution(tools.find(t=>t.name==='nue_mcp_search_with_controls').outputSchema);
  });

  test(platform+': dispatched first is not fastest or ranked attribution, including compact and continuation',async t=>{
    let capture;
    t.mock.method(performance,'now',()=>42);
    t.mock.method(globalThis,'fetch',async(input,init)=>{
      const key=endpoints[new URL(input).hostname];
      assert.ok(key,'unexpected source '+input);
      assert.ok(!new Headers(init?.headers).has('authorization'));
      capture.calls.push(key);
      if(key==='exa')await capture.ready;
      capture.completed.push(key);
      if (capture.completed.filter(k=>k!=='exa').length===2) capture.release();
      return Response.json(packets[key]);
    });
    const client=await connect(t,platform);
    async function invoke(name,args) {
      const r=await client.callTool({name:'nue_mcp_'+name,arguments:args});
      assert.ok(!r.isError,r.content[0]?.text);
      assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
      return r;
    }
    async function archived(value) {
      let offset=0,text='';
      do {
        const r=await invoke('read_output',{id:value.continuation.id,offset,maxUtf8Bytes:1000});
        assert.equal(r.structuredContent.offset,offset);
        text+=r.structuredContent.text;
        offset=r.structuredContent.nextOffset;
      }while(offset!==undefined);
      assert.equal(text.length,value.continuation.totalChars);
      return JSON.parse(text);
    }
    const rows=[];
    for(const [i,providers] of orders.entries())for(const max of [10000,1000]){
      capture={calls:[],completed:[]};
      capture.ready=new Promise(resolve=>{capture.release=resolve;});
      const r=await invoke('search_web',{query,mode:'merge',providers,maxProviders:3,limit:1,
        maxOutputChars:max,maxUtf8Bytes:max,maxTokens:max});
      assert.ok(Buffer.byteLength(r.content[0].text)<=max);
      const v=r.structuredContent;
      assert.deepEqual(capture.calls,providers);
      assert.equal(capture.completed.at(-1),'exa');
      assert.equal(v.results[0].url,kept);
      if(max===1000){
        assert.equal(v.vendor,undefined);
        assert.equal(v.results[0].providers,undefined);
        assert.equal(v.results[0].evidence,undefined);
        assert.equal(v.truncation.responseBudget,true);
        const full=await archived(v);
        assert.equal(full.vendor,i?'Parallel':'Exa');
        assert.deepEqual(full.results[0].providers,['parallel','keenable']);
        assert.equal(full.results[0].evidence[0].provider,'keenable');
      }else{
        assert.equal(v.vendor,i?'Parallel':'Exa');
        const [first]=v.results;
        assert.deepEqual(first.providers,['parallel','keenable']);
        assert.deepEqual(first.evidence,[{provider:'keenable',url:kept,text:supplementary}]);
        assert.ok(v.attempts.find(a=>a.vendor==='Exa').count>0);
        rows.push(first);
      }
      assert.deepEqual(capture.calls,providers,'read_output never refetches');
    }
    assert.deepEqual(rows[0],rows[1],'dispatch order alone does not change the ranked source or evidence');
  });
}
