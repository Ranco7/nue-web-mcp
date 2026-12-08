import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getTools, callTool} from '../lib/tools.mjs';

const def = name => getTools('full').find(d => d.name === 'nue_mcp_' + name);
const batch = async args => {
  const input = def('read_pages').input.parse(args);
  const reply = await callTool(def('read_pages'), input);
  assert.equal(reply.isError, undefined, reply.content[0].text);
  return reply.structuredContent;
};

test('batch reports comment acquisition independently of preview clipping', async t => {
  const url = 'https://www.v2ex.com/t/1174064';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async u => {
    calls.push(String(u));
    return Response.json(String(u).includes('topics/') ? [{ title:'Topic', content:'正文'.repeat(500), replies:2 }]
      : [{ id:1, content:'评论'.repeat(900) }]);
  });
  const post = await batch({urls:[url]});
  assert.equal(post.results[0].discussion.coverage, 'post_only');
  assert.equal(calls.length, 1);
  const clipped = await batch({urls:[url], replies:true, maxOutputChars:1000});
  const [row] = clipped.results;
  assert.equal(clipped.responseTruncated, true);
  assert.equal(row.responseTruncated, true);
  assert.deepEqual(row.discussion, {expected:2,returned:1,coverage:'partial'});
  assert.equal(row.attempts[0].extractor, 'v2ex');
  const snapshot = await callTool(def('read_output'), {id:clipped.continuation.id,offset:0,maxOutputChars:10000});
  const full = JSON.parse(snapshot.structuredContent.text).results[0];
  assert.ok(full.text.endsWith('评论'.repeat(900)));
  assert.ok(full.attempts[0].ok);
  const sliced=await batch({urls:[url],replies:true,maxChars:1000});
  const args=sliced.results[0].sourceContinuation.arguments;
  assert.match(args.sourceVersion,/^v2ex:/u);
  const resumed=await callTool(def('fetch'),def('fetch').input.parse(args));
  assert.equal(sliced.results[0].text+resumed.structuredContent.text,full.text);
});

test('Reddit batch marks unexpanded comments and a source cursor resumes the exact text', async t => {
  const url = 'https://www.reddit.com/r/example/comments/ab123/example/';
  const content = '🌙月亮'.repeat(900);
  t.mock.method(globalThis, 'fetch', async () => Response.json([
    {data:{children:[{data:{title:'Thread',selftext:'Main post',num_comments:3}}]}},
    {data:{children:[{kind:'t1',data:{body:content}},{kind:'more',data:{}}]}},
  ]));
  const [row] = (await batch({urls:[url],replies:true,maxChars:1000})).results;
  assert.deepEqual(row.discussion,{expected:3,returned:1,coverage:'partial'});
  const cursor = row.sourceContinuation;
  assert.equal(cursor.tool,'nue_mcp_fetch');
  assert.equal(cursor.arguments.replies,true);
  const rest = await callTool(def('fetch'),def('fetch').input.parse(cursor.arguments));
  assert.equal(row.text+rest.structuredContent.text,'Thread\n\nMain post\n\n'+content);
});

test('automatic reads honor the anonymous Exa reader Retry-After and resume after expiry', async t => {
  const {webFetch} = await import('../lib/fetch.mjs');
  let clock = Date.now(), exa = 0;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async u => {
    if (String(u).startsWith('https://mcp.exa.ai')) {
      exa++;
      return new Response('quota', {status:429,headers:{'retry-after':'10'}});
    }
    if (String(u).startsWith('https://r.jina.ai')) return new Response('A verified public article. '.repeat(60));
    return new Response('Service unavailable',{status:503});
  });
  const read = n => webFetch('https://docs' + n + '.example.org/page');
  await read(1);
  const second = await read(2);
  assert.equal(exa,1);
  assert.ok(second.attempts.some(a=>a.extractor==='exa' && a.skipped));
  clock+=10001;
  await read(3);
  assert.equal(exa,2);
});

test('source continuation rejects changed content even if only its later part changed', async t => {
  let body = 'Read this content. '.repeat(200);
  const url = 'https://docs.example.org/change';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {headers:{'content-type':'text/plain'}}));
  const [row] = (await batch({urls:[url],reader:'direct',maxChars:1000})).results;
  const next = () => callTool(def('fetch'),def('fetch').input.parse(row.sourceContinuation.arguments));
  assert.equal(row.text + (await next()).structuredContent.text, body.trim());
  body += 'The origin has now been revised.';
  const changed = await next();
  assert.equal(changed.isError,true);
  assert.match(changed.content[0].text,/SOURCE_CHANGED/);
});

test('an Fx source cursor cannot silently resume in the generic reader', async t => {
  const id='1234567890123456789', url='https://x.com/example/status/'+id;
  let down=false, generic=0;
  t.mock.method(globalThis, 'fetch', async u => {
    if (String(u).startsWith('https://api.fxtwitter.com')) return down
      ? new Response('no upstream',{status:503})
      : Response.json({status:{id, text:'A long post! '.repeat(180),author:{name:'Example',screen_name:'example'}}});
    generic++;
    return new Response('A different rendering. '.repeat(180),{headers:{'content-type':'text/plain'}});
  });
  const [row]=(await batch({urls:[url],maxChars:1000})).results;
  assert.equal(row.reader,'fxtwitter');
  down=true;
  const resume=await callTool(def('fetch'),def('fetch').input.parse(row.sourceContinuation.arguments));
  assert.equal(resume.isError,true);
  assert.equal(generic,0);
});

test('query-based X batches expose a usable upstream reply URL independent of passages', async t => {
  const id='1234567890123456789', url='https://api.fxtwitter.com/2/conversation/'+id+'?ranking_mode=recency';
  const post=(id,text)=>({id,text,author:{name:'Example',screen_name:'example'}});
  const cursor='opaque+/=';
  t.mock.method(globalThis,'fetch',async u=>{
    const next=new URL(u);
    assert.equal(next.searchParams.get('ranking_mode'),'recency');
    const second=next.searchParams.get('cursor')===cursor;
    return Response.json({status:post(id,'A root post.'),replies:[post(second?'36':'35',second?'Second matching reply.':'First matching reply.')],
      ...(!second && {cursor:{bottom:cursor}})});
  });
  const [first]=(await batch({urls:[url],replies:true,query:'matching reply'})).results;
  assert.equal(first.discussion.coverage,'more_available');
  assert.equal(new URL(first.discussion.nextPageUrl).searchParams.get('cursor'),cursor);
  const [second]=(await batch({urls:[first.discussion.nextPageUrl],query:'matching reply'})).results;
  assert.equal(second.discussion.coverage,'provider_exhausted');
  assert.ok(second.passages.some(p=>p.text.includes('Second matching reply')));
});

test('V2EX replies timeout preserves the verified topic but caller cancellation propagates', async t=>{
  const url='https://www.v2ex.com/t/1174064';
  const {webFetch}=await import('../lib/fetch.mjs');
  let entered;
  t.mock.method(globalThis,'fetch',async (u,init)=>{
    if(String(u).includes('topics/show')) return Response.json([{title:'Verified topic',content:'Topic body.',replies:2}]);
    assert.ok(String(u).includes('replies/show'));
    entered?.();
    return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));
  });
  const opt={reader:'v2ex',replies:true,perExtractorMs:2000};
  const topic=await webFetch(url,opt);
  assert.match(topic.text,/Topic body/);
  assert.deepEqual(topic.discussion,{expected:2,returned:0,coverage:'partial',partialReason:'reply_endpoint_timeout'});
  const controller=new AbortController();
  const started=new Promise(resolve=>{entered=resolve;});
  const cancelled=webFetch(url,opt,controller.signal);
  await started;
  controller.abort();
  await assert.rejects(cancelled,e=>e.code==='ABORTED');
});

test('batch previews distinguish omitted output from source truncation at both budgets', async t=>{
  const {budgetOutput}=await import('../lib/output-budget.mjs');
  const {NEARBY_EVIDENCE}=await import('../lib/passages.mjs');
  const row={url:'https://example.org/page',reader:'direct',truncated:false,attempts:[{extractor:'direct',ok:true}],
    passages:[{start:0,end:40,text:'a'.repeat(40)}]};
  row[NEARBY_EVIDENCE]=[{start:50,end:3050,text:'z'.repeat(3000)}];
  const first=await budgetOutput({results:[row]}, {maxOutputChars:1398},undefined,'read_pages');
  assert.ok(first.continuation);
  assert.equal(first.responseTruncated,true);
  const value={results:[{url:row.url,text:'lorem '.repeat(500),truncated:false,attempts:row.attempts}]};
  const compact=await budgetOutput(value,{maxOutputChars:1000},undefined,'read_pages');
  assert.equal(compact.responseTruncated,true);
  assert.equal(compact.results[0].responseTruncated,true);
  assert.equal(compact.results[0].truncated,false);
});

test('Exa source continuation checks the delivered prefix while allowing its indexed window to grow', async t => {
  const url='https://docs.example.org/indexed';
  let content='abcdefghijklm'.repeat(300);
  const sizes=[];
  t.mock.method(globalThis,'fetch',async (u,options)=>{
    assert.match(String(u),/^https:\/\/mcp\.exa\.ai/);
    const {maxCharacters}=JSON.parse(options.body).params.arguments;
    sizes.push(maxCharacters);
    return Response.json({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:content.slice(0,maxCharacters)}]}});
  });
  const call = args=>callTool(def('fetch'),def('fetch').input.parse(args));
  const first=(await call({url,reader:'exa',maxChars:1000})).structuredContent;
  const next=first.metadata.sourceContinuation.arguments;
  const second=await call({...next,maxChars:1500});
  assert.equal(second.isError,undefined,second.content[0].text);
  assert.equal(first.text+second.structuredContent.text,content.slice(0,2500));
  assert.ok(sizes[1]>sizes[0]);
  content='X'+content.slice(1);
  const changed=await call(next);
  assert.equal(changed.isError,true);
  assert.match(changed.content[0].text,/SOURCE_CHANGED/);
});
