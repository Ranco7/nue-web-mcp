import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';

const searchUrl = 'https://search.example.org/mcp';
const alpha = 'https://docs.example.org/alpha';
const alternate = 'https://docs.example.org/alternate';
const beta = 'https://docs.example.org/beta';
const target = beta + '#policy';
const answer = 'The cobalt policy rotates archive keys every Tuesday.';
const deepPage = '<main><p>' + 'Generic background text. '.repeat(8500) +
  '</p><h2 id="policy">Cobalt policy</h2><p>' + answer + '</p></main>';
const searchReply = urls => Response.json({
  jsonrpc: '2.0',
  id: 1,
  result: {
    content: [{ type: 'text', text: urls.map(url =>
      'Title: ' + new URL(url).pathname + '\nURL: ' + url + '\nHighlights: A relevant document.',
    ).join('\n\n---\n\n') }],
  },
});

async function connect(t) {
  const researchDir = await mkdtemp(join(tmpdir(), 'nue-research-test-'));
  const server = createServer({
    toolset: 'full',
    researchDir,
    search: { providers: ['exa'], endpoints: { exa: searchUrl } },
    fetch: { reader: 'direct' },
  });
  const client = new Client({ name: 'research-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(researchDir, { recursive: true, force: true });
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async args => {
    const result = await client.callTool({ name: 'nue_mcp_research', arguments: args });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return result.structuredContent;
  };
  const settled = async threadId => {
    for (let attempts = 0; attempts < 150; attempts++) {
      const state = await call({ action: 'status', threadId });
      if (state.status !== 'running') return state;
      await delay(10);
    }
    assert.fail('Research did not settle');
  };
  return { call, settled };
}

test('resuming a tight page budget recovers the uncovered query and its anchored evidence', async t => {
  const reads = [];
  let unavailable = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === searchUrl) {
      const { query } = JSON.parse(options.body).params.arguments;
      return searchReply(query.includes('blue') ? [alpha, alternate] : [target]);
    }
    const pageUrl = url.split('#')[0];
    reads.push(pageUrl);
    if (pageUrl === beta && unavailable) return new Response('temporarily unavailable', { status: 503 });
    return new Response(pageUrl === beta ? deepPage : '<main><p>Blue archive index.</p></main>', {
      headers: { 'content-type': 'text/html' },
    });
  });
  const { call, settled } = await connect(t);
  const { threadId } = await call({
    action: 'start',
    queries: ['blue archive index', 'cobalt policy rotates archive keys'],
    maxProviders: 2,
    maxPages: 2,
  });
  const before = await settled(threadId);
  assert.equal(before.status, 'budget_exhausted');
  assert.equal(before.coverage[0].quotedSources, 1);
  assert.equal(before.coverage[1].gap, 'read_retry_pending');
  assert.equal(before.pendingRetries.pages, 1);

  unavailable = false;
  await call({ action: 'resume', threadId, maxPages: 3 });
  const after = await settled(threadId);
  assert.equal(after.used.pages, 3);
  assert.equal(after.pendingRetries, undefined);
  assert.deepEqual(reads, [alpha, beta, beta]);
  assert.equal(after.coverage[1].quotedSources, 1);
  const evidence = after.sources.find(source => source.url === target);
  assert.equal(evidence.passageScope.kind, 'fragment');
  assert.ok(evidence.passageScope.start > 200000);
  assert.ok(evidence.passages.some(passage => passage.text.includes(answer)));

  await call({ action: 'resume', threadId, maxPages: 4 });
  const completed = await settled(threadId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.partial, false);
  assert.deepEqual(reads, [alpha, beta, beta, alternate]);
});

test('terminal search errors retain their coverage gap and partial status', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('unauthorized', { status: 401 }));
  const { call, settled } = await connect(t);
  const { threadId } = await call({ action: 'start', query: 'blue archive index', maxProviders: 1, maxPages: 1 });
  const status = await settled(threadId);
  assert.equal(status.status, 'no_evidence');
  assert.equal(status.partial, true);
  assert.equal(status.resumable, false);
  assert.equal(status.coverage[0].gap, 'search_failed');
});

test('a repeated outage leaves room to read another candidate', async t => {
  const reads = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === searchUrl) return searchReply([alpha, alternate]);
    reads.push(url);
    if (url === alpha) return new Response('temporarily unavailable', { status: 503 });
    return new Response('<main><p>Blue archive index.</p></main>', {
      headers: { 'content-type': 'text/html' },
    });
  });
  const { call, settled } = await connect(t);
  const { threadId } = await call({
    action: 'start', query: 'blue archive index', maxProviders: 1, maxPages: 1,
  });
  await settled(threadId);
  await call({ action: 'resume', threadId, maxPages: 2 });
  const second = await settled(threadId);
  assert.equal(second.errors[0].failedAttempts, 2);
  assert.deepEqual(reads, [alpha, alpha]);
  await call({ action: 'resume', threadId, maxPages: 3 });
  const third = await settled(threadId);
  assert.deepEqual(reads, [alpha, alpha, alternate]);
  assert.equal(third.coverage[0].quotedSources, 1);
  assert.equal(third.pendingRetries.pages, 1);
});
