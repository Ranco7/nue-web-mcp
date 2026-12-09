import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const cap = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
const common = {
  query: '한강의 노벨문학상 공식 발표문과 노벨 강연 원문',
  mode: 'auto', providers: ['exa'], maxProviders: 1, limit: 4, timeoutMs: 1200,
  since: '2024-10-10', until: '2024-10-10',
};
const document = (suffix, publishedDate) => ({
  url: 'https://award.example.org/' + suffix,
  title: 'Nobel literature prize: press release',
  text: 'Press release 10 October 2024. The announcement details the citation.',
  publishedDate,
});
const defs = getTools('full');
function fixture(t, rows) {
  const calls = [];
  let clock = 20;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://mcp.exa.ai/mcp');
    const { params } = JSON.parse(init.body);
    calls.push(params.arguments);
    clock += 67;
    return Response.json({ result: { structuredContent: { results: rows } } });
  });
  const call = async (name, args) => {
    const r = await callTool(defs.find(def => def.name === 'nue_mcp_' + name), args);
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
    if (args.maxOutputChars !== undefined) assert.ok(r.content[0].text.length <= args.maxOutputChars);
    if (args.maxUtf8Bytes !== undefined) assert.ok(Buffer.byteLength(r.content[0].text) <= args.maxUtf8Bytes);
    if (args.maxTokens !== undefined) assert.ok(Buffer.byteLength(r.content[0].text) <= args.maxTokens);
    return r.structuredContent;
  };
  return { call, calls };
}

async function complete(call, first) {
  const { continuation } = first;
  assert.equal(continuation.tool, 'nue_mcp_read_output');
  assert.equal(continuation.format, 'json');
  assert.equal(continuation.offset, 0);
  let raw = '', pages = 0;
  for (let offset = continuation.offset; offset !== undefined;) {
    assert.ok(++pages <= 4, 'this short archive always makes bounded progress');
    const chunk = await call('read_output', { ...cap, id: continuation.id, offset });
    assert.equal(chunk.offset, raw.length);
    assert.equal(chunk.totalChars, continuation.totalChars);
    raw += chunk.text;
    offset = chunk.nextOffset;
    if (offset !== undefined) assert.equal(offset, raw.length);
    assert.ok(chunk.text.length);
  }
  assert.equal(raw.length, continuation.totalChars);
  return JSON.parse(raw);
}

test('a tiny empty date search distinguishes an unknown provider date from a known out-of-window date', async t => {
  for (const [date, outsideWindow, withoutUsableDate] of [[undefined,0,1],['2024-10-09T12:00:00Z',1,0]]) {
    await t.test(String(date), async t => {
      const { call, calls } = fixture(t, [document('release', date)]);
      const wide = await call('search_web', common);
      const narrow = await call('search_web', { ...common, ...cap });
      assert.deepEqual(narrow.results, []);
      assert.equal(narrow.truncated, true);
      assert.equal(narrow.truncation.responseBudget, true);
      assert.equal(narrow.attempts[0].emptyReason, 'filters');
      assert.deepEqual(narrow.attempts, wide.attempts);
      assert.deepEqual(narrow.dateFilter, wide.dateFilter);
      const entire = await complete(call, narrow);
      assert.deepEqual(entire, wide);
      assert.deepEqual(entire.dateFilter.candidateRows, { considered:1, inWindow:0, outsideWindow, withoutUsableDate });
      assert.deepEqual(calls.map(x => x.numResults), [20,20]);
    });
  }
});

test('a domain-scoped empty date archive retains the complete provider and scope status when the cache cannot write', async t => {
  const { call, calls } = fixture(t, [
    document('release'), document('older','2024-10-09T12:00:00+02:00'),
    { ...document('unrelated','2024-10-10'), url:'https://other.example.org/news' },
  ]);
  let puts = 0;
  const oldCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable:true, value:{ default:{
    async put(){ puts++; throw Error('fixture cache not writable'); },
    async match(){ assert.fail('the already saved in-process cursor must resolve'); },
  } } });
  t.after(() => {
    if (oldCaches) Object.defineProperty(globalThis, 'caches', oldCaches);
    else delete globalThis.caches;
  });
  const scoped = { ...common, includeDomains:['award.example.org'] };
  const wide = await call('search_web', scoped);
  // This layout formerly packed a smaller coverage view ahead of dateFilter.
  const narrow = await call('search_web', { ...scoped, ...cap });
  const stored = await complete(call, narrow);
  assert.deepEqual(narrow.dateFilter, wide.dateFilter);
  assert.deepEqual(stored, wide);
  assert.deepEqual(stored.coverage.urlScope, { host:'award.example.org', returnedMatches:0 });
  assert.deepEqual(stored.dateFilter.candidateRows, { considered:2, inWindow:0, outsideWindow:1, withoutUsableDate:1 });
  assert.deepEqual(stored.providerOutcomes, { withCandidates:0, empty:1, failed:0 });
  assert.equal(puts, 1);
  assert.equal(calls.length, 2);
});

test('already absent candidates do not trigger a new date archive', async t => {
  const { call, calls } = fixture(t, []);
  const args = { ...common, mode:'single' };
  const narrow = await call('search_web', { ...args, ...cap });
  const wide = await call('search_web', args);
  assert.deepEqual(narrow.results, []);
  assert.equal(narrow.continuation, undefined);
  assert.equal(narrow.truncated, false);
  assert.deepEqual(wide.dateFilter.candidateRows, { considered:0, inWindow:0, outsideWindow:0, withoutUsableDate:0 });
  assert.equal(calls.length, 2);
});

test('a scoped merge still shows the entire date reason before optional term coverage', async t => {
  const { call, calls } = fixture(t, [document('release')]);
  const scoped = { ...common, mode:'merge', includeDomains:['award.example.org'] };
  const wide = await call('search_web', scoped);
  const narrow = await call('search_web', { ...scoped, ...cap });
  assert.equal(narrow.truncation.responseBudget, true);
  assert.deepEqual(narrow.dateFilter, wide.dateFilter);
  assert.deepEqual(narrow.attempts, wide.attempts);
  assert.deepEqual(await complete(call, narrow), wide);
  assert.equal(calls.length, 2);
});


test('existing empty date archive keeps its token and is written only once', async t => {
  let clock = 17;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async url => {
    clock += 67;
    const one=document('release'), outside=document('older', '2024-10-09');
    if (url === 'https://mcp.exa.ai/mcp')
      return Response.json({ result:{ structuredContent:{ results:[one] } } });
    if (url === 'https://search.parallel.ai/mcp')
      return Response.json({ result:{ structuredContent:{ results:[{ ...outside, publish_date:outside.publishedDate }] } } });
    if (url === 'https://api.firecrawl.dev/v2/search') return Response.json({ data:{ web:[] } });
    assert.equal(url, 'https://api.keenable.ai/v1/search/public');
    return Response.json({ results:[{ ...outside, published_at:outside.publishedDate }] });
  });
  const writes = [], oldCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable:true, value:{ default:{
    async put(key,response){ writes.push({ id:new URL(key.url).pathname.slice(1), raw:await response.text() }); },
  } } });
  t.after(() => {
    if (oldCaches) Object.defineProperty(globalThis, 'caches', oldCaches);
    else delete globalThis.caches;
  });
  const args = { ...common, mode:'merge', providers:['exa','parallel','firecrawl','keenable'], maxProviders:4 };
  const call = async (name, options) => {
    const r = await callTool(defs.find(def => def.name === 'nue_mcp_' + name), options);
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.ok(Buffer.byteLength(r.content[0].text) <= 1000);
    return r.structuredContent;
  };
  const narrow = await call('search_web', { ...args, ...cap });
  assert.equal(writes.length, 1);
  assert.equal(narrow.continuation.id, writes[0].id);
  const stored = await complete(call, narrow);
  assert.deepEqual(JSON.parse(writes[0].raw), stored);
  assert.equal(stored.providerOutcomes, undefined, 'previously saved shape is retained');
  assert.equal(stored.attempts.length, 4);
  assert.deepEqual(narrow.providerOutcomes, { withCandidates:0, empty:4, failed:0 });
  assert.deepEqual(narrow.dateFilter, stored.dateFilter);
  assert.deepEqual(narrow.dateFilter.candidateRows, { considered:3, inWindow:0, outsideWindow:2, withoutUsableDate:1 });
});

test('an empty date explanation carries the real failed-batch count before optional empty attempts', async t => {
  const calls = [];
  let clock = 17;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    clock += 67;
    if (url === 'https://mcp.exa.ai/mcp')
      return Response.json({ result:{ structuredContent:{ results:[document('release')] } } });
    if (url === 'https://search.parallel.ai/mcp')
      return Response.json({ result:{ structuredContent:{ results:[] } } });
    if (url === 'https://api.firecrawl.dev/v2/search')
      return new Response('temporary upstream failure', { status:503 });
    assert.equal(url, 'https://api.keenable.ai/v1/search/public');
    return Response.json({ results:[] });
  });
  const call = async (name, options) => {
    const r = await callTool(defs.find(def => def.name === 'nue_mcp_' + name), options);
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.ok(r.content[0].text.length <= 1000 && Buffer.byteLength(r.content[0].text) <= 1000);
    return r.structuredContent;
  };
  const narrow = await call('search_web', { ...common, mode:'merge',
    providers:['exa','parallel','firecrawl','keenable'], maxProviders:4,
    maxOutputChars:900,maxUtf8Bytes:900,maxTokens:900 });
  assert.deepEqual(narrow.dateFilter.candidateRows, { considered:1, inWindow:0, outsideWindow:0, withoutUsableDate:1 });
  assert.deepEqual(narrow.providerOutcomes, { withCandidates:0, empty:3, failed:1 });
  const stored = await complete(call, narrow);
  assert.equal(stored.providerOutcomes, undefined, 'old archive retained, no summary invented in it');
  assert.deepEqual(stored.attempts.map(x => [x.vendor,x.outcome]), [
    ['Exa','empty'], ['Parallel','empty'], ['Firecrawl','failed'], ['Keenable','empty'],
  ]);
  assert.equal(stored.attempts[2].code, 'UPSTREAM');
  assert.equal(calls.length, 4);
});
