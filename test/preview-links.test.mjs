import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { PREVIEW_LINKS } from '../lib/preview-links.mjs';
import { readOutput, sourceSnapshot } from '../lib/output-budget.mjs';

const url = 'https://manual.example.org/v2/';
const needle = 'manual.example.org/v2/links/';
const prefix = '[Guide](https://' + needle;
const generated = '<a href="links/contents.html">Guide</a>';
function page(link, before = 'a'.repeat(4999 - prefix.length)) {
  return '<main><p>' + before + '</p><p>' + link + '</p><p>Chapter index.</p></main>';
}
async function fixture(t, body) {
  const fetch = t.mock.method(globalThis, 'fetch', async input =>
    new Response(typeof body === 'function' ? body(String(input)) : body,
      { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'preview-link-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  async function call(name, args, cap = 1150) {
    const result = await client.callTool({ name: 'nue_mcp_' + name,
      arguments: { ...args, maxUtf8Bytes: cap, maxOutputChars: cap } });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.ok(Buffer.byteLength(result.content[0].text) <= cap);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return {
    calls: () => fetch.mock.callCount(),
    read: (args, cap) => call('read_pages', { urls: [url], reader: 'direct', ...args }, cap),
    saved: (id, args, cap) => call('read_saved_output', { id, ...args }, cap),
  };
}

test('only a rendered destination loses its evidence status at the right cut', async t => {
  let html;
  const { calls, read, saved } = await fixture(t, () => html);
  let commonPrefix;
  for (const [link, expected] of [[generated, 0], [prefix + 'contents.html;', 1]]) {
    html = page(link);
    for (const maxChars of [5000, 5014]) {
      const { continuation: cursor } = await read({ maxChars });
      const before = calls();
      const raw = (await saved(cursor.id, {}, 15000)).text;
      const [row] = JSON.parse(raw).results;
      assert.equal(row.text.length, maxChars);
      assert.equal(row.nextOffset, maxChars);
      commonPrefix ??= row.text.slice(0, 5000);
      assert.equal(row.text.slice(0, 5000), commonPrefix);
      assert.equal((await saved(cursor.id, { find: needle, sourceUrl: url })).matches.length, expected);
      assert.ok((await saved(cursor.id, { findArchive: needle })).archiveMatch);
      const [label] = (await saved(cursor.id, { find: 'Guide' })).matches;
      assert.equal(row.text.slice(label.matchStart, label.matchEnd), 'Guide');
      assert.equal(calls(), before);
    }
  }
  // Even an authored, fully closed Markdown example can have the same prefix.
  html = page(prefix + 'contents.html)');
  const preview = await read({});
  assert.equal((await saved(preview.continuation.id, { find: needle })).matches.length, 1);
});

test('a literal URL survives in either row order, including a fragment input', async t => {
  const one = url + 'doc#chapter', two = url + 'other';
  const before = '🌙e\u0301 &#40;Alpha&#41; \u200b \r\n' + 'b'.repeat(4900);
  const { calls, read, saved } = await fixture(t, address => address.includes('other')
    ? page('https://' + needle + 'contents.html', before)
    : page(generated, before));
  const whole = (await read({ urls: [one, two], maxChars: 6000 }, 24000)).results;
  const edge = whole[0].text.indexOf(needle) + needle.length;
  assert.ok(edge > 4900);
  for (const urls of [[one, two], [two, one]]) {
    const { continuation: { id } } = await read({ urls, maxChars: edge });
    const n = calls();
    assert.equal((await saved(id, { find: needle, sourceUrl: one })).matches.length, 0);
    const [match] = (await saved(id, { find: needle })).matches;
    assert.equal(match.url, two);
    assert.equal(whole[1].text.slice(match.matchStart, match.matchEnd), needle);
    assert.equal(calls(), n);
  }
});

test('a cold lookup uses the same saved JSON and the same link boundary', async t => {
  const { calls, read, saved } = await fixture(t, page(generated));
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const objects = new Map();
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async put(request, response) { objects.set(request.url, response.clone()); },
    async match(request) { return objects.get(request.url)?.clone(); },
  } } });
  t.after(() => old ? Object.defineProperty(globalThis, 'caches', old) : delete globalThis.caches);
  const { continuation: { id } } = await read({});
  const n = calls();
  assert.equal(objects.size, 1);
  const [object] = objects.values();
  const raw = await object.clone().text();
  assert.equal(raw, (await saved(id, {}, 15000)).text);
  assert.equal(object.headers.get('cache-control'), 'max-age=600');
  const cold = await import('../lib/output-budget.mjs?cold-link');
  assert.equal((await cold.readOutput({ id, find: needle })).matches.length, 0);
  assert.ok((await cold.readOutput({ id, findArchive: needle })).archiveMatch);
  // Old records have no proof; restoring them must not remove literal URLs.
  object.headers.delete('x-nue-preview-link-ends');
  assert.equal((await cold.readOutput({ id })).text, raw);
  assert.equal((await cold.readOutput({ id, find: needle })).matches.length, 1);
  assert.equal(calls(), n);
});

test('link offsets do not displace an unrelated archive or extend its TTL', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { read } = await fixture(t, page(generated));
  const capacity = 8 * 1024 * 1024;
  const { continuation: { id, totalChars } } = await read({});
  await sourceSnapshot('x'.repeat(capacity));
  await assert.rejects(readOutput({ id, find: needle }), /OUTPUT_EXPIRED/u);
  const oldText = 'Earlier 🌙';
  const old = await sourceSnapshot(oldText);
  const filler = await sourceSnapshot('y'.repeat(capacity - oldText.length - totalChars));
  const { continuation: cursor } = await read({});
  assert.equal(cursor.totalChars, totalChars);
  assert.equal((await readOutput({ id: old.id })).text, oldText);
  await sourceSnapshot('z');
  await assert.rejects(readOutput({ id: old.id }), /OUTPUT_EXPIRED/u);
  assert.equal((await readOutput({ id: filler.id })).totalChars, filler.totalChars);
  now += 599999;
  assert.equal((await readOutput({ id: cursor.id, find: needle })).matches.length, 0);
  now++;
  await assert.rejects(readOutput({ id: cursor.id, find: needle }), /OUTPUT_EXPIRED/u);
});

test('the chosen render owns its trace, including a restored navigation wrapper', () => {
  const doc = inner => '<body><div role="navigation"><section><p>Reference page content.</p>' +
    inner + '</section></div><a href="/map">Site map</a></body>';
  for (const [link, synthetic] of [[generated, true], [prefix + 'contents.html;', false]]) {
    const html = doc(link);
    const options = { stripNavigationLandmarks: true };
    const plain = htmlToText(html, url, url, options);
    const traced = htmlToText(html, url, url, { ...options, previewLimit: 5000 });
    assert.equal(plain.text, traced.text);
    assert.ok(plain.text.includes('Reference page content.'));
    const cut = plain.text.slice(0, plain.text.indexOf(needle) + needle.length);
    assert.ok(cut.includes(needle));
    assert.equal(traced[PREVIEW_LINKS].clippedStart(cut), synthetic ? cut.indexOf('](') : undefined);
  }
});

test('the same document can supply a scoped query and a plain preview, in either order', async t => {
  const a = url + '#alpha', b = url + '#beta';
  const html = '<main><h1 id="alpha">Chapter A</h1><p>Alpha evidence. ' + 'a'.repeat(4800) +
    '</p><h1 id="beta">Chapter B</h1>' + generated + '<p>End of chapter.</p></main>';
  const { calls, read, saved } = await fixture(t, html);
  const [whole] = (await read({ urls: [b], maxChars: 6000 }, 15000)).results;
  const maxChars = whole.text.indexOf(needle) + needle.length;
  assert.ok(maxChars > 4800);
  for (const urls of [[a, b], [b, a]]) {
    const old = calls();
    const { continuation: { id } } = await read({ urls, maxChars,
      sourceQueries: [{ url: a, query: '"Alpha evidence"' }] });
    const [match] = (await saved(id, { sourceUrl: a, find: 'Alpha evidence' })).matches;
    assert.equal(match.url, a);
    assert.equal((await saved(id, { sourceUrl: b, find: needle })).matches.length, 0);
    assert.equal(calls() - old, 1);
  }
});

test('code, labels and authored punctuation are searchable in source coordinates', async t => {
  let html;
  const { read, saved } = await fixture(t, () => html);
  for (const literal of [
    '<pre>print("[Guide](https://' + needle + 'contents.html)")</pre>',
    '<a href="links/contents.html">https://' + needle + '</a>',
    '[Guide]&#40;https://' + needle + 'contents.html;',
    '[Guide]\0(https://' + needle + 'contents.html;',
  ]) {
    html = page(literal, '🌙 e\u0301 &#40;x&#41; ' + '文'.repeat(4600));
    const [whole] = (await read({ maxChars: 6000 }, 24000)).results;
    const pos = whole.text.indexOf(needle);
    assert.ok(pos > 4600);
    const { continuation: { id } } = await read({ maxChars: pos + needle.length });
    const hits = (await saved(id, { find: needle })).matches;
    assert.deepEqual(hits.map(m => [m.matchStart, m.matchEnd]), [[pos, pos + needle.length]]);
  }
});

test('a clipped destination cannot change the allocation of unrelated true matches', async t => {
  const host = 'https://docs.example.org/docs/' + 'release-'.repeat(9).slice(0, 65);
  const a = host + 'a', b = host + 'b';
  const href = 'https://archive.example.org/2024/' + 'new-documentation-'.repeat(12) + '/index.html';
  const { calls, read, saved } = await fixture(t, address => address === a
    ? '<main><p>' + '内容'.repeat(550) + '</p><p><a href="' + href + '">Accepted</a></p><p>End</p></main>'
    : '<main><p>Status: Accepted.</p></main>');
  const { continuation: { id } } = await read({ urls: [a, b], maxChars: 1290 }, 1000);
  const before = calls();
  const view = await saved(id, { find: 'Accepted' }, 1000);
  assert.deepEqual(view.matches.map(m => [m.url, m.matchStart, m.matchEnd]), [[a, 1102, 1110], [b, 8, 16]]);
  assert.equal(view.moreMatches, false);
  assert.equal(Buffer.byteLength(JSON.stringify(view)), 858);
  assert.equal((await saved(id, { find: 'new-documentation' }, 1000)).matches.length, 0);
  assert.ok((await saved(id, { findArchive: 'new-documentation' }, 1000)).archiveMatch);
  assert.equal(calls(), before);
});

test('removing an earlier false hit cannot let the next excerpt displace a real hit', async t => {
  const urls = ['a', 'b', 'c'].map(tail => 'https://docs.example.org/docs/' + tail);
  const href = 'https://archive.example.org/Accepted/' + 'd'.repeat(150);
  const { calls, read, saved } = await fixture(t, address => [
    '<main><p>' + 'a'.repeat(1000) + '</p><p><a href="' + href + '/index">Guide</a></p></main>',
    '<main><p>' + '注'.repeat(170) + 'Status: Accepted.' + 'g'.repeat(170) + '</p></main>',
    '<main><p>Status: Accepted.</p></main>',
  ][urls.indexOf(address)]);
  const { continuation: { id } } = await read({ urls, maxChars: 1001 + '[Guide]('.length + href.length }, 1000);
  const before = calls();
  const view = await saved(id, { find: 'Accepted' }, 1000);
  assert.deepEqual(view.matches.map(m => [m.url, m.start, m.end, m.matchStart, m.matchEnd]),
    [[urls[1], 133, 231, 178, 186], [urls[2], 0, 17, 8, 16]]);
  assert.equal(view.moreMatches, false);
  assert.equal(calls(), before);
});

test('freed space admits earlier skipped real matches and reports only real overflow', async t => {
  const target = 'https://archive.example.org/Accepted/' + 'd'.repeat(150);
  const { read, saved } = await fixture(t, address => address.endsWith('a')
    ? '<main><p>' + 'a'.repeat(1000) + '</p><p><a href="' + target + '/index">Guide</a></p></main>'
    : '<main><p>Status: Accepted.</p></main>');
  for (const n of [190, 400]) {
    const urls = ['a', 'b', 'c'].map(tail => 'https://docs.example.org/' + 'p'.repeat(n) + tail);
    const { continuation: { id } } = await read({ urls, maxChars: 1001 + '[Guide]('.length + target.length }, 1000);
    const view = await saved(id, { find: 'Accepted' }, 1000);
    assert.deepEqual(view.matches.map(m => m.url), n === 190 ? urls.slice(1) : [urls[1]]);
    assert.equal(view.moreMatches, n === 400);
  }
});

test('backfill cannot trade a retained qualifier for more bare hits', async t => {
  const urls = [0, 0, 100, 500].map((size, i) => 'https://docs.example.org/' + 'abcd'[i] + '/' + 'p'.repeat(size));
  const target = 'https://archive.example.org/Accepted/' + 'd'.repeat(150);
  const statement = '留'.repeat(216) + 'A proposed change to the product was not Accepted.' + 'f'.repeat(190);
  const { read, saved } = await fixture(t, address => [
    '<main><p>' + 'a'.repeat(1000) + '</p><p><a href="' + target + '/index">Guide</a></p></main>',
    '<main><p>' + statement + '</p></main>',
    '<main><p>Status: Accepted.</p></main>',
    '<main><p>Proposal was Accepted.</p></main>',
  ][urls.indexOf(address)]);
  const { continuation: { id } } = await read({ urls, maxChars: 1001 + '[Guide]('.length + target.length }, 1000);
  const view = await saved(id, { find: 'Accepted' }, 1040);
  assert.deepEqual(view.matches[0], { url: urls[1], start: 162, end: 360, text: statement.slice(162, 360),
    matchStart: 257, matchEnd: 265 });
  assert.ok(view.matches[0].text.includes('was not Accepted.'));
  assert.deepEqual(view.matches.map(m => m.url), urls.slice(1, 3));
  assert.equal(view.moreMatches, true);
});

test('a qualifier stays in its original window; no prior real match still permits a full replacement', async t => {
  const target = 'https://standards.example.org/proposals/Accepted/working-group/' +
    'process-for-upcoming-meetings/'.repeat(8);
  const news = '关于本届冬季交流活动的申请，以下状态仅供参考，具体以十二月公布的名单为准。🌙 ';
  const note = 'The proposal was not Accepted. The review process is still open.';
  const { read, saved } = await fixture(t, address => address.endsWith('H')
    ? '<main><p>' + news.repeat(30).slice(0, 1100) + '</p><p><a href="' + target +
      '">See voting guide</a></p><p>Closing notes.</p></main>'
    : '<main><p>' + news.repeat(6) + note + ' ' + news.repeat(6) + '</p><p>' +
      'Additional vote: Accepted. '.repeat(4) + '</p><p>Closing notes.</p></main>');
  for (const n of [6, 9]) {
    const base = 'https://docs.example.org/policy/' + 'committee-'.repeat(n);
    const { continuation: { id } } = await read({ urls: [base + 'H', base + 'B'], maxChars: 1240 }, 1000);
    const view = await saved(id, { find: 'Accepted' }, 1000);
    assert.ok(view.matches.every(m => m.url === base + 'B'));
    const primary = view.matches.find(m => m.matchStart === 261);
    assert.ok(primary?.text.includes('not Accepted.'));
    if (n === 6) assert.deepEqual([primary.start, primary.end], [246, 284]);
    assert.equal(view.moreMatches, view.matches.length < 5);
  }
});
