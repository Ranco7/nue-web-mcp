import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { budgetOutput } from '../lib/output-budget.mjs';

const origin = 'https://docs.example.org';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_map_site');
const text = body => new Response(body, { headers: { 'content-type': 'text/plain' } });
const html = body => new Response('<!doctype html><html><body>' + body + '</body></html>',
  { headers: { 'content-type': 'text/html' } });

function site(t, routes) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    const u = new URL(href);
    assert.equal(u.origin, origin);
    requests.push(u.pathname);
    if (u.pathname in routes) return routes[u.pathname]();
    assert.equal(u.pathname, '/robots.txt');
    return text('User-agent: *\nAllow: /');
  });
  return requests;
}
async function discover(args) {
  const r = await callTool(def, { url: origin + '/docs/', engine: 'local', limit: 1, ...args });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.equal(def.output.safeParse(r.structuredContent).success, true);
  return r.structuredContent;
}

test('a 404 sitemap is an attempted stage, not the provenance of an input-page link', async t => {
  const requests = site(t, {
    '/docs/': () => html('<a href="/releases/">Release notes</a>'),
    '/sitemap.xml': () => new Response(null, { status: 404 }),
  });
  const r = await discover({ query: 'release notes' });
  assert.equal(r.engine, 'sitemap'); // Historical engine label, not link attribution.
  assert.deepEqual(r.stages, ['sitemap']);
  assert.match(r.warnings[0], /\/sitemap\.xml: direct fetch returned HTTP 404/u);
  assert.deepEqual(r.links, [{ url: origin + '/releases/', title: 'Release notes', firstSource: 'input-page' }]);
  assert.deepEqual(requests, ['/docs/', '/robots.txt', '/sitemap.xml']);
});

test('mixed discovery records where each URL first appeared, not later duplicate sightings', async t => {
  const requests = site(t, {
    '/docs/': () => html('<a href="/releases/">Release notes</a>'),
    '/sitemap.xml': () => text(`<urlset>
      <url><loc>${origin}/releases/#latest</loc></url>
      <url><loc>${origin}/releases/archive</loc></url></urlset>`),
  });
  const r = await discover({ query: 'releases', limit: 2 });
  assert.deepEqual(r.links, [
    { url: origin + '/releases/', title: 'Release notes', firstSource: 'input-page' },
    { url: origin + '/releases/archive', firstSource: 'sitemap' },
  ]);
  assert.deepEqual(requests, ['/docs/', '/robots.txt', '/sitemap.xml']);
});

test('a later linked-page title may improve an existing row without replacing its first source', async t => {
  const requests = site(t, {
    '/docs/': () => html('<a href="/notes/">Updates</a>'),
    '/sitemap.xml': () => text(`<urlset><url><loc>${origin}/news/</loc></url></urlset>`),
    '/notes/': () => html('<a href="/news/">Release notes</a><a href="/history/">Release history</a>'),
    '/news/': () => html('<h1>News</h1>'),
  });
  const r = await discover({ query: 'release', limit: 2 });
  assert.deepEqual(r.links, [
    { url: origin + '/news/', title: 'Release notes', firstSource: 'sitemap' },
    { url: origin + '/history/', title: 'Release history', firstSource: 'linked-page' },
  ]);
  assert.deepEqual(r.stages, ['sitemap', 'homepage-crawl']);
  assert.deepEqual(requests, ['/docs/', '/robots.txt', '/sitemap.xml', '/notes/', '/news/']);
});

const withoutSource = ({ firstSource, ...link }) => link;

function releaseIndex(t, count) {
  const entries = Array.from({ length: count }, (_, i) =>
    `<a href="/releases/${i}/">Release ${i} ${'记录'.repeat(34)}</a>`).join('');
  return site(t, {
    '/docs/': () => html(entries),
    '/sitemap.xml': () => new Response(null, { status: 404 }),
  });
}

test('link provenance fits into spare character and UTF-8 budgets without displacing links or warnings', async t => {
  const requests = releaseIndex(t, 16);
  const full = await discover({ limit: 16 });
  const legacy = { ...full, links: full.links.map(withoutSource) };
  const budget = { maxOutputChars: JSON.stringify(legacy).length + 62,
    maxUtf8Bytes: Buffer.byteLength(JSON.stringify(legacy)) + 62 };
  const r = await discover({ limit: 16, ...budget });
  assert.deepEqual(r.links.map(withoutSource), legacy.links);
  assert.deepEqual(r.warnings, legacy.warnings);
  assert.equal(r.continuation, undefined);
  const retained = r.links.filter(link => link.firstSource === 'input-page').length;
  assert.ok(retained > 0 && retained < r.links.length);
  assert.ok(JSON.stringify(r).length <= budget.maxOutputChars);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= budget.maxUtf8Bytes);
  assert.deepEqual(requests, ['/docs/', '/robots.txt', '/sitemap.xml',
    '/docs/', '/robots.txt', '/sitemap.xml']);
});


test('compact link previews preserve ranked legacy rows and save full first-source data for continuation', async t => {
  const requests = releaseIndex(t, 16);
  const full = await discover({ limit: 16 });
  const budget = { maxOutputChars: 1000, maxUtf8Bytes: 1000 };
  const legacy = await budgetOutput({ ...full, links: full.links.map(withoutSource) }, budget);
  const r = await discover({ limit: 16, ...budget });
  assert.ok(r.links.length > 0 && r.links.length < full.links.length);
  assert.deepEqual(r.links.map(withoutSource), legacy.links);
  assert.deepEqual(r.warnings, legacy.warnings);
  assert.ok(r.links.some(link => link.firstSource === 'input-page'));
  assert.ok(JSON.stringify(r).length <= budget.maxOutputChars);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= budget.maxUtf8Bytes);
  const saved = getTools('full').find(tool => tool.name === r.continuation.tool);
  const page = await callTool(saved, { id: r.continuation.id });
  assert.equal(page.isError, undefined, page.content[0].text);
  assert.deepEqual(JSON.parse(page.structuredContent.text), full);
  assert.deepEqual(requests, ['/docs/', '/robots.txt', '/sitemap.xml',
    '/docs/', '/robots.txt', '/sitemap.xml']);
});
