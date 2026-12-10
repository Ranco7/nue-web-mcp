import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { budgetOutput, jsonSnapshot, sourceSnapshot } from '../lib/output-budget.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const capacity = 8 * 1024 * 1024;
const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
const host = 'https://manual.example.org';
const long = host + '/reference/' + 'chapter-with-full-name/'.repeat(51);
const medium = host + '/reference/' + 'section/'.repeat(30);
const short = host + '/doc';
const empty = host + '/empty';
const oldText = '此前归档🌙，应保持可用。';
const doc = 'Project name: Orchid\n\n' + '文档有引号"和反斜线\\，也有 emoji 🌙。\n'.repeat(150);
const schema = {
  type: 'object',
  properties: { name: { type: 'string', title: 'Project name' } },
  required: ['name'],
  additionalProperties: false,
};
const inspectDefinition = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const readDefinition = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');

async function surface(t) {
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'archive-commit-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return (name, args) => client.callTool({ name: 'nue_mcp_' + name, arguments: args });
}
function cache(t, impl = {}) {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const writes = [];
  Object.defineProperty(globalThis, 'caches', { value: { default: {
    match: async () => undefined,
    async put(request, response) {
      writes.push(new URL(request.url).pathname.slice(1));
      return impl.put?.(request, response);
    },
  } }, configurable: true });
  t.after(() => old ? Object.defineProperty(globalThis, 'caches', old) : delete globalThis.caches);
  return writes;
}
async function seed(writes, room = 0) {
  await sourceSnapshot('x'.repeat(capacity));
  const old = await sourceSnapshot(oldText);
  const following = await sourceSnapshot('y'.repeat(capacity - oldText.length - room));
  writes.length = 0;
  return { old, following };
}
function failure(result, reason) {
  assert.equal(result.isError, true, result.content[0]?.text);
  assert.match(result.content[0].text, reason);
  assert.equal(result.structuredContent, undefined);
}
function value(result) {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  return result.structuredContent;
}
async function archive(call, cursor, args = caps) {
  let text = '', offset = 0;
  do {
    const view = value(await call('read_output', { id: cursor.id, offset, ...args }));
    assert.equal(view.offset, text.length);
    assert.equal(view.totalChars, cursor.totalChars);
    assert.ok(view.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(view)) <= args.maxUtf8Bytes);
    text += view.text;
    offset = view.nextOffset;
  } while (offset !== undefined);
  assert.equal(text.length, cursor.totalChars);
  return text;
}
const sourceResponse = (body = doc, type = 'text/plain; charset=utf-8') =>
  new Response(body, { headers: { 'content-type': type } });

test('SDK: the same 1000-byte long URL error must not save JSON or Inspect source archives', async t => {
  const writes = cache(t);
  const fetch = t.mock.method(globalThis, 'fetch', async url => url === empty
    ? sourceResponse('<html><head><title>Document</title></head><body></body></html>', 'text/html')
    : sourceResponse());
  const call = await surface(t);
  const { old } = await seed(writes);
  const inspect = (url, more = {}) => call('inspect_page', { url, engine: 'local', ...caps, ...more });
  failure(await inspect(empty, { preferMarkdown: true }), /^EMPTY:/);
  failure(await inspect(long, { preferMarkdown: true }), /^BUDGET_TOO_SMALL:/);
  failure(await inspect(long, { schema }), /^BUDGET_TOO_SMALL:/);
  assert.deepEqual(writes, []);
  assert.equal(await archive(call, old), oldText);

  // A real successful response with no archive cursor also doesn't write.
  assert.equal(value(await inspect(short, { maxOutputChars: 10000, maxUtf8Bytes: 10000, maxTokens: 10000 })).continuation, undefined);
  assert.deepEqual(writes, []);
  assert.equal(await archive(call, old), oldText);
  assert.equal(fetch.mock.callCount(), 4);

  const success = value(await inspect(short));
  assert.deepEqual(writes, [success.continuation.id]);
  failure(await call('read_output', { id: old.id, ...caps }), /^OUTPUT_EXPIRED:/);
  const saved = JSON.parse(await archive(call, success.continuation));
  assert.equal(saved.text, doc);
  assert.equal(saved.url, short);
  assert.equal(saved.finalUrl, short);
  assert.equal(fetch.mock.callCount(), 5);
});

test('SDK: a compact Inspect archive keeps the source cursor that is visible only after continuation', async t => {
  const writes = cache(t);
  t.mock.method(globalThis, 'fetch', async () => sourceResponse());
  const call = await surface(t);
  const { old } = await seed(writes, 10000);
  const reply = value(await call('inspect_page', { url: medium, engine: 'local', schema, ...caps }));
  assert.ok(reply.continuation);
  assert.equal(reply.extraction?.source, undefined, 'only the saved JSON carries this source reference');
  const saved = JSON.parse(await archive(call, reply.continuation));
  assert.equal(saved.text, doc);
  assert.equal(saved.fields.name, 'Orchid');
  assert.equal(saved.text.slice(saved.evidence[0].start, saved.evidence[0].end), saved.evidence[0].quote);
  const source = saved.extraction.source;
  assert.deepEqual(writes, [source.id, reply.continuation.id]);
  assert.equal(await archive(call, source), doc);
  const found = value(await call('read_output', { id: source.id, find: 'Orchid', sourceUrl: medium, ...caps }));
  assert.equal(found.matches[0].url, medium);
  assert.equal(await archive(call, old), oldText);

  const inline = value(await call('inspect_page', { url: short, engine: 'local', schema, maxChars: 1000 }));
  assert.equal(inline.continuation, undefined);
  assert.ok(inline.extraction.source);
  assert.equal(await archive(call, inline.extraction.source), doc);
  assert.equal(writes.at(-1), inline.extraction.source.id);
});

test('SDK: an oversized optional Inspect source cannot suppress a usable primary archive', async t => {
  const writes = cache(t);
  const prefix = 'Project name: Orchid\n';
  const docAt = size => prefix + ' '.repeat(size - prefix.length - 1) + 'X';
  let body = docAt(capacity - 64);
  t.mock.method(globalThis, 'fetch', async () => sourceResponse(body));
  const call = await surface(t);
  const { old } = await seed(writes, 16000);
  const req = { url: short, engine: 'local', schema, maxChars: 1000 };
  const fetchClipped = () => call('inspect_page', { ...req, ...caps });
  const reply = value(await fetchClipped());
  assert.ok(reply.continuation);
  assert.equal(reply.extraction?.source, undefined);
  assert.deepEqual(writes, [reply.continuation.id]);
  const main = JSON.parse(await archive(call, reply.continuation));
  assert.deepEqual(main.fields, { name: 'Orchid' });
  assert.equal(main.text, body.slice(0, 1000));
  assert.equal(main.nextOffset, 1000);
  assert.equal(main.extraction.source, undefined, 'no dangling source in the primary archive');
  assert.equal(await archive(call, old), oldText);

  // Determine the true put budget from an equivalent inline view. Its exact
  // logical serialization is also the archive payload before any projection.
  body = docAt(capacity - 16000);
  const inline = async () => call('inspect_page', req);
  let raw = (await inline()).content[0].text;
  body = docAt(capacity - raw.length);
  raw = (await inline()).content[0].text;
  assert.equal(body.length + raw.length, capacity);
  writes.length = 0;
  const exact = value(await fetchClipped());
  const exactJson = JSON.parse(await archive(call, exact.continuation));
  assert.deepEqual(writes, [exactJson.extraction.source.id, exact.continuation.id]);
  assert.equal(exactJson.extraction.source.totalChars + exact.continuation.totalChars, capacity);
  const endOfSource = value(await call('read_output', {
    id: exactJson.extraction.source.id, offset: body.length - 5, ...caps,
  }));
  assert.equal(endOfSource.text, body.slice(-5));

  body = docAt(body.length + 1);
  writes.length = 0;
  const over = value(await fetchClipped());
  const overJson = JSON.parse(await archive(call, over.continuation));
  assert.deepEqual(writes, [over.continuation.id]);
  assert.equal(overJson.extraction.source, undefined);
  assert.equal(overJson.nextOffset, exactJson.nextOffset);
  assert.equal(overJson.text, exactJson.text);
});

test('discard staged but unreachable, failed, cancelled and invalid replies without touching old IDs', async t => {
  const writes = cache(t);
  const { old } = await seed(writes);
  const valid = { url: short, text: 'Small', retrievedAt: '2026-12-10T09:00:00.000Z', warnings: [] };
  const call = (name, args) => callTool(readDefinition, args);
  const end = new AbortController();
  const planned = [];
  for (const variant of ['inline', 'previous-cursor', 'throw', 'abort', 'schema']) {
    const def = { ...inspectDefinition, async run(args) {
      const next = await jsonSnapshot({ text: 'New archive body.' }, undefined, undefined, args);
      planned.push(next.id);
      switch (variant) {
        case 'inline': return valid;
        case 'previous-cursor': return { ...valid, continuation: old };
        case 'throw': throw Error('Fixture failed after generating a cursor');
        case 'abort': end.abort(); return { ...valid, continuation: next };
        case 'schema': return { ...valid, undeclared: 'Rejected by the published schema', continuation: next };
      }
    } };
    const reply = await callTool(def, caps, {}, variant === 'abort' ? end.signal : undefined);
    if (variant === 'inline') assert.equal(value(reply).continuation, undefined);
    if (variant === 'previous-cursor') assert.equal(value(reply).continuation.id, old.id);
    if (variant === 'throw') failure(reply, /Fixture failed/u);
    if (variant === 'abort') failure(reply, /^ABORTED:/);
    if (variant === 'schema') failure(reply, /Output validation error/u);
    assert.deepEqual(writes, []);
    assert.equal(await archive(call, old), oldText);
  }
  assert.equal(new Set(planned).size, planned.length);
  for (const id of planned) failure(await call('read_output', { id, ...caps }), /^OUTPUT_EXPIRED:/);

  await assert.rejects(budgetOutput({ url: long, text: doc }, caps), /^Error: BUDGET_TOO_SMALL:/);
  assert.deepEqual(writes, []);
  assert.equal(await archive(call, old), oldText);
});

test('commit a source and its owner before re-entrant backing-cache operations; do not strand one on cache failure', async t => {
  const held = Promise.withResolvers(), entered = Promise.withResolvers();
  let lookup, currentGroup, enabled = false;
  const writes = cache(t, { async put(_request, response) {
    if (!enabled) return;
    const raw = await response.text();
    if (!raw.startsWith('{')) return held.promise;
    currentGroup = JSON.parse(raw).extraction.source;
    entered.resolve();
    try {
      lookup = await callTool(readDefinition, { id: currentGroup.id, offset: 14, ...caps });
      throw Error('Fixture backing-cache failure');
    } finally {
      held.resolve();
    }
  } });
  t.mock.method(globalThis, 'fetch', async () => sourceResponse());
  const call = await surface(t);
  const { old } = await seed(writes, 12000);
  enabled = true;
  const storing = call('inspect_page', { url: medium, engine: 'local', schema, ...caps });
  await entered.promise;
  const fail = await call('inspect_page', { url: long, engine: 'local', schema, ...caps });
  failure(fail, /^BUDGET_TOO_SMALL:/);
  const reply = value(await storing);
  assert.ok(value(lookup).text.startsWith(doc.slice(14, 40)));
  assert.deepEqual(writes, [currentGroup.id, reply.continuation.id]);
  assert.equal(await archive(call, old), oldText);
  const archived = JSON.parse(await archive(call, reply.continuation));
  assert.equal(archived.extraction.source.id, currentGroup.id);
  assert.equal(await archive(call, currentGroup), doc);
});

test('independent asynchronous requests never borrow a failed plan; successful writes retain FIFO ordering', async t => {
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  const writes = cache(t);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === long) { started.resolve(); await hold.promise; }
    return sourceResponse();
  });
  const call = await surface(t);
  const { old, following } = await seed(writes);
  const failed = call('inspect_page', { url: long, engine: 'local', schema, ...caps });
  await started.promise;
  const first = value(await call('inspect_page', { url: short, engine: 'local', ...caps }));
  hold.resolve();
  failure(await failed, /^BUDGET_TOO_SMALL:/);
  assert.deepEqual(writes, [first.continuation.id]);
  failure(await call('read_output', { id: old.id, ...caps }), /^OUTPUT_EXPIRED:/);
  // With only oldText's worth of free space, FIFO must evict the independently
  // owned filler too, but must never evict the newly returned smaller record.
  failure(await call('read_output', { id: following.id, ...caps }), /^OUTPUT_EXPIRED:/);
  const second = value(await call('inspect_page', { url: medium, engine: 'local', schema, ...caps }));
  const owner = JSON.parse(await archive(call, second.continuation));
  assert.equal(JSON.parse(await archive(call, first.continuation)).text, doc);
  assert.equal(await archive(call, owner.extraction.source), doc);
  assert.deepEqual(writes, [first.continuation.id, owner.extraction.source.id, second.continuation.id]);
});
