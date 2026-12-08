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
