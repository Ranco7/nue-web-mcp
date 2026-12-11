import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const host='https://docs.example.org';
const build = (term = '<dt id="target">Target term</dt>', suffix='') =>
  '<title>One Manual</title><main><h1 id="overview">Overview</h1><p>'+
  'Introductory reference material. '.repeat(100)+'</p><dl>'+term+
  '<dd><p>The target has an independently documented 🌙 value. '+ 'Associated details. '.repeat(110)+'</p></dd>'+
  '<dt id="sibling">Sibling section</dt><dd><p>Independent example later.</p></dd></dl>'+suffix+'</main>';
const options = {reader:'direct',maxChars:1000,maxUtf8Bytes:12000};
const main = host+'/manual';
const hit='independently documented 🌙 value';
const restricted=(route,t)=>{
  const visits=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=String(input); visits.push(u);
    return route(u,visits.length);
  });
  return visits;
};
const html=(text,headers={})=> new Response(text,{headers:{'content-type':'text/html; charset=utf-8',...headers}});
async function call(name,args) {
  return callTool(full.find(d=>d.name==='nue_mcp_'+name),args);
}
async function ok(name,args) {
  const r=await call(name,args);
  assert.ok(!r.isError,r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text),r.structuredContent);
  return r.structuredContent;
}
test('Fetch Auto/Direct share publisher proof, and retain document coordinates, token and one acquisition',async t=>{
  let body=build();
  const calls=restricted(u=>{
    assert.equal(u.split('#')[0],main);
    return html(body);
  },t);
  const url=main+'#target';
  const all=await ok('fetch',{...options,url,offset:0,maxChars:200000});
  const {results:[evidence]}=await ok('read_pages',{...options,urls:[url],query:'"'+hit+'"'});
  assert.equal(evidence.passageScope.kind,'fragment');
  const start=evidence.passageScope.start;
  assert.ok(start>2000);
  let direct;
  for(const reader of ['direct','auto']){
    const before=calls.length;
    const page=await ok('fetch',{...options,url,reader});
    assert.equal(calls.length-before,1,'must not refetch to acquire proof');
    assert.equal(page.metadata.extractor,'direct');
    assert.equal(page.url,url);
    assert.equal(page.metadata.fragmentStatus,undefined);
    assert.equal(page.metadata.fragmentStart,start);
    assert.equal(page.metadata.textStart,start);
    assert.equal(page.text,all.text.slice(start,start+1000));
    assert.ok(page.text.includes(hit)&&page.text.isWellFormed());
    assert.equal(page.metadata.totalChars,all.text.length);
    assert.equal(page.metadata.nextOffset,start+page.text.length);
    const p=evidence.passages[0];
    assert.equal(all.text.slice(p.start,p.end),hit);
    direct=page;
  }
  const unfolded=await ok('fetch',{...options,url,maxChars:200000});
  assert.equal(unfolded.metadata.fragmentStart,start);
  assert.equal(unfolded.metadata.textStart,0);
  assert.equal(unfolded.text,all.text,'small document with an in-page anchor retains old focus policy');
  const explicit=await ok('fetch',{...options,url,offset:0});
  assert.equal(explicit.text,all.text.slice(0,1000));
  assert.equal(explicit.metadata.fragmentStatus,'not_scoped');
  assert.equal(explicit.metadata.fragmentStart,undefined);
  const raw=await ok('fetch',{...options,url,format:'raw'});
  assert.equal(raw.text,body.slice(0,1000));
  assert.equal(raw.metadata.fragmentStatus,'not_scoped');
  assert.equal(raw.metadata.fragmentStart,undefined);
  const next=direct.metadata.sourceContinuation.arguments;
  assert.match(next.sourceVersion,/^direct:[a-f0-9]{64}$/u);
  assert.equal(next.sourceVersion,explicit.metadata.sourceContinuation.arguments.sourceVersion);
  const second=await ok('fetch',{...options,...next});
  assert.equal(second.text,all.text.slice(next.offset,next.offset+1000));
  assert.equal(second.metadata.fragmentStart,undefined);
  assert.equal(second.metadata.sourceContinuation.arguments.sourceVersion,next.sourceVersion);
  const insidePair=all.text.indexOf('🌙')+1;
  const bad=await call('fetch',{...options,url,offset:insidePair});
  assert.equal(bad.isError,true);
  assert.match(bad.content[0].text,/offset splits a Unicode character/u);
  body=body.replace('independently documented','changed publisher value');
  const changed=await call('fetch',{...options,...next});
  assert.equal(changed.isError,true);
  assert.match(changed.content[0].text,/SOURCE_CHANGED/u);
});

test('unproven hidden, duplicate, ambiguous and wrong-flow definition IDs are not widened',async t=>{
  let body;
  const visit=restricted(()=>html(body),t);
  const variants=[
    build('<dt hidden id="target">Hidden</dt>'),
    build('<dt id="target">Target term</dt>','<div hidden id="target">Another owner</div>'),
    build('<dt id="target">First term</dt><dt>Alias shares the following description</dt>'),
    build('<dt id="target">Target term</dt><aside><dd>Wrong flow description.</dd></aside>'),
  ];
  const url=main+'#target';
  for(body of variants){
    const before=visit.length;
    const whole=await ok('fetch',{...options,url,offset:0});
    const focus=await ok('fetch',{...options,url});
    const {results:[evidence]}=await ok('read_pages',{...options,urls:[url],query:'"'+hit+'"'});
    assert.equal(visit.length-before,3);
    assert.equal(evidence.passageScope.kind,'first_window');
    assert.equal(evidence.fragmentStatus,'unresolved');
    assert.equal(focus.text,whole.text);
    assert.equal(focus.metadata.fragmentStatus,'unresolved');
    assert.equal(focus.metadata.fragmentStart,undefined);
  }
});

test('Fetch keeps ordinary redirect identity; explicit foreign or empty hash never proves the original section',async t=>{
  const start=host+'/start';
  const final=host+'/land';
  const body='<title>Redirected document</title><main><p>'+ 'Lead before all sections. '.repeat(130)+
    '</p><h2 id="target">Original chapter</h2><p>Requested anchor body.</p>'+
    '<h2 id="other">Different chapter</h2><p>Other source body.</p></main>';
  let location;
  const trace=restricted(u=>{
    if(u.split('#')[0]===start)return new Response(null,{status:302,headers:{location}});
    assert.equal(u,final);
    return html(body);
  },t);
  const url=start+'#target';
  for(const [suffix,proven] of [['',true],['#target',true],['#other',false],['#',false]]){
    location='/land'+suffix;
    const before=trace.length;
    const page=await ok('fetch',{...options,url});
    const {results:[row]}=await ok('read_pages',{...options,urls:[url],query:'"Requested anchor body."'});
    assert.deepEqual(trace.slice(before),[url,final,url,final]);
    assert.equal(row.passageScope.kind,proven?'fragment':'first_window');
    assert.equal(page.url,proven?url:final);
    assert.equal(page.metadata.finalUrl,final);
    assert.equal(page.metadata.fragmentStart,row.passageScope.kind==='fragment'?row.passageScope.start:undefined);
    assert.equal(page.metadata.fragmentStatus,proven?undefined:'unresolved');
    assert.match(page.text,proven?/Original chapter/u:/^Lead before all sections/u);
  }
});

test('complete off-path redirects do not widen HTML witnesses and partial HTTP never gains section ownership',async t=>{
  const url=main+'#target';
  const alternate=host+'/other';
  let mode='redirect';
  const body=build();
  const trace=restricted(u=>{
    if(mode==='redirect')return u===url?new Response(null,{status:302,headers:{location:'/other#target'}}):html(body);
    assert.equal(u,url);
    const bytes=Buffer.byteLength(body);
    return new Response(body,{status:mode,headers:{'content-type':'text/html; charset=utf-8',
      'content-range':'bytes 100-'+(99+bytes)+'/'+(bytes+200)}});
  },t);
  const redirected=await ok('fetch',{...options,url});
  assert.deepEqual(trace,[url,alternate]);
  assert.equal(redirected.metadata.fragmentStatus,'unresolved');
  assert.equal(redirected.metadata.fragmentStart,undefined);
  for(mode of [206,200]){
    const p=await ok('fetch',{...options,url});
    assert.match(p.metadata.partialSource,/HTTP (?:206|200 with Content-Range)/u);
    for(const k of ['fragmentStart','textStart','sourceContinuation','nextOffset','totalChars'])
      assert.equal(p.metadata[k],undefined,k);
    const denied=await call('fetch',{...options,url,offset:100});
    assert.match(denied.content[0].text,/PARTIAL_RESPONSE/u);
  }
});

test('new Fetch term focus abstains on actual embedded CSS and unproven local hidden markup',async t=>{
  let body;
  const trace=restricted(()=>html(body),t);
  const url=main+'#target';
  const samples=[
    build(undefined,'<style>#hidden{display:none}</style>').replace('<main>','<main id="hidden">'),
    build(undefined,'<style media="screen">#target{display:none} #target+dd{display:none}</style>'),
    build().replace('<dd><p>The target','<dd><p style="display:none">The target'),
    build().replace('<dd><p>The target','<dd><p><span hidden>Hidden sample </span>The target'),
    build().replace('<dd><p>The target','<dd><details><summary>Details</summary></details><p>The target'),
    build().replace('<dd><p>The target','<dd><p inert>The target'),
  ];
  for(body of samples){
    const before=trace.length;
    const p=await ok('fetch',{...options,url});
    assert.equal(trace.length,before+1);
    assert.equal(p.metadata.fragmentStatus,'unresolved');
    assert.equal(p.metadata.fragmentStart,undefined);
    assert.match(p.text,/Overview/u);
  }
  // A literal, a comment or an empty style element is not embedded CSS.
  body=build(undefined,'<style>\n </style><p>&lt;style&gt;example&lt;/style&gt;</p><!-- <style>#target{display:none}</style> -->');
  const enabled=await ok('fetch',{...options,url});
  assert.ok(enabled.metadata.fragmentStart>1000);
  assert.match(enabled.text,/independently documented/u);
  // Existing native heading/fetch behavior and Read Pages are not a new
  // CSS policy; only the newly enabled static definition fallback abstains.
  body=samples[1];
  const native=await ok('fetch',{...options,url:main+'#overview'});
  assert.equal(native.metadata.fragmentStart,0);
  const {results:[existing]}=await ok('read_pages',{...options,urls:[url],query:'"'+hit+'"'});
  assert.equal(existing.passageScope.kind,'fragment');
});

test('an actual data URL stylesheet vetoes only the new term focus; no stylesheet is retrieved',async t=>{
  let body;
  const url=main+'#target';
  const trace=restricted(input=>{
    assert.equal(input,url);
    return html(body);
  },t);
  const inputs=[
    ['<link rel="stylesheet" href="data:text/css,%23target%7Bdisplay%3Anone%7D">',false],
    ["<link rel='ALTERNATE  StyleSheet' href='D&#97;TA:text/css;base64,AA=='>",false],
    ['<link rel="stylesheet" href="https://docs.example.org/public-theme.css">',true],
    ['<link rel="icon" href="data:image/png;base64,AA==">',true],
    ['<!-- <link rel="stylesheet" href="data:text/css,body{}"> -->',true],
    ['<pre>&lt;link rel="stylesheet" href="data:text/css,body{}"&gt;</pre>',true],
  ];
  for (const [addition,allowed] of inputs){
    body=build(undefined,addition);
    const before=trace.length;
    const result=await ok('fetch',{...options,url});
    assert.equal(trace.length,before+1);
    assert.equal(result.metadata.fragmentStatus,allowed?undefined:'unresolved');
    assert.equal((result.metadata.fragmentStart??0)>1000,allowed);
  }
});
