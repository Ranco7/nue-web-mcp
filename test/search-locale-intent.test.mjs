import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSearchCache } from '../lib/search-cache.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

for (const [locale, queries] of [
  ['fr', [
    ['Canopy field notes in French, excluding official documentation', 'report'],
    ['Compare Canopy field notes and documentation in French', 'report'],
    ['Canopy storage documentation in French', 'manual'],
  ]],
  ['zh', [
    ['Canopy 存储用户实测，不要官方文档中文版', 'report'],
    ['Canopy 存储实测与文档中文版对比', 'report'],
    ['Canopy 存储文档中文版', 'manual'],
  ]],
]) {
  test('localized documents only outrank provider agreement on a positive lookup: ' + locale, async t => {
    const report = { url: 'https://journals.example/field/canopy', title: 'Canopy storage field notes and measurements' };
    const manual = { url: 'https://docs.canopy.example/' + locale + '/reference/storage', title: 'Canopy storage manual' };
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async input => {
      calls++;
      const host = new URL(input).hostname;
      const results = host === 'mcp.exa.ai' ? [report, manual] : [report];
      if (host === 'api.keenable.ai') return Response.json({ results });
      if (['mcp.exa.ai', 'search.parallel.ai'].includes(host))
        return Response.json({ result: { structuredContent: { results } } });
      throw new Error('unexpected provider ' + host);
    });
    const tool = getTools('full').find(t => t.name === 'nue_mcp_search');
    const config = { search: { maxProviders: 2 }, searchCache: createSearchCache() };
    for (const [query, first] of queries) {
      const run = async () => {
        const response = await callTool(tool, { query }, config);
        assert.equal(response.isError, undefined, response.content[0].text);
        return response.structuredContent.results.map(row => row.url);
      };
      const before = calls;
      const cold = await run();
      assert.ok(calls > before, 'new query was cold');
      assert.deepEqual(cold, first === 'report' ? [report.url, manual.url] : [manual.url, report.url], query);
      const after = calls;
      assert.deepEqual(await run(), cold, 'warm results retain the same order');
      assert.equal(calls, after, 'warm results do not add a provider request');
    }
  });
}
