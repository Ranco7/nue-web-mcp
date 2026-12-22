import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_FEED_BYTES } from '../lib/feed.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const origin = 'https://example.org';
const tool = getTools('full').find(item => item.name === 'nue_mcp_map_site');
const fetchTool = getTools('full').find(item => item.name === 'nue_mcp_fetch');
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

const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const rss1 = 'http://purl.org/rss/1.0/';
const channel = members => `<r:channel><r:items><x:Seq>${members}</x:Seq></r:items></r:channel>`;
const rssGraph = inner => `<x:RDF xmlns:x="${rdf}" xmlns:r="${rss1}" xmlns:other="urn:other">${inner}</x:RDF>`;

test('RSS 1.0 maps sequence members to the publisher links, not declaration order or RDF identifiers', async t => {
  const articles = `<r:item x:about="urn:article:first"><r:title>First</r:title><r:link>/one</r:link></r:item>
    <r:item x:about="/subjects/second"><other:title>Noise</other:title><r:title>Second</r:title>
      <r:link xml:base="/stories/">two</r:link><r:description>Publisher note</r:description>
      <other:date>2026-12-07</other:date><r:pubDate>not an RSS 1.0 field</r:pubDate></r:item>
    <r:item x:about="urn:orphan"><r:link>/orphan</r:link></r:item>
    <r:item x:about="urn:foreign"><r:link>https://other.example/out</r:link></r:item>
    <r:item x:about="urn:ambiguous"><r:link>/duplicate-a</r:link></r:item>
    <r:item x:about="urn:ambiguous"><r:link>/duplicate-b</r:link></r:item>`;
  const members = channel(`<x:li xml:base="/subjects/" x:resource="second"/><x:li resource="urn:article:first"/>
    <x:li other:resource="urn:orphan"/><x:li x:resource="urn:missing"/><x:li x:resource="urn:ambiguous"/>
    <x:li x:resource="urn:foreign"/><x:li x:resource="urn:article:first"/>`);
  let feed;
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, origin + '/publisher.rdf');
    return response(feed, 'application/rdf+xml');
  });
  for (const inner of [members + articles, articles + members]) {
    feed = rssGraph(inner);
    const { structuredContent: result } = await mapFeed({ url: origin + '/publisher.rdf' });
    assert.equal(result.discovered, 2);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.links, [
      { url: origin + '/stories/two', title: 'Second', description: 'Publisher note', firstSource: 'publication-feed' },
      { url: origin + '/one', title: 'First', firstSource: 'publication-feed' },
    ]);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('RDF needs a publisher channel/items/Seq, in the correct namespaces', async t => {
  const seq = channel('<x:li x:resource="urn:item"/>');
  const item = '<r:item x:about="urn:item"><r:link>/one</r:link></r:item>';
  let body;
  t.mock.method(globalThis, 'fetch', async () => response(body, 'application/rdf+xml'));
  for (const structuralDecoy of [seq.replaceAll('x:Seq', 'other:Seq'), seq.replaceAll('r:items', 'other:items'),
    `<other:graph>${seq}</other:graph>`, seq + seq]) {
    body = rssGraph(structuralDecoy + item);
    const { structuredContent: result } = await mapFeed({ url: origin + '/graph' });
    assert.deepEqual(result.links, []);
    assert.match(result.warnings[0], /Expected an RSS or Atom feed/u);
  }
});

test('RSS 1.0 sequence references and subject identifiers respect the existing feed limits', async t => {
  const longId = 'urn:' + 'x'.repeat(4096);
  const feed = rssGraph(channel(`<x:li x:resource="${longId}"/>` +
    '<x:li x:resource="urn:missing"/>'.repeat(2000) + '<x:li x:resource="urn:beyond"/>') +
    `<r:item x:about="${longId}"><r:link>/overlong</r:link></r:item>
    <r:item x:about="urn:beyond"><r:link>/beyond</r:link></r:item>`);
  t.mock.method(globalThis, 'fetch', async () => response(feed, 'application/rdf+xml'));
  const { structuredContent: result } = await mapFeed({ url: origin + '/long' });
  assert.deepEqual(result.links, []);
  assert.equal(result.truncated, true);
});

test('feed mapping returns a diagnostic for an invalid feed', async t => {
  t.mock.method(globalThis, 'fetch', async () => response('<rss><channel><item>', 'application/rss+xml'));
  const reply = await mapFeed({ url: origin + '/broken' });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.deepEqual(reply.structuredContent.links, []);
  assert.match(reply.structuredContent.warnings[0], /Invalid XML feed/u);
});

const legacyFeedUrl = origin + '/feeds/posts/default';
const legacyRss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
  <item><title>Maintenance update</title><link>./december</link>
    <description>Release notes.</description>
    <pubDate>Tue, 08 Dec 2026 13:20:00 GMT</pubDate>
  </item></channel></rss>`;
const legacyAtom = `<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><title>Atom note</title><link rel="alternate" href="/notes/atom" />
    <published>2026-12-08T14:00:00Z</published><updated>2026-12-08T15:00:00Z</updated>
  </entry></feed>`;

test('direct explicit feed mode reads complete UTF-8 RSS or Atom served as application/octet-stream', async t => {
  let body = legacyRss, type = 'application/rss+xml';
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url === origin + '/legacy-redirect') return new Response('', {
      status: 301, headers: { location: '/feeds/posts/default' },
    });
    assert.equal(url, legacyFeedUrl);
    return response(body, type);
  });

  for (const [label, target, feedBody, normalType, octetType] of [
    ['direct RSS', legacyFeedUrl, legacyRss, 'application/rss+xml', 'application/octet-stream'],
    ['direct RSS with utf-8 param', legacyFeedUrl, legacyRss, 'application/rss+xml', 'application/octet-stream; charset=utf-8'],
    ['direct Atom', legacyFeedUrl, legacyAtom, 'application/atom+xml', 'application/octet-stream'],
    ['same-origin redirect', origin + '/legacy-redirect', legacyRss, 'application/rss+xml', 'application/octet-stream'],
  ]) {
    body = feedBody;
    const beforeNormal = fetch.mock.callCount();
    type = normalType;
    const normal = await mapFeed({ url: target });
    const afterNormal = fetch.mock.callCount();
    type = octetType;
    const mislabelled = await mapFeed({ url: target });
    const urls = slice => slice.map(({ arguments: [u] }) => u);
    assert.deepEqual(urls(fetch.mock.calls.slice(afterNormal)), urls(fetch.mock.calls.slice(beforeNormal, afterNormal)), label);
    assert.equal(mislabelled.isError, undefined, mislabelled.content[0].text);
    assert.deepEqual(mislabelled.structuredContent, normal.structuredContent, label);
    assert.equal(mislabelled.structuredContent.manifestUrl, legacyFeedUrl, label);
  }

  // UTF-8 BOM and multi-byte UTF-8 sequence split across the 4 KiB streaming chunk boundary.
  const head = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><!-- ';
  const mid = ' --><item><title>';
  const padLen = 4094 - 3 - Buffer.byteLength(head) - Buffer.byteLength(mid);
  body = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(`${head}${'a'.repeat(padLen)}${mid}🐍更新</title><link>/posts/bom</link></item></channel></rss>`, 'utf8'),
  ]);
  type = 'application/octet-stream';
  const splitReply = await mapFeed({ url: legacyFeedUrl });
  assert.equal(splitReply.isError, undefined, splitReply.content[0].text);
  assert.equal(splitReply.structuredContent.links[0].title, '🐍更新');
});

test('HTML-advertised feed discovery retains baseline rejection for application/octet-stream', async t => {
  const home = origin + '/', community = origin + '/feeds/community', releases = origin + '/feeds/releases';
  const makeFeed = (suffix, title, date) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
    <item><title>${title}</title><link>${origin}/${suffix}</link><pubDate>${date}</pubDate></item>
  </channel></rss>`;
  let html = '<html><head><link rel="alternate" type="application/rss+xml" href="/feeds/community">' +
    '<link rel="alternate" type="application/rss+xml" href="/feeds/releases"></head></html>';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url).pathname);
    if (url === home) return response(html, 'text/html');
    if (url === community) return response(makeFeed('picnic', 'Summer picnic', 'Thu, 17 Dec 2026 00:00:00 GMT'), 'application/octet-stream');
    assert.equal(url, releases);
    return response(makeFeed('compiler', 'Compiler release', 'Fri, 18 Dec 2026 00:00:00 GMT'), 'application/rss+xml');
  });

  for (const query of ['compiler', undefined]) {
    calls.length = 0;
    const reply = await mapFeed({ url: home, query, limit: 5, maxUtf8Bytes: 1000 });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    const out = reply.structuredContent;
    assert.deepEqual(calls, ['/', '/feeds/community', '/feeds/releases']);
    assert.equal(out.manifestUrl, releases);
    assert.deepEqual(out.links, [{
      url: origin + '/compiler', title: 'Compiler release',
      published: 'Fri, 18 Dec 2026 00:00:00 GMT', firstSource: 'publication-feed',
    }]);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /\/feeds\/community: URL serves application\/octet-stream/u);
  }

  // Even when an advertised octet-stream feed is the sole link, HTML discovery stays on baseline behavior.
  html = '<html><head><link rel="alternate" type="application/rss+xml" href="/feeds/community"></head></html>';
  calls.length = 0;
  const sole = await mapFeed({ url: home });
  assert.deepEqual(calls, ['/', '/feeds/community']);
  assert.deepEqual(sole.structuredContent.links, []);
  assert.equal(sole.structuredContent.manifestUrl, undefined);
  assert.match(sole.structuredContent.warnings[0], /not readable text/u);
});

test('non-feed octet-stream, other binary MIME, and non-feed callers retain normal binary rejection', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGvQAAAAASUVORK5CYII=', 'base64');
  const html = '<!DOCTYPE html><html><head><link rel="alternate" type="application/rss+xml" href="/feeds/posts/default"></head></html>';
  let body = png, type = 'application/octet-stream';
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(body, type));

  for (const [label, sample, mime] of [
    ['PNG bytes', png, 'application/octet-stream'],
    ['HTML disguised as octet-stream', html, 'application/octet-stream'],
    ['non-feed XML', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'application/octet-stream'],
    ['DOCTYPE feed', '<!DOCTYPE rss><rss version="2.0"><channel><item><link>/a</link></item></channel></rss>', 'application/octet-stream'],
    ['malformed RSS', '<rss version="2.0"><channel><item>', 'application/octet-stream'],
    ['other binary MIME', legacyRss, 'application/zip'],
  ]) {
    body = sample;
    type = mime;
    const mapped = await mapFeed({ url: origin + '/blob' });
    assert.deepEqual(mapped.structuredContent.links, [], label);
    assert.equal(mapped.structuredContent.manifestUrl, undefined, label);
    assert.match(mapped.structuredContent.warnings[0], /not readable text/u, label);
  }
  assert.equal(fetch.mock.callCount(), 6);

  body = legacyRss;
  type = 'application/octet-stream';
  const direct = await callTool(fetchTool, { url: legacyFeedUrl, reader: 'direct', format: 'raw' });
  assert.equal(direct.isError, true);
  assert.match(direct.content[0].text, /not readable text/u);

  const llms = await callTool(tool, { url: origin + '/llms.txt', engine: 'llms' });
  assert.deepEqual(llms.structuredContent.links, []);
  assert.match(llms.structuredContent.warnings[0], /not readable text/u);

  const local = await callTool(tool, { url: legacyFeedUrl, engine: 'local' });
  assert.deepEqual(local.structuredContent.links, []);
  assert.match(local.structuredContent.warnings[0], /not readable text/u);
});

test('direct mislabelled feed enforces completeness, unified UTF-8 labels, fatal decoding, and read cap', async t => {
  const latinDecl = legacyRss.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"');
  const latinBytes = Buffer.from(latinDecl.replace('Maintenance update', 'Café maintenance'), 'latin1');
  let factory;
  const fetch = t.mock.method(globalThis, 'fetch', async () => factory());

  for (const [http, xml] of [
    ['csUTF8', 'UTF-8'],
    ['UTF-8', 'csUTF8'],
    ['unicode-1-1-utf-8', 'UTF-8'],
    ['UTF-8', 'unicode-1-1-utf-8'],
    ['utf8', 'utf8'],
    ['UTF-8', 'Utf-8'],
  ]) {
    const body = legacyRss.replace('encoding="UTF-8"', `encoding="${xml}"`);
    factory = () => response(body, `application/xml; charset=${http}`);
    const normal = await mapFeed({ url: legacyFeedUrl });
    factory = () => response(body, `application/octet-stream; charset=${http}`);
    const mislabelled = await mapFeed({ url: legacyFeedUrl });
    assert.deepEqual(mislabelled.structuredContent, normal.structuredContent, `http=${http} xml=${xml}`);
    assert.equal(mislabelled.structuredContent.links.length, 1, `http=${http} xml=${xml}`);
  }

  for (const [label, make] of [
    ['HTTP 206 partial', () => new Response(legacyRss, {
      status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-10/999' },
    })],
    ['HTTP 200 with Content-Range', () => new Response(legacyRss, {
      status: 200, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-10/999' },
    })],
    ['invalid UTF-8 bytes', () => response(latinBytes, 'application/octet-stream')],
    ['truncated UTF-8 tail', () => response(Buffer.concat([Buffer.from(legacyRss), Buffer.from([0xe2, 0x82])]), 'application/octet-stream; charset=csUTF8')],
    ['non-UTF-8 xmlDecl', () => response(latinDecl, 'application/octet-stream')],
    ['non-UTF-8 charset param', () => response(legacyRss, 'application/octet-stream; charset=ISO-8859-1')],
    ['conflicting charset params', () => response(legacyRss, 'application/octet-stream; charset=csUTF8; charset=iso-8859-1')],
  ]) {
    factory = make;
    const reply = await mapFeed({ url: legacyFeedUrl });
    assert.deepEqual(reply.structuredContent.links, [], label);
    assert.equal(reply.structuredContent.manifestUrl, undefined, label);
    assert.match(reply.structuredContent.warnings[0], /not readable text/u, label);
  }

  // Properly labelled ISO-8859-1 feed keeps existing charset decoding.
  factory = () => response(latinBytes, 'application/rss+xml; charset=ISO-8859-1');
  const labelled = await mapFeed({ url: legacyFeedUrl });
  assert.equal(labelled.structuredContent.links[0].title, 'Café maintenance');

  // Existing MAX_FEED_BYTES cap still applies to application/octet-stream.
  factory = () => new Response('', {
    status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(MAX_FEED_BYTES + 1) },
  });
  const oversized = await mapFeed({ url: legacyFeedUrl });
  assert.deepEqual(oversized.structuredContent.links, []);
  assert.equal(oversized.structuredContent.truncated, true);
  assert.match(oversized.structuredContent.warnings[0], /exceeds \d+ bytes/u);
  assert.equal(fetch.mock.callCount(), 21);
});
