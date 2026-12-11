import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { sourceSnapshot } from '../lib/output-budget.mjs';

const url='https://publisher.example.org/chapter';
const a=url+'#receipt', b=url+'#other';
const good=url+'/complete#receipt', gone=url+'/gone';
const needle='The final receipt records the exact period.';
const lead='<html><body><main><h1>Reference edition</h1><p>'+('前置段落🌙 A readable introduction. '.repeat(96))+'</p>';
const suffix='<h2 id="receipt">Final receipt</h2><p>'+needle+'</p><h2 id="other">Other entries</h2><p>'+('A publisher paragraph extends the text. 語🌙 '.repeat(95))+'</p></main></body></html>';
const document=lead+suffix;
const contentRange='bytes '+Buffer.byteLength(lead)+'-'+(Buffer.byteLength(document)-1)+'/'+Buffer.byteLength(document);
const cap=n=>({maxOutputChars:n,maxUtf8Bytes:n,maxTokens:n});
const query='"'+needle+'"';
function tool(name,args){
  const def=getTools('full').find(d=>d.name==='nue_mcp_'+name);
  return callTool(def,def.input.parse(args),{fetch:{publicOnly:true}});
}
function valid(r){
  assert.equal(r.isError,undefined,r.content[0]?.text);
  assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
  return r.structuredContent;
}
function response(body,status,fields={}){
  return new Response(body,{status,headers:{'content-type':'text/html; charset=utf-8',...fields}});
}
function publisher(t,make){
  const calls=[];
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const h=new Headers(init?.headers);
    assert.ok(!h.has('range')&&!h.has('if-range'));
    return make(String(input),calls.push(String(input)));
  });
  return calls;
}
function fragment(row,{compact=false}={}){
  if(!compact || row.partialSource!=='HTTP 206') {
    assert.match(row.partialSource,/HTTP 206.*fragment.*No source continuation/u);
    assert.ok(Number.isInteger(row.observedChars)&&row.observedChars>=row.text.length);
  }
  for(const key of ['totalChars','passages','passageScope','nextOffset','sourceContinuation','sourceVersion','textStart','fragmentStart'])
    assert.ok(!Object.hasOwn(row,key),key);
  assert.ok(row.text.length>0&&row.text.isWellFormed());
}
async function archived(cursor) {
  assert.ok(cursor?.id);
  let raw='',pages=0;
  for(let offset=cursor.offset;offset!==undefined;){
    assert.ok(++pages<24);
    const r=valid(await tool('read_output',{id:cursor.id,offset,...cap(1000)}));
    assert.equal(r.offset,raw.length);
    assert.equal(r.totalChars,cursor.totalChars);
    assert.ok(r.text.length>0&&r.text.isWellFormed());
    raw+=r.text;offset=r.nextOffset;
  }
  assert.equal(raw.length,cursor.totalChars);
  return raw;
}

test('Read Pages treats 206 as observed text for single and independently acquired batched fragments',async t=>{
  let status=206;
  const calls=publisher(t,href=>{
    assert.ok([a,b].includes(href));
    return response(status===206?suffix:document,status,status===206?{'content-range':contentRange}:{});
  });
  const args={reader:'direct',...cap(12000)};
  const one=valid(await tool('read_pages',{...args,urls:[a],query})).results[0];
  fragment(one);assert.ok(one.text.includes(needle));assert.equal(one.truncated,false);
  const short=valid(await tool('read_pages',{...args,urls:[a],maxChars:1000})).results[0];
  fragment(short);assert.ok(short.observedChars>short.text.length);assert.equal(short.truncated,true);
  const two=valid(await tool('read_pages',{...args,urls:[a,b],query})).results;
  two.forEach(row=>fragment(row));
  assert.ok(two.every(row=>row.text.includes(needle)&&!row.attempts[0].reusedDocument));
  assert.deepEqual(calls,[a,a,a,b]);
  status=200;
  const full=valid(await tool('read_pages',{...args,urls:[a],query})).results[0];
  assert.equal(full.partialSource,undefined);assert.equal(full.passageScope.kind,'fragment');
  assert.equal(full.passages[0].text,needle);assert.ok(full.passages[0].start>2000);
  const ordinary=valid(await tool('read_pages',{...args,urls:[a],maxChars:1000})).results[0];
  assert.equal(ordinary.sourceContinuation.arguments.offset,1000);assert.match(ordinary.sourceContinuation.arguments.sourceVersion,/^direct:/u);
  assert.deepEqual(calls,[a,a,a,b,a,a]);
});

test('tight batch previews and archives keep fragment text, a 404, and only verifiable source evidence',async t=>{
  const calls=publisher(t,href=>{
    if(href===a)return response(suffix,206); // Final status is enough; no trustworthy Content-Range.
    if(href===good)return response(document,200);
    if(href===gone)return response('Missing page.',404);
    assert.fail('unexpected read: '+href);
  });
  const args={reader:'direct',query,...cap(1000)};
  const reply=await tool('read_pages',{...args,urls:[a,gone]});
  assert.ok(Buffer.byteLength(reply.content[0].text)<=1000);
  const tight=valid(reply);
  fragment(tight.results[0],{compact:true});
  assert.equal(tight.results[1].url,gone);
  assert.equal(tight.results[1].attempts[0].code,'NOT_FOUND');
  const raw=await archived(tight.continuation);
  const saved=JSON.parse(raw);
  fragment(saved.results[0]);assert.ok(saved.results[0].text.includes(needle));
  assert.equal(saved.results[1].attempts[0].code,'NOT_FOUND');
  const lookup={id:tight.continuation.id,...cap(1000)};
  const exact=await tool('read_output',{...lookup,sourceUrl:a,find:needle});
  assert.equal(exact.isError,true);assert.match(exact.content[0].text,/HTTP 206.*findArchive/u);
  assert.deepEqual(valid(await tool('read_output',{...lookup,find:needle})).matches,[]);
  const archive=valid(await tool('read_output',{...lookup,findArchive:needle}));
  assert.equal(raw.slice(archive.archiveMatch.start,archive.archiveMatch.end),needle);
  const mixed=valid(await tool('read_pages',{...args,urls:[a,good]}));
  assert.ok(mixed.continuation?.id);
  const evidence=valid(await tool('read_output',{id:mixed.continuation.id,find:needle,...cap(1000)}));
  assert.deepEqual(evidence.matches.map(r=>r.url),[good]);
  assert.ok(evidence.matches[0].matchStart>2000);
  assert.deepEqual(calls,[a,gone,a,good]);
});

test('a 206 reached by the independent retry after a shared shell cannot certify an anchor',async t=>{
  const calls=publisher(t,(_,n)=>n===1
    ? response('<html><title>Access denied</title><p>Checking your browser</p></html>',200)
    : response(suffix,206,{'content-range':contentRange}));
  const {results:[failed,partial]}=valid(await tool('read_pages',{urls:[a,b],reader:'direct',query,...cap(9000)}));
  assert.equal(failed.attempts[0].code,'EMPTY');
  fragment(partial);
  assert.ok(partial.text.includes(needle));
  assert.ok(!partial.attempts[0].reusedDocument);
  assert.deepEqual(calls,[a,b]);
});

test('only final direct HTTP 206 changes coverage; RSS and a hosted short Exa prefix retain their contracts',async t=>{
  const feed=url+'/feed.xml', target=url+'/feed-v1.xml', exa=url+'/indexed';
  const indexed=needle+' '+'Supplementary publisher detail repeats in a short indexed response. '.repeat(5);
  const rss='<rss version="2.0"><channel><title>Publisher feed</title><item><title>Receipt update</title><description>'+indexed+'</description></item></channel></rss>';
  let status=200;
  const calls=publisher(t,(href)=>{
    if(href===feed)return new Response(null,{status:302,headers:{location:target,'content-range':'bytes 0-1/100'}});
    if(href===target)return new Response(rss,{status,headers:{'content-type':'application/rss+xml'}});
    if(href==='https://mcp.exa.ai/mcp')return Response.json({result:{content:[{type:'text',text:indexed}]}},{status:206});
    assert.fail('unexpected read: '+href);
  });
  const read=()=>tool('read_pages',{urls:[feed],reader:'direct',...cap(6000)});
  const full=valid(await read()).results[0];
  assert.equal(full.finalUrl,target);assert.equal(full.partialSource,undefined);assert.ok(full.text.includes(needle));
  status=206;
  const piece=valid(await read()).results[0];
  fragment(piece);assert.equal(piece.finalUrl,target);assert.equal(piece.text,full.text);
  const hosted=valid(await tool('read_pages',{urls:[exa],reader:'exa',...cap(6000)})).results[0];
  assert.equal(hosted.reader,'exa');assert.equal(hosted.partialSource,undefined);assert.equal(hosted.truncated,false);
  assert.equal(hosted.text,indexed.trim());
  assert.deepEqual(calls,[feed,target,feed,target,'https://mcp.exa.ai/mcp']);
});

const observed=(needle+'\n'+'x'.repeat(998-needle.length)+'🌙'+' Supplementary Unicode observation. 語🌙 '.repeat(370)).trim();
const textResponse=(text,status)=>new Response(text,{status,headers:{'content-type':'text/plain; charset=utf-8'}});

test('queried 206 obeys the ordinary observation cap and never splits a UTF-16 pair',async t=>{
  const calls=publisher(t,()=>textResponse(observed,206));
  for(const [maxChars,expected] of [[undefined,5000],[1000,999],[12000,12000]]){
    const row=valid(await tool('read_pages',{urls:[a],reader:'direct',query,maxChars,...cap(24000)})).results[0];
    fragment(row);assert.equal(row.observedChars,observed.length);assert.equal(row.truncated,true);
    assert.equal(row.text,observed.slice(0,expected));
  }
  assert.deepEqual(calls,[a,a,a]);
});

test('Read Pages 206 image rows and the distinct Fetch image contract stay unchanged',async t=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO57fN0AAAAASUVORK5CYII=','base64');
  const calls=publisher(t,()=>new Response(png.subarray(0,42),{status:206,headers:{
    'content-type':'image/png','content-range':'bytes 0-41/'+png.length,
  }}));
  const {results:[row]}=valid(await tool('read_pages',{urls:[a],query,reader:'direct',...cap(1000)}));
  assert.equal(row.mimeType,'image/png');assert.equal(row.contentKind,'image');
  for(const key of ['partialSource','observedChars','passages','text','sourceContinuation']) assert.ok(!Object.hasOwn(row,key),key);
  const f=await tool('fetch',{url:a,reader:'direct',...cap(1000)});
  assert.equal(f.isError,undefined);assert.deepEqual(f.content.map(x=>x.type),['image','text']);
  assert.equal(f.structuredContent.metadata.mimeType,'image/png');
  assert.match(f.structuredContent.metadata.partialSource,/HTTP 206/u);
  assert.deepEqual(calls,[a,a]);
});

const capacity=8*1024*1024;
const priorText='Earlier saved material remains readable. 旧档🌙';
async function priorWithRoom(room){
  await sourceSnapshot('x'.repeat(capacity));
  const prior=await sourceSnapshot(priorText);
  await sourceSnapshot('x'.repeat(capacity-prior.totalChars-room));
  return prior;
}

test('saving optional queried fragment text may not displace a readable archive',async t=>{
  assert.equal(globalThis.caches?.default,undefined);
  const calls=publisher(t,()=>textResponse(observed,206));
  for(const maxChars of [undefined,1000]){
    const prior=await priorWithRoom(160);
    const reply=await tool('read_pages',{urls:[a],reader:'direct',query,maxChars,...cap(1000)});
    const out=valid(reply),[row]=out.results;
    assert.ok(Buffer.byteLength(reply.content[0].text)<=1000);
    fragment(row,{compact:true});assert.ok(observed.startsWith(row.text)&&row.text.includes(needle));
    assert.equal(row.partialSource,'HTTP 206');assert.equal(row.observedChars,observed.length);
    assert.ok(out.responseTruncated&&row.responseTruncated);assert.equal(out.continuation,undefined);
    assert.equal(valid(await tool('read_output',{id:prior.id,...cap(1000)})).text,priorText);
  }
  assert.deepEqual(calls,[a,a]);
});

test('an independently necessary mixed-batch archive still uses the ordinary retention policy',async t=>{
  assert.equal(globalThis.caches?.default,undefined);
  const prior=await priorWithRoom(160);
  const calls=publisher(t,href=>textResponse(observed,href===a?206:200));
  const reply=valid(await tool('read_pages',{urls:[a,good],reader:'direct',maxChars:1000,
    sourceQueries:[{url:a,query}],...cap(1000)}));
  const saved=JSON.parse(await archived(reply.continuation));
  fragment(saved.results[0]);assert.equal(saved.results[1].url,good);
  assert.equal(saved.results[1].sourceContinuation.arguments.offset,999);
  const old=await tool('read_output',{id:prior.id,...cap(1000)});
  assert.ok(old.isError);assert.match(old.content[0].text,/OUTPUT_EXPIRED/u);
  assert.deepEqual(calls,[a,good]);
});

test('an HTTP 206 preview cannot displace a complete reader window or its source cursor',async t=>{
  const normal='An ordinary document contains a readable record and several succeeding pages. '.repeat(100).trim();
  const calls=publisher(t,href=>href===a?textResponse(observed,206):textResponse(normal,200));
  for(const urls of [[good,a],[a,good]]){
    const reply=await tool('read_pages',{urls,reader:'direct',maxChars:1000,...cap(2200)});
    const out=valid(reply);
    assert.ok(Buffer.byteLength(reply.content[0].text)<=2200);
    assert.deepEqual(out.results.map(row=>row.url),urls);
    const complete=out.results.find(row=>row.url===good), piece=out.results.find(row=>row.url===a);
    assert.equal(complete.text,normal.slice(0,1000));
    assert.equal(complete.sourceContinuation.arguments.offset,1000);
    assert.match(complete.sourceContinuation.arguments.sourceVersion,/^direct:/u);
    fragment(piece,{compact:true});assert.ok(observed.startsWith(piece.text));
    assert.ok(out.continuation?.id);
  }
  assert.deepEqual(calls,[good,a,a,good]);
});

const pressureText=('Leading 🌙 observation with "quotes", line breaks and Unicode. 語🌙\n'.repeat(75)).trim();
const pressureArgs={reader:'direct',urls:[good,a,gone],query,maxChars:1000,...cap(1000)};
function pressurePublisher(t){
  return publisher(t,href=>{
    if(href===a)return textResponse(pressureText,206);
    if(href===good)return response(document,200);
    if(href===gone)return response('Missing document.',404);
    assert.fail('unexpected read: '+href);
  });
}
function minimalArchive(full){
  const results=full.results.map(row=>{
    if(row.url!==a)return row;
    const {observedChars,...required}=row;
    return {...required,partialSource:'HTTP 206',text:'',responseTruncated:true};
  });
  return JSON.stringify({...full,results,responseTruncated:true});
}

test('a necessary new archive uses existing UTF-16 room before discarding readable older output',async t=>{
  assert.equal(globalThis.caches?.default,undefined);
  t.mock.method(Date,'now',()=>1796842800000);
  const calls=pressurePublisher(t);
  const full=valid(await tool('read_pages',pressureArgs));
  const raw=await archived(full.continuation), unbounded=JSON.parse(raw);
  const primaryLength=minimalArchive(unbounded).length;
  assert.ok(primaryLength>1000&&raw.length-primaryLength>900);
  const countCost=JSON.stringify({observedChars:pressureText.length}).length-1;
  const unicodeEdge=countCost+'Leading '.length+1;
  for(const margin of [raw.length-primaryLength,194,unicodeEdge,countCost,countCost-1,0]){
    const room=primaryLength+margin;
    const prior=await priorWithRoom(room);
    const out=valid(await tool('read_pages',pressureArgs));
    const payload=await archived(out.continuation), saved=JSON.parse(payload);
    const piece=saved.results.find(row=>row.url===a);
    assert.ok(payload.length<=room);
    if(margin>=countCost)assert.equal(piece.observedChars,pressureText.length);
    else assert.ok(!Object.hasOwn(piece,'observedChars'));
    assert.ok(pressureText.startsWith(piece.text)&&piece.text.isWellFormed());
    assert.deepEqual(saved.results.filter(row=>row.url!==a),unbounded.results.filter(row=>row.url!==a));
    assert.equal(valid(await tool('read_output',{id:prior.id,...cap(1000)})).text,priorText);
    if(margin===raw.length-primaryLength)assert.equal(payload,raw);
    else {
      assert.ok(piece.responseTruncated&&saved.responseTruncated);
      assert.equal(piece.partialSource,'HTTP 206');
      if(margin===194)assert.ok(Buffer.byteLength(payload)>room); // Retention counts UTF-16, unlike the response byte cap.
      for(const key of ['passages','passageScope','sourceContinuation','nextOffset']) assert.ok(!Object.hasOwn(piece,key),key);
      if(margin===0||margin===countCost) {
        assert.equal(piece.text,'');
        const lookup=await tool('read_output',{id:out.continuation.id,sourceUrl:a,find:'Leading',...cap(1000)});
        assert.ok(lookup.isError);assert.match(lookup.content[0].text,/no fragment text was retained/u);
        assert.doesNotMatch(lookup.content[0].text,/findArchive/u);
      }
      if(margin===unicodeEdge) {
        assert.equal(piece.text,'Leading ');
        const lookup=await tool('read_output',{id:out.continuation.id,sourceUrl:a,find:'Leading',...cap(1000)});
        assert.ok(lookup.isError);assert.match(lookup.content[0].text,/use findArchive/u);
      }
    }
    const shown=out.results.find(row=>row.url===a);
    if(shown)assert.ok(piece.text.startsWith(shown.text));
    const evidence=valid(await tool('read_output',{id:out.continuation.id,find:needle,...cap(1000)}));
    assert.deepEqual(evidence.matches.map(x=>x.url),[good]);
    assert.ok(evidence.matches[0].matchStart>2000);
  }
  // Even the minimum truthful archive needs room for its short notice.
  const below=await priorWithRoom(primaryLength-1);
  const necessary=valid(await tool('read_pages',pressureArgs));
  assert.ok(necessary.continuation?.id);
  assert.match((await tool('read_output',{id:below.id,...cap(1000)})).content[0].text,/OUTPUT_EXPIRED/u);
  // With no headroom a mandatory archive must evict the first entry, but
  // neither the optional text nor the longer notice can evict the next.
  const reclaimed=primaryLength+19;
  await sourceSnapshot('x'.repeat(capacity));
  const requiredEviction=await sourceSnapshot('y'.repeat(reclaimed));
  const protectedNext=await sourceSnapshot('z'.repeat(capacity-reclaimed));
  const out=valid(await tool('read_pages',pressureArgs));
  const bounded=await archived(out.continuation);
  assert.ok(bounded.length>primaryLength&&bounded.length<=reclaimed);
  assert.equal(JSON.parse(bounded).results[1].partialSource,'HTTP 206');
  assert.match((await tool('read_output',{id:requiredEviction.id,...cap(1000)})).content[0].text,/OUTPUT_EXPIRED/u);
  assert.ok(valid(await tool('read_output',{id:protectedNext.id,...cap(1000)})).text.startsWith('z'));
  assert.deepEqual(calls,Array.from({length:9},()=>pressureArgs.urls).flat());
});

test('the existing Cache API sees the same retained JSON and still reloads an evicted copy',async t=>{
  t.mock.method(Date,'now',()=>1796842800000);
  pressurePublisher(t);
  const contents=new Map(), matches=[];
  const previous=globalThis.caches;
  globalThis.caches={default:{
    async put(key,body){contents.set(key.url,body.clone());},
    async match(key){matches.push(key.url);return contents.get(key.url)?.clone();},
  }};
  t.after(()=>{globalThis.caches=previous;});
  const initial=valid(await tool('read_pages',pressureArgs));
  const primaryLength=minimalArchive(JSON.parse(await archived(initial.continuation))).length;
  const prior=await priorWithRoom(primaryLength+180);
  const out=valid(await tool('read_pages',pressureArgs));
  const packed=await archived(out.continuation);
  assert.ok(JSON.parse(packed).results[1].responseTruncated);
  assert.equal(valid(await tool('read_output',{id:prior.id,...cap(1000)})).text,priorText);
  assert.deepEqual(matches,[]); // A second copy must not conceal a regression in local retention.
  await sourceSnapshot('x'.repeat(capacity)); // Deliberate primary eviction of both local entries.
  const cacheKey='https://mcp-output.invalid/'+out.continuation.id;
  assert.equal(await contents.get(cacheKey).clone().text(),packed);
  assert.equal(await archived(out.continuation),packed);
  assert.ok(matches.includes(cacheKey));
});

test('mixed previews keep selected input order when two signature requests cite the same document',async t=>{
  const piece=url+'/observed', get=url+'#get(Key)', set=url+'#set(Key)', miss=url+'#missing';
  const urls=[piece,set,gone,get,miss], inputOf=row=>row.requestedUrl??
    (row.url+(row.unresolvedFragment??row.unscopedFragment??''));
  publisher(t,href=>{
    if(href===piece)return new Response('Only these received bytes are observable. '.repeat(3),{
      headers:{'content-type':'text/plain','content-range':'bytes 0-5/100'},
    });
    if(href===gone)return response('Gone',404);
    assert.ok([get,set,miss,url].includes(href),href);
    return response(document,200);
  });
  // A literal query on one input also exercises evidence-first packing; a
  // different input can have the same document citation but different scope.
  const runs=[
    {urls:[piece,get]}, {urls:[get,piece]},
    {urls}, {urls,sourceQueries:[{url:miss,query}]},
  ];
  for (const args of runs) {
    for(const n of [1000,2000,5000]){
      const r=await tool('read_pages',{reader:'direct',maxChars:5000,...args,...cap(n)});
      assert.ok(Buffer.byteLength(r.content[0].text)<=n);
      const out=valid(r), shown=out.results.map(inputOf);
      assert.deepEqual(shown,args.urls.filter(x=>shown.includes(x)));
      if(n===2000&&args.urls.length===2){
        assert.deepEqual(shown,args.urls);
        assert.equal(out.results.find(row=>row.url===url).unscopedFragment,'#get(Key)');
      }
      if(n===5000)assert.deepEqual(shown,args.urls);
      const saved=valid(await tool('read_output',{id:out.continuation.id,...cap(100000)}));
      assert.equal(saved.nextOffset,undefined);
      const raw=JSON.parse(saved.text);
      assert.deepEqual(raw.results.map(inputOf),args.urls);
      assert.match(raw.results.find(row=>row.url===piece).partialSource,/Content-Range/u);
      assert.equal(raw.results.find(row=>row.requestedUrl===get).fragmentStatus,'not_scoped');
      if(args.sourceQueries){
        const found=valid(await tool('read_output',{id:out.continuation.id,sourceUrl:miss,find:needle,...cap(2200)}));
        assert.ok(found.matches.length);
        assert.ok(found.matches.every(row=>row.url===url&&inputOf(row)===miss));
      }
    }
  }
});
