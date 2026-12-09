import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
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
  return { call, settled, researchDir };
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

const progressQuery = 'archive';
const candidates = ['amber', 'blue', 'copper', 'dove', 'elm', 'fir',
  'green', 'heather', 'iris', 'jade', 'kiwi', 'lime']
  .map(name => 'https://docs.example.org/archive/' + name);
const fixturePage = url => new Response('<main><p>Archive entry: ' +
  new URL(url).pathname.split('/').at(-1) + '.</p></main>', {
  headers: { 'content-type': 'text/html' },
});

// A fresh Node process has no access to the live jobs map; it must recover
// progress from the persisted checkpoint. This does not send network requests.
function statusInAnotherProcess(researchDir, threadId) {
  const script = `import { researchJob } from './lib/research-jobs.mjs';
    const [researchDir, threadId] = process.argv.slice(1);
    console.log(JSON.stringify(await researchJob({action:'status',threadId}, {researchDir})));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, researchDir, threadId], {
    cwd: new URL('..', import.meta.url), timeout: 10000, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}

test('research separates discovered candidates, reserved reads and completed candidates at the real limit', async t => {
  const { call, settled, researchDir } = await connect(t);
  const reads = [];
  let notifyThird, resumeThird;
  const thirdStarted = new Promise(resolve => { notifyThird = resolve; });
  const thirdGate = new Promise(resolve => { resumeThird = resolve; });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === searchUrl) return searchReply(candidates);
    reads.push(url);
    if (reads.length === 3) { notifyThird(); await thirdGate; }
    return fixturePage(url);
  });
  const start = await call({ action:'start', query:progressQuery, maxPages:3, maxProviders:1 });
  let during, fromDisk;
  try {
    await thirdStarted;
    during = await call({ action:'status', threadId:start.threadId });
    fromDisk = statusInAnotherProcess(researchDir, start.threadId);
  } finally { resumeThird(); }
  const after = await settled(start.threadId);
  const resume = async extra => {
    await call({ action:'resume', threadId:start.threadId, ...extra });
    return settled(start.threadId);
  };
  const same = await resume({});
  assert.equal(reads.length, 3);
  const extra = await resume({maxPages:4});
  assert.equal(reads.length, 4);
  // These are real baseline observations, not a reconstruction of a user's thread.
  assert.deepEqual([start.remainingPages, during.remainingPages, after.remainingPages], [0, 10, 9]);
  assert.deepEqual([during.used.pages, during.coverage[0].pagesAttempted, during.sources.length], [3, 2, 2]);
  assert.equal(fromDisk.status, 'running');
  assert.deepEqual(fromDisk.pageProgress, during.pageProgress);
  assert.deepEqual(during.pageProgress, {
    chargedAttempts:3, remainingAttempts:0, settledAttempts:2, unconfirmedAttempts:1,
    retryAttempts:0, processedCandidates:2, pendingCandidates:10, deduplicatedSources:2,
  });
  assert.deepEqual([start.pageProgress.remainingAttempts, start.pageProgress.pendingCandidates], [3,0]);
  assert.deepEqual([after.pageProgress.settledAttempts, after.pageProgress.unconfirmedAttempts, after.pageProgress.pendingCandidates], [3,0,9]);
  assert.equal(after.status,'budget_exhausted');
  assert.deepEqual(same.pageProgress, after.pageProgress);
  assert.deepEqual([extra.used.pages, extra.pageProgress.remainingAttempts, extra.pageProgress.processedCandidates], [4,0,4]);
});

test('an interrupted reservation is charged; resume needs explicit room and never fabricates its outcome', async t => {
  const { call, settled, researchDir } = await connect(t);
  // Exit a disposable process after its first pre-read checkpoint and before a
  // response, as in a process restart. Normal fixture search, no network.
  const script = `import { researchJob } from './lib/research-jobs.mjs';
    const dir = process.argv[1], endpoint = ${JSON.stringify(searchUrl)};
    const searchReply = ${searchReply.toString()};
    globalThis.fetch = async url => {
      if (url === endpoint) return searchReply([${JSON.stringify(alpha)}]);
      process.exit(0);
    };
    const start = await researchJob({action:'start',query:'archive',maxPages:1,maxProviders:1},
      {researchDir:dir,search:{providers:['exa'],endpoints:{exa:endpoint}},fetch:{reader:'direct'}});
    console.log(start.threadId);`;
  const child = spawnSync(process.execPath, ['--input-type=module','-e',script,researchDir], {
    cwd:new URL('..', import.meta.url), encoding:'utf8', timeout:10000,
  });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  const threadId=child.stdout.trim();
  assert.match(threadId,/^[0-9a-f-]{36}$/u);
  const reads=[];
  t.mock.method(globalThis,'fetch', async url => { reads.push(url); return fixturePage(url); });
  const interrupted=await call({action:'status',threadId});
  assert.equal(interrupted.status,'interrupted');
  assert.deepEqual([interrupted.used.pages, interrupted.coverage[0].pagesAttempted], [1,0]);
  await call({action:'resume',threadId});
  const unchanged=await settled(threadId);
  assert.equal(unchanged.status,'budget_exhausted');
  assert.deepEqual(reads, []);
  await call({action:'resume',threadId,maxPages:2});
  const recovered=await settled(threadId);
  assert.deepEqual(reads,[alpha]);
  assert.equal(recovered.status,'completed');
  assert.deepEqual(interrupted.pageProgress, {
    chargedAttempts:1, remainingAttempts:0, settledAttempts:0, unconfirmedAttempts:1,
    retryAttempts:0, processedCandidates:0, pendingCandidates:1, deduplicatedSources:0,
  });
  assert.deepEqual(unchanged.pageProgress,interrupted.pageProgress);
  assert.deepEqual(recovered.pageProgress, {
    chargedAttempts:2, remainingAttempts:0, settledAttempts:1, unconfirmedAttempts:1,
    retryAttempts:1, processedCandidates:1, pendingCandidates:0, deduplicatedSources:1,
  });
});

test('shared query coverage is not additive; retries cost one attempt and do not add another candidate', async t => {
  const { call, settled } = await connect(t);
  let pageCalls=0;
  t.mock.method(globalThis,'fetch', async url => {
    if(url===searchUrl)return searchReply([alpha]);
    pageCalls++;
    return pageCalls===1 ? new Response('temporarily unavailable',{status:503})
      : new Response('<main><p>Archive README: cobalt registry.</p></main>',{headers:{'content-type':'text/html'}});
  });
  const {threadId}=await call({action:'start',queries:['archive readme','cobalt registry'],maxProviders:2,maxPages:1});
  const before=await settled(threadId);
  assert.deepEqual(before.coverage.map(row=>row.pagesAttempted),[1,1]);
  assert.equal(before.pendingRetries.pages,1);
  await call({action:'resume',threadId,maxPages:2});
  const after=await settled(threadId);
  assert.equal(pageCalls,2);
  assert.deepEqual(after.coverage.map(row=>[row.pagesAttempted,row.quotedSources]),[[1,1],[1,1]]);
  assert.equal(after.sources.length,1);
  assert.equal(after.pendingRetries,undefined);
  assert.deepEqual([before.pageProgress.retryAttempts, before.pageProgress.settledAttempts,before.pageProgress.deduplicatedSources],[0,1,0]);
  assert.deepEqual(after.pageProgress,{
    chargedAttempts:2,remainingAttempts:0,settledAttempts:2,unconfirmedAttempts:0,
    retryAttempts:1,processedCandidates:1,pendingCandidates:0,deduplicatedSources:1,
  });
});

test('legacy checkpoints do not invent settled or retry totals', async t => {
  const {call,settled,researchDir}=await connect(t);
  let pageCalls=0;
  t.mock.method(globalThis,'fetch', async url => {
    if(url===searchUrl)return searchReply([alpha,alternate]);
    pageCalls++;
    return pageCalls===1 ? new Response('temporarily unavailable',{status:503}) : fixturePage(url);
  });
  const {threadId}=await call({action:'start',query:'archive',maxPages:1,maxProviders:1});
  await settled(threadId);
  const path=join(researchDir,threadId+'.json');
  const legacy=JSON.parse(await readFile(path,'utf8'));
  // Convert to the exact original checkpoint shape; older reservations and
  // settled retry counts cannot always be recovered after a restart.
  delete legacy.settledPageAttempts;
  for(const row of legacy.queue)delete row.chargedPageAttempts;
  await writeFile(path,JSON.stringify(legacy));
  const before=await call({action:'status',threadId});
  await call({action:'resume',threadId,maxPages:2});
  const after=await settled(threadId);
  assert.equal(pageCalls,2);
  assert.deepEqual(before.pageProgress,{
    chargedAttempts:1,remainingAttempts:0,processedCandidates:1,pendingCandidates:1,deduplicatedSources:0,
  });
  assert.deepEqual(after.pageProgress,{
    chargedAttempts:2,remainingAttempts:0,processedCandidates:1,pendingCandidates:1,deduplicatedSources:1,
  });
  // An old writer may retain but not update new fields while resuming. One
  // historic charge is recorded; the other cannot be classified as a retry.
  const mixed=JSON.parse(await readFile(path,'utf8'));
  mixed.settledPageAttempts=1;
  mixed.queue[0].chargedPageAttempts=1;
  await writeFile(path,JSON.stringify(mixed));
  const rollback=await call({action:'status',threadId});
  assert.deepEqual(rollback.pageProgress,after.pageProgress);
});
