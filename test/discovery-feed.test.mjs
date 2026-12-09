import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const origin = 'https://example.org';
const tool = getTools('full').find(item => item.name === 'nue_mcp_map_site');
const response = (body, type) => new Response(body, { headers: { 'content-type': type } });
const mapFeed = args => callTool(tool, { engine: 'feed', ...args });

test('site mapping discovers an advertised RSS feed and ranks the publisher entries', async t => {
  const page = '<html><head><!-- <link rel="alternate" type="application/rss+xml" href="/decoy"> -->' +
    '<template><template></template><link rel="alternate" type="application/rss+xml" href="/inert"></template>' +
    '<link rel="alternate" type="application/rss+xml" href="https://other.example/feed">' +
    '<link rel="alternate" type="application/rss+xml" href="/redirect">' +
    '<link rel="ALTERNATE" type="application/rss+xml" href="./feed.xml?a=1&amp;b=2">' +
    '</head></html>';
  const feed = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>New themes</title><link>/blog/theme/</link></item>
    <item><title>Formatting &amp; export</title><link>format/</link>
      <description><![CDATA[<p>Preserve line breaks.</p>]]></description>
      <pubDate>Tue, 08 Dec 2026 13:20:00 GMT</pubDate></item>
    <item><title>Duplicate</title><link>format/#help</link></item>
    <item><title>External</title><link>https://other.example/blog/format</link></item>
  </channel></rss>`;
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url === origin + '/blog/') return response(page, 'text/html');
    if (url === origin + '/redirect') return new Response('', {
      status: 302, headers: { location: 'https://other.example/feed' },
    });
    assert.equal(url, origin + '/blog/feed.xml?a=1&b=2');
    return response(feed, 'application/rss+xml');
  });
  const reply = await mapFeed({ url: origin + '/blog/', query: 'preserve line breaks' });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  const output = reply.structuredContent;
  assert.equal(output.manifestUrl, origin + '/blog/feed.xml?a=1&b=2');
  assert.equal(output.discovered, 2);
  assert.deepEqual(output.links, [{ url: origin + '/blog/format/', title: 'Formatting & export',
    description: 'Preserve line breaks.', published: 'Tue, 08 Dec 2026 13:20:00 GMT', firstSource: 'publication-feed' }]);
  assert.match(output.warnings[0], /Redirect left requested scope/u);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [
    origin + '/blog/', origin + '/redirect', origin + '/blog/feed.xml?a=1&b=2',
  ]);
});

test('Atom mapping resolves xml:base and exposes the distinct published and updated dates', async t => {
  const feed = `<a:feed xmlns:a="http://www.w3.org/2005/Atom" xml:base="/notes/">
    <a:entry xml:base="v2/">
      <a:title type="html">Version &lt;em&gt;2&lt;/em&gt;</a:title>
      <a:link rel="enclosure" href="archive.zip" />
      <a:link rel="alternate" href="https://other.example/copy" />
      <a:link type="text/html" href="intro?a=1&amp;b=2#install" />
      <a:summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Markup <b>changes</b></div></a:summary>
      <a:published>2026-12-08T14:00:00Z</a:published>
      <a:updated>2026-12-08T15:00:00Z</a:updated>
    </a:entry>
  </a:feed>`;
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(feed, 'application/atom+xml'));
  const reply = await mapFeed({ url: origin + '/releases.atom' });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.equal(reply.structuredContent.manifestUrl, origin + '/releases.atom');
  assert.deepEqual(reply.structuredContent.links, [{ url: origin + '/notes/v2/intro?a=1&b=2',
    title: 'Version 2', description: 'Markup changes', published: '2026-12-08T14:00:00Z',
    updated: '2026-12-08T15:00:00Z', firstSource: 'publication-feed' }]);
  assert.equal(fetch.mock.callCount(), 1);
});

test('feed mapping returns a diagnostic for an invalid feed', async t => {
  t.mock.method(globalThis, 'fetch', async () => response('<rss><channel><item>', 'application/rss+xml'));
  const reply = await mapFeed({ url: origin + '/broken' });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.deepEqual(reply.structuredContent.links, []);
  assert.match(reply.structuredContent.warnings[0], /Invalid XML feed/u);
});
