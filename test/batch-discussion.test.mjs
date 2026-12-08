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
