import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

test('Read Pages preserves short publisher CSV as text without treating HTML or an empty body as data', async t => {
  const header = 'sample,value';
  const rows = header + '\n1,"<b>left, right</b> &amp; ""quoted"""';
  const shell = '<!doctype html><html><title>Access denied</title><body>Checking your browser</body></html>';
  const cases = [
    ['header', 'text/csv; charset=utf-8', header + '\n'],
    ['rows', 'text/csv', rows + '\n'],
    ['empty', 'text/csv', '\r\n'],
    ['html.csv', 'text/html', shell],
    ['wrong-type', 'text/csv', shell],
    ['csv-lookalike', 'text/csv-preview', header],
  ];
  const urls = cases.map(([path]) => 'https://example.org/' + path);
  t.mock.method(globalThis, 'fetch', async url => {
    const [, type, body] = cases[urls.indexOf(String(url))];
    return new Response(body, { headers: { 'content-type': type } });
  });
  const tool = getTools('full').find(t => t.name === 'nue_mcp_read_pages');
  const args = tool.input.parse({ urls, reader: 'direct' });
  const response = await callTool(tool, args, { fetch: { publicOnly: true } });
  const { results } = response.structuredContent;
  assert.deepEqual(results.slice(0, 2).map(r => r.text), [header, rows]);
  for (const row of results.slice(2)) assert.equal(row.attempts[0].code, 'EMPTY');
});
