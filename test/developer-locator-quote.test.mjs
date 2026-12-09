import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const repo='municipal/ledger', pr='https://github.com/'+repo+'/pull/42';
const path='https://api.github.com/repos/'+repo+'/issues/42';
const phrase='cobalt export retains field widths';
const queryOf=[
  pr+'/files "'+phrase+'"',
  pr+'/commits/abcd1234?diff=split#comments "'+phrase+'"',
  '[Changed files]('+pr+') "'+phrase+'"',
  '[Changed files](<'+pr+'/files> "changed files") "'+phrase+'"',
  '<'+pr+'/files#changed-files> "'+phrase+'"',
  '"'+phrase+'" '+pr+'#files',
];
const args=query=>({query,repos:[repo],types:['pull_request'],limit:1,
  maxOutputChars:2500,maxUtf8Bytes:2500,maxTokens:2500});
async function node(t){
  const server=createServer({toolset:'full',apiKey:''});
  const client=new Client({name:'exact-locator-contract',version:'1'});
  const [frontend,backend]=InMemoryTransport.createLinkedPair();
  await server.connect(backend);
  await client.connect(frontend);
  t.after(async()=>{await client.close();await server.close();});
  return arguments_=>client.callTool({name:'nue_mcp_search_developer',arguments:arguments_});
}
function workerRpc(){
  const token='offline-exact-locator-token';
  const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:token};
  return async arguments_=>{
    const r=await worker.fetch(new Request('https://worker.example.org/mcp',{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'nue_mcp_search_developer',arguments:arguments_}}),
    }),env);
    assert.equal(r.status,200);
    return (await r.json()).result;
  };
}
for(const platform of ['node','worker']){
  test(platform+': exact URLs and complete Markdown link tokens cannot turn a literal quote into unrelated files evidence',async t=>{
    let body='The changed files list only contains housekeeping. No format change.';
    const calls=[];
    t.mock.method(globalThis,'fetch',async (input,init)=>{
      assert.equal(String(input),path);
      assert.equal(new Headers(init?.headers).has('authorization'),false);
      calls.push(String(input));
      return Response.json({html_url:pr,number:42,title:'Cobalt export retains field widths',body,
        pull_request:{merged_at:'2026-11-20T12:00:00Z'}});
    });
    const call=platform==='node'?await node(t):workerRpc();
    async function extract(query){
      const r=await call(args(query));
      assert.ok(!r.isError,r.content[0]?.text);
      assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
      const [row]=r.structuredContent.results;
      assert.deepEqual([row.url,row.match,row.type],[pr,'exact','pull_request']);
      return row.passages;
    }
    for(const query of queryOf)assert.deepEqual(await extract(query),[],query);
    assert.deepEqual(await extract(pr+'#files'),[]);
    // This is a separate user word, not a URL tab or a Markdown label.
    assert.deepEqual(await extract(pr+' files'),[body]);
    body='The changed files note says '+phrase+' in archives. End of native text.';
    for(const query of queryOf)assert.deepEqual(await extract(query),[phrase],query);
    assert.equal(calls.length,2*queryOf.length+2);
  });
}
