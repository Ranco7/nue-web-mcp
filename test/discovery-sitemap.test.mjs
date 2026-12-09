import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { callTool, getTools } from '../lib/tools.mjs';
import { MAX_SITEMAP_BYTES } from '../lib/sitemap.mjs';

const origin = 'https://docs.example.org';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_map_site');
const gzip = body => new Response(gzipSync(body), { headers: { 'content-type': 'application/gzip' } });
const text = body => new Response(body, { headers: { 'content-type': 'text/plain' } });

test('local discovery reads gzip sitemap indexes and applies scope before redirects', async t => {
  const requested = [];
  const pages = new Map([
    [origin + '/', () => text('Public documentation')],
    [origin + '/robots.txt', () => text('Sitemap: ' + origin + '/index.xml.gz')],
    [origin + '/index.xml.gz', () => gzip('<sitemapindex><sitemap><loc>' + origin +
      '/pages.xml.gz</loc></sitemap><sitemap><loc>' + origin + '/redirect.xml</loc></sitemap></sitemapindex>')],
    [origin + '/sitemap.xml', () => new Response(null, { status: 404 })],
    [origin + '/pages.xml.gz', () => gzip('<urlset><url><loc>' + origin +
      '/guides/install</loc></url><url><loc>https://external.example.org/guides/install</loc></url></urlset>')],
    [origin + '/redirect.xml', () => new Response(null, {
      status: 302, headers: { location: 'https://external.example.org/sitemap.xml' },
    })],
  ]);
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(url);
    assert.ok(pages.has(url), url);
    return pages.get(url)();
  });
  const result = await callTool(def, { url: origin, query: 'install', limit: 1, engine: 'local' }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(result.structuredContent.links, [{ url: origin + '/guides/install', firstSource: 'sitemap' }]);
  assert.ok(result.structuredContent.warnings.some(message => message.includes('Redirect left requested scope')));
  assert.ok(!requested.some(url => url.startsWith('https://external.example.org/')));
});

test('local discovery bounds decompressed sitemap bytes', async t => {
  t.mock.method(globalThis, 'fetch', async url =>
    url === origin + '/sitemap.xml' ? gzip('<urlset><!--' + 'x'.repeat(MAX_SITEMAP_BYTES) + '--></urlset>') : text('Public documentation'));
  const result = await callTool(def, { url: origin, engine: 'local' }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.links, []);
  assert.equal(result.structuredContent.truncated, true);
  assert.ok(result.structuredContent.warnings.some(message => message.includes('Sitemap decompression response exceeds')));
});

test('local discovery scans large XML and gzip documents for late URLs', async t => {
  const target = origin + '/guides/late-publisher-manual?lang=ja&mode=print';
  const filler = Array.from({ length: 12000 }, (_, i) =>
    '<url><loc>' + origin + '/release-notes/archive/generated/change-identifier-' + i + '</loc></url>').join('');
  assert.ok(Buffer.byteLength(filler) > 1024 * 1024);
  const sitemap = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">' +
    '<!-- <loc>' + origin + '/late-publisher-manual-comment</loc> -->' +
    '<url><loc>' + origin + '/about</loc><image:image><image:loc>' + origin +
    '/late-publisher-manual-image</image:loc></image:image></url>' + filler +
    '<url><loc><![CDATA[' + target + ']]></loc></url></urlset>';
  for (const wrap of [text, gzip]) {
    await t.test(wrap === gzip ? 'gzip' : 'XML', async t => {
      t.mock.method(globalThis, 'fetch', async url => url === origin + '/sitemap.xml' ? wrap(sitemap) : text('Public documentation'));
      const result = await callTool(def, { url: origin, engine: 'local', limit: 3, query: 'late-publisher-manual' });
      assert.equal(result.isError, undefined, result.content[0].text);
      assert.deepEqual(result.structuredContent.links, [{ url: target, firstSource: 'sitemap' }]);
      assert.equal(result.structuredContent.discovered, 12002);
      assert.equal(result.structuredContent.truncated, false);
    });
  }
});

test('a large index respects the five-sitemap request budget and reports remaining entries', async t => {
  const requested = [];
  const children = Array.from({ length: 10 }, (_, i) => origin + '/sitemap-' + i + '.xml');
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(url);
    if (url === origin + '/sitemap.xml') return text('<sitemapindex>' + children.map(child =>
      '<sitemap><loc>' + child + '</loc></sitemap>').join('') + '</sitemapindex>');
    if (children.includes(url)) return text('<urlset><url><loc>' + origin + '/guides/document' +
      '</loc></url></urlset>');
    return text('Public documentation');
  });
  const result = await callTool(def, { url: origin, engine: 'local', limit: 1, query: 'document' });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(result.structuredContent.links, [{ url: origin + '/guides/document', firstSource: 'sitemap' }]);
  assert.equal(result.structuredContent.truncated, true);
  assert.deepEqual(requested.filter(url => url.endsWith('.xml')), [origin + '/sitemap.xml', ...children.slice(0, 4)]);
});
