import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webFetch } from '../lib/fetch.mjs';

test('automatic public post fallback does not wait for rejected Fx body cancellation', {timeout:4500}, async t => {
  const id='1234567890123456789';
  const x='https://x.com/example/status/'+id;
  const fx='https://api.fxtwitter.com/2/status/'+id;
  const requested=[];
  let release, abandoned=0, fallbackBeforeBodyRelease, timedRelease=false;
  const cancellation=new Promise(resolve=>{release=resolve;});
  const guard=setTimeout(()=>{timedRelease=true;release();},750);
  t.after(()=>{clearTimeout(guard);release();});
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);
    requested.push(url);
    if(url===fx)return new Response(new ReadableStream({
      cancel(){abandoned++;return cancellation;},
    }),{status:503});
    assert.equal(url,x);
    fallbackBeforeBodyRelease=abandoned===1 && !timedRelease;
    release();
    return new Response('<title>Public post</title><article><p>'+('The public post is still available. '.repeat(20))+'</p></article>',{headers:{'content-type':'text/html'}});
  });
  const result=await webFetch(x,{publicOnly:true,perExtractorMs:2000,maxReaders:1});
  assert.deepEqual(requested,[fx,x]);
  assert.equal(fallbackBeforeBodyRelease,true);
  assert.match(result.text,/public post is still available/);
  assert.deepEqual(result.attempts.map(a=>[a.extractor,a.ok,a.code]),[['fxtwitter',false,'UPSTREAM'],['direct',true,undefined]]);
});

test('an expired Fx cursor restarts from the first page before discarding finishes', {timeout:4500}, async t => {
  const { readConversation, recognizeFxUrl }=await import('../lib/fxtwitter.mjs');
  const id='1234567890123456789';
  const base='https://api.fxtwitter.com/2/conversation/'+id;
  const expired=base+'?cursor=expired';
  const requested=[];
  let release, cancelCalled=false, guardFired=false, restartedBeforeRelease;
  const cancellation=new Promise(resolve=>{release=resolve;});
  const guard=setTimeout(()=>{guardFired=true;release();},500);
  t.after(()=>{clearTimeout(guard);release();});
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);requested.push(url);
    if(url===expired)return new Response(new ReadableStream({
      cancel(){cancelCalled=true;return cancellation;},
    }),{status:404});
    assert.equal(url,base);
    restartedBeforeRelease=cancelCalled&&!guardFired;
    release();
    return Response.json({status:{id,text:'The same root post',author:{name:'Example',screen_name:'example'}},replies:[
      {id:'34',text:'The first public reply',author:{name:'Reply',screen_name:'reply'}},
    ]});
  });
  const page=await readConversation(expired,recognizeFxUrl(expired),{pages:1});
  assert.deepEqual(requested,[expired,base]);
  assert.equal(restartedBeforeRelease,true);
  assert.equal(page.cursorExpired,true);assert.equal(page.replyCount,1);
  assert.match(page.text,/The first public reply/);
});

test('continuation cursor HTTP 404 on page > 0 stops without re-fetching page 0 or re-emitting dead cursors', {timeout:4500}, async t => {
  const { readConversation, recognizeFxUrl }=await import('../lib/fxtwitter.mjs');
  const { callTool, getTools }=await import('../lib/tools.mjs');
  const fetchTool=getTools('full').find(tool=>tool.name==='nue_mcp_fetch');
  const id='1234567890123456789';
  const postUrl='https://x.com/example/status/'+id;
  const base='https://api.fxtwitter.com/2/conversation/'+id;
  const post=(pid,text)=>({id:pid,text,author:{name:'Example',screen_name:'example'}});
  const requested=[];
  let release, cancelCalled=false, guardFired=false;
  const cancellation=new Promise(resolve=>{release=resolve;});
  const guard=setTimeout(()=>{guardFired=true;release();},500);
  t.after(()=>{clearTimeout(guard);release();});

  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);requested.push(url);
    const cur=new URL(url).searchParams.get('cursor');
    if(!cur){
      return Response.json({
        status:post(id,'Root post text.'),
        replies:[post('34','First page reply.')],
        cursor:{bottom:'c1'},
      });
    }
    if(cur==='c1'){
      return Response.json({
        status:post(id,'Root post text.'),
        replies:[post('35','Second page reply.')],
        cursor:{bottom:'c2'},
      });
    }
    assert.equal(cur,'c2');
    return new Response(new ReadableStream({
      cancel(){cancelCalled=true;return cancellation;},
    }),{status:404});
  });

  const walk=await readConversation(base,recognizeFxUrl(base),{pages:3});
  const stoppedBeforeRelease=cancelCalled&&!guardFired;
  release();
  assert.deepEqual(requested,[base,base+'?cursor=c1',base+'?cursor=c2']);
  assert.equal(stoppedBeforeRelease,true);
  assert.equal(walk.pages,2);
  assert.equal(walk.replyCount,2);
  assert.equal(walk.cursorExpired,true);
  assert.equal(walk.cursor,'');
  assert.equal(walk.nextPageUrl,undefined);
  assert.equal(walk.partialReason,undefined);
  assert.match(walk.text,/First page reply\.[\s\S]*Second page reply\./u);
  assert.match(walk.text,/\*\*无法翻页\*\*[\s\S]*原始链接: https:\/\/api\.fxtwitter\.com\/2\/conversation\/1234567890123456789/u);

  // If a second fetch of page 0 would have failed (e.g. 429 rate limit),
  // skipping it avoids both the extra request and masking cursorExpired with a dead cursor.
  const fetchCalls=[];
  let page0Hits=0;
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);fetchCalls.push(url);
    const cur=new URL(url).searchParams.get('cursor');
    if(!cur){
      page0Hits++;
      if(page0Hits>1) return new Response('rate limited',{status:429});
      return Response.json({
        status:post(id,'Root post for rate-limit check. '.repeat(40)),
        replies:[post('34','Captured reply evidence. '.repeat(40))],
        cursor:{bottom:'c_dead'},
      });
    }
    assert.equal(cur,'c_dead');
    return new Response('not found',{status:404});
  });

  const reply=await callTool(fetchTool,{url:postUrl,replies:true,pages:2,maxOutputChars:1000},{fetch:{publicOnly:true}});
  assert.equal(reply.isError,undefined,reply.content[0]?.text);
  assert.deepEqual(fetchCalls,[base,base+'?cursor=c_dead']);
  assert.equal(reply.structuredContent.metadata.cursorExpired,true);
  assert.equal(reply.structuredContent.metadata.partialReason,undefined);
  assert.equal(reply.structuredContent.metadata.replyCoverage,'partial');
  assert.equal(reply.structuredContent.metadata.replyCount,1);
  assert.ok(reply.structuredContent.continuation);

  // Caller abort still propagates on page > 0 HTTP 404.
  const controller=new AbortController();
  let abortedCancel=false;
  t.mock.method(globalThis,'fetch',async input=>{
    const cur=new URL(String(input)).searchParams.get('cursor');
    if(!cur){
      return Response.json({
        status:post(id,'Root post.'),
        replies:[post('34','Reply 1.')],
        cursor:{bottom:'c1'},
      });
    }
    controller.abort(new Error('caller cancelled'));
    return new Response(new ReadableStream({cancel(){abortedCancel=true;}}),{status:404});
  });
  await assert.rejects(
    readConversation(base,recognizeFxUrl(base),{pages:2,callerSignal:controller.signal,bounded:true},controller.signal),
    error=>error.code==='ABORTED',
  );
  assert.equal(abortedCancel,true);
});

test('sourceContinuation resumes identically on page > 0 cursor 404 without re-fetching page 0', {timeout:4500}, async t => {
  const { callTool, getTools }=await import('../lib/tools.mjs');
  const fetchTool=getTools('full').find(tool=>tool.name==='nue_mcp_fetch');
  const id='1234567890123456789';
  const postUrl='https://x.com/example/status/'+id;
  const base='https://api.fxtwitter.com/2/conversation/'+id;
  const post=(pid,text)=>({id:pid,text,author:{name:'Example',screen_name:'example'}});
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=String(input);calls.push(url);
    const cur=new URL(url).searchParams.get('cursor');
    if(!cur){
      return Response.json({
        status:post(id,'Long root body segment. '.repeat(50)),
        replies:[post('34','Long reply segment. '.repeat(50))],
        cursor:{bottom:'c1'},
      });
    }
    return new Response('not found',{status:404});
  });
  const first=await callTool(fetchTool,{url:postUrl,replies:true,pages:2,maxChars:1000},{fetch:{publicOnly:true}});
  assert.equal(first.isError,undefined,first.content[0]?.text);
  assert.equal(first.structuredContent.metadata.cursorExpired,true);
  assert.equal(first.structuredContent.metadata.cursor,'');
  assert.equal(first.structuredContent.metadata.pages,1);
  assert.equal(first.structuredContent.metadata.replyCount,1);
  const nextArgs=first.structuredContent.metadata.sourceContinuation.arguments;
  assert.equal(nextArgs.pages,2);
  assert.equal(nextArgs.replies,true);
  const second=await callTool(fetchTool,{...nextArgs,maxChars:5000},{fetch:{publicOnly:true}});
  assert.equal(second.isError,undefined,second.content[0]?.text);
  assert.match(second.structuredContent.text,/Long reply segment\./u);
  assert.match(second.structuredContent.text,/\*\*无法翻页\*\*/u);
  assert.deepEqual(calls,[base,base+'?cursor=c1',base,base+'?cursor=c1']);
});
