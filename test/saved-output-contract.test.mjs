import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/worker.mjs';

async function surface(t, mode) {
  const c = new Client({ name: 'saved-output-contract', version: '1' });
  t.after(() => c.close());
  await c.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp'), {
    requestInit: { headers: { authorization: 'Bearer example-test-token' } },
    fetch: (input, init) => worker.fetch(new Request(input, init), { ...(mode !== undefined && { NUE_TOOLSET: mode }), MCP_AUTH_TOKEN: 'example-test-token' }),
  }));
  await c.listTools(); // validate tool results against the advertised output schemas
  return async (name, args) => {
    const reply = await c.callTool({ name: 'nue_mcp_' + name, arguments: args });
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
    return reply.structuredContent;
  };
}

test('a saved URL-only batch is searchable within the actual body window, without any refetch', async t => {
  const a = 'https://docs.example.org/first', b = 'https://docs.example.org/second';
  const phrase = '库存状态';
  const saved = '前言。'.repeat(640) + '🌙' + phrase + '已更新。[介绍](https://vendor.example/hidden-target)。';
  const bodies = new Map([[a, saved + '附录。'.repeat(1700) + '远端尚未读取。'], [b, '另一个来源：' + phrase + '。']]);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(bodies.has(String(url)), 'lookup must use only the requested pages');
    requests++;
    return new Response(bodies.get(String(url)), { headers: { 'content-type': 'text/plain;charset=utf-8' } });
  });
  const call = await surface(t, 'full');
  const page = await call('read_pages', { urls: [a, b], maxUtf8Bytes: 1100 });
  const id = page.continuation.id;
  const snapshot = JSON.parse((await call('read_output', { id })).text);
  assert.ok(snapshot.results[0].truncated);
  assert.ok(snapshot.results[0].text.includes(phrase));
  const { matches, moreMatches } = await call('read_output', { id, find: phrase });
  assert.deepEqual(matches.map(m => m.url), [a, b]);
  assert.equal(moreMatches, false);
  for (const m of matches) {
    const text = snapshot.results.find(r => r.url === m.url).text;
    assert.equal(m.matchStart, text.indexOf(phrase));
    assert.equal(text.slice(m.matchStart, m.matchEnd), phrase);
    assert.equal(text.slice(m.start, m.end), m.text);
  }
  assert.deepEqual((await call('read_output', { id, find: phrase, sourceUrl: b })).matches, [matches[1]]);
  for (const find of ['hidden-target', '远端尚未读取', 'docs.example.org'])
    assert.deepEqual((await call('read_output', { id, find })).matches, []);
  assert.equal(requests, 2);
});

test('searching a URL returns intact Unicode and reuses the already-read tail across default and legacy toolset configs', async t => {
  const url = 'https://docs.example.org/almanac';
  const body = '汉'.repeat(799) + '🌙附注：这句已有原文。';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), url);
    requests++;
    return new Response(body, { headers: { 'content-type': 'text/plain;charset=utf-8' } });
  });
  for (const mode of [undefined, 'full', 'lite']) {
    const call = await surface(t, mode);
    const before = requests;
    const result = await call('search', { query: url });
    assert.equal(result.results[0].snippet, '汉'.repeat(799));
    assert.equal(result.continuation?.tool, 'nue_mcp_read_output');
    const saved = await call('read_output', { id: result.continuation.id });
    assert.equal(JSON.parse(saved.text).results[0].snippet, body);
    assert.equal(requests, before + 1);
  }
});

test('shrinking search_web output retains the same fetched excerpt and never implies the full page was read', async t => {
  const url = 'https://docs.example.org/long';
  let body = '🌙'.repeat(760);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), url);
    requests++;
    return new Response(body, { headers: { 'content-type': 'text/plain;charset=utf-8' } });
  });
  const call = await surface(t, 'full');
  const limited = await call('search_web', { query: url, maxUtf8Bytes: 1000 });
  assert.equal(limited.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(limited)) <= 1000);
  const { id } = limited.continuation;
  let serialized = '', offset = 0;
  do {
    const page = await call('read_output', { id, offset, maxUtf8Bytes: 1000 });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1000);
    assert.equal(page.offset, serialized.length);
    serialized += page.text;
    offset = page.nextOffset;
  } while (offset !== undefined);
  const result = JSON.parse(serialized).results[0];
  assert.equal(result.snippet, body.slice(0, 1200));
  assert.equal(result.excerptTruncated, true);
  assert.equal(requests, 1);
  body = '短页面。';
  const short = await call('search_web', { query: url });
  assert.equal(short.results[0].snippet, body);
  assert.equal(short.continuation, undefined);
});

test('exact reading and saved search agree on visible URLs and code, not link destinations', async t => {
  const url = 'https://docs.example.org/http-api';
  const visible = 'https://api.example.org/v1/status';
  const inline = 'https://api.example.org/example/inline';
  const fenced = 'https://api.example.org/example/fenced';
  const hidden = 'https://history.example.org/standard';
  const titled = 'https://history.example.org/titled';
  const angled = 'https://history.example.org/angle';
  const balanced = 'https://history.example.org/resource_(old)';
  const text = [
    '🌙 Stable\nSnapshot endpoint: ' + visible,
    '[Old API](' + hidden + ') [Current docs](' + titled + ' "Reference title")',
    '[Release notes](<' + angled + '>) [Prior edition](' + balanced + ')',
    'Inline Markdown example: ' + '\x60[Sample](' + inline + ')\x60',
    '\x60\x60\x60md\n[Sample](' + fenced + ')\n\x60\x60\x60',
    'Detailed usage notes for the documented endpoint. '.repeat(100),
  ].join('\n\n');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), url);
    calls++;
    return new Response(text, { headers: { 'content-type': 'text/plain;charset=utf-8' } });
  });
  const call = await surface(t, 'full');
  const named = await call('read_pages', { urls: [url], reader: 'direct', maxOutputChars: 1000 });
  const { id } = named.continuation;
  const saved = JSON.parse((await call('read_output', { id })).text).results[0].text;
  for (const phrase of [visible, inline, fenced, hidden, titled, angled, balanced]) {
    assert.ok(saved.includes(phrase), phrase);
    const literal = await call('read_pages', { urls: [url], reader: 'direct', query: '"' + phrase + '"' });
    const before = calls;
    const { matches } = await call('read_output', { id, find: phrase, sourceUrl: url });
    assert.equal(calls, before, 'saved search must not fetch any page');
    const isVisible = [visible, inline, fenced].includes(phrase);
    assert.equal(literal.results[0].passages.length, Number(isVisible), phrase);
    assert.equal(matches.length, Number(isVisible), phrase);
    if (isVisible) {
      const [match] = matches;
      assert.equal(literal.results[0].passages[0].queryMatch, 'exact');
      assert.equal(match.matchStart, saved.indexOf(phrase));
      assert.equal(saved.slice(match.matchStart, match.matchEnd), phrase);
    }
  }
  const legacy = await call('read_output', { id, find: 'stable    SNAPSHOT' });
  assert.equal(legacy.matches.length, 1);
  assert.equal(saved.slice(legacy.matches[0].matchStart, legacy.matches[0].matchEnd), 'Stable\nSnapshot');
});
