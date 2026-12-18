
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startHttpServer} from '../lib/http.mjs';
import worker from '../src/worker.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const url='https://example.org/nue-fetch-fixture';
const body='x'.repeat(999)+'\u{1f319}'+'a'.repeat(17000)+'\u53ef'.repeat(7500)+' fin';
test('Full fetch honors source paging, budgets and Unicode; legacy toolset:lite maps to Full', async () => {
const f=globalThis.fetch;
let fetches=0;
globalThis.fetch=async(u,o)=>{
 const address=typeof u==='string'?u:u instanceof URL?u.href:u.url;
 if(address===url){fetches++;return new Response(body,{headers:{'content-type':'text/plain; charset=utf-8'}});}
 assert.match(address,/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
 return f(u,o);
};
const services={},clients={};
for(const toolset of ['full','lite']){
 const service=await startHttpServer({host:'127.0.0.1',port:0,toolset,authToken:'nue-test-only',fetch:{publicOnly:true}});
 services[toolset]=service;
 const c=new Client({name:'length-contract',version:'1'});
 await c.connect(new StreamableHTTPClientTransport(new URL(service.url),{requestInit:{headers:{authorization:'Bearer nue-test-only'}}}));
 clients[toolset]=c;
}
async function call(c,name,arguments_={}){
 const r=await c.callTool({name:'nue_mcp_'+name,arguments:arguments_});
 if(r.isError)throw Error(r.content[0]?.text??'unknown call error');
 return r.structuredContent;
}
const full=clients.full,lite=clients.lite;
async function get(x={}){return call(full,'fetch',{url,reader:'direct',...x});}
async function archive(c,id,maxOutputChars,maxUtf8Bytes){
 let raw='',offset=0,n=0;
 do {
  const p=await call(c,'read_output',{id,offset,maxOutputChars,maxUtf8Bytes});
  assert.ok(JSON.stringify(p).length<=maxOutputChars);
  assert.ok(Buffer.byteLength(JSON.stringify(p))<=maxUtf8Bytes);
  assert.equal(p.offset,offset);
  assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(p.text));
  raw+=p.text;offset=p.nextOffset;assert.equal(raw.length,offset??p.totalChars);assert.ok(++n<100);
 }while(offset!==undefined);
 return {v:JSON.parse(raw),pages:n};
}
try{
 const a=await get({maxChars:1000});
 assert.equal(a.text.length,999,'explicit page must not split surrogate');
 assert.equal(a.metadata.nextOffset,999);
 assert.equal(a.metadata.totalChars,body.length);
 const p2=await get({maxChars:1000,offset:a.metadata.nextOffset});
 assert.equal(p2.text,body.slice(999,1999));
 assert.equal(p2.metadata.nextOffset,1999);
 const p9=await get({maxChars:9000});
 assert.equal(p9.text,body.slice(0,9000));
 assert.equal(p9.metadata.nextOffset,9000);
 const defaultFull=await call(full,'fetch',{url});
 assert.equal(defaultFull.text,body.slice(0,12000));
 assert.equal(defaultFull.metadata.nextOffset,12000);
 const clamp=await get({maxChars:13,offset:1999});
 assert.equal(clamp.text.length,1000);
 assert.equal(clamp.adjustments.find(k=>k.parameter==='maxChars').applied,1000);
 const past=await get({maxChars:1000,offset:body.length+2});
 assert.equal(past.text,'');assert.equal(past.metadata.truncated,false);
 await assert.rejects(get({maxChars:1000,offset:1000}),/offset splits a Unicode character/);
 const raw=await get({format:'raw',maxChars:1000,offset:0});
 assert.equal(raw.text,a.text);
 const bound=await get({maxChars:6000,maxOutputChars:1150,maxUtf8Bytes:1350});
 assert.ok(bound.text.length<6000 && bound.continuation?.id);
 assert.ok(JSON.stringify(bound).length<=1150);
 assert.ok(Buffer.byteLength(JSON.stringify(bound))<=1350);
 const prior=fetches;
 const fullPage=await archive(full,bound.continuation.id,1800,2300);
 assert.equal(fetches,prior);
 assert.equal(fullPage.v.text,body.slice(0,6000));
 assert.equal(fullPage.v.metadata.nextOffset,6000);
 const l=await call(lite,'fetch',{url});
 assert.equal(l.text,body.slice(0,12000));
 assert.equal(l.metadata.nextOffset,12000);
 assert.ok(Array.isArray(l.metadata.attempts));
 assert.equal(l.metadata.sourceContinuation?.tool,'nue_mcp_fetch');
 const w=await worker.fetch(new Request('https://worker.example/mcp/nue-test-only',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:1,params:{name:'nue_mcp_fetch',arguments:{url,reader:'direct',maxChars:1000}}})}),{NUE_TOOLSET:'lite',MCP_AUTH_TOKEN:'nue-test-only'});
 const j=await w.json();
 assert.equal(j.result.structuredContent.text.length,999);
 assert.equal(j.result.structuredContent.metadata.nextOffset,999);
}finally{
 await Promise.all(Object.values(clients).map(c=>c.close()));
 for(const service of Object.values(services)){service.server.closeAllConnections();service.server.close();}
 globalThis.fetch=f;
}
});
