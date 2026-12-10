import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetOutput } from '../lib/output-budget.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const threadId = '2a7eea4e-7ea8-407f-a28a-072800e4d3da';
const origin = 'https://docs.example.org';

async function call(name, args, config) {
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_' + name);
  const result = await callTool(def, args, config);
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(def.output.safeParse(result.structuredContent).success, true);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  return result.structuredContent;
}

function cacheWrites(t) {
  const saved = [];
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async put(key, response) { saved.push({ key: key.url, text: await response.text() }); },
  } } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'caches', prior);
    else delete globalThis.caches;
  });
  return saved;
}

function fits(value, caps) {
  const raw = JSON.stringify(value);
  assert.ok(raw.length <= (caps.maxOutputChars ?? Infinity));
  assert.ok(Buffer.byteLength(raw) <= (caps.maxUtf8Bytes ?? Infinity));
}

async function readAll(cursor) {
  let text = '', offset = cursor.offset, pages = 0;
  do {
    const caps = { maxOutputChars: 1012, maxUtf8Bytes: 1033 };
    const page = await call('read_output', { id: cursor.id, offset, ...caps });
    fits(page, caps);
    assert.equal(page.offset, offset);
    assert.equal(page.totalChars, cursor.totalChars);
    assert.ok(page.text.length > 0 && page.text.isWellFormed());
    text += page.text;
    offset = page.nextOffset;
    assert.equal(text.length, offset ?? cursor.totalChars);
    assert.ok(++pages < 40);
  } while (offset !== undefined);
  assert.ok(pages > 1, 'the final page must also be read');
  return text;
}

function researchFixture(text) {
  const legacy = {
    status: 'done', threadId, phase: 'read', budget: { maxProviders: 2, maxPages: 12 },
    used: { providers: 2, pages: 1 }, queries: ['municipal report'], nextQuery: 1,
    sources: [{ url: 'https://municipal.example.org/report', title: 'Ordinary municipal report',
      passages: [{ start: 0, end: text.length, text }] }],
    errors: [], remainingPages: 0,
  };
  const pageProgress = { chargedAttempts: 1, remainingAttempts: 11, settledAttempts: 1,
    unconfirmedAttempts: 0, retryAttempts: 0, processedCandidates: 1, pendingCandidates: 0,
    deduplicatedSources: 1 };
  const full = { ...legacy, pageProgress };
  let calls = 0;
  const config = { async researchJob(args) {
    assert.equal(args.action, 'status');
    assert.equal(args.threadId, threadId);
    ++calls;
    return full;
  } };
  return { legacy, full, get calls() { return calls; },
    status: caps => call('research', { action: 'status', threadId, ...caps }, config) };
}

test('research progress is optional at the exact old character boundary and both status views retain their real totals', async t => {
  const saves = cacheWrites(t);
  const f = researchFixture('A real saved evidence paragraph about civic reports. '.repeat(13));
  const boundary = JSON.stringify(f.legacy).length;
  assert.equal(boundary, 1062); // Independent Astra reproducer, ASCII.
  for (const cap of [boundary, JSON.stringify(f.full).length - 1]) {
    const result = await f.status({ maxOutputChars: cap });
    assert.deepEqual(result, f.legacy, 'optional telemetry must not create a cursor or displace one complete source');
  }
  const fullCap = JSON.stringify(f.full).length;
  assert.deepEqual(await f.status({ maxOutputChars: fullCap }), f.full);
  assert.equal(saves.length, 0, 'a complete old projection must not cause an unseen snapshot to be persisted');

  const short = await f.status({ maxOutputChars: boundary - 1 });
  assert.equal(short.status, f.legacy.status);
  assert.deepEqual(short.sources[0].passages, f.legacy.sources[0].passages);
  const { threadId, status, phase, continuation, sources } = short;
  assert.ok(JSON.stringify({ threadId, status, phase, continuation, sources, pageProgress: f.full.pageProgress }).length > boundary - 1);
  assert.equal(short.pageProgress, undefined, 'a whole quote takes precedence over telemetry when both cannot fit');
  assert.equal(saves.length, 1, 'save exactly the snapshot represented by the returned cursor');
  const beforeRead = f.calls;
  const raw = await readAll(short.continuation);
  assert.equal(f.calls, beforeRead, 'read_output must not run the research job');
  assert.deepEqual(saves[0], { key: 'https://mcp-output.invalid/' + short.continuation.id, text: raw });
  assert.deepEqual(JSON.parse(raw), f.full, 'the cursor stores all telemetry and source evidence when its true size fits');
});

test('research progress also leaves an already complete UTF-8-limited status untouched', async t => {
  const saves = cacheWrites(t);
  const f = researchFixture('档案说明：🌙 原文证据仍可用于查核地方报告。'.repeat(22));
  const bytes = result => Buffer.byteLength(JSON.stringify(result));
  const cap = bytes(f.legacy);
  assert.ok(cap > 1000 && cap > JSON.stringify(f.legacy).length + 200);
  const caps = { maxOutputChars: 2000, maxUtf8Bytes: cap };
  const exact = await f.status(caps);
  fits(exact, caps);
  assert.deepEqual(exact, f.legacy);
  assert.deepEqual(await f.status({ ...caps, maxUtf8Bytes: bytes(f.full) }), f.full);
  assert.equal(saves.length, 0);
  const short = await f.status({ ...caps, maxUtf8Bytes: cap - 1 });
  fits(short, { ...caps, maxUtf8Bytes: cap - 1 });
  assert.equal(saves.length, 1);
  assert.deepEqual(JSON.parse(await readAll(short.continuation)), f.full);
});

const omitProvenance = ({ firstSource, ...row }) => row;

test('an extra digit in the map snapshot never displaces the sitemap 404; recover the chosen bytes through the tail', async t => {
  const saves = cacheWrites(t);
  const requests = [];
  const links = Array.from({ length: 29 }, (_, i) =>
    '<a href="/releases/' + i + '/">Release ' + i + ' ' + 'notes '.repeat(53).slice(0, 260) + 'X</a>').join('\n');
  t.mock.method(globalThis, 'fetch', async href => {
    const u = new URL(href);
    assert.equal(u.origin, origin);
    requests.push(u.pathname);
    if (u.pathname === '/index/') return new Response(links, { headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /');
    assert.equal(u.pathname, '/sitemap.xml');
    return new Response(null, { status: 404 });
  });
  const map = caps => call('map_site', { url: origin + '/index/', engine: 'local', limit: 29, ...caps });
  const full = await map({});
  const legacy = { ...full, links: full.links.map(omitProvenance) };
  const baseRaw = JSON.stringify(legacy), newRaw = JSON.stringify(full);
  assert.equal(baseRaw.length, 9748);
  assert.equal(newRaw.length, 10531);
  assert.equal(saves.length, 0);
  assert.equal(full.links.length, 29);
  assert.ok(full.links.every(row => row.firstSource === 'input-page'));
  assert.match(full.warnings[0], /sitemap\.xml: direct fetch returned HTTP 404/u);

  for (const cap of [1275, 1276, 1277]) {
    for (const caps of [{ maxOutputChars: cap }, { maxOutputChars: 2000, maxUtf8Bytes: cap }]) {
      const projected = await budgetOutput(legacy, caps);
      const before = saves.length;
      const result = await map(caps);
      fits(result, caps);
      assert.deepEqual(result.links.map(omitProvenance), projected.links);
      assert.deepEqual(result.warnings, projected.warnings);
      assert.equal(result.links.length, 3);
      assert.equal(result.warnings.length, Number(cap >= 1276));
      const expectedRaw = cap === 1276 ? baseRaw : newRaw;
      assert.equal(result.continuation.totalChars, expectedRaw.length);
      assert.equal(saves.length, before + 1);
      const reads = requests.length;
      const raw = await readAll(result.continuation);
      assert.equal(requests.length, reads, 'continuation reads cannot fetch the website again');
      assert.equal(raw, expectedRaw);
      assert.deepEqual(saves.at(-1), { key: 'https://mcp-output.invalid/' + result.continuation.id, text: raw });
      assert.deepEqual(requests.slice(-3), ['/index/', '/robots.txt', '/sitemap.xml']);
    }
  }

  const before = saves.length;
  const exact = await map({ maxOutputChars: baseRaw.length });
  assert.deepEqual(exact, legacy);
  const spare = await map({ maxOutputChars: baseRaw.length + 27 });
  assert.deepEqual(spare.links.map(omitProvenance), legacy.links);
  assert.deepEqual(spare.warnings, legacy.warnings);
  assert.equal(spare.continuation, undefined);
  assert.equal(spare.links.filter(row => row.firstSource).length, 1);
  assert.equal(saves.length, before);
});
