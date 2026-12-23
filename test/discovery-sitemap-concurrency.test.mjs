import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { callTool, getTools } from '../lib/tools.mjs';

const origin = 'https://docs.example.org';
const def = getTools('full').find((tool) => tool.name === 'nue_mcp_map_site');
const plain = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain' } });
const xml = (body) => new Response(body, { headers: { 'content-type': 'application/xml' } });

test('fetches sitemap waves at 2-way concurrency and commits links and warnings in deterministic FIFO order', { timeout: 5_000 }, async (t) => {
  const children = Array.from({ length: 6 }, (_, i) => `${origin}/sitemap-${i}.xml`);
  let active = 0, maxActive = 0;
  let releaseWave1, releaseWave2;
  const wave1Ready = new Promise((resolve) => { releaseWave1 = resolve; });
  const wave2Ready = new Promise((resolve) => { releaseWave2 = resolve; });
  const wave1Seen = new Set(), wave2Seen = new Set();

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    if (url === `${origin}/`) return plain('Home');
    if (url === `${origin}/robots.txt`) return plain(`Sitemap: ${origin}/sitemap.xml\n`);
    if (url === `${origin}/sitemap.xml`) {
      return xml('<sitemapindex>' + children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join('') + '</sitemapindex>');
    }
    active++;
    if (active > maxActive) maxActive = active;
    try {
      if (url === children[0] || url === children[1]) {
        wave1Seen.add(url);
        if (wave1Seen.size === 2) releaseWave1();
        await wave1Ready;
        // Reverse completion order: child 1 fails fast while child 0 finishes slower.
        if (url === children[0]) {
          await sleep(25);
          return xml(`<urlset><url><loc>${origin}/guides/alpha-first</loc></url></urlset>`);
        }
        return new Response(null, { status: 500 });
      }
      if (url === children[2] || url === children[3]) {
        wave2Seen.add(url);
        if (wave2Seen.size === 2) releaseWave2();
        await wave2Ready;
        // Reverse completion order again: child 3 returns a link first, child 2 errors slower.
        if (url === children[2]) {
          await sleep(25);
          return new Response(null, { status: 404 });
        }
        return xml(`<urlset><url><loc>${origin}/guides/alpha-fourth</loc></url></urlset>`);
      }
      assert.fail(`unexpected fetch beyond MAX_SITEMAPS=5: ${url}`);
    } finally {
      active--;
    }
  });

  const result = await callTool(def, { url: origin, query: 'alpha', limit: 5, engine: 'local' }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  const sc = result.structuredContent;

  assert.equal(maxActive, 2, 'sitemap waves must run at 2-way concurrency without exceeding opening host load');
  assert.equal(sc.truncated, true, 'remaining children past MAX_SITEMAPS=5 still mark truncated');
  assert.deepEqual(sc.links, [
    { url: `${origin}/guides/alpha-first`, firstSource: 'sitemap' },
    { url: `${origin}/guides/alpha-fourth`, firstSource: 'sitemap' },
  ]);
  assert.equal(sc.warnings.length, 2);
  assert.match(sc.warnings[0], /sitemap-1\.xml:.*HTTP 500/u, 'FIFO warning order preserved');
  assert.match(sc.warnings[1], /sitemap-2\.xml:.*HTTP 404/u, 'FIFO warning order preserved');
});

test('preserves textWarnings filtering when fallback XML fails before slow robots-advertised text sitemap', { timeout: 5_000 }, async (t) => {
  const list = `${origin}/urls.txt`;
  const fallback = `${origin}/sitemap.xml`;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    if (url === `${origin}/`) return plain('Home');
    if (url === `${origin}/robots.txt`) return plain(`Sitemap: ${list}\n`);
    if (url === list) {
      await sleep(30);
      return plain(`${origin}/guides/target-page\n`);
    }
    if (url === fallback) return new Response(null, { status: 404 });
    assert.fail(`unexpected fetch ${url}`);
  });

  const result = await callTool(def, { url: origin, query: 'target-page', limit: 5, engine: 'local' }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  const sc = result.structuredContent;
  assert.deepEqual(sc.links, [{ url: `${origin}/guides/target-page`, firstSource: 'sitemap' }]);
  assert.equal(sc.warnings.length, 1, 'text sitemap XML parse warning stripped while 404 warning stays');
  assert.match(sc.warnings[0], /sitemap\.xml:.*HTTP 404/u);
});

test('deduplicates an index child already shifted into the current wave and keeps exact MAX_SITEMAPS=5 budget', { timeout: 5_000 }, async (t) => {
  const idx = `${origin}/index.xml`;
  const fallback = `${origin}/sitemap.xml`;
  const extra = [1, 2, 3].map((n) => `${origin}/part-${n}.xml`);
  const requested = [];

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    requested.push(url);
    if (url === `${origin}/`) return plain('Home');
    if (url === `${origin}/robots.txt`) return plain(`Sitemap: ${idx}\n`);
    if (url === idx) {
      // References fallback (already in wave 1) plus 3 new parts -> 5 unique sitemaps total.
      return xml('<sitemapindex>' + [fallback, ...extra].map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join('') + '</sitemapindex>');
    }
    return xml(`<urlset><url><loc>${origin}/page/${url.slice(url.lastIndexOf('/') + 1, -4)}</loc></url></urlset>`);
  });

  const result = await callTool(def, { url: origin, engine: 'local', limit: 4 }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  const sc = result.structuredContent;
  assert.equal(sc.truncated, false, 'duplicate wave member must not consume a budget slot or mark truncated');
  assert.equal(sc.discovered, 4);
  assert.deepEqual(requested.filter((u) => u.endsWith('.xml')), [idx, fallback, ...extra]);
});

test('falls back to serial wave width=1 near deadline without issuing speculative extra requests', { timeout: 5_000 }, async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s1 = `${origin}/s1.xml`;
  const s2 = `${origin}/s2.xml`;
  const requested = [];

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    requested.push(url);
    if (url === `${origin}/`) return plain('Home');
    if (url === `${origin}/robots.txt`) {
      now += 19_500; // 4500ms remaining (<= 5000ms single-sitemap cap)
      return plain(`Sitemap: ${s1}\nSitemap: ${s2}\n`);
    }
    if (url === s1) {
      now += 4_500; // reaches exact 24s deadline
      return xml(`<urlset><url><loc>${origin}/from-s1</loc></url></urlset>`);
    }
    assert.fail(`near-deadline guard must not speculatively fetch ${url}`);
  });

  const result = await callTool(def, { url: origin, query: 'from-s1', engine: 'local', limit: 1 }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  const sc = result.structuredContent;
  assert.deepEqual(sc.links, [{ url: `${origin}/from-s1`, firstSource: 'sitemap' }]);
  assert.equal(sc.truncated, true);
  assert.deepEqual(sc.warnings, []);
  assert.deepEqual(requested, [`${origin}/`, `${origin}/robots.txt`, s1]);
});

test('caller AbortSignal cancels an in-flight sitemap wave without starting later waves', { timeout: 5_000 }, async (t) => {
  const children = [0, 1, 2, 3].map((i) => `${origin}/c-${i}.xml`);
  const started = [];
  let bothStarted;
  const waveReady = new Promise((resolve) => { bothStarted = resolve; });
  const controller = new AbortController();

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    started.push(url);
    if (url === `${origin}/`) return plain('Home');
    if (url === `${origin}/robots.txt`) return plain(`Sitemap: ${origin}/sitemap.xml\n`);
    if (url === `${origin}/sitemap.xml`) {
      return xml('<sitemapindex>' + children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join('') + '</sitemapindex>');
    }
    if (started.filter((u) => u.includes('/c-')).length === 2) bothStarted();
    await sleep(60_000, null, { signal: init?.signal });
  });

  const pending = callTool(def, { url: origin, engine: 'local', limit: 10 }, { fetch: { publicOnly: true } }, controller.signal);
  await waveReady;
  controller.abort();
  const reply = await pending;
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /ABORTED/u);
  assert.deepEqual(started.filter((u) => u.includes('/c-')), children.slice(0, 2));
});
