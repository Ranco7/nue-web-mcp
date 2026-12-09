import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jsonSnapshot } from '../lib/output-budget.mjs';
import worker from '../src/worker.mjs';

const url = 'https://docs.example.org/river-reference';
const header = '# Reference\nURL: ' + url + '\n\n';
const body = 'A frozen reference describes a reusable civic source and five limits. '.repeat(2000);

function fixture(t, source = body) {
  let now = 1796781600000;
  t.mock.method(Date, 'now', () => now);
  const writes = [];
  const saved = new Map();
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async put(key, response) {
      const text = await response.text();
      writes.push({ key: key.url, text });
      saved.set(key.url, text);
    },
    async match(key) {
      const text = saved.get(key.url);
      if (text !== undefined) return new Response(text);
    },
  } } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'caches', prior);
    else delete globalThis.caches;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(String(input), 'https://mcp.exa.ai/mcp', 'no reader fallback');
    const { params } = JSON.parse(init.body);
    assert.equal(params.name, 'web_fetch_exa');
    assert.deepEqual(params.arguments.urls, [url]);
    const n = params.arguments.maxCharacters;
    calls.push(n);
    return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
      { type: 'text', text: header + source.slice(0, n) },
    ] } });
  });
  async function call(name, args) {
    const reply = await worker.fetch(new Request('https://worker.example/mcp/offline-fixture', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'offline-fixture' });
    const result = (await reply.json()).result;
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  async function readAll(cursor) {
    let offset = cursor.offset, raw = '', pages = 0;
    do {
      const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1100, maxTokens: 1075 };
      const page = await call('read_output', { id: cursor.id, offset, ...caps });
      fits(page, caps);
      assert.equal(page.offset, offset);
      assert.equal(page.totalChars, cursor.totalChars);
      assert.ok(page.text.length > 0 && page.text.isWellFormed());
      raw += page.text;
      offset = page.nextOffset;
      assert.equal(raw.length, offset ?? cursor.totalChars);
      assert.ok(++pages < 25);
    } while (offset !== undefined);
    assert.ok(pages > 1);
    return raw;
  }
  return {
    get: (args = {}) => call('fetch', { url, reader: 'exa', maxChars: 9473, ...args }),
    readAll, writes, calls, expireMemory: () => { now += 600001; },
  };
}

function fits(value, caps) {
  const raw = JSON.stringify(value);
  assert.ok(raw.length <= (caps.maxOutputChars ?? Infinity));
  assert.ok(Buffer.byteLength(raw) <= Math.min(caps.maxUtf8Bytes ?? Infinity, caps.maxTokens ?? Infinity));
}

function expectations(full) {
  const { observedChars, ...metadata } = full.metadata;
  const primary = { ...full, metadata };
  const old = { ...full, metadata: Object.fromEntries(Object.entries(full.metadata)
    .map(([key, value]) => [key === 'observedChars' ? 'totalChars' : key, value])) };
  return { primary, old };
}

function checkWrite(f, before, visible, saved) {
  assert.equal(f.writes.length, before + 1, 'one save per returned continuation');
  const text = JSON.stringify(saved);
  assert.equal(visible.continuation.totalChars, text.length, 'length belongs to the selected real archive');
  assert.deepEqual(f.writes.at(-1), { key: 'https://mcp-output.invalid/' + visible.continuation.id, text });
}

test('clipped Exa retains the PR7 preview at a real archive decimal boundary', async t => {
  const f = fixture(t);
  const full = await f.get();
  const { primary, old } = expectations(full);
  assert.equal(JSON.stringify(old).length, 9997);
  assert.equal(JSON.stringify(full).length, 10000);
  assert.equal(f.writes.length, 0);
  let last;
  for (const cap of [1000, 1560, 4000, 8000]) {
    for (const caps of [
      { maxOutputChars: cap },
      { maxOutputChars: 9000, maxUtf8Bytes: cap },
      { maxOutputChars: 9000, maxUtf8Bytes: cap + 20, maxTokens: cap },
    ]) {
      const before = f.writes.length;
      last = await f.get(caps);
      fits(last, caps);
      assert.equal(last.text, full.text.slice(0, cap - 345), 'identical to the ASCII PR7 preview');
      assert.equal(last.metadata.sourceContinuation, undefined, 'only the saved-result cursor is in the compact view');
      checkWrite(f, before, last, primary);
    }
  }
  const calls = f.calls.length, writes = f.writes.length;
  // Force the unchanged cursor to reopen its actual stored bytes, without a live fetch.
  f.expireMemory();
  const raw = await f.readAll(last.continuation);
  assert.equal(raw, JSON.stringify(primary));
  const archived = JSON.parse(raw);
  assert.equal(archived.metadata.totalChars, undefined);
  assert.equal(archived.metadata.observedChars, undefined);
  assert.deepEqual(archived.metadata.sourceContinuation, old.metadata.sourceContinuation);
  assert.equal(f.calls.length, calls);
  assert.equal(f.writes.length, writes);
  const resumed = await f.get({ ...archived.metadata.sourceContinuation.arguments, maxChars: 1000 });
  assert.equal(archived.text + resumed.text,
    (header + body).slice(0, resumed.metadata.nextOffset));
  assert.equal(f.calls.length, calls + 1);
});

test('Exa retains the rich snapshot when Unicode slack admits its longer true cursor', async t => {
  // The old 655-unit cut would bisect this scalar. Its visible 654-unit
  // prefix therefore has space for one extra cursor digit without losing text.
  const part = 654 - header.length;
  const f = fixture(t, body.slice(0, part) + '🌙' + body.slice(part + 2));
  const full = await f.get();
  assert.equal(JSON.stringify(full).length, 10000);
  let last;
  for (const caps of [
    { maxOutputChars: 1000 },
    { maxOutputChars: 2000, maxUtf8Bytes: 1000 },
    { maxOutputChars: 2000, maxUtf8Bytes: 1100, maxTokens: 1000 },
  ]) {
    const before = f.writes.length;
    last = await f.get(caps);
    fits(last, caps);
    assert.equal(last.text, full.text.slice(0, 654));
    assert.ok(last.text.isWellFormed());
    checkWrite(f, before, last, full);
  }
  const count = f.calls.length;
  const raw = await f.readAll(last.continuation);
  assert.deepEqual(JSON.parse(raw), full);
  assert.equal(f.calls.length, count);
  assert.equal(f.writes.length, 3);
});

test('an already five-digit PR7 archive keeps the honest observedChars; old saved IDs remain reloadable', async t => {
  const f = fixture(t);
  const maxChars = 9476;
  const full = await f.get({ maxChars });
  const { old } = expectations(full);
  assert.equal(JSON.stringify(old).length, 10000);
  assert.equal(JSON.stringify(full).length, 10003);
  // Model the unchanged bytes of a prior version's cache entry.
  const legacy = await jsonSnapshot(old);
  const before = f.writes.length;
  const caps = { maxOutputChars: 2000, maxUtf8Bytes: 1000 };
  const clipped = await f.get({ maxChars, ...caps });
  fits(clipped, caps);
  assert.equal(clipped.text, full.text.slice(0, 654), 'the PR7 cursor already used five digits');
  checkWrite(f, before, clipped, full);
  assert.notEqual(clipped.continuation.id, legacy.id);

  const calls = f.calls.length;
  f.expireMemory();
  assert.deepEqual(JSON.parse(await f.readAll(legacy)), old);
  const archived = JSON.parse(await f.readAll(clipped.continuation));
  assert.deepEqual(archived, full);
  assert.equal(archived.metadata.totalChars, undefined);
  assert.equal(f.writes.length, 2);
  assert.equal(f.calls.length, calls);
});
