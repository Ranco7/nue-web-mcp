import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { jsonSnapshot, sourceSnapshot } from '../lib/output-budget.mjs';
import worker from '../src/worker.mjs';

const origin = 'https://archive.example.org';
const url = origin + '/docs/municipal-ledger.txt';
const schema = { type: 'object', properties: { version: { type: 'string' } }, required: ['version'] };
const inspect = (href, extra = {}) => ({ url: href, engine: 'local', schema, maxChars: 1000, maxOutputChars: 12000, ...extra });
const budget = { maxOutputChars: 1100, maxUtf8Bytes: 1100, maxTokens: 1100 };
const target = '唯一水位见证 🌙 公示阈值 49.125 毫米';
const windowOffset = 459191;
const location = 459211;
const body = (('Version: 1.2.3\n' +
  'Municipal registry inventory line with no other measurements or record evidence.\n'.repeat(7000)).slice(0, location) + target)
  .padEnd(460000, 'X');

function workerCall(mode = 'full') {
  const env = { NUE_TOOLSET: mode, MCP_AUTH_TOKEN: 'find-fixture-only' };
  return async (name, args) => {
    const response = await worker.fetch(new Request('https://worker.example/mcp/find-fixture-only', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), env);
    const ret = (await response.json()).result;
    assert.ok(ret, 'MCP call must return a result envelope');
    return ret;
  };
}

async function nodeCall(t) {
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'plain-source-find-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  await client.listTools(); // validate return shapes through the public server
  return (name, args) => client.callTool({ name: 'nue_mcp_' + name, arguments: args });
}

function ok(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  return result.structuredContent;
}
function error(result, pattern) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, pattern);
  assert.equal(result.structuredContent, undefined);
}
function fits(value, limits) {
  const raw = JSON.stringify(value);
  assert.ok(raw.length <= (limits.maxOutputChars ?? Infinity));
  assert.ok(Buffer.byteLength(raw) <= Math.min(limits.maxUtf8Bytes ?? Infinity, limits.maxTokens ?? Infinity));
}
function locate(hit, sourceUrl, source, term) {
  assert.equal(hit.url, sourceUrl);
  assert.ok(hit.start <= hit.matchStart && hit.matchEnd <= hit.end);
  assert.equal(source.slice(hit.matchStart, hit.matchEnd), term);
  assert.equal(source.slice(hit.start, hit.end), hit.text);
  assert.ok(hit.text.isWellFormed());
}

test('the 460K direct source is searchable at the same budget and exact absolute UTF-16 offset through Worker and Node MCP', async t => {
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async href => {
    assert.equal(String(href), url);
    ++hits;
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });
  for (const call of [workerCall(), await nodeCall(t)]) {
    const before = hits;
    const first = ok(await call('inspect_page', inspect(url)));
    assert.equal(hits, before + 1);
    assert.equal(first.finalUrl, url);
    const { id, format, totalChars } = first.extraction.source;
    assert.equal(format, 'text');
    assert.equal(totalChars, 460000);
    assert.equal(first.text, body.slice(0, 1000));

    const page = ok(await call('read_output', { id, offset: windowOffset, ...budget }));
    fits(page, budget);
    assert.equal(page.totalChars, 460000);
    assert.equal(page.offset, windowOffset);
    assert.equal(page.text, body.slice(windowOffset, page.nextOffset));
    assert.ok(page.text.includes(target));

    const saved = { id, sourceUrl: url };
    const found = ok(await call('read_output', { ...saved, find: target, ...budget }));
    fits(found, budget);
    assert.equal(found.totalChars, 460000);
    assert.equal(found.moreMatches, false);
    assert.equal(found.matches.length, 1);
    locate(found.matches[0], url, body, target);
    assert.equal(found.matches[0].matchStart, location);

    for (const literal of ['municipal registry', 'Municipal  registry', 'Municipal.*registry', 'archive.example.org', 'nothing stored here', '见证 \ud83c']) {
      const miss = ok(await call('read_output', { ...saved, find: literal, ...budget }));
      assert.deepEqual(miss.matches, []);
      assert.equal(miss.moreMatches, false);
    }
    const literal = 'Municipal registry';
    const many = ok(await call('read_output', { ...saved, find: literal, maxOutputChars: 1400, maxUtf8Bytes: 1300, maxTokens: 1000 }));
    fits(many, { maxOutputChars: 1400, maxUtf8Bytes: 1300, maxTokens: 1000 });
    assert.ok(many.matches.length > 0);
    assert.equal(many.moreMatches, true);
    for (const match of many.matches) locate(match, url, body, literal);
    for (const wrong of [undefined, url + '#anchor', url + '?edition=2', url.toUpperCase()])
      error(await call('read_output', { id, sourceUrl: wrong, find: target, ...budget }), /exact final URL/u);
    error(await call('read_output', { ...saved, offset: 0, find: target }), /separate views/u);
    error(await call('read_output', { ...saved, find: ' \t ' }), /BAD_REQUEST|too_small|invalid/i);
    assert.equal(hits, before + 1, 'neither view contacts the publisher again');
  }
});

function fixtureCache(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const entries = new Map();
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async put(key, value) {
      assert.equal(new URL(key.url).origin, 'https://mcp-output.invalid');
      assert.equal(key.headers.has('cookie') || key.headers.has('authorization'), false);
      assert.equal(value.headers.has('set-cookie'), false);
      entries.set(key.url, value.clone());
    },
    async match(key) {
      assert.equal(key.headers.has('cookie') || key.headers.has('authorization'), false);
      return entries.get(key.url)?.clone();
    },
  } } });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'caches', old);
    else delete globalThis.caches;
  });
  return entries;
}

test('redirect provenance follows the actual final URI, preserves query parameters and survives a cold cache read', async t => {
  const entries = fixtureCache(t);
  const from = origin + '/catalog#section';
  const final = origin + '/ledger.txt?p=2&review=old';
  const text = 'Version: 1.2.3\n不可见\u200b字符之前 🌙 ' + target + '\n' + '多行内容。'.repeat(360);
  const decoded = text.replace('\u200b', '');
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async href => {
    fetched.push(String(href));
    if (String(href) === from) return new Response(null, { status: 302, headers: { location: final + '#section2' } });
    assert.equal(String(href), final);
    return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8',
      'content-location': origin + '/unverified-alias', 'set-cookie': 'test-only=fixture; Path=/' } });
  });
  const call = workerCall();
  const { extraction, finalUrl } = ok(await call('inspect_page', inspect(from)));
  assert.equal(finalUrl, final);
  const { id } = extraction.source;
  assert.deepEqual(fetched, [from, final]);
  error(await call('read_output', { id, sourceUrl: from, find: target }), /exact final URL/u);
  error(await call('read_output', { id, sourceUrl: final.replace('?p=2&review=old', '?review=old&p=2'), find: target }), /exact final URL/u);
  const opt = { id, sourceUrl: final, find: target, ...budget };
  const hot = ok(await call('read_output', opt));
  locate(hot.matches[0], final, decoded, target);
  assert.equal(hot.matches[0].matchStart, decoded.indexOf(target));
  const { readOutput: cold } = await import('../lib/output-budget.mjs?cold-test-direct-text');
  const coldResult = await cold(opt);
  assert.deepEqual(coldResult, hot);
  const key = 'https://mcp-output.invalid/' + id;
  const persisted = entries.get(key);
  assert.equal(await persisted.clone().text(), decoded);
  assert.match(persisted.headers.get('x-nue-snapshot-source-sha256'), /^[0-9a-f]{64}$/u);
  assert.ok(!JSON.stringify([...persisted.headers]).includes('review=old'));
  assert.equal((await cold({ id, offset: 0 })).totalChars, decoded.length);
  const orphaned = crypto.randomUUID();
  entries.set('https://mcp-output.invalid/' + orphaned, new Response(decoded, { headers: {
    'x-nue-snapshot-kind': 'inspect-direct-text-v1', 'x-nue-snapshot-source-url': final,
  } }));
  assert.equal((await cold({ id: orphaned, offset: 0 })).totalChars, decoded.length);
  await assert.rejects(cold({ ...opt, id: orphaned }), /find applies/u);
  entries.set('https://mcp-output.invalid/' + orphaned, persisted.clone());
  await assert.rejects(cold({ ...opt, id: orphaned }), /exact final URL/u, 'a digest cannot be copied to another cursor');
  assert.deepEqual(fetched, [from, final]);
  const liteFind = await workerCall('lite')('read_output', opt);
  error(liteFind, /unrecognized|invalid/i);
});

test('no old archive, serialized JSON, non-plain response, partial range or supplied metadata is promoted to searchable text', async t => {
  const entries = fixtureCache(t);
  const call = workerCall();
  const saved = ['legacy text', 'JSON-serialized output'];
  const old = await sourceSnapshot(saved[0] + ' ' + target);
  const packed = await jsonSnapshot({ value: saved[1] + ' ' + target, sourceMediaType: 'text/plain', sourceUrl: url,
    plainSourceUrl: url, extractor: 'direct', kind: 'inspect-direct-text-v1' });
  for (const [i, snapshot] of [old, packed].entries()) {
    assert.match(ok(await call('read_output', { id: snapshot.id })).text, new RegExp(saved[i]));
    error(await call('read_output', { id: snapshot.id, sourceUrl: url, find: target }), /find applies/u);
    const stored = entries.get('https://mcp-output.invalid/' + snapshot.id);
    assert.match(stored.headers.get('content-type'), /^text\/plain/u, 'cache MIME is not source provenance');
  }
  const faux = [
    ['text/html', '<article><p>Version: 1.2.3</p><p>' + target + '</p></article>', {}],
    ['text/markdown', '# Notes\n\nVersion: 1.2.3\n' + target, {}],
    ['application/json', JSON.stringify({ version: '1.2.3', fake: target }), {}],
    ['text/plain', 'Version: 1.2.3\n' + target, { status: 206, range: 'bytes 10-94/100' }],
    ['text/plain', 'Version: 1.2.3\n' + target, { status: 200, range: 'bytes 10-94/100' }],
  ];
  let n = 0;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    assert.equal(String(href), url);
    requests.push(String(href));
    const [mime, text, options] = faux[n++];
    return new Response(text, { status: options.status ?? 200,
      headers: { 'content-type': mime, 'x-nue-snapshot-kind': 'inspect-direct-text-v1',
        'x-nue-snapshot-source-url': url, ...(options.range && { 'content-range': options.range }) } });
  });
  for (const [, , options] of faux) {
    const first = ok(await call('inspect_page', inspect(url)));
    if (options.range) {
      assert.match(first.partialSource, options.status === 206 ? /^HTTP 206/u : /^HTTP 200 with Content-Range/u);
      assert.ok(first.text.includes(target));
      assert.deepEqual(first.extraction, { status: 'unavailable', reason: 'partial_response' });
      assert.equal(first.validator, undefined);
      assert.equal(first.continuation, undefined);
      continue;
    }
    assert.ok(first.extraction.source);
    const { id } = first.extraction.source;
    assert.ok(ok(await call('read_output', { id })).text.includes(target));
    error(await call('read_output', { id, sourceUrl: url, find: target }), /find applies/u);
  }
  assert.equal(requests.length, faux.length);
});

test('finding text that cannot fit is distinct from a confirmed no-hit', async t => {
  const longUrl = url + '?id=' + '1'.repeat(1024);
  const text = 'Version: 1.2.3\n' + target;
  t.mock.method(globalThis, 'fetch', async href => {
    assert.equal(String(href), longUrl);
    return new Response(text, { headers: { 'content-type': 'text/plain' } });
  });
  const call = workerCall();
  const { id } = ok(await call('inspect_page', inspect(longUrl))).extraction.source;
  const cap = { maxOutputChars: 1000, maxUtf8Bytes: 1300, maxTokens: 1200 };
  const limited = ok(await call('read_output', { id, sourceUrl: longUrl, find: target, ...cap }));
  fits(limited, cap);
  assert.deepEqual(limited.matches, []);
  assert.equal(limited.moreMatches, true, 'there were hits, but not even a literal+source URL fit');
  const miss = ok(await call('read_output', { id, sourceUrl: longUrl, find: '不存在的句子', ...cap }));
  assert.deepEqual(miss.matches, []);
  assert.equal(miss.moreMatches, false);
  const roomy = ok(await call('read_output', { id, sourceUrl: longUrl, find: target,
    maxOutputChars: 2000, maxUtf8Bytes: 2000, maxTokens: 2000 }));
  locate(roomy.matches[0], longUrl, text, target);
  assert.equal(roomy.moreMatches, false);
});


test('hosted data cannot claim direct provenance even when it returns a full snapshot and plain MIME metadata', async t => {
  const data = 'Version: 1.2.3\n' + target + '\n' + 'explanatory measurement notes\n'.repeat(4500);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    const uri = String(href);
    requests.push(uri);
    if (uri === 'https://api.firecrawl.dev/v2/scrape')
      return Response.json({ data: { markdown: data, metadata: { url, extractor: 'direct' },
        sourceMediaType: 'text/plain', plainSourceUrl: url } });
    assert.equal(uri, 'https://api.firecrawl.dev/v2/parse');
    return Response.json({ data: { json: { fields: { version: '1.2.3' },
      evidence: [{ path: '/version', quote: 'Version: 1.2.3' }] } } });
  });
  const call = workerCall();
  const archived = ok(await call('inspect_page', inspect(url, { engine: 'firecrawl' }))).extraction.source;
  assert.equal(archived.totalChars, data.length);
  assert.ok(requests.length >= 3);
  const before = requests.length;
  assert.ok(ok(await call('read_output', { id: archived.id, ...budget })).text.includes(target));
  error(await call('read_output', { id: archived.id, sourceUrl: url, find: target }), /find applies/u);
  assert.equal(requests.length, before, 'the archive read contacts no provider');
});


test('local Crawl keeps its navigation-filtered HTML and a bounded, untyped preview of the very same inspected plain URL', async t => {
  const seed = origin + '/docs/catalog';
  const late = '原档末尾 🌙 超出爬站页预览';
  const plain = 'Version: 1.2.3\n' + target + '\n' + 'Published ledger inventory for the municipality.\n'.repeat(218) + late;
  const html = '<html><head><title>Catalog</title></head><body><div role="navigation">' +
    '<a href="' + url + '">NAVIGATION ONLY</a>'.repeat(45) + '</div>' +
    '<main><h1>Source catalog</h1><p>Approved references for field checks.</p></main></body></html>';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    const u = String(href);
    requests.push(u);
    if (u === seed) return new Response(html, { headers: { 'content-type': 'text/html' } });
    assert.equal(u, url);
    return new Response(plain, { headers: { 'content-type': 'text/plain' } });
  });
  const call = workerCall();
  const crawl = ok(await call('crawl_site', {
    url: seed, pathPrefix: '/docs/', engine: 'local', depth: 1, limit: 2, maxChars: 8000, maxOutputChars: 1300,
  }));
  assert.deepEqual(requests, [seed, url], 'navigation still exposes links to Crawl, not prose');
  assert.ok(crawl.continuation);
  const stored = ok(await call('read_output', { id: crawl.continuation.id }));
  assert.equal(stored.nextOffset, undefined);
  const snapshot = JSON.parse(stored.text);
  assert.deepEqual(snapshot.results.map(row => row.url), [seed, url]);
  assert.match(snapshot.results[0].text, /Approved references for field checks/u);
  assert.doesNotMatch(snapshot.results[0].text, /NAVIGATION ONLY/u);
  assert.equal(snapshot.results[1].text, plain.slice(0, 8000));
  assert.equal(snapshot.results[1].truncated, true);
  error(await call('read_output', { id: crawl.continuation.id, sourceUrl: url, find: target }), /find applies/u);

  const inspected = ok(await call('inspect_page', inspect(url)));
  const id = inspected.extraction.source.id;
  assert.notEqual(id, crawl.continuation.id);
  assert.equal(inspected.extraction.source.totalChars, plain.length);
  const found = ok(await call('read_output', { id, sourceUrl: url, find: late, ...budget }));
  assert.equal(found.matches.length, 1);
  locate(found.matches[0], url, plain, late);
  error(await call('read_output', { id: crawl.continuation.id, sourceUrl: url, find: late }), /find applies/u);
  assert.deepEqual(requests, [seed, url, url]);
});

test('release-heading DOM evidence and literal plain-text archives do not borrow each other’s provenance', async t => {
  const headingUrl = 'https://sqlite.org/releaselog/3_55_0.html';
  const line = 'SQLite Release 3.55.0 On 2026-12-07';
  const markup = '<title>SQLite release</title><main><p>## ' + line + '</p><p>Actual heading:</p>' +
    '<h2 id="release">' + line + '</h2><p>Change documentation.</p></main>';
  const plain = '## ' + line + '\n\n' + 'This is a verbatim line in the plain ledger.\n'.repeat(40);
  const releaseSchema = {
    type: 'object', properties: { version: { type: 'string' }, release_date: { type: 'string', format: 'date' } },
    required: ['version', 'release_date'],
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    const link = String(href);
    requests.push(link);
    if (link === headingUrl) return new Response(markup, { headers: { 'content-type': 'text/html' } });
    assert.equal(link, url);
    return new Response(plain, { headers: { 'content-type': 'text/plain' } });
  });
  const call = workerCall();
  const html = ok(await call('inspect_page', inspect(headingUrl, { schema: releaseSchema })));
  assert.deepEqual(html.fields, { version: '3.55.0', release_date: '2026-12-07' });
  assert.equal(html.extraction.verification.matchesRequestedSchema, true);
  const htmlLine = '## ' + line;
  assert.ok(html.text.indexOf(htmlLine) < html.text.lastIndexOf(htmlLine));
  for (const field of html.evidence) {
    assert.equal(field.start, html.text.lastIndexOf(htmlLine));
    assert.equal(field.quote, html.text.slice(field.start, field.end));
  }
  const arch = html.extraction.source.id;
  assert.ok(ok(await call('read_output', { id: arch })).text.includes(line));
  error(await call('read_output', { id: arch, sourceUrl: headingUrl, find: line }), /find applies/u);

  const literal = ok(await call('inspect_page', inspect(url, { schema: releaseSchema })));
  assert.deepEqual(literal.fields, {}, 'a literal Markdown-like heading in text/plain is not a DOM release heading');
  assert.equal(literal.extraction.verification.matchesRequestedSchema, false);
  const found = ok(await call('read_output', { id: literal.extraction.source.id, sourceUrl: url, find: line, ...budget }));
  assert.equal(found.matches.length, 1);
  locate(found.matches[0], url, plain, line);
  assert.deepEqual(requests, [headingUrl, url], 'different representation checks never reread these pages');
});
