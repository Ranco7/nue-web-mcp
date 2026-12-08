import assert from 'node:assert/strict';
import {test} from 'node:test';
import {recognizeFxUrl, parseFxPayload, renderTweet} from '../lib/fxtwitter.mjs';

test('recognizes equivalent FxTwitter URL forms', () => {
  for (const url of [
    'https://api.fxtwitter.com/example/status/1234567890123456789',
    'https://api.fxtwitter.com/2/status/1234567890123456789',
  ]) {
    assert.equal(recognizeFxUrl(url)?.tweetId, '1234567890123456789');
  }
});

test('extracts a synthetic post without contacting an upstream', () => {
  const parsed = parseFxPayload(JSON.stringify({code: 200, status: {
    id: '1234567890123456789',
    url: 'https://x.com/example/status/1234567890123456789',
    text: 'An example post for the test suite.',
    author: {name: 'Example', screen_name: 'example'},
  }}));
  assert.match(renderTweet(parsed), /An example post for the test suite/);
});

const postId = '1234567890123456789';
const otherId = '2234567890123456789';
const fxOrigin = 'https://api.fxtwitter.com';
const origin = 'https://x.com/example/status/' + postId;
const makePost = (id, text) => ({ id, text, author: { name: 'Example', screen_name: 'example' } });

test('accepts public mirrors, media links and both legacy adapter shapes', async t => {
  const { callTool, getTools } = await import('../lib/tools.mjs');
  const requested = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    requested.push(url);
    if (url.includes('api.vxtwitter.com'))
      return Response.json({ tweetID: postId, text: 'Legacy Vx text', user_name: 'Example', user_screen_name: 'example' });
    if (url.includes('/example/status/'))
      return Response.json({ code: 200, tweet: makePost(postId, 'Legacy Fx text') });
    return Response.json({ code: 200, status: makePost(postId, 'The original post') });
  });
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_fetch');
  for (const [url, expected] of [
    [origin + '/photo/1', /original post/],
    [origin.replace('x.com', 'fixupx.com'), /original post/],
    [origin.replace('x.com', 'api.fxtwitter.com'), /Legacy Fx text/],
    [origin.replace('x.com', 'api.vxtwitter.com'), /Legacy Vx text/],
  ]) {
    const result = await callTool(def, { url }, { fetch: { publicOnly: true } });
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.match(result.structuredContent.text, expected);
    assert.equal(result.structuredContent.metadata.tweetId, postId);
    assert.equal(result.structuredContent.metadata.replyCoverage, 'not_requested');
  }
  assert.deepEqual(requested.slice(0, 2), Array(2).fill(fxOrigin + '/2/status/' + postId));
});

test('post and conversation readers reject unrelated upstream identities', async t => {
  const { readTweet, readConversation } = await import('../lib/fxtwitter.mjs');
  const base = fxOrigin + '/2/conversation/' + postId;
  const cursorRequests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.includes('/status/'))
      return Response.json({ status: makePost(otherId, 'Wrong post') });
    const cursor = url.searchParams.get('cursor');
    cursorRequests.push(cursor);
    if (cursor === 'second') return Response.json({
      status: makePost(postId, 'Requested root'),
      replies: [makePost('34', 'Duplicate'), makePost('35', 'Second reply')],
      cursor: { bottom: 'third' },
    });
    if (cursor === 'third')
      return Response.json({ status: makePost(otherId, 'Wrong root'), replies: [makePost('36', 'Unrelated reply')] });
    return Response.json({
      status: makePost(postId, 'Requested root'),
      replies: [makePost(34, 'First reply')],
      cursor: { bottom: 'second' },
    });
  });
  await assert.rejects(readTweet(fxOrigin + '/2/status/' + postId), /different post ID/);
  const result = await readConversation(base, recognizeFxUrl(base), { pages: 3 });
  assert.deepEqual(cursorRequests, [null, 'second', 'third']);
  assert.equal(result.pages, 2);
  assert.equal(result.replyCount, 2);
  assert.match(result.partialReason, /did not match/);
  assert.doesNotMatch(result.text, /Unrelated reply|Duplicate/);
});

test('compact conversation output preserves reply coverage and an unavailable root', async t => {
  const { callTool, getTools } = await import('../lib/tools.mjs');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: { type: 'tombstone', id: postId, reason: 'deleted' },
    replies: [makePost('34', 'Public reply. '.repeat(250))],
    cursor: { bottom: 'more' },
  }));
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_fetch');
  const result = await callTool(def, { url: origin, replies: true, maxOutputChars: 1000 }, { fetch: { publicOnly: true } });
  const data = result.structuredContent;
  assert.equal(data.metadata.replyCoverage, 'more_available');
  assert.equal(data.metadata.tombstone, true);
  assert.equal(data.metadata.replyCount, 1);
  assert.ok(data.continuation);
  assert.ok(result.content[0].text.length <= 1000);
});

test('automatic reading never accepts mismatched JSON or a sign-in page as a post', async t => {
  const { webFetch } = await import('../lib/fetch.mjs');
  let wrong = true;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith(fxOrigin))
      return wrong ? Response.json({ status: makePost(otherId, 'Wrong post') }) :
        new Response('unavailable', { status: 503 });
    return new Response('<title>Log in to X / X</title><main><p>' + 'Sign in to view posts. '.repeat(30) + '</p></main>',
      { headers: { 'content-type': 'text/html' } });
  });
  const api = fxOrigin + '/2/status/' + postId;
  await assert.rejects(webFetch(api, { publicOnly: true }), error => error.code === 'POST_ID_MISMATCH');
  assert.deepEqual(requests, [api]);
  wrong = false;
  await assert.rejects(webFetch(origin, { publicOnly: true, maxReaders: 1 }), /sign-in page/);
});

test('status reuse expires and skips private responses and tombstones', async t => {
  const { readTweet } = await import('../lib/fxtwitter.mjs');
  const { createSearchCache } = await import('../lib/search-cache.mjs');
  let clock = 0, requests = 0, control = 'max-age=2', deleted = false;
  const cache = createSearchCache(() => clock);
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({ status: deleted ? { type: 'tombstone', id: postId, reason: 'deleted' } : makePost(postId, 'Public') },
      { headers: { 'cache-control': control } });
  });
  const read = () => readTweet(fxOrigin + '/2/status/' + postId, undefined, cache);
  await read(); await read();
  assert.equal(requests, 1);
  clock = 2001; control = 'private';
  await read(); await read();
  assert.equal(requests, 3);
  control = 'max-age=100'; deleted = true;
  assert.ok((await read()).tombstone);
  assert.ok((await read()).tombstone);
  assert.equal(requests, 5);
});
