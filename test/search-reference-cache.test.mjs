import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearchCache, fullReferenceCacheKey } from '../lib/search-cache.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

test('repeated reference searches preserve ranks and issue fresh continuations with identical source excerpts', async t => {
  let now = 0, requests = 0;
  const row = { url: 'https://example.org/spec', title: 'Archive index documentation',
    text: 'The archive index locates named entries in the archive. '.repeat(85) + 'Retained end of source.' };
  t.mock.method(globalThis, 'fetch', async input => {
    requests++;
    if (String(input).includes('keenable')) return Response.json({ results: [{ ...row, snippet: row.text }] });
    return Response.json({ result: { structuredContent: { results: [row] } } });
  });
  const config = { searchCache: createSearchCache(() => now) };
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_search');
  const query = 'Archive index documentation for named entries';
  const run = async args => {
    const reply = await callTool(def, { query, limit: 1, ...args }, config);
    assert.equal(reply.isError, undefined, reply.content[0].text);
    return reply.structuredContent;
  };
  const cold = await run({});
  const initial = requests;
  assert.ok(initial > 0);
  const warm = await run({});
  assert.equal(requests, initial);
  assert.deepEqual(warm.results, cold.results);
  assert.notEqual(warm.continuation.id, cold.continuation.id);
  const output = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
  const read = async id => (await callTool(output, { id, maxOutputChars: 60000 })).structuredContent.text;
  const first = await read(cold.continuation.id);
  assert.match(first, /Retained end of source/);
  assert.equal(await read(warm.continuation.id), first);
  now = 60000;
  await run({});
  assert.ok(requests > initial);
  assert.ok(fullReferenceCacheKey({ query: 'ARIA documentation for aria-current' }));
  assert.equal(fullReferenceCacheKey({ query: 'current ARIA documentation for aria-current' }), undefined);
  const key = fullReferenceCacheKey({ query, limit: 1 });
  assert.notEqual(fullReferenceCacheKey({ query, limit: 2 }), key);
  for (const args of [{ query: 'latest archive documentation' }, { query: 'general query' },
    { query, providers: ['exa'] }, { query, mode: 'merge' }]) assert.equal(fullReferenceCacheKey(args), undefined);
  assert.equal(fullReferenceCacheKey({ query }, { endpoints: {} }), undefined);
});

test('a recovered provider can join cached successes on the next call', async t => {
  let available = false;
  const counts = { exa: 0, keenable: 0 };
  t.mock.method(globalThis, 'fetch', async input => {
    const isExa = String(input).includes('mcp.exa.');
    const vendor = isExa ? 'exa' : 'keenable';
    counts[vendor]++;
    if (isExa && !available) return new Response('provider unavailable', { status: 503 });
    const row = { url: 'https://example.org/' + vendor, title: 'Archive reference', snippet: 'Archive reference for a document.' };
    return isExa ? Response.json({ result: { structuredContent: { results: [row] } } })
      : Response.json({ results: [row] });
  });
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_search');
  const config = { searchCache: createSearchCache(), search: { maxProviders: 2 } };
  const call = () => callTool(def, { query: 'Archive reference for a document', limit: 2 }, config);
  assert.equal((await call()).structuredContent.results.length, 1);
  available = true;
  assert.equal((await call()).structuredContent.results.length, 2);
  assert.deepEqual(counts, { exa: 2, keenable: 1 });
});
