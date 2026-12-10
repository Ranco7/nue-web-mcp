import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const url='https://docs.example.org/reference';
const header=(type='text/plain; charset=utf-8',other={})=>({'content-type':type,...other});
const nodeTool=(name,mode='full')=>getTools(mode).find(d=>d.name==='nue_mcp_'+name);
const cap=(n)=>({maxOutputChars:n,maxUtf8Bytes:n,maxTokens:n});
const input={url,reader:'direct',format:'raw',...cap(12000)};
function fixture(t, next){
  const calls=[];
  t.mock.method(globalThis,'fetch',async (href,init)=>{
    const reqHeaders=new Headers(init?.headers);
    assert.equal(reqHeaders.has('range'),false);
    assert.equal(reqHeaders.has('if-range'),false);
    calls.push(String(href));
    return next(String(href),reqHeaders,calls.length);
  });
  return calls;
}
function valid(r){
  assert.equal(r.isError,undefined,r.content[0]?.text);
  assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
  return r.structuredContent;
}
function partial(x, expectedChars, compact=false) {
  if (compact && x.metadata.partialSource === 'HTTP 206') {
    assert.ok(x.metadata.observedChars === undefined || x.metadata.observedChars === expectedChars);
  } else {
    assert.match(x.metadata.partialSource,/HTTP 206.*fragment.*No source continuation/u);
    assert.equal(x.metadata.observedChars,expectedChars);
  }
  for(const key of ['totalChars','nextOffset','sourceContinuation','continuationReader','textStart','fragmentStart'])
    assert.ok(!Object.hasOwn(x.metadata,key),key);
}
async function archived(cursor) {
  let raw='',pages=0;
  for(let offset=cursor.offset;offset!==undefined;){
    assert.ok(++pages<12);
    const r=valid(await callTool(nodeTool('read_output'),{id:cursor.id,offset,...cap(1000)}));
    assert.equal(r.offset,raw.length);
    assert.equal(r.totalChars,cursor.totalChars);
    assert.ok(r.text.length>0&&r.text.isWellFormed());
    raw+=r.text;
    offset=r.nextOffset;
  }
  assert.equal(raw.length,cursor.totalChars);
  return JSON.parse(raw);
}

test('public Fetch keeps 206 fragments honest without deriving character positions from header bytes',async t=>{
  const raw='前にある 🌙 café — received fragment.';
  const length=Buffer.byteLength(raw);
  assert.ok(length>raw.length);
  let options;
  const calls=fixture(t,href=>{
    assert.equal(href,url);
    return new Response(options.body??raw,{status:206,headers:header(options.type,options.fields)});
  });
  const multipart='--fixture\r\nContent-Type: text/plain\r\nContent-Range: bytes 0-2/300\r\n\r\n語\r\n--fixture\r\n'+
    'Content-Type: text/plain\r\nContent-Range: bytes 20-22/300\r\n\r\n文\r\n--fixture--\r\n';
  const variants=[
    {fields:{'content-range':'bytes 0-'+(length-1)+'/9000'}},
    {fields:{'content-range':'bytes 1500-'+(1499+length)+'/9000'}},
    {fields:{'content-range':'bytes 500-50/9000'}},
    {fields:{'content-range':'bytes */9000'}},
    {},
    {body:multipart,type:'multipart/byteranges; boundary=fixture'},
    {fields:{'content-encoding':'gzip','content-range':'bytes 120-270/9000'}}, // received body already decoded by transport
  ];
  for(options of variants){
    const replay=valid(await callTool(nodeTool('fetch'),{...input,offset:0}));
    assert.equal(replay.text,options.body??raw);
    partial(replay,(options.body??raw).length);
  }
  assert.deepEqual(calls,variants.map(()=>url));
});

test('206 will not silently reinterpret a known page offset or a previous full document token',async t=>{
  let status=200;
  const raw='A real readable chapter with many bytes and characters. 中文🌙 café. '.repeat(105);
  const bytes=Buffer.byteLength(raw);
  const calls=fixture(t,()=>new Response(raw,{status,headers:header(undefined,status===206?
    {'content-range':'bytes 41-'+(40+bytes)+'/90000'}:{})}));
  const first=valid(await callTool(nodeTool('fetch'),{...input,maxChars:1000}));
  const previous=first.metadata.sourceContinuation.arguments;
  assert.equal(previous.offset,1000);
  assert.match(previous.sourceVersion,/^direct:/u);
  status=206;
  for(const request of [{...input,offset:400},{...input,...previous},{...input,...previous,offset:0}]){
    const r=await callTool(nodeTool('fetch'),request);
    assert.ok(r.isError);
    assert.match(r.content[0].text,/PARTIAL_RESPONSE:.*206;.*cannot verify/u);
  }
  assert.deepEqual(calls,[url,url,url,url]);
});

test('very tight Fetch keeps a partial notice and uses only the genuine saved output cursor',async t=>{
  const raw='A longer returned fragment, not up to the end. 段落🌙 reference. '.repeat(70);
  const calls=fixture(t,()=>new Response(raw,{status:206,headers:header('text/plain',{
    'content-range':'bytes 310-'+(309+Buffer.byteLength(raw))+'/98000',
  })}));
  const r=await callTool(nodeTool('fetch'),{...input,maxChars:1000,...cap(1000)});
  assert.ok(Buffer.byteLength(r.content[0].text)<=1000);
  const first=valid(r);
  assert.ok(first.text.length>0&&raw.startsWith(first.text));
  partial(first,raw.length,true);
  const saved=await archived(first.continuation);
  assert.ok(saved.text.startsWith(first.text));
  assert.equal(saved.text.length,1000);
  partial(saved,raw.length);
  assert.deepEqual(calls,[url]);
});

test('an unsolicited header on an intermediate redirect does not change a complete final response',async t=>{
  let status=200;
  const redirected=url+'/next';
  const raw='Exact document with mixed Unicode. 語🌙. '.repeat(66);
  const calls=fixture(t,href=>{
    if(href===url)return new Response(null,{status:302,headers:{location:redirected,'content-range':'bytes 0-3/8'}});
    assert.equal(href,redirected);
    return new Response(raw,{status,headers:header('text/plain',status===206?{'content-range':'bytes 0-3/8'}:{})});
  });
  const full=valid(await callTool(nodeTool('fetch'),{...input,maxChars:1000}));
  assert.equal(full.metadata.partialSource,undefined);
  assert.equal(full.metadata.totalChars,raw.length);
  assert.equal(full.metadata.finalUrl,redirected);
  assert.ok(full.metadata.sourceContinuation);
  status=206;
  const part=valid(await callTool(nodeTool('fetch'),{...input,maxChars:1000}));
  assert.equal(part.metadata.finalUrl,redirected);
  assert.equal(part.text,full.text);
  partial(part,raw.length);
  assert.deepEqual(calls,[url,redirected,url,redirected]);
});

test('a compact 206 retains real text even with long identifiers and never loses the marker',async t=>{
  const raw='This document is partial; record values. 测试🌙。\n'.repeat(80);
  const partialHeaders=header('text/plain; charset=utf-8',{'content-range':'bytes 0-'+(Buffer.byteLength(raw)-1)+'/50000'});
  const calls=fixture(t,()=>new Response(raw,{status:206,headers:partialHeaders}));
  const base='https://publisher.example.org/partial?padding=';
  for(const n of [280,300,320]){
    const r=await callTool(nodeTool('fetch'),{...input,url:base+'a'.repeat(n),maxChars:4000,...cap(1000)});
    assert.ok(Buffer.byteLength(r.content[0].text)<=1000);
    const first=valid(r);
    assert.ok(first.text.length>0&&raw.startsWith(first.text),n);
    partial(first,raw.length,true);
    const saved=await archived(first.continuation);
    assert.equal(saved.text,raw);
    partial(saved,raw.length);
  }
  const cannotFit=await callTool(nodeTool('fetch'),{...input,url:base+'a'.repeat(380),maxChars:4000,...cap(1000)});
  assert.equal(cannotFit.isError,true);
  assert.match(cannotFit.content[0].text,/BUDGET_TOO_SMALL: cannot identify the HTTP 206 fragment/u);
  assert.deepEqual(calls,[280,300,320,380].map(n=>base+'a'.repeat(n)));
});
