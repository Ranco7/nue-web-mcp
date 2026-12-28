import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

test('Read Pages preserves short publisher CSV as text without treating HTML or an empty body as data', async t => {
  const header = 'sample,value';
  const rows = header + '\n1,"<b>left, right</b> &amp; ""quoted"""';
  const shell = '<!-- generated -->\n<!doctype html><html><title>Access denied</title><body>Checking your browser</body></html>';
  const cases = [
    ['header', 'text/csv; charset=utf-8', header + '\n'],
    ['rows', 'text/csv', rows + '\n'],
    ['markup-cell', 'text/csv', '<html>,kind\n1,2'],
    ['wrapped-cells', 'text/csv', '<html>,kind\n1,<pre>'],
    ['csv-preview', 'text/csv-preview', header],
    ['empty', 'text/csv', '\r\n'],
    ['html.csv', 'text/html', shell],
    ['wrong-type', 'text/csv', shell],
  ];
  const aliasCases = cases.filter(([, type]) => type.split(';', 1)[0] === 'text/csv')
    .map(([path, type, body]) => ['alias-' + path, type.replace('text/csv', 'application/csv'), body]);
  const extra = [
    ['csv-preview-html', 'text/csv-preview', shell],
    ['malformed-text', 'text/a/b', header],
    ['application-csv-preview', 'application/csv-preview', header],
  ];
  const all = new Map([...cases, ...aliasCases, ...extra].map(([path, type, body]) => ['https://example.org/' + path, [type, body]]));
  t.mock.method(globalThis, 'fetch', async url => {
    const [type, body] = all.get(String(url));
    return new Response(body, { headers: { 'content-type': type } });
  });
  const tool = getTools('full').find(t => t.name === 'nue_mcp_read_pages');
  const read = async list => (await callTool(tool, tool.input.parse({
    urls: list.map(([path]) => 'https://example.org/' + path), reader: 'direct',
  }), { fetch: { publicOnly: true } })).structuredContent.results;
  const results = await read(cases);
  const alias = await read(aliasCases);
  assert.deepEqual(results.slice(0, 5).map(r => r.text), [header, rows, '<html>,kind\n1,2', '<html>,kind\n1,<pre>', header]);
  assert.deepEqual(alias.slice(0, 4).map(r => r.text), [header, rows, '<html>,kind\n1,2', '<html>,kind\n1,<pre>']);
  for (const row of [...results.slice(5), ...alias.slice(4), ...(await read(extra))]) assert.equal(row.attempts[0].code, 'EMPTY');
});

test('application/csv preserves short publisher data, exact passages, and observed-source boundaries', async t => {
  // Public FRED UNRATE 2020 and Bank of England IUDBEDR Jan 2024 return this data as application/csv.
  const fred = [
    'observation_date,UNRATE', '2020-01-01,3.6', '2020-02-01,3.5', '2020-03-01,4.4',
    '2020-04-01,14.8', '2020-05-01,13.2', '2020-06-01,11.0', '2020-07-01,10.2',
    '2020-08-01,8.4', '2020-09-01,7.8', '2020-10-01,6.9', '2020-11-01,6.7',
    '2020-12-01,6.7', '',
  ].join('\n');
  const boe = ['DATE,IUDBEDR', '02 Jan 2024,5.25', '03 Jan 2024,5.25',
    '04 Jan 2024,5.25', '05 Jan 2024,5.25', ''].join('\r\n');
  const csvMedia = 'application/csv';
  const publicTables = [['fred', fred, '2020-04-01,14.8'], ['boe', boe, '05 Jan 2024,5.25']];
  const routes = new Map(publicTables.map(([name, body]) => [name, [body, 200, csvMedia]]));
  routes.set('empty', [null, 204, csvMedia]);
  routes.set('partial', ['a,b\n1,2', 206, csvMedia, { 'content-range': 'bytes 0-6/80' }]);
  routes.set('charset', [Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0xe9]), 200, 'APPLICATION/CSV; charset=windows-1252']);
  routes.set('lossy', [Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0xe9]), 200, csvMedia]);

  t.mock.method(globalThis, 'fetch', async input => {
    const [body, status, mediaType, extraHeaders] = routes.get(new URL(String(input)).pathname.slice(1));
    return new Response(body, { status, headers: { 'content-type': mediaType, ...extraHeaders } });
  });
  const tools = getTools('full');
  const run = (name, args) => {
    const tool = tools.find(t => t.name === 'nue_mcp_' + name);
    return callTool(tool, tool.input.parse(args), { fetch: { publicOnly: true } });
  };
  const urlFor = name => 'https://example.org/' + name;
  for (const [name, original, query] of publicTables) {
    const url = urlFor(name);
    const normalized = original.replace(/\r\n/g, '\n').trim();
    const fetched = await run('fetch', { url, reader: 'direct', offset: 0 });
    assert.equal(fetched.isError, undefined, fetched.content?.[0]?.text);
    assert.equal(fetched.structuredContent.text, normalized);
    assert.equal(fetched.structuredContent.metadata.totalChars, normalized.length);
    assert.equal(fetched.structuredContent.metadata.truncated, false);

    const passages = await run('read_pages', { urls: [url], reader: 'direct', query: '"' + query + '"' });
    assert.equal(passages.structuredContent.results[0].attempts[0].ok, true);
    const hit = passages.structuredContent.results[0].passages[0];
    assert.equal(hit.start, normalized.indexOf(query));
    assert.equal(normalized.slice(hit.start, hit.end), query);

    const inspected = await run('inspect_page', { url, engine: 'local' });
    assert.equal(inspected.structuredContent.sourceMediaType, csvMedia);
    assert.equal(inspected.structuredContent.text.replace(/\r\n/g, '\n').trim(), normalized);

    const raw = await run('fetch', { url, reader: 'direct', format: 'raw' });
    assert.equal(raw.structuredContent.text, original);
  }

  assert.equal((await run('fetch', { url: urlFor('empty'), reader: 'direct' })).isError, true);
  const partial = (await run('read_pages', {
    urls: [urlFor('partial')], reader: 'direct',
  })).structuredContent.results[0];
  assert.ok(partial.partialSource?.includes('HTTP 206'));
  assert.equal(partial.sourceContinuation, undefined);
  assert.equal(partial.nextOffset, undefined);
  const charset = await run('fetch', { url: urlFor('charset'), reader: 'direct' });
  assert.equal(charset.structuredContent.text, 'name\né');
  const lossy = await run('inspect_page', { url: urlFor('lossy'), engine: 'local' });
  assert.ok(lossy.structuredContent.partialSource?.includes('Lossy decoding'));
});
