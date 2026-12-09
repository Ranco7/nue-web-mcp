import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceSnapshot } from '../lib/output-budget.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const capacity = 8 * 1024 * 1024; // In-process snapshot retention is in UTF-16 units.
const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
const tools = getTools('full');
const call = (name, args) => callTool(tools.find(tool => tool.name === 'nue_mcp_' + name), args);

test('an optional Inspect comparison note cannot evict a readable local archive', async t => {
  assert.equal(globalThis.caches?.default, undefined); // No secondary lookup can conceal an eviction.
  const url = 'https://example.org/docs';
  const etag = '"' + 'é'.repeat(435) + '"';
  const args = { url, engine: 'local', previousValidator: { url, etag, preferMarkdown: false } };
  const get = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(input, url);
    assert.equal(init.headers['if-none-match'], etag);
    return new Response(null, { status: 304 });
  });
  const base = await call('inspect_page', args);
  assert.equal(base.isError, undefined, base.content[0].text);
  const primaryLength = base.content[0].text.length;
  assert.ok(primaryLength < 1000 && Buffer.byteLength(base.content[0].text) > 1000);
  const olderText = '此前仍可读取的记录🌙。';
  const growth = ',"textCompared":false'.length;
  for (const room of [growth, growth - 1, 0, -1]) {
    // Reset retention through normal eviction, then place the older archive
    // first. The primary response can retain it unless room is negative.
    await sourceSnapshot('x'.repeat(capacity));
    const older = await sourceSnapshot(olderText);
    await sourceSnapshot('x'.repeat(capacity - older.totalChars - primaryLength - room));
    const out = await call('inspect_page', { ...args, ...caps, previousText: '' });
    assert.equal(out.isError, undefined, out.content[0].text);
    const { continuation, changes } = out.structuredContent;
    assert.equal(changes.textCompared, false); // First-screen slack is independent of retention slack.
    assert.equal(continuation.expiresInSeconds, 600);

    const previous = await call('read_output', { id: older.id });
    if (room < 0) { // A necessary primary archive still uses the old eviction policy.
      assert.equal(previous.isError, true);
      assert.match(previous.content[0].text, /OUTPUT_EXPIRED/u);
    } else {
      assert.equal(previous.isError, undefined, previous.content[0].text);
      assert.equal(previous.structuredContent.text, olderText);
    }

    let raw = '', offset = 0;
    do {
      const part = await call('read_output', { id: continuation.id, offset, ...caps });
      assert.equal(part.isError, undefined, part.content[0].text);
      raw += part.structuredContent.text;
      offset = part.structuredContent.nextOffset;
    } while (offset !== undefined);
    const appended = room >= growth;
    assert.equal(raw.length, continuation.totalChars);
    assert.equal(raw.length, primaryLength + (appended ? growth : 0));
    const saved = JSON.parse(raw);
    assert.equal(saved.changes.textCompared, appended ? false : undefined);
    assert.deepEqual(saved.validator, base.structuredContent.validator);
    assert.equal(saved.finalUrl, base.structuredContent.finalUrl);
  }
  assert.equal(get.mock.callCount(), 5);
});
