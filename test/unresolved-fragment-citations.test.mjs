import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { jsonSnapshot } from '../lib/output-budget.mjs';

const direct='https://publisher.example.org/rfc?edition=2';
const hosted='https://index.example.org/rfc?edition=2';
const one='#section-4.1', six='#section-6', missing='#absent';
const phrase='base64url MUST NOT be included.', earlier='Both methods are supported.';
const padding='More publisher context 文🌙. '.repeat(180);
const html='<main><h2 id="section-4.1">Request</h2><p>'+earlier+'</p><p>'+padding+
  '</p><h2 id="section-6">Encoding</h2><p>'+phrase+'</p><p>'+padding+'</p></main>';
const plain=(u)=>'# RFC example\nURL: '+u+'\n\n4.1.  Request\n'+earlier+'\n\n'+padding+'\n\n6.  Encoding\n'+phrase+'\n'+padding;
const caps=n=>({maxOutputChars:n,maxUtf8Bytes:n,maxTokens:n});
function call(name,args,mode='full'){
  const def=getTools(mode).find(t=>t.name==='nue_mcp_'+name);
  return callTool(def,def.input.parse(args),{fetch:{publicOnly:true}});
}
function ok(reply){
  assert.equal(reply.isError,undefined,reply.content[0]?.text);
  assert.deepEqual(reply.structuredContent,JSON.parse(reply.content[0].text));
  return reply.structuredContent;
}
function fixture(t){
  const calls=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=String(input);
    if(url==='https://mcp.exa.ai/mcp'){
      const {params}=JSON.parse(init.body), [u]=params.arguments.urls;
      assert.equal(params.name,'web_fetch_exa');assert.ok(u.startsWith(hosted));
      calls.push({kind:'exa',url:u,limit:params.arguments.maxCharacters});
      const text=plain(u).slice(0,params.arguments.maxCharacters);
      return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
    }
    calls.push({kind:'direct',url});
    if(url.startsWith(hosted))return new Response('Unavailable',{status:503});
    if(url.startsWith('https://redirect.example.org/'))return new Response(null,{status:302,headers:{location:direct}});
    assert.ok(url.startsWith(direct));
    return new Response(html,{headers:{'content-type':'text/html; charset=utf-8'}});
  });
  return calls;
}
const requestOf=row=>row.requestedUrl??(row.unresolvedFragment||row.unscopedFragment ? row.url+(row.unresolvedFragment??row.unscopedFragment):row.url);
const statusOf=row=>row.fragmentStatus??(row.unresolvedFragment?'unresolved':row.unscopedFragment?'not_scoped':undefined);
function documentOnly(row,request,address,status='unresolved'){
  assert.equal(row.url,address);
  assert.equal(requestOf(row),request);
  assert.equal(statusOf(row),status);
  assert.equal(row.passageScope.kind,'first_window');
  assert.equal(row.passageScope.start,0);
  if(row.finalUrl!==undefined)assert.equal(row.finalUrl,address);
}
const quote=(s)=>'"'+s+'"';

test('an unverified section cannot own a quote from either direction; the verified section and its negative control stay scoped',async t=>{
 const calls=fixture(t);
 for(const [wrong,right,target] of [[one,six,phrase],[six,one,earlier]]){
  const args={urls:[hosted+wrong,direct+wrong,direct+right],query:quote(target),...caps(15000)};
  const rows=ok(await call('read_pages',args)).results;
  const [fallback,negative,positive]=rows;
  documentOnly(fallback,hosted+wrong,hosted);assert.equal(fallback.reader,'exa');
  assert.equal(fallback.passages[0].queryMatch,'exact');
  assert.equal(plain(hosted+wrong).slice(fallback.passages[0].start,fallback.passages[0].end),target);
  assert.equal(negative.url,direct+wrong);assert.equal(negative.passageScope.kind,'fragment');assert.deepEqual(negative.passages,[]);
  assert.equal(positive.url,direct+right);assert.equal(positive.passageScope.kind,'fragment');assert.equal(positive.fragmentStatus,undefined);
  assert.equal(positive.passages[0].queryMatch,'exact');
  const all=htmlToText(html,direct).text;
  assert.equal(all.slice(positive.passages[0].start,positive.passages[0].end),target);
  for(const hit of positive.passages){
   assert.ok(hit.start-(hit.before?.length??0)>=positive.passageScope.start);
   assert.ok(hit.end+(hit.after?.length??0)<=positive.passageScope.end);
  }
 }
 assert.equal(calls.filter(c=>c.kind==='exa').length,2);
 assert.ok(calls.filter(c=>c.kind==='exa').every(c=>c.limit===200001));
 assert.equal(calls.filter(c=>c.kind==='direct'&&c.url.startsWith(direct)).length,2);
});

test('unlocated section identifiers retain document evidence, including in previews and exact-input archive lookups',async t=>{
 const calls=fixture(t);
 const otherMissing='#missing-for-request', routed='#!/page/section-6';
 const a=direct+missing,b=direct+otherMissing,verified=direct+six;
 const args={urls:[a,b,verified,direct],reader:'direct',sourceQueries:[
   {url:a,query:quote(phrase)},{url:b,query:quote(earlier)},{url:verified,query:quote(phrase)},{url:direct,query:quote('Absent phrase')},
 ]};
 let checked=0;
 for(const cap of [1000,1850,15000]){
   const reply=await call('read_pages',{...args,...caps(cap)}),v=ok(reply);
   assert.ok(Buffer.byteLength(reply.content[0].text)<=cap);
   assert.ok(v.results.length>0);
   for(const row of v.results){
     if(statusOf(row))documentOnly(row,requestOf(row),direct);
     else if(row.url===verified)assert.equal(row.passageScope.kind,'fragment');
     else {assert.equal(row.url,direct);assert.deepEqual(row.passages,[]);}
   }
   if(cap>=1850){
     assert.ok(v.results.some(r=>requestOf(r)===a&&r.passages.some(p=>p.text.includes(phrase))));
     assert.ok(v.results.some(r=>requestOf(r)===b&&r.passages.some(p=>p.text.includes(earlier))));
   }
   if(!v.continuation)continue;
   checked++;
   const id=v.continuation.id, stored=JSON.parse(ok(await call('read_output',{id,...caps(60000)})).text);
   assert.deepEqual(stored.results.map(requestOf),[a,b,verified,direct]);
   const receipt=calls.length;
   for(const [request,needle,address,status,count] of [[a,phrase,direct,'unresolved',1],[b,phrase,null,null,0],
     [b,earlier,direct,'unresolved',1],[verified,phrase,verified,undefined,1],[direct,phrase,null,null,0]]){
     const look=ok(await call('read_output',{id,sourceUrl:request,find:needle,...caps(1000)}));
     assert.equal(look.matches.length,count);
     for(const hit of look.matches){assert.equal(hit.url,address);assert.equal(hit.fragmentStatus,status);assert.equal(hit.requestedUrl,status?request:undefined);}
   }
   assert.equal(calls.length,receipt);
 }
 assert.ok(checked>0);
 const route=ok(await call('read_pages',{urls:[direct+routed],reader:'direct',query:quote(phrase)})).results[0];
 assert.equal(route.url,direct+routed);assert.equal(route.fragmentStatus,undefined);
 assert.equal(route.passages[0].text,phrase);
 const redirected='https://redirect.example.org/rfc?old=1'+missing;
 const row=ok(await call('read_pages',{urls:[redirected],query:quote(phrase),reader:'direct'})).results[0];
 documentOnly(row,redirected,direct);
});

test('fetch keeps the original acquisition id and continuation version but exposes only a document URL for unlocated or unscoped text',async t=>{
 const calls=fixture(t),u=hosted+one;
 for(const cap of [1000,1850,15000]){
   const reply=await call('fetch',{url:u,reader:'exa',maxChars:1000,...caps(cap)}),v=ok(reply);
   assert.ok(Buffer.byteLength(reply.content[0].text)<=cap);
   assert.equal(v.url,hosted);assert.equal(v.id,u);assert.equal(v.metadata.fragmentStatus,'unresolved');
   assert.equal(v.text,plain(u).slice(0,v.text.length));assert.ok(v.text.length>0);
   const original=v.continuation ? JSON.parse(ok(await call('read_output',{id:v.continuation.id,...caps(15000)})).text) : v;
   assert.equal(original.url,hosted);assert.equal(original.metadata.fragmentStatus,'unresolved');
   const args=original.metadata.sourceContinuation.arguments;
   assert.equal(args.url,u);assert.equal(args.reader,'exa');assert.equal(args.offset,1000);
   const next=ok(await call('fetch',{...args,maxChars:1000,...caps(15000)}));
   assert.equal(next.url,hosted);assert.equal(next.id,u);assert.equal(next.metadata.fragmentStatus,'not_scoped');
   assert.equal(next.text,plain(u).slice(1000,2000));
 }
 assert.deepEqual(calls.map(x=>[x.url,x.limit]),Array.from({length:3},()=>[[u,1001],[u,2001]]).flat());
 const known=ok(await call('fetch',{url:direct+six,reader:'direct',maxChars:1000,...caps(15000)}));
 assert.equal(known.url,direct+six);assert.equal(known.metadata.fragmentStatus,undefined);
 assert.ok(known.metadata.fragmentStart>0&&known.text.includes(phrase));
 const missingPage=ok(await call('fetch',{url:direct+missing,reader:'direct',maxChars:1000,...caps(15000)}));
 assert.equal(missingPage.url,direct);assert.equal(missingPage.metadata.finalUrl,direct);
 assert.equal(missingPage.metadata.fragmentStatus,'unresolved');assert.equal(missingPage.metadata.fragmentStart,undefined);
 for(const change of [{offset:0},{format:'raw'}]){
   const page=ok(await call('fetch',{url:direct+six,reader:'direct',...change,...caps(15000)}));
   assert.equal(page.url,direct);assert.equal(page.metadata.fragmentStatus,'not_scoped');
 }
 const root=ok(await call('fetch',{url:direct,reader:'direct',maxChars:1000,...caps(15000)}));
 assert.equal(root.url,direct);assert.equal(root.metadata.fragmentStatus,undefined);
});

test('find on old first-window snapshots and document previews does not launder the input anchor into a citation',async()=>{
 const a=direct+missing,b=direct+one,c=direct+'#!/record';
 const pos={text:phrase,start:0,end:phrase.length};
 const cursor=await jsonSnapshot({results:[
   {url:a,finalUrl:a,passages:[pos],passageScope:{kind:'first_window',start:0,end:phrase.length}},
   {url:b,text:phrase},{url:c,text:phrase},
 ]},'read_pages');
 for(const [request,address,status] of [[a,direct,'unresolved'],[b,direct,'not_scoped'],[c,c,undefined]]){
   const [m]=ok(await call('read_output',{id:cursor.id,sourceUrl:request,find:phrase,...caps(1000)})).matches;
   assert.equal(m.url,address);assert.equal(m.fragmentStatus,status);
   assert.equal(m.text.slice(m.matchStart-m.start,m.matchEnd-m.start),phrase);
 }
 const widened=await call('read_output',{id:cursor.id,sourceUrl:direct,find:phrase});
 assert.ok(widened.isError);assert.match(widened.content[0].text,/exactly match a requested URL/u);
});

test('saved document URLs select a single fallback or ask for the exact input, never silently merging aliases',async()=>{
 const a=direct+'#a',b=direct+'#b',p={text:phrase,start:0,end:phrase.length};
 const row=requestedUrl=>({url:direct,requestedUrl,fragmentStatus:'unresolved',passages:[p],
   passageScope:{kind:'first_window',start:0,end:phrase.length}});
 const make=results=>jsonSnapshot({results},'read_pages');
 let {id}=await make([row(a)]);
 const look=(sourceUrl,cap=1000)=>call('read_output',{id,find:phrase,...(sourceUrl&&{sourceUrl}),...caps(cap)});
 let result=ok(await look(direct));assert.equal(result.matches.length,1);
 assert.equal(result.matches[0].url,direct);assert.equal(result.matches[0].requestedUrl,a);
 ({id}=await make([row(a),row(b)]));
 const ambiguous=await look(direct);assert.ok(ambiguous.isError);
 assert.match(ambiguous.content[0].text,/several saved inputs.*requestedUrl/u);
 for(const cap of [1000,1850]){
   result=ok(await look(undefined,cap));
   assert.deepEqual(result.matches.map(m=>[m.url,m.requestedUrl]),[[direct,a],[direct,b]]);
   assert.equal(result.moreMatches,false);
 }
 for(const request of [a,b]){
   result=ok(await look(request));
   assert.deepEqual(result.matches.map(m=>[m.url,m.requestedUrl]),[[direct,request]]);
 }
});

test('both unresolved inputs keep their exact quotes even at 1000 bytes by shortening only a repeated document prefix',async t=>{
 const calls=fixture(t),doc=hosted+'&edition='+'e'.repeat(20),a=doc+one,b=doc+six;
 const reply=await call('read_pages',{urls:[a,b],reader:'exa',sourceQueries:[
  {url:a,query:quote(phrase)},{url:b,query:quote(earlier)}],...caps(1000)});
 const view=ok(reply);assert.ok(Buffer.byteLength(reply.content[0].text)<=1000);
 assert.deepEqual(view.results.map(requestOf),[a,b]);assert.deepEqual(view.results.map(r=>r.url),[doc,doc]);
 assert.deepEqual(view.results.map(statusOf),['unresolved','unresolved']);
 assert.deepEqual(view.results.map(r=>r.passages[0].text),[phrase,earlier]);
 assert.ok(view.results.every(r=>r.unresolvedFragment));
 for(const row of view.results){assert.equal(row.passageScope.kind,'first_window');assert.ok(row.attempts[0].ok);}
 assert.equal(calls.length,2);
});

test('a hosted location hint cannot move a citation or establish cross-document heading identity',async t=>{
 const u=hosted+one,alternate='https://other.example.org/another?edition=7';
 let reported=alternate+one,body='Only document text. '+phrase;
 const calls=[];
 t.mock.method(globalThis,'fetch',async(input,init)=>{
   assert.equal(String(input),'https://api.firecrawl.dev/v2/scrape');
   assert.equal(JSON.parse(init.body).url,u);calls.push(u);
   return Response.json({success:true,data:{markdown:body,metadata:{sourceURL:u,url:reported,title:'Provider read'}}});
 });
 for(const [other,link] of [[alternate+one,alternate+one],[alternate+one,one],[alternate+one,u],
  [hosted+'#!/record',one],[hosted+'#%2Frecord',one],[hosted+'#%252Frecord',one],[hosted.replace('edition=2','edition=3')+one,one]]){
   reported=other;body='## Request [#]('+link+')\n\n'+phrase+'\n\n## Next topic\n\nEnd.';
   const row=ok(await call('read_pages',{urls:[u],query:quote(phrase),reader:'firecrawl',...caps(1000)})).results[0];
   documentOnly(row,u,hosted);assert.equal(row.passages[0].text,phrase);assert.equal(row.finalUrl,undefined);
   const page=ok(await call('fetch',{url:u,reader:'firecrawl',...caps(1000)}));
   assert.equal(page.id,u);assert.equal(page.url,hosted);assert.equal(page.metadata.finalUrl,undefined);
   assert.equal(page.metadata.fragmentStatus,'unresolved');assert.equal(page.metadata.fragmentStart,undefined);
 }
 // A same-document canonical hint and witnessed heading can still resolve.
 reported=hosted;body='## Request [#]('+one+')\n\n'+phrase+'\n\n## Next topic\n\nEnd.';
 const verified=ok(await call('read_pages',{urls:[u],query:quote(phrase),reader:'firecrawl'})).results[0];
 assert.equal(verified.url,u);assert.equal(verified.passageScope.kind,'fragment');assert.equal(verified.fragmentStatus,undefined);
 assert.equal(calls.length,15);
});

test('routes, opaque escapes and unknown fragments retain the exact URL across Read Pages, Fetch and saved matches',async t=>{
 fixture(t);
 for(const hash of ['#/product/notes','#!/product/notes','#%2Fproduct%2Fnotes','#%2fproduct%2fnotes',
   '#%21%2Fproduct%2Fnotes','#%21/product%2fnotes','#%252Fproduct%252Fnotes','#%2521%252Fproduct',
   '#%2Fproduct%ZZ','#section%ZZ','#%FF','#%', '#discount%25',
   '#records/alpha', '#records%2Fbeta', '#:~:text=Unique', '#%3A~%3Atext%3DUnique',
   '#section-6:~:text=Encoding', '#page=6', '#a+b', '#'+'a'.repeat(161), '#']){
   const u=direct+hash;
   const row=ok(await call('read_pages',{urls:[u],reader:'direct',query:quote(phrase),...caps(1850)})).results[0];
   assert.equal(row.url,u,hash);assert.equal(row.fragmentStatus,undefined);assert.equal(row.passageScope,undefined);
   assert.equal(row.passages[0].text,phrase);
   const page=ok(await call('fetch',{url:u,reader:'direct',maxChars:1000,...caps(1850)}));
   assert.equal(page.url,u,hash);assert.equal(page.id,u);assert.equal(page.metadata.fragmentStatus,undefined);
   const {id}=await jsonSnapshot({results:[{url:u,text:phrase}]},'read_pages');
   const [found]=ok(await call('read_output',{id,sourceUrl:u,find:phrase,...caps(1000)})).matches;
   assert.equal(found.url,u,hash);assert.equal(found.fragmentStatus,undefined);
 }
 const real=direct+'#section%2D6',lost=direct+'#%61bsent';
 const [found,miss]=ok(await call('read_pages',{urls:[real,lost],reader:'direct',query:quote(phrase),...caps(6000)})).results;
 assert.equal(found.url,real);assert.equal(found.passageScope.kind,'fragment');assert.equal(found.passages[0].text,phrase);
 documentOnly(miss,lost,direct);assert.equal(miss.passages[0].text,phrase);
});

test('labeled hosted reads preserve the exact route boundary used for citation, with one request',async t=>{
 const body='A document-specific label. '+padding;
 const alpha='#%2Falpha',beta='#%2Fbeta',literal='#/alpha';
 const cases=[[alpha,alpha,true],[alpha,beta,false],[alpha,'',false],['',alpha,false],
  [literal,'#/beta',false],[literal,literal,true],[alpha,literal,false],[literal,alpha,false],
  ['#%21%2Falpha','#%21%2Fbeta',false],['#%252Falpha','#%252Fbeta',false],['#%ZZ','#%ZZ',true],
  [alpha,'https://other.example.org/paper'+alpha,false],['#section-4','#section-6',true]];
 let label,u,end,reader,n=0;
 t.mock.method(globalThis,'fetch',async(input,init)=>{
   n++;const ep=String(input);
   if(reader==='jina'){
     assert.equal(ep,'https://r.jina.ai/'+u);
     return new Response('Title: Reader record\n\nURL Source: '+label+'\n\nMarkdown Content:\n'+body);
   }
   const args=JSON.parse(init.body);
   if(reader==='firecrawl'){
     assert.equal(ep,'https://api.firecrawl.dev/v2/scrape');assert.equal(args.url,u);
     return Response.json({success:true,data:{markdown:body,metadata:{sourceURL:label,url:end??label}}});
   }
   assert.deepEqual(args.params.arguments.urls,[u]);
   if(reader==='exa'){
     assert.equal(ep,'https://mcp.exa.ai/mcp');
     const sep = /#(?:[!/]|%2F|%21)/u.test(u) ? '\n\n' : '\n';
     return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'Title: Reader record'+sep+'URL: '+label+'\n\n'+body}]}});
   }
   assert.equal(ep,'https://search.parallel.ai/mcp');
   return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:JSON.stringify({results:[{url:label,excerpts:[body]}]})}]}});
 });
 for(reader of ['exa','parallel','firecrawl','jina'])for(const [from,to,accepted] of cases){
   u=hosted+from;label=to.startsWith('https:')?to:hosted+to;end=undefined;
   const before=n;
   const row=ok(await call('read_pages',{urls:[u],reader,query:'"A document-specific label."',...caps(6000)})).results[0];
   assert.equal(n,before+1,reader);
   if(accepted){assert.equal(row.reader,reader);assert.equal(row.passages[0].text,'A document-specific label.');}
   else {assert.equal(row.attempts[0].code,'INVALID_RESPONSE',reader);assert.equal(row.passages,undefined);}
 }
 reader='firecrawl';u=label=hosted+alpha;end=hosted+beta;
 const wrong=await call('fetch',{url:u,reader});assert.ok(wrong.isError);assert.match(wrong.content[0].text,/different URL/u);
});


test('ordinary Exa pages keep blank-separated Markdown URLs as prose, not cross-page source labels',async t=>{
 const cdn='https://cdn.example.org/public-edition.pdf';
 const route=hosted+'#%2Fnotes', mismatch=hosted+'#%2Fother';
 let payload,u,total=0;
 t.mock.method(globalThis,'fetch',async(input,init)=>{
   total++;assert.equal(String(input),'https://mcp.exa.ai/mcp');
   assert.deepEqual(JSON.parse(init.body).params.arguments.urls,[u]);
   return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:payload+'\n\n'+padding}]}});
 });
 const read=async()=>ok(await call('read_pages',{urls:[u],reader:'exa',query:quote(phrase),...caps(1000)})).results[0];
 const reject=async()=>assert.equal((await read()).attempts[0].code,'INVALID_RESPONSE');
 for(const [hash,heading,label] of [['','# Reference manual','URL'],[missing,'Title: Reference manual','URL Source'],
   ['#records/notes','# Reference manual','URL'],['#%ZZ','# Reference manual','URL']]){
   u=hosted+hash;
   payload=heading+'\n\n'+label+': '+cdn+'\n\n'+phrase;
   const row=await read();
   assert.equal(row.passages[0].text,phrase);assert.ok(row.attempts[0].ok);
   if(hash===missing)documentOnly(row,u,hosted);
   else assert.equal(row.url,u);
 }
 // The original adjacent header check is unchanged for plain pages.
 u=hosted; payload='# Reference manual\nURL: '+cdn+'\n\n'+phrase;
 await reject();
 // Clear routes still recognize and check the reader's blank-line package.
 u=route; payload='Title: Reference manual\n\nURL: '+mismatch+'\n\n'+phrase;
 await reject();
 payload='Title: Reference manual\n\nURL: '+route+'\n\n'+phrase;
 const positive=await read();assert.equal(positive.url,route);assert.equal(positive.passages[0].text,phrase);
 assert.equal(total,7);
});

test('a long archive-find URL cannot crowd out its only matching literal when the original input has the same exact prefix',async t=>{
 const doc=hosted+'&path='+'a'.repeat(350-hosted.length-6);
 const elsewhere='https://redirected.example.org/document?edition='+'b'.repeat(450);
 const a=doc+one,b=doc+six,redirect=direct+'&path='+'c'.repeat(450)+missing;
 const literal='Only this canonical sentence marks the exact requested quote.';
 const other='This other indexed request does not contain the first sentence.';
 let calls=0;
 t.mock.method(globalThis,'fetch',async(input,init)=>{
   calls++; const endpoint=String(input);
   if(endpoint===redirect)return new Response(null,{status:302,headers:{location:elsewhere}});
   if(endpoint===elsewhere)return new Response('<main><h2>Heading</h2><p>'+literal+'</p></main>',{headers:{'content-type':'text/html'}});
   if(endpoint===a||endpoint===b)return new Response('Unavailable',{status:503});
   assert.equal(endpoint,'https://mcp.exa.ai/mcp');
   const { urls:[u], maxCharacters }=JSON.parse(init.body).params.arguments;
   assert.ok([a,b].includes(u));assert.equal(maxCharacters,200001);
   const text='# Record\nURL: '+u+'\n\n'+(u===a?literal:other);
   return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
 });
 assert.equal(doc.length,350);assert.equal(literal.length,61);
 const first=ok(await call('read_pages',{urls:[a,b,redirect],sourceQueries:[
   {url:a,query:quote(literal)},{url:b,query:quote(other)},{url:redirect,query:quote(literal)},
 ],...caps(1000)}));
 assert.ok(first.continuation);
 const {id}=first.continuation;
 const n=calls;
 const find=async(sourceUrl,cap=1000)=>{
   const reply=await call('read_output',{id,sourceUrl,find:literal,...caps(cap)});
   assert.ok(Buffer.byteLength(reply.content[0].text)<=cap);
   return ok(reply);
 };
 const tight=await find(a);assert.equal(tight.moreMatches,false);assert.equal(tight.matches.length,1);
 const [hit]=tight.matches;
 assert.equal(hit.url,doc);assert.equal(hit.unresolvedFragment,one);
 assert.equal(hit.requestedUrl,undefined);assert.equal(requestOf(hit),a);
 assert.equal(hit.text.slice(hit.matchStart-hit.start,hit.matchEnd-hit.start),literal);
 assert.equal(hit.matchEnd-hit.matchStart,literal.length);
 const wide=await find(a,15000);assert.equal(wide.matches[0].requestedUrl,a);
 assert.equal(wide.matches[0].unresolvedFragment,undefined);
 assert.equal(wide.matches[0].matchStart,hit.matchStart);
 assert.deepEqual((await find(b)).matches,[]);
 assert.equal((await find(redirect)).matches.length,0);
 assert.equal((await find(redirect)).moreMatches,true); // Full provenance cannot fit; never infer same-document identity.
 const redirected=await find(redirect,15000);
 assert.equal(redirected.matches[0].url,elsewhere);
 assert.equal(redirected.matches[0].requestedUrl,redirect);assert.equal(redirected.matches[0].unresolvedFragment,undefined);
 assert.equal(calls,n);
 const preQuery=await jsonSnapshot({results:[{url:a,text:literal}]},'read_pages');
 const [prefixMatch]=ok(await call('read_output',{id:preQuery.id,sourceUrl:a,find:literal,...caps(1000)})).matches;
 assert.equal(prefixMatch.url,doc);assert.equal(prefixMatch.unscopedFragment,one);assert.equal(requestOf(prefixMatch),a);
});


test('global archive find shortens already selected reversible addresses to keep both inputs at 1000 bytes',async t=>{
 const needle='The same literal occurs in both unverified document reads.';
 const noMatch='These are unrelated visible words.';
 let calls=0;
 t.mock.method(globalThis,'fetch',async(input,init)=>{
   calls++;assert.equal(String(input),'https://mcp.exa.ai/mcp');
   const { urls:[u],maxCharacters }=JSON.parse(init.body).params.arguments;
   assert.equal(maxCharacters,200001);
   const text='# Reference manual\nURL: '+u+'\n\n'+(u.endsWith(one)||u.endsWith(six)?needle:noMatch)+'\n\n'+padding;
   return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
 });
 for(const width of [190,200,240]){
   const doc=hosted+'&line='+'e'.repeat(width-hosted.length-6);
   const urls=[doc+one,doc+missing,doc+six,doc+'#also-absent'];
   const result=ok(await call('read_pages',{urls,reader:'exa',sourceQueries:urls.map((url,i)=>
     ({url,query:quote(i%2?noMatch:needle)})),...caps(1000)}));
   assert.ok(result.continuation);
   const {id}=result.continuation,n=calls;
   const find=async(args,cap)=>{
     const response=await call('read_output',{id,find:needle,...args,...caps(cap)});
     assert.ok(Buffer.byteLength(response.content[0].text)<=cap);
     return ok(response);
   };
   const tight=await find({},1000),wide=await find({},1850);
   assert.equal(tight.moreMatches,false);
   const expected=[urls[0],urls[2]];
   assert.deepEqual(tight.matches.map(requestOf),expected);
   assert.deepEqual(wide.matches.map(m=>m.requestedUrl),expected);
   assert.ok(tight.matches.some(m=>m.unresolvedFragment));
   for(const [i,match] of tight.matches.entries()){
     assert.equal(match.url,doc);
     assert.equal(match.text.slice(match.matchStart-match.start,match.matchEnd-match.start),needle);
     assert.equal(match.matchStart,wide.matches[i].matchStart);
     assert.equal(match.matchEnd,wide.matches[i].matchEnd);
     const targeted=await find({sourceUrl:expected[i]},1000);
     assert.equal(targeted.matches.length,1);
     assert.equal(requestOf(targeted.matches[0]),expected[i]);
   }
   assert.deepEqual((await find({sourceUrl:urls[1]},1000)).matches,[]);
   assert.equal(calls,n);
 }
 assert.equal(calls,12);
});

test('find repacking reserves literal coordinates before surplus text and never abbreviates a distinct redirect',async()=>{
 const doc=hosted+'&id='+'r'.repeat(179), a=doc+one,b=doc+six;
 const redirectInput='https://redirect.example.org/'+('t'.repeat(540))+missing;
 const redirected='https://publisher.example.org/'+('v'.repeat(550));
 const context='文🌙'.repeat(80),needle='Literal source evidence.';
 const want=[a,b,redirectInput];
 const rows=want.map((requestedUrl,i)=>{
   const text=context+needle+context,start=20+i*300;
   return {url:i===2?redirected:doc,requestedUrl,fragmentStatus:'unresolved',
     passageScope:{kind:'first_window',start:0,end:start+text.length},
     passages:[{text,start,end:start+text.length}]};
 });
 const {id}=await jsonSnapshot({results:rows},'read_pages');
 const find=async(cap)=>{
   const r=await call('read_output',{id,find:needle,...caps(cap)});
   assert.ok(Buffer.byteLength(r.content[0].text)<=cap);
   return ok(r);
 };
 const tight=await find(1000),wide=await find(9000);
 assert.deepEqual(tight.matches.map(requestOf),[a,b]);
 assert.deepEqual(wide.matches.map(m=>m.requestedUrl),want);
 assert.equal(tight.moreMatches,true);assert.equal(wide.moreMatches,false);
 assert.equal(wide.matches[2].url,redirected);assert.equal(wide.matches[2].unresolvedFragment,undefined);
 for(const [i,match] of tight.matches.entries()){
   assert.ok(match.text.isWellFormed());
   assert.equal(match.text.slice(match.matchStart-match.start,match.matchEnd-match.start),needle);
   assert.deepEqual([match.matchStart,match.matchEnd],[wide.matches[i].matchStart,wide.matches[i].matchEnd]);
 }
});
