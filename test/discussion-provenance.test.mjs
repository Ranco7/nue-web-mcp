import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderConversation } from '../lib/fxtwitter.mjs';
import { discussionReader } from '../lib/discussion.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const fxPost = (id, handle, text, parent) => ({
  id, text, author: { screen_name: handle }, url: 'https://x.com/'+handle+'/status/'+id,
  ...(parent && {replying_to:parent}),
});

test('a mid-thread X permalink preserves earlier posts, skips only the selected post, and attributes replies', () => {
  const first = fxPost('101','author','Earlier claim');
  const current = fxPost('102','author','Selected claim',{status:'101'});
  const reply = fxPost('103','visitor','Reply to the earlier claim',{screen_name:'author',status:'101'});
  const meta={kind:'conversation',nextCursor:''};
  for (const thread of [[first,current],[first]]) {
    const text = renderConversation({status:current,thread,replies:[reply]},meta);
    assert.equal(text.split(first.text).length-1,1);
    assert.equal(text.split(current.text).length-1,1);
    assert.ok(text.includes(first.url));
    assert.match(text.split('## 回复')[1],/父推文 101/);
    assert.match(text.split('## 作者连载')[0],/父推文 101/); // parent ID exists even without a handle
    assert.ok(text.includes(reply.url));
  }
});

test('an explicitly unavailable X thread entry is never described as a media-only post', () => {
  const root=fxPost('101','author','Root');
  const text=renderConversation({status:root,thread:[root,{type:'tombstone',id:'102',reason:'deleted'}],replies:[]},{kind:'thread',nextCursor:''});
  assert.match(text,/reason: deleted/);
  assert.doesNotMatch(text,/可能只有媒体/);
});


test('V2EX keeps the real author and reply ID without inventing a parent from @mentions', async () => {
  const page = await discussionReader(new URL('https://www.v2ex.com/t/1174064'),true,
    async url => url.includes('topics/') ? [{title:'Thread',content:'Main',member:{username:'owner'},replies:1}]
      : [{id:17011692,member:{username:'writer'},content:'@someone this is a mention'}]).run();
  assert.deepEqual(page.discussion,{expected:1,returned:1,coverage:'complete'});
  assert.ok(page.text.includes('@owner'));
  assert.ok(page.text.includes('@writer'));
  assert.ok(page.text.includes('https://www.v2ex.com/t/1174064#r_17011692'));
  assert.ok(page.text.endsWith('@someone this is a mention'));
  assert.doesNotMatch(page.text,/↳|parent:/i);
});

const redURL = 'https://www.reddit.com/r/demo/comments/ab123/thread/';
const row = (id,author,body,parent,children=[]) => ({kind:'t1',data:{
  id,author,body,parent_id:parent,permalink:'/r/demo/comments/ab123/thread/'+id+'/',
  replies:{data:{children}},
}});
const listing = (comments,total) => [{data:{children:[{data:{title:'Thread',selftext:'Main',author:'owner',num_comments:total}}]}},
  {data:{children:comments}}];

test('Reddit counts distinct nonempty comments, retains descendants of duplicates, and links the exact reply', async () => {
  const original = row('c01','alice','The claim','t3_ab123');
  const duplicateWithChild = row('c01','alice','The claim','t3_ab123',[row('c02','bob','I disagree','t1_c01')]);
  const page = await discussionReader(new URL(redURL), true, async () =>
    listing([original, duplicateWithChild, row('c03','alice',' ','t3_ab123')],4)).run();
  assert.deepEqual(page.discussion,{expected:4,returned:2,coverage:'partial'});
  assert.equal(page.text.split('The claim').length-1,1);
  assert.ok(page.text.includes('u/owner'));
  assert.ok(page.text.includes('u/alice'));
  assert.ok(page.text.includes('u/bob'));
  assert.ok(page.text.includes(redURL+'c02/'));
  assert.match(page.text,/↳ t1_c01/);
  assert.ok(page.text.endsWith('I disagree'));
});

test('Reddit does not use a different thread or comment as a source permalink', async () => {
  const invalid = [
    'https://other.example/r/demo/comments/ab123/thread/c01/',
    '/r/demo/comments/xyz/thread/c01/', '/r/demo/comments/ab123/thread/c99/',
  ];
  for (const bad of invalid) {
    const comment=row('c01','alice','A comment','t3_ab123');
    comment.data.permalink=bad;
    const page=await discussionReader(new URL(redURL),true,async () => listing([comment],1)).run();
    assert.ok(page.text.includes('c01'));
    assert.ok(!page.text.includes(bad));
  }
});

const tool = (name,args) => {
  const def=getTools('full').find(x=> x.name==='nue_mcp_'+name);
  return callTool(def,def.input.parse(args));
};

test('a V2EX reply link is a round trip with URL alone, not a silent success with only the post', async t => {
  const base='https://www.v2ex.com/t/1174064', reply=base+'#r_17011692';
  const calls=[];
  t.mock.method(globalThis,'fetch', async u => {
    calls.push(String(u));
    return Response.json(String(u).includes('topics/') ? [{title:'Topic',content:'Post body',replies:2}]
      : [{id:17011691,member:{username:'alice'},content:'Other reply'},{id:17011692,member:{username:'bob'},content:'Target quote'}]);
  });
  const normal=(await tool('fetch',{url:base})).structuredContent;
  assert.equal(normal.metadata.discussion.coverage,'post_only');
  assert.equal(calls.length,1);
  const all=(await tool('fetch',{url:base,replies:true})).structuredContent;
  assert.ok(all.text.includes(reply));
  const target=(await tool('read_pages',{urls:[reply]})).structuredContent.results[0];
  assert.equal(target.discussion.coverage,'reply_only');
  assert.equal(target.discussion.returned,1);
  assert.match(target.text,/@bob/);
  assert.match(target.text,/Target quote/);
  assert.doesNotMatch(target.text,/Other reply/);
  const missing=(await tool('fetch',{url:base+'#r_999'})).structuredContent;
  assert.equal(missing.metadata.discussion.coverage,'partial');
  assert.equal(missing.metadata.discussion.partialReason,'target_reply_not_returned');
  assert.doesNotMatch(missing.text,/Target quote/);
});

test('Reddit permalinks fetch a specific comment; unrelated siblings never count as its descendants', async t => {
  const url=redURL+'c01/', child=row('c02','bob','Child comment','t1_c01');
  const root=row('c01','alice','The chosen quote','t3_ab123',[child]);
  const unrelated=row('c09','else','Unrelated comment','t3_ab123');
  t.mock.method(globalThis,'fetch', async u => {
    const api=new URL(u);
    assert.match(api.pathname,/\/comments\/ab123\.json$/);
    assert.equal(api.searchParams.get('context'),'0');
    const id=api.searchParams.get('comment');
    assert.ok(id);
    return Response.json(listing(id==='c01'?[unrelated,root]:[unrelated],82));
  });
  const target=(await tool('fetch',{url})).structuredContent;
  assert.equal(target.metadata.discussion.coverage,'reply_only');
  assert.equal(target.metadata.discussion.returned,1);
  assert.ok(target.text.includes('The chosen quote'));
  assert.doesNotMatch(target.text,/Unrelated comment|Child comment/);
  const shortForm=url.replace('/r/demo/','/');
  assert.match((await tool('fetch',{url:shortForm})).structuredContent.text,/The chosen quote/);
  const expanded=(await tool('read_pages',{urls:[url],replies:true})).structuredContent.results[0];
  assert.equal(expanded.discussion.coverage,'provider_exhausted'); // not all 82 replies of the post
  assert.equal(expanded.discussion.returned,2);
  assert.match(expanded.text,/Child comment/);
  assert.doesNotMatch(expanded.text,/Unrelated comment/);
  const absent=(await tool('fetch',{url:redURL+'c03/'})).structuredContent;
  assert.equal(absent.metadata.discussion.partialReason,'target_reply_not_returned');
  assert.equal(absent.metadata.discussion.returned,0);
  assert.doesNotMatch(absent.text,/Unrelated comment/);
});
