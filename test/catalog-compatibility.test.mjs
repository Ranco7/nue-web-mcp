import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { jsonSnapshot } from '../lib/output-budget.mjs';

const aliases = [
  ['nue_mcp_read_output', 'nue_mcp_read_saved_output'],
  ['nue_mcp_search_web', 'nue_mcp_search_with_controls'],
  ['nue_mcp_search_developer', 'nue_mcp_search_dev_sources'],
  ['nue_mcp_research', 'nue_mcp_research_job'],
];

for (const toolset of ['full', 'lite']) {
  test(toolset + ': one catalog name per tool; saved calls use the same schema and implementation', async t => {
    const server = createServer({ toolset, apiKey: '' });
    const client = new Client({ name: 'catalog-compatibility', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    t.after(async () => { await client.close(); await server.close(); });
    const page = 'https://docs.example.org/catalog';
    const issue = 'https://github.com/example/catalog/issues/8';
    t.mock.method(globalThis, 'fetch', async url => {
      if (String(url) === page) return new Response('Public catalog entry. '.repeat(12), {
        headers: { 'content-type': 'text/plain' },
      });
      assert.equal(String(url), 'https://api.github.com/repos/example/catalog/issues/8');
      return Response.json({ number: 8, html_url: issue, title: 'Catalog', body: 'Entry' });
    });
    const { tools } = await client.listTools();
    assert.equal(tools.length, toolset === 'full' ? 10 : 3);
    assert.equal(new Set(tools.map(tool => tool.name)).size, tools.length);
    const cursor = await jsonSnapshot({ text: '读档🌙'.repeat(600) });
    assert.equal(cursor.tool, 'nue_mcp_read_output');
    const inputs = [
      { id: cursor.id, offset: cursor.offset, maxUtf8Bytes: 1000 },
      { query: page, preset: 'fast', timeoutMs: 1500 },
      { query: issue },
      { action: 'plan', preset: 'fast' },
    ];
    for (const [i, pair] of aliases.entries()) {
      const [oldName, currentName] = pair;
      const exposed = tools.find(tool => tool.name === currentName);
      assert.ok(!tools.some(tool => tool.name === oldName));
      if (toolset === 'lite' && i > 0) {
        assert.equal(exposed, undefined);
        for (const name of pair) {
          const reply = await client.callTool({ name, arguments: inputs[i] });
          assert.equal(reply.isError, true);
        }
        continue;
      }
      assert.equal(exposed.annotations.readOnlyHint, currentName !== 'nue_mcp_research_job');
      const results = [];
      for (const name of pair) {
        const reply = await client.callTool({ name, arguments: inputs[i] });
        assert.ok(!reply.isError, reply.content[0].text);
        assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
        const result = reply.structuredContent;
        results.push(i === 1 ? result.results : result);
        const invalid = await client.callTool({ name, arguments: { ...inputs[i], unexpected: true } });
        assert.equal(invalid.isError, true);
      }
      assert.deepEqual(results[0], results[1]);
      if (i === 0) {
        assert.equal(results[0].id, cursor.id);
        assert.ok(results[0].nextOffset > 0);
      }
      if (i === 1) assert.equal(results[0][0].url, page);
      if (i === 2) assert.equal(results[0].results[0].type, 'issue');
      if (i === 3) assert.deepEqual(results[0].budget, { maxProviders: 1, maxPages: 1 });
    }
  });
}
