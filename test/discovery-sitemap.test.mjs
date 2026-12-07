import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { callTool, getTools } from '../lib/tools.mjs';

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
  assert.deepEqual(result.structuredContent.links, [{ url: origin + '/guides/install' }]);
  assert.ok(result.structuredContent.warnings.some(message => message.includes('Redirect left requested scope')));
  assert.ok(!requested.some(url => url.startsWith('https://external.example.org/')));
});

test('local discovery bounds decompressed sitemap bytes', async t => {
  t.mock.method(globalThis, 'fetch', async url =>
    url === origin + '/sitemap.xml' ? gzip('x'.repeat(1100000)) : text('Public documentation'));
  const result = await callTool(def, { url: origin, engine: 'local' }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.links, []);
  assert.ok(result.structuredContent.warnings.some(message => message.includes('Sitemap decompression response exceeds')));
});
