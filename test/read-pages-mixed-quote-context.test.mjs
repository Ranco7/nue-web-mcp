import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/worker.mjs';
import {htmlToText} from '../lib/html-extraction.mjs';

const cited='https://archive.example.org/document';
const fragment=cited+'#record',other='https://report.example.org/associations';
const needle='明文𠮷';
const inner='🌙'+'前'.repeat(95)+needle+'后'.repeat(95)+'🌙';
const html='<main><h2 id="outside">OUTSIDE BEFORE</h2><p>仅分区外 '+needle+'</p>'+
  '<h2 id="record">范围</h2><p>'+inner+'</p>'+
  '<p><a href="https://archive.example.org/hidden-match">只作为链接的文本</a></p>'+
  '<h2 id="after">OUTSIDE AFTER</h2><p>另一个区 '+needle+'</p></main>';
const table='Pricing schemes used in five regions for published shipping services.\n\n'+
  Array.from({length:5},(_,i)=>'North America / Starter bundle: $'+(1017+i*10)).join('\n')+
  '\n\n'+('Region comparisons clarify when an applicable price is a starting quote. '.repeat(85));
const query='What is the North America starter bundle price?';
async function surface(t) {
  const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:'local-mixed-quote-fixture'};
  const requests=[];
  t.mock.method(Date,'now',()=>1796806800000);
  t.mock.method(globalThis,'fetch',async input=>{
    const key=String(input).split('#')[0];
    requests.push(key);
    assert.ok([cited,other].includes(key),key);
    return key===cited?new Response(html,{headers:{'content-type':'text/html; charset=utf-8'}}):
      new Response(table,{headers:{'content-type':'text/plain; charset=utf-8'}});
  });
  const client=new Client({name:'mixed-source-context',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://mcp.example.org/mcp/fixture'),{
    requestInit:{headers:{authorization:'Bearer '+env.MCP_AUTH_TOKEN}},
    fetch:(u,i)=>worker.fetch(new Request(u,i),env),
  }));
  t.after(()=>client.close());
  return {requests,async call(n,args){
    const r=await client.callTool({name:'nue_mcp_'+n,arguments:args});
    assert.ok(!r.isError,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  }};
}
const noContext = value=>({...value,results:value.results.map(row=>!row.passages?row:{...row,
  passages:row.passages.map(({before,after,...hit})=>hit),
})});
const args=q=>({reader:'direct',urls:[fragment,other],sourceQueries:[{url:fragment,query:q},{url:other,query}]});

test('full exact fragment in a mixed batch gets genuine Unicode context without replacing the table evidence',async t=>{
  const f=await surface(t);
  const mixed = await f.call('read_pages',args('「'+needle+'」'));
  assert.deepEqual(f.requests.slice().sort(),[cited,other].sort());
  assert.equal(mixed.continuation,undefined);
  const [row,association]=mixed.results;
  assert.equal(row.url,fragment);
  assert.equal(row.passageScope.kind,'fragment');
  assert.equal(row.passages.length,1);
  const [p]=row.passages;
  assert.equal(p.text,needle);
  assert.equal(p.queryMatch,'exact');
  assert.equal(p.before,'前'.repeat(95));
  assert.equal(p.after,'后'.repeat(95));
  const text=htmlToText(html,cited).text;
  assert.equal(text.slice(p.start-p.before.length,p.end+p.after.length),p.before+p.text+p.after);
  assert.ok(p.start-p.before.length>=row.passageScope.start && p.end+p.after.length <= row.passageScope.end);
  assert.ok(p.before.isWellFormed()&&p.after.isWellFormed());
  assert.ok(association.passages.some(item=>item.text.includes('North America / Starter bundle: $1017')));
  const ordinary=await f.call('read_pages',{urls:[other],query,reader:'direct'});
  assert.deepEqual(ordinary.results[0],association);
  const personal=await f.call('read_pages',{urls:[fragment],query:'「'+needle+'」',reader:'direct'});
  assert.deepEqual(personal.results[0],row);
});
test('an unquoted query or an absent/hidden literal is not given exact context',async t=>{
  const f=await surface(t);
  for(const q of ['"not actually here"','"hidden-match"','哪里有明文𠮷？']) {
    const v=await f.call('read_pages',args(q));
    assert.deepEqual(v,noContext(v));
    if(q.startsWith('"')) assert.deepEqual(v.results[0].passages,[]);
  }
});
test('serialized capacity boundaries do not crowd out evidence or modify the archive', async t=>{
  const f=await surface(t);
  const request=args('"'+needle+'"');
  const widest=await f.call('read_pages',request);
  const base=noContext(widest),raw=JSON.stringify(base),size=Buffer.byteLength(raw);
  const at=await f.call('read_pages',{...request,maxUtf8Bytes:size,maxTokens:size+1});
  assert.deepEqual(at,base);
  const tight=await f.call('read_pages',{...request,maxUtf8Bytes:size-1,maxTokens:size});
  assert.ok(tight.continuation);
  const remembered=f.requests.length;
  const saved=await f.call('read_output',{id:tight.continuation.id,maxOutputChars:30000,maxUtf8Bytes:30000});
  assert.equal(saved.text,raw);
  const found=await f.call('read_output',{id:tight.continuation.id,sourceUrl:fragment,find:needle});
  assert.ok(found.matches.some(m=>m.matchStart===base.results[0].passages[0].start && m.matchEnd===base.results[0].passages[0].end));
  assert.equal(f.requests.length,remembered);
  const plus=await f.call('read_pages',{...request,maxUtf8Bytes:size+48,maxTokens:size+49});
  assert.deepEqual(noContext(plus),base);
  assert.ok(plus.results[0].passages[0].before||plus.results[0].passages[0].after);
  assert.ok(Buffer.byteLength(JSON.stringify(plus))<=size+48);
});
test('a clipped mixed preview can retain the full literal context without changing its archive or other row',async t=>{
  const f=await surface(t), request=args('"'+needle+'"');
  const wide=await f.call('read_pages',request);
  const raw=JSON.stringify(noContext(wide));
  const preview=await f.call('read_pages',{...request,maxUtf8Bytes:3500});
  assert.ok(preview.responseTruncated);
  assert.deepEqual(preview.results[0],wide.results[0]);
  assert.ok(preview.results[1].passages.some(p=>p.text.includes('North America / Starter bundle: $1017')));
  const saved=await f.call('read_output',{id:preview.continuation.id,maxOutputChars:30000,maxUtf8Bytes:30000});
  assert.equal(saved.text,raw);
  const bytes=Buffer.byteLength(JSON.stringify(preview));
  const tight=await f.call('read_pages',{...request,maxUtf8Bytes:3500,maxTokens:bytes-1});
  assert.ok(Buffer.byteLength(JSON.stringify(tight))<bytes);
  assert.deepEqual(tight,{...noContext(preview),continuation:{...preview.continuation,id:tight.continuation.id}});
  assert.equal(f.requests.length,6);
});
