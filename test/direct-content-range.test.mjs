import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';

const doc = 'https://manual.example.org/guidance', etag = '"publication"';
const sentence = 'Only the official comparative measurements are in this conclusion.';
const query = '"' + sentence + '"';
const teaser = '<main><h1>Public document</h1><p>' + 'Earlier material. 雪🌙 '.repeat(94) + '</p>';
const excerpt = '<h2 id="checked">Checked readings</h2><p>' + sentence + '</p><p>' +
  'Supplementary observations appear in the published records. 語🌙 '.repeat(42) + '</p>' +
  '<h2 id="neighbor">Adjacent report</h2><p>A separate conclusion.</p></main>';
const full = teaser + excerpt;
const region = 'bytes ' + Buffer.byteLength(teaser) + '-' + (Buffer.byteLength(full) - 1) + '/' + Buffer.byteLength(full);
const mime = 'text/html; charset=utf-8';
const limits = n => ({ maxUtf8Bytes: n, maxOutputChars: n });
const fragment = (body = excerpt, header = region, status = 200) =>
  new Response(body, { status, headers: { 'content-type': mime, etag, 'content-range': header, 'cache-control': 'public,max-age=200' } });
const complete = (body = full, status = 200) =>
  new Response(body, { status, headers: { 'content-type': mime, etag, 'cache-control': 'public,max-age=200' } });

async function sdk(t, acquisition) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(!new Headers(init.headers).has('range'));
    requests.push(String(url));
    return acquisition(String(url), init, requests.length);
  });
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'range-evidence-contract', version: '1' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back); await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); });
  return {
    requests,
    async call(name, args, cap = 10000) {
      const response = await client.callTool({ name: 'nue_mcp_' + name, arguments: { ...args, ...limits(cap) } });
      const raw = response.content[0].text;
      assert.ok(Buffer.byteLength(raw) <= cap && raw.length <= cap);
      if (response.isError) return { error: raw };
      assert.deepEqual(response.structuredContent, JSON.parse(raw));
      return response.structuredContent;
    },
  };
}

test('a contradictory final header cannot certify Local Inspect fields, offsets or changes', async t => {
  const head = '<title>Technical file</title><p>Catalog of currently approved official material. 雪🌙</p>';
  const literal = '{"@type":"TechArticle","@id":"#manual","name":"Measured outcome"}';
  const actual = '<p>Published guidance for the referenced procedure.</p><script type="application/ld+json">' + literal + '</script>';
  let response = () => complete(head + actual);
  const f = await sdk(t, () => response());
  const args = { url: doc, engine: 'local', jsonLd: { type: 'TechArticle' },
    schema: { type: 'object', properties: { name: { type: 'string' } } } };
  const source = await f.call('inspect_page', args);
  assert.equal(source.fields.name, 'Measured outcome');
  assert.equal(source.jsonLdSource.start, (head + actual).indexOf(literal));
  for (const header of [
    'bytes ' + Buffer.byteLength(head) + '-1200/*',
    '',
    'bytes 800-12/20',
    'bytes 0-' + (Buffer.byteLength(head + actual) - 1) + '/' + Buffer.byteLength(head + actual),
  ]) {
    response = () => fragment(actual, header);
    const observed = await f.call('inspect_page', { ...args, changes: true, previousText: source.text });
    assert.match(observed.partialSource, /^HTTP 200 with Content-Range/u);
    assert.match(observed.text, /Published guidance/u);
    assert.deepEqual(observed.changes, { status: 'unavailable', reason: 'partial_response', httpStatus: 200 });
    assert.equal(observed.extraction.status, 'unavailable');
    for (const key of ['jsonLdSource', 'fields', 'evidence', 'validator', 'nextOffset'])
      assert.equal(observed[key], undefined, key);
  }
  response = () => complete(head + actual, 203);
  const transformed = await f.call('inspect_page', args);
  assert.equal(transformed.jsonLdSource.start, source.jsonLdSource.start);
  assert.equal(transformed.partialSource, undefined);
  assert.equal(f.requests.length, 6);
});

test('batch evidence and saved evidence find never treat a conflicting header as publisher positioning', async t => {
  const bad = doc + '/slice#checked', good = doc + '/whole#checked';
  const f = await sdk(t, url => url === bad ? fragment() : complete());
  const args = { urls: [bad, good], reader: 'direct', query, maxChars: 1000 };
  const tight = await f.call('read_pages', args, 1000);
  assert.ok(tight.continuation);
  const verified = tight.results.find(row => row.url === good);
  assert.ok(verified.passages.some(p => p.text === sentence));
  const id = tight.continuation.id;
  const notSource = await f.call('read_output', { id, sourceUrl: bad, find: sentence });
  assert.match(notSource.error, /no verified source coordinates.*findArchive/u);
  const global = await f.call('read_output', { id, find: sentence });
  assert.deepEqual(global.matches.map(m => m.url), [good]);
  const saved = await f.call('read_output', { id, findArchive: sentence });
  assert.ok(saved.archiveMatch);
  const archived = JSON.parse((await f.call('read_output', { id })).text);
  const [obs] = archived.results;
  assert.match(obs.partialSource, /^HTTP 200 with Content-Range/u);
  assert.ok(obs.text.includes(sentence));
  assert.equal(obs.passages, undefined);
  assert.equal(obs.passageScope, undefined);
  assert.equal(obs.sourceContinuation, undefined);
  assert.deepEqual(f.requests, [bad, good]);
});

test('only a final whole response primes same-document reuse or verifies a Fetch cursor', async t => {
  const redirected = doc + '/direct', a = redirected + '#checked', b = redirected + '#neighbor';
  const f = await sdk(t, (_url, _init, n) => n === 1 ? fragment() : n === 4 ? fragment(full) : complete());
  const filled = await f.call('read_pages', { urls: [a, b], reader: 'direct', query });
  assert.match(filled.results[0].partialSource, /^HTTP 200 with Content-Range/u);
  assert.equal(filled.results[1].partialSource, undefined);
  assert.equal(filled.results[1].attempts[0].reusedDocument, undefined);
  assert.deepEqual(f.requests, [a, b]);
  const first = await f.call('fetch', { url: redirected, reader: 'direct', format: 'raw', maxChars: 1000 });
  const cursor = first.metadata.sourceContinuation.arguments;
  const rejected = await f.call('fetch', { ...cursor, maxChars: 1000 });
  assert.match(rejected.error, /PARTIAL_RESPONSE:.*HTTP 200 with Content-Range.*offset or version/u);
  const valid = await f.call('fetch', { ...cursor, maxChars: 1000 });
  assert.ok(valid.metadata.sourceContinuation);
  assert.equal(f.requests.length, 5);
});
