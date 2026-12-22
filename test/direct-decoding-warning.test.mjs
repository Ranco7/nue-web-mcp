import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDocumentText, DIRECT_DECODE_WARNING } from '../lib/text-encoding.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const declared = 'UTF-8 decoding replaced invalid bytes with U+FFFD.';
const fallback = 'UTF-8 fallback replaced invalid bytes with U+FFFD.';
const bad = Buffer.from([0xff]);
const buf = (...parts) => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p));

test('Direct distinguishes lost bytes from literal replacement characters in the selected encoding', () => {
  const across = buf('x'.repeat(65535), '🌙�');
  for (const [bytes, type, complete, expected] of [
    [across, 'text/plain', true, undefined],
    [buf(across, bad), 'text/plain', true, fallback],
    [buf(across, Buffer.from([0xe2, 0x82])), 'text/plain', true, fallback],
    [buf('valid �'), 'text/plain; charset=utf-8', true, undefined],
    [bad, 'text/plain; charset=not-an-encoding', true, fallback],
    [bad, 'text/plain; charset=utf-8', true, declared],
    [buf(Buffer.from([0xef, 0xbb, 0xbf]), bad), 'text/plain; charset=windows-1252', true, declared],
    [bad, 'application/json; charset=windows-1252', true, declared],
    [buf('<meta charset=utf-8><p>', bad, '</p>'), 'text/html', true, declared],
    [bad, 'text/plain; charset=windows-1252', true, undefined],
    [bad, 'text/plain; charset=utf-8', false, undefined],
  ]) {
    const result = decodeDocumentText(bytes, type, type.split(';')[0], complete);
    assert.equal(result[DIRECT_DECODE_WARNING], expected);
  }
});

test('only complete readable Direct text can add the optional warning to an MCP result', async t => {
  const url = 'https://publisher.example/holidays.csv';
  const query = '"2027/5/5,こどもの日"';
  let body = Buffer.concat(Array.from({ length: 31 }, (_, i) => buf('2027/5/' + (i + 1) + ',', bad, '\n')));
  let type = 'text/csv';
  let status = 200, fields = {};
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(body, { status, headers: { 'content-type': type, ...fields } }));
  async function call(name, args) {
    const def = getTools().find(t => t.name === 'nue_mcp_' + name);
    const r = await callTool(def, args);
    assert.equal(r.isError, undefined, r.content[0].text);
    return r.structuredContent;
  }
  async function warnings() {
    const f = await call('fetch', { url, reader: 'direct', maxUtf8Bytes: 1000 });
    const inspect = await call('inspect_page', { url, engine: 'local', maxUtf8Bytes: 1000 });
    const read = await call('read_pages', { urls: [url], query, reader: 'direct', maxUtf8Bytes: 1000 });
    assert.deepEqual(read.results[0].passages ?? [], []);
    return [f.metadata.warning, inspect.warnings.find(s => s === declared || s === fallback), read.results[0].warning];
  }
  assert.deepEqual(await warnings(), [fallback, fallback, fallback]);
  type = 'text/html; charset=utf-8';
  body = buf('<p>A perfectly readable page about holidays for local calendars.</p><script>', bad, '</script>');
  assert.deepEqual(await warnings(), [undefined, undefined, undefined]);
  body = buf('<p>The local calendar of published holidays has some dates and a name that cannot be decoded: ', bad, '</p>');
  assert.deepEqual(await warnings(), [declared, declared, declared]);
  status = 206;
  assert.deepEqual(await warnings(), [undefined, undefined, undefined]);
  status = 200; fields = { 'content-range': 'bytes 0-10/200' };
  assert.deepEqual(await warnings(), [undefined, undefined, undefined]);
});
