import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/worker.mjs';

const url = 'https://docs.example.org/reader-reference';
const readerHeader = address => '# Reader reference\nURL: ' + address + '\n\n';
const header = readerHeader(url);
const version = (reader, text) => reader + ':' + createHash('sha256').update(text).digest('hex');

// Put a non-BMP character on the public tool's first page boundary.
const originalBody = 'x'.repeat(999 - header.length) + '🌙' +
  ' A frozen reference describes reusable components and distinct page limits.'.repeat(80) + ' End.';
function fixture(t, { urls = [url], initialText = originalBody } = {}) {
  let body = initialText;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input) === 'https://mcp.exa.ai/mcp') {
      const { params } = JSON.parse(init.body);
      assert.equal(params.name, 'web_fetch_exa');
      const [address] = params.arguments.urls;
      assert.equal(params.arguments.urls.length, 1);
      assert.ok(urls.includes(address), 'only fixture URLs');
      const n = params.arguments.maxCharacters;
      requests.push(n);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: readerHeader(address) + body.slice(0, n) },
      ] } });
    }
    assert.equal(String(input), url, 'no unexpected reader fallback');
    requests.push('direct');
    return new Response(body, { headers: { 'content-type': 'text/plain' } });
  });
  async function call(name, args) {
    const ret = await worker.fetch(new Request('https://worker.example/mcp/test-fixture-token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1,
        params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'test-fixture-token' });
    const result = (await ret.json()).result;
    if (result.isError) throw new Error(result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return { get: (args) => call('fetch', { url, maxChars: 1000, ...args }),
    call, requests, get body() { return body; }, set body(s) { body = s; } };
}

test('an Exa cursor proves the already delivered prefix, never the complete source length', async t => {
  const f = fixture(t);
  const full = header + f.body;
  const a = await f.get({ reader: 'exa' });
  const oa = a.metadata.nextOffset;
  assert.equal(oa, 999);
  assert.equal(a.text, full.slice(0, oa));
  assert.equal(a.metadata.totalChars, undefined);
  assert.equal(a.metadata.observedChars, (header + f.body.slice(0, 1001)).trim().length);
  const ca = a.metadata.sourceContinuation;
  // Old cursor arguments stay usable, with no added wire fields or new hash.
  assert.deepEqual(ca, { tool: 'nue_mcp_fetch',
    arguments: { url, reader: 'exa', offset: oa, sourceVersion: version('exa', full.slice(0, oa)) } });
  const b = await f.get(ca.arguments);
  const ob = b.metadata.nextOffset;
  assert.equal(a.text + b.text, full.slice(0, ob));
  assert.ok(b.text.isWellFormed());
  assert.equal(b.metadata.sourceContinuation.arguments.sourceVersion, version('exa', full.slice(0, ob)));
  assert.equal(b.metadata.observedChars, (header + f.body.slice(0, oa + 1001)).trim().length);
  assert.equal(b.metadata.totalChars, undefined);
  assert.deepEqual(f.requests, [1001, oa + 1001], 'no full-page retry to manufacture a length');

  f.body += ' New unseen suffix.';
  assert.equal((await f.get(ca.arguments)).text, b.text, 'this cursor cannot establish unseen suffix equality');
  f.body = 'Z' + f.body.slice(1);
  await assert.rejects(f.get(ca.arguments), /SOURCE_CHANGED/);
  assert.deepEqual(f.requests, [1001, oa + 1001, oa + 1001, oa + 1001]);
});

test('short or normalized Exa output still has no authoritative EOF; complete direct output keeps its old contract', async t => {
  const f = fixture(t);
  const complete = f.body;
  const a = await f.get({ reader: 'direct' });
  const b = await f.get(a.metadata.sourceContinuation.arguments);
  assert.equal(a.metadata.totalChars, complete.length);
  assert.equal(b.metadata.totalChars, complete.length);
  assert.equal(a.metadata.observedChars, undefined);
  assert.equal(b.metadata.sourceContinuation.arguments.sourceVersion, version('direct', complete));
  f.body += ' New unseen suffix.';
  await assert.rejects(f.get(a.metadata.sourceContinuation.arguments), /SOURCE_CHANGED/);
  f.body = 'A short reference whose reader representation is complete for this response. '.repeat(4).trim();
  const short = await f.get({ reader: 'exa' });
  assert.equal(short.metadata.observedChars, (header + f.body).length);
  assert.equal(short.metadata.totalChars, undefined);
  assert.equal(short.metadata.truncated, false);
  f.body = (('Line with a concise fact.\n\n\n\n\n\u200b').repeat(100) + ' End.');
  const normalized = await f.get({ reader: 'exa' });
  // Removing controls/blank lines may shrink a bounded acquisition below its limit.
  assert.ok(normalized.metadata.observedChars < 1001);
  assert.equal(normalized.metadata.totalChars, undefined);
  assert.equal(normalized.metadata.observedChars, normalized.text.length);
});

test('read_output measures the same immutable serialized response on every offset', async t => {
  const f = fixture(t);
  const a = await f.get({ reader: 'exa', maxOutputChars: 1000, maxUtf8Bytes: 1100 });
  const id = a.continuation.id;
  let offset = 0, raw = '', n = 0;
  do {
    const p = await f.call('read_output', { id, offset, maxOutputChars: 1000, maxUtf8Bytes: 1100 });
    assert.equal(p.totalChars, a.continuation.totalChars);
    assert.ok(JSON.stringify(p).length <= 1000);
    assert.ok(Buffer.byteLength(JSON.stringify(p)) <= 1100);
    raw += p.text;
    offset = p.nextOffset;
    assert.ok(++n < 10);
  } while (offset !== undefined);
  assert.ok(n > 1);
  assert.equal(raw.length, a.continuation.totalChars);
  assert.equal(JSON.parse(raw).metadata.totalChars, undefined);
  assert.equal(JSON.parse(raw).metadata.observedChars, (header + f.body.slice(0, 1001)).trim().length);
  assert.deepEqual(f.requests, [1001]);
});

const continuationUrls = [url, url + '-second', url + '-third'];
const continuationBody = '逐页归档🌙。 A public reference records stable inputs and separate output limits. '.repeat(90);
const limits = [
  { size: x => JSON.stringify(x).length, caps: n => ({ maxOutputChars: n, maxUtf8Bytes: 100000 }) },
  { size: x => Buffer.byteLength(JSON.stringify(x)), caps: n => ({ maxOutputChars: 50000, maxUtf8Bytes: n }) },
];
const oldCursor = ({ tool, arguments: args }) => ({ tool, arguments: args });
function legacyFetchView(page) {
  const { observedChars, sourceContinuation, ...metadata } = page.metadata;
  return { ...page, metadata: { ...metadata, totalChars: observedChars, sourceContinuation: oldCursor(sourceContinuation) } };
}
function legacyBatchView(batch) {
  return { ...batch, results: batch.results.map(row => ({ ...row, sourceContinuation: oldCursor(row.sourceContinuation) })) };
}

test('the Exa continuation contract preserves all three document pages at the former response size', async t => {
  // Remove timing variance from logical output size; byte and character limits
  // differ for this body. No live upstream requests are made.
  t.mock.method(Date, 'now', () => 1796781000000);
  const f = fixture(t, { urls: continuationUrls, initialText: continuationBody });
  const args = { reader: 'exa', urls: continuationUrls, maxChars: 1000 };
  const unrestricted = await f.call('read_pages', args);
  const legacy = legacyBatchView(unrestricted);
  assert.equal(legacy.results.length, 3);
  assert.ok(limits[1].size(legacy) > limits[0].size(legacy));
  for (const { size, caps } of limits) {
    const limit = size(legacy);
    const batch = await f.call('read_pages', { ...args, ...caps(limit) });
    assert.ok(size(batch) <= limit);
    assert.equal(batch.continuation, undefined);
    for (const [index, row] of batch.results.entries()) {
      const text = readerHeader(continuationUrls[index]) + continuationBody;
      const cursor = row.sourceContinuation;
      assert.equal(row.text, text.slice(0, row.nextOffset));
      assert.ok(row.text.isWellFormed());
      assert.deepEqual(cursor, legacy.results[index].sourceContinuation);
      assert.equal(cursor.arguments.sourceVersion, version('exa', row.text));
      const follow = await f.get(cursor.arguments);
      assert.equal(row.text + follow.text, text.slice(0, follow.metadata.nextOffset));
      assert.equal(follow.metadata.totalChars, undefined);
    }
  }
  // Mutation strictly in the unread suffix does not invalidate an Exa cursor.
  const next = legacy.results[2].sourceContinuation.arguments;
  const part = continuationBody.indexOf('public', next.offset - readerHeader(next.url).length + 20);
  assert.ok(part >= 0);
  f.body = continuationBody.slice(0, part) + 'Z' + continuationBody.slice(part + 1);
  const follow = await f.get(next);
  assert.ok(follow.text.includes('Z'));
  f.body = 'X' + f.body.slice(1);
  await assert.rejects(f.get(next), /SOURCE_CHANGED/);
  assert.equal(f.requests.length, 17, 'one acquisition per fetch or batch item');
});

test('an Exa window and its source cursor still fit when the old response had ten units of room', async t => {
  t.mock.method(Date, 'now', () => 1796781000000);
  const f = fixture(t, { initialText: continuationBody });
  const original = await f.get({ reader: 'exa' });
  const legacy = legacyFetchView(original);
  for (const { size, caps } of limits) {
    const limit = size(legacy) + 10;
    const page = await f.get({ reader: 'exa', ...caps(limit) });
    assert.ok(size(page) <= limit);
    assert.equal(page.continuation, undefined);
    assert.equal(page.text, original.text);
    assert.deepEqual(page.metadata.sourceContinuation, legacy.metadata.sourceContinuation);
    assert.equal(page.metadata.totalChars, undefined);
    assert.equal(page.metadata.observedChars, original.metadata.observedChars);
  }
  assert.equal(f.requests.length, 3);
});

test('on the exact Exa budget cliff, keep text and cursor before the optional acquired length', async t => {
  t.mock.method(Date, 'now', () => 1796781000000);
  const f = fixture(t, { initialText: continuationBody });
  const original = await f.get({ reader: 'exa' });
  const legacy = legacyFetchView(original);
  for (const { size, caps } of limits) {
    const oldBudget = size(legacy);
    assert.equal(size(original), oldBudget + 3);
    for (const delta of [-1, 0, 2, 3]) {
      const limit = oldBudget + delta;
      const page = await f.get({ reader: 'exa', ...caps(limit) });
      assert.ok(size(page) <= limit);
      assert.equal(page.continuation, undefined);
      assert.equal(page.text, original.text);
      assert.equal(page.metadata.nextOffset, original.metadata.nextOffset);
      assert.deepEqual(page.metadata.sourceContinuation, legacy.metadata.sourceContinuation);
      assert.equal(page.metadata.totalChars, undefined);
      assert.equal(page.metadata.observedChars, delta === 3 ? original.metadata.observedChars : undefined);
    }
  }
  assert.equal(f.requests.length, 9, 'no refetch to fit diagnostic metadata');
});
