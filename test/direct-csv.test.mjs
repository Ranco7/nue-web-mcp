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
  const extra = [
    ['csv-preview-html', 'text/csv-preview', shell],
    ['malformed-text', 'text/a/b', header],
  ];
  const all = new Map([...cases, ...extra].map(([path, type, body]) => ['https://example.org/' + path, [type, body]]));
  t.mock.method(globalThis, 'fetch', async url => {
    const [type, body] = all.get(String(url));
    return new Response(body, { headers: { 'content-type': type } });
  });
  const tool = getTools('full').find(t => t.name === 'nue_mcp_read_pages');
  const read = async list => (await callTool(tool, tool.input.parse({
    urls: list.map(([path]) => 'https://example.org/' + path), reader: 'direct',
  }), { fetch: { publicOnly: true } })).structuredContent.results;
  const results = await read(cases);
  assert.deepEqual(results.slice(0, 5).map(r => r.text), [header, rows, '<html>,kind\n1,2', '<html>,kind\n1,<pre>', header]);
  for (const row of [...results.slice(5), ...(await read(extra))]) assert.equal(row.attempts[0].code, 'EMPTY');
});
