import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const tool = getTools('full').find(t => t.name === 'nue_mcp_search_web');
const query = '猫为什么喜欢踩奶';
const article = { title: '兽医解释猫咪踩奶的原因', url: 'https://clinic.example/behavior' };
const thread = { title: '养猫人记录踩奶行为', url: 'https://www.zhihu.com/question/10001/answer/10002' };
const official = { title: '兽医协会的原始研究', url: 'https://society.example/original' };
function mock(t, responseRows) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (req, options) => {
    const host = new URL(req).hostname;
    assert.ok(['mcp.exa.ai', 'search.parallel.ai'].includes(host));
    const args = JSON.parse(options.body).params.arguments;
    calls.push({ host, query: args.query ?? args.search_queries[0], objective: args.objective });
    return Response.json({ result: { structuredContent: { results: responseRows(host, args) } } });
  });
  return calls;
}
async function get(q, extra = {}) {
  const result = await callTool(tool, { query: q, providers: ['exa', 'parallel'], limit: 6, maxProviders: 2, ...extra });
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}

test('auto search transmits selected community intent to the two capable retrievers without filtering or reordering their fixed inventory', async t => {
  const calls = mock(t, host => host === 'mcp.exa.ai' ? [article, official] : [article, thread]);
  const ordinary = await get(query);
  assert.equal(ordinary.intent, 'fact');
  assert.deepEqual(calls.map(x => x.objective), [query, query]);
  calls.length = 0;
  const requested = await get(query, { intent: 'community' });
  assert.equal(requested.intent, 'community');
  assert.deepEqual(calls.map(x => x.host), ['mcp.exa.ai', 'search.parallel.ai']);
  for (const call of calls) {
    assert.equal(call.query, query, 'original query never rewritten');
    assert.ok(call.objective.startsWith(query + '\n'));
    assert.match(call.objective, /discussion threads and first-hand accounts/);
  }
  assert.deepEqual(requested.results, ordinary.results);
  assert.deepEqual(requested.results.map(r => r.url).sort(), [article.url, thread.url, official.url].sort());
  assert.equal(requested.coverage.urlScope, undefined);
});

test('community objective preserves primary-source / negative-site requests, and never manufactures a missing thread', async t => {
  const calls = mock(t, () => [official]);
  const q = '猫咪踩奶的官方研究，同时想看养猫人的经历，不要 Reddit。';
  const result = await get(q, { intent: 'community' });
  assert.ok(calls.every(c => c.query === q && c.objective.startsWith(q + '\n')));
  assert.ok(calls.every(c => c.objective.includes('Follow the query’s exclusions') && c.objective.includes('responsible institution')));
  assert.deepEqual(result.results.map(x => x.url), [official.url]);
  assert.equal(result.coverage.urlScope, undefined);
});

test('explicit merge remains a literal provider request and does not apply automatic retrieval objectives', async t => {
  const calls = mock(t, () => [official]);
  await get(query, { mode: 'merge', intent: 'community' });
  assert.deepEqual(calls.map(c => c.objective), [query, query]);
});
