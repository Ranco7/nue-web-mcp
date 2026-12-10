import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { sourceSnapshot } from '../lib/output-budget.mjs';

const url='https://publisher.example.org/docs/release';
const etag='"publisher-edition"';
const needle='The final receipt records the exact period.';
const prelude='<html><head><title>Release notes</title></head><body><h1>Edition header</h1><p>Publisher introduction for the entire page.</p>';
const suffix='<h2>Publication details</h2><p>'+needle+'</p><p>'+('An explanatory publisher record. 語🌙 '.repeat(160))+'</p></body></html>';
const html=prelude+suffix;
const cap=n=>({maxOutputChars:n,maxUtf8Bytes:n,maxTokens:n});
const contentRange='bytes '+Buffer.byteLength(prelude)+'-'+(Buffer.byteLength(html)-1)+'/'+Buffer.byteLength(html);
const validate={url,etag,preferMarkdown:false};
function call(name,args){
  const def=getTools('full').find(tool=>tool.name==='nue_mcp_'+name);
  return callTool(def,def.input.parse(args),{fetch:{publicOnly:true}});
}
const inspect=(args={})=>call('inspect_page',{url,engine:'local',...args});
function ok(reply){
  assert.equal(reply.isError,undefined,reply.content[0]?.text);
  assert.deepEqual(JSON.parse(reply.content[0].text),reply.structuredContent);
  return reply.structuredContent;
}
function publisher(t,respond){
  const calls=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const headers=new Headers(init?.headers);
    assert.equal(headers.has('range'),false);
    assert.equal(headers.has('if-range'),false);
    const item={url:String(input),etag:headers.get('if-none-match'),cache:headers.get('cache-control'),accept:headers.get('accept')};
    calls.push(item);
    return respond(item);
  });
  return calls;
}
function unavailable(row,compared=true){
  assert.match(row.partialSource,/^HTTP 206/u);
  if(compared)assert.deepEqual(row.changes,{status:'unavailable',reason:'partial_response',httpStatus:206});
  for(const key of ['nextOffset','sourceContinuation','totalChars','validator','jsonLdSource','fields','evidence','unverifiedEvidence','candidatePassages','fieldConflicts'])
    assert.ok(!Object.hasOwn(row,key),key);
  if(row.observedChars!==undefined)assert.ok(row.observedChars>=row.text.length);
  assert.ok(row.text.isWellFormed());
}
async function readArchive(cursor){
  let raw='',pages=0;
  for(let offset=cursor.offset;offset!==undefined;){
    assert.ok(++pages<20);
    const page=ok(await call('read_output',{id:cursor.id,offset,...cap(1000)}));
    assert.equal(page.offset,raw.length);
    assert.ok(page.text.length&&page.text.isWellFormed());
    raw+=page.text;offset=page.nextOffset;
  }
  assert.equal(raw.length,cursor.totalChars);
  return raw;
}

test('a final direct 206 does not compare a full previous extraction or mint an Inspect source offset',async t=>{
  let status=200;
  const calls=publisher(t,()=>status===304?new Response(null,{status,headers:{etag}}):
    new Response(status===206?suffix:html,{status,headers:{'content-type':'text/html; charset=utf-8',etag,
      ...(status===206&&{'content-range':contentRange})}}));
  const full=ok(await inspect({...cap(16000)}));
  assert.ok(full.text.includes('Edition header')&&full.text.includes(needle));
  assert.deepEqual(full.validator,validate);
  const prior=full.text;
  const normal=ok(await inspect({changes:true,previousText:prior,maxChars:1000,...cap(8000)}));
  assert.equal(normal.changes.status,'same');assert.equal(normal.nextOffset,1000);assert.deepEqual(normal.validator,validate);
  status=206;
  const fragment=ok(await inspect({changes:true,previousText:prior,previousValidator:validate,maxChars:1000,...cap(8000)}));
  unavailable(fragment);
  assert.ok(fragment.text.includes(needle)&&!fragment.text.includes('Edition header'));
  assert.equal(fragment.text.length,1000);assert.ok(fragment.observedChars>1000&&fragment.truncated);
  const withOffset=await inspect({offset:1000,maxChars:1000,...cap(8000)});
  assert.ok(withOffset.isError);assert.match(withOffset.content[0].text,/PARTIAL_RESPONSE:.*HTTP 206.*offset/u);
  status=304;
  const unchanged=ok(await inspect({changes:true,previousText:prior,previousValidator:validate,...cap(8000)}));
  assert.equal(unchanged.text,'');assert.deepEqual(unchanged.validator,validate);
  assert.deepEqual(unchanged.changes,{status:'same',basis:'http_etag',httpStatus:304,textCompared:false});
  assert.deepEqual(calls.map(x=>x.etag),[null,null,etag,null,etag]);
  assert.deepEqual(calls.map(x=>x.cache),[null,'no-cache','no-cache',null,'no-cache']);
});

test('a readable direct 206 may be observed and archived but cannot certify fields or JSON-LD uniqueness',async t=>{
  let json=false,status=206;
  const markup='{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Release reader","softwareVersion":"3.55.0"}';
  const calls=publisher(t,()=>new Response(json?markup:suffix,{status,headers:{'content-type':json?'application/ld+json':'text/html'}}));
  const args={schema:{type:'object',properties:{version:{type:'string'}}},prompt:'Publication details',...cap(1000)};
  const reply=await inspect(args), first=ok(reply);
  assert.ok(Buffer.byteLength(reply.content[0].text)<=1000);
  unavailable(first,false);
  assert.deepEqual(first.extraction,{status:'unavailable',reason:'partial_response'});
  assert.ok(first.text.length&&first.continuation?.id);
  const raw=await readArchive(first.continuation), stored=JSON.parse(raw);
  unavailable(stored,false);
  assert.ok(stored.text.startsWith(first.text)&&stored.text.includes(needle));
  assert.deepEqual(stored.extraction,{status:'unavailable',reason:'partial_response'});
  const locate=ok(await call('read_output',{id:first.continuation.id,findArchive:needle,...cap(1000)}));
  assert.equal(raw.slice(locate.archiveMatch.start,locate.archiveMatch.end),needle);
  const evidence=await call('read_output',{id:first.continuation.id,find:needle,sourceUrl:url,...cap(1000)});
  assert.ok(evidence.isError);assert.match(evidence.content[0].text,/find applies/u);
  json=true;
  const ld=ok(await inspect({jsonLd:{type:'SoftwareApplication'},...cap(6000)}));
  unavailable(ld,false);assert.equal(ld.text,markup);
  assert.deepEqual(ld.extraction,{status:'unavailable',reason:'partial_response'});
  status=200;
  const complete=ok(await inspect({jsonLd:{type:'SoftwareApplication'},...cap(6000)}));
  assert.equal(complete.jsonLdSource.type,'SoftwareApplication');assert.equal(complete.partialSource,undefined);
  assert.equal(calls.length,3);
});

test('a fragment observation cannot evict an existing archive or promise an unsaved result',async t=>{
  assert.equal(globalThis.caches?.default,undefined);
  const capacity=8*1024*1024;
  await sourceSnapshot('x'.repeat(capacity));
  const previousText='Existing unrelated source archive. 旧据🌙';
  const previous=await sourceSnapshot(previousText);
  await sourceSnapshot('x'.repeat(capacity-previous.totalChars));
  const calls=publisher(t,()=>new Response(suffix,{status:206,headers:{'content-type':'text/html'}}));
  const reply=await inspect({changes:true,previousText,...cap(1000)}), row=ok(reply);
  unavailable(row);
  assert.ok(Buffer.byteLength(reply.content[0].text)<=1000);
  assert.ok(row.text.includes(needle));assert.ok(row.responseTruncated);
  assert.equal(row.continuation,undefined);
  assert.equal(ok(await call('read_output',{id:previous.id,...cap(1000)})).text,previousText);
  const impossible=await inspect({url:url+'?padding='+'x'.repeat(1200),changes:true,previousText,...cap(1000)});
  assert.ok(impossible.isError);assert.match(impossible.content[0].text,/BUDGET_TOO_SMALL.*HTTP 206/u);
  assert.equal(ok(await call('read_output',{id:previous.id,...cap(1000)})).text,previousText);
  assert.equal(calls.length,2);
});

test('only the selected final acquisition decides coverage, including the existing Markdown negotiation',async t=>{
  const alternate=url+'/canonical';
  const firstLine='Publisher observation 🌙 beginning.';
  const body=(firstLine+' '+'x'.repeat(998-firstLine.length)+'🌙'+' Additional publication notes. '.repeat(60)).trim();
  let partial=false;
  const calls=publisher(t,item=>{
    if(item.url===url)return new Response(null,{status:302,headers:{location:alternate,'content-range':'bytes 0-1/12'}});
    assert.equal(item.url,alternate);
    if(item.accept.startsWith('text/markdown'))return new Response(null,{status:406,headers:{'content-range':'bytes 7-9/90'}});
    return new Response(body,{status:partial?206:200,headers:{'content-type':'text/plain; charset=utf-8',etag,
      ...(partial&&{'content-range':'bytes 10-3999/8000'})}});
  });
  const first=ok(await inspect({preferMarkdown:true,maxChars:1000,...cap(8000)}));
  assert.equal(first.partialSource,undefined);assert.equal(first.finalUrl,alternate);
  assert.equal(first.nextOffset,1000);assert.ok(first.validator);
  partial=true;
  const piece=ok(await inspect({preferMarkdown:true,maxChars:1000,...cap(8000)}));
  unavailable(piece,false);
  assert.equal(piece.text,body.slice(0,999));assert.equal(piece.finalUrl,alternate);
  assert.equal(piece.observedChars,body.length);assert.equal(piece.changes,undefined);
  assert.deepEqual(calls.map(x=>x.url),[url,alternate,alternate,url,alternate,alternate]);
  assert.deepEqual(calls.map(x=>x.accept.startsWith('text/markdown')),[true,true,false,true,true,false]);
});
