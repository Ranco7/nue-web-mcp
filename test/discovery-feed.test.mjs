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

const dcNs = 'http://purl.org/dc/elements/1.1/';
const dctermsNs = 'http://purl.org/dc/terms/';

test('Dublin Core dc:date and dcterms:issued preserve exact semantics, precedence, namespaces, and validation', async t => {
  const rss1Feed = `<rdf:RDF xmlns:rdf="${rdf}" xmlns="${rss1}" xmlns:dc="${dcNs}" xmlns:dcterms="${dctermsNs}" xmlns:alt="${dcNs}" xmlns:fake="urn:not-dc" xmlns:noslash="http://purl.org/dc/elements/1.1" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel rdf:about="${origin}/feed">
      <title>Journal</title>
      <dc:date>2020-01-01</dc:date>
      <dcterms:issued>2020-01-02</dcterms:issued>
      <items><rdf:Seq>
        <rdf:li rdf:resource="urn:a"/>
        <rdf:li rdf:resource="urn:b"/>
        <rdf:li rdf:resource="urn:c"/>
        <rdf:li rdf:resource="urn:d"/>
        <rdf:li rdf:resource="urn:e"/>
        <rdf:li rdf:resource="urn:f"/>
        <rdf:li rdf:resource="urn:g"/>
        <rdf:li rdf:resource="urn:h"/>
      </rdf:Seq></items>
    </channel>
    <item rdf:about="urn:a">
      <title>Nature style date</title><link>/a</link>
      <dc:date>\n  2026-12-23\n</dc:date>
      <content:encoded><![CDATA[<dc:date>1999-01-01</dc:date>]]></content:encoded>
    </item>
    <item rdf:about="urn:b">
      <title>Issued beats dc:date</title><link>/b</link>
      <dc:date>2026-12-20</dc:date>
      <dcterms:issued>2026-12-23T14:30:05.5Z</dcterms:issued>
      <pubDate>not an RSS 1.0 field</pubDate>
    </item>
    <item rdf:about="urn:c">
      <title>Non-dc prefix and year-month</title><link>/c</link>
      <alt:date><![CDATA[2026-12]]></alt:date>
      <dc:date>2026-11</dc:date>
    </item>
    <item rdf:about="urn:d">
      <title>Invalid then valid dc:date</title><link>/d</link>
      <dc:date>2026-02-29</dc:date>
      <dc:date>2026-12-23<span>nested</span></dc:date>
      <dc:date>2026-12-23<x/></dc:date>
      <dc:date>2026-12-23T12:00:00</dc:date>
      <dc:date>2026-01-01/2026-12-31</dc:date>
      <dc:date>circa 2026</dc:date>
      <dcterms:date>2024-02-29</dcterms:date>
    </item>
    <item rdf:about="urn:e">
      <title>Wrong namespace and case ignored</title><link>/e</link>
      <fake:date>2026-12-23</fake:date>
      <noslash:date>2026-12-23</noslash:date>
      <dc:Date>2026-12-23</dc:Date>
      <dc:date>1900-02-29</dc:date>
      <dc:date>2026-12-23T12:00+24:00</dc:date>
      <dc:date>${' '.repeat(4100)}2026-12-23</dc:date>
    </item>
    <item rdf:about="urn:f">
      <title>Default namespace rebinding and year</title><link>/f</link>
      <date xmlns="${dcNs}">2026</date>
    </item>
    <item rdf:about="urn:g">
      <title>Zoned offset and leap century</title><link>/g</link>
      <dc:date>2000-02-29T00:00-05:00</dc:date>
    </item>
    <item rdf:about="urn:h">
      <title>No date does not inherit channel date</title><link>/h</link>
    </item>
  </rdf:RDF>`;

  const rss2AndAtom = {
    rss2: `<?xml version="1.0"?><rss version="2.0" xmlns:dc="${dcNs}" xmlns:dcterms="${dctermsNs}"><channel>
      <dc:date>2020-01-01</dc:date>
      <item><title>pubDate after dc:date and issued</title><link>/r1</link>
        <dc:date>2026-12-20</dc:date><dcterms:issued>2026-12-21</dcterms:issued>
        <pubDate>Wed, 23 Dec 2026 00:00:00 GMT</pubDate></item>
      <item><title>Empty pubDate falls back to dc:date</title><link>/r2</link>
        <pubDate>   </pubDate><dc:date>2026-12-22</dc:date></item>
    </channel></rss>`,
    atom: `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="${dcNs}" xmlns:dcterms="${dctermsNs}">
      <entry><title>Atom updated suppresses dc:date</title><link href="/a1"/>
        <dc:date>2026-12-20</dc:date><updated>2026-12-23T10:00:00Z</updated></entry>
      <entry><title>Atom published beats issued</title><link href="/a2"/>
        <dcterms:issued>2026-12-21</dcterms:issued><published>2026-12-23T09:00:00Z</published></entry>
    </feed>`,
  };

  let body = rss1Feed, mime = 'application/rss+xml';
  t.mock.method(globalThis, 'fetch', async () => response(body, mime));

  const rss1Out = (await mapFeed({ url: origin + '/nature.rdf' })).structuredContent;
  assert.equal(rss1Out.discovered, 8);
  assert.deepEqual(rss1Out.links, [
    { url: origin + '/a', title: 'Nature style date', date: '2026-12-23', firstSource: 'publication-feed' },
    { url: origin + '/b', title: 'Issued beats dc:date', published: '2026-12-23T14:30:05.5Z', firstSource: 'publication-feed' },
    { url: origin + '/c', title: 'Non-dc prefix and year-month', date: '2026-12', firstSource: 'publication-feed' },
    { url: origin + '/d', title: 'Invalid then valid dc:date', date: '2024-02-29', firstSource: 'publication-feed' },
    { url: origin + '/e', title: 'Wrong namespace and case ignored', firstSource: 'publication-feed' },
    { url: origin + '/f', title: 'Default namespace rebinding and year', date: '2026', firstSource: 'publication-feed' },
    { url: origin + '/g', title: 'Zoned offset and leap century', date: '2000-02-29T00:00-05:00', firstSource: 'publication-feed' },
    { url: origin + '/h', title: 'No date does not inherit channel date', firstSource: 'publication-feed' },
  ]);

  body = rss2AndAtom.rss2;
  const rss2Out = (await mapFeed({ url: origin + '/rss2.xml' })).structuredContent;
  assert.deepEqual(rss2Out.links, [
    { url: origin + '/r1', title: 'pubDate after dc:date and issued', published: 'Wed, 23 Dec 2026 00:00:00 GMT', firstSource: 'publication-feed' },
    { url: origin + '/r2', title: 'Empty pubDate falls back to dc:date', date: '2026-12-22', firstSource: 'publication-feed' },
  ]);

  body = rss2AndAtom.atom;
  mime = 'application/atom+xml';
  const atomOut = (await mapFeed({ url: origin + '/atom.xml' })).structuredContent;
  assert.deepEqual(atomOut.links, [
    { url: origin + '/a1', title: 'Atom updated suppresses dc:date', updated: '2026-12-23T10:00:00Z', firstSource: 'publication-feed' },
    { url: origin + '/a2', title: 'Atom published beats issued', published: '2026-12-23T09:00:00Z', firstSource: 'publication-feed' },
  ]);
});

test('fallback dc:date and dcterms:issued yield to links and firstSource under tight output budgets', async t => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: `urn:item:${i}`,
    base: `<item rdf:about="urn:item:${i}"><title>Article ${i} title padding text</title><link>/articles/item-${i}</link>`,
  }));
  const makeFeed = tag => `<rdf:RDF xmlns:rdf="${rdf}" xmlns="${rss1}" xmlns:dc="${dcNs}" xmlns:dcterms="${dctermsNs}">
    <channel rdf:about="${origin}/feed"><items><rdf:Seq>${items.map(x => `<rdf:li rdf:resource="${x.id}"/>`).join('')}</rdf:Seq></items></channel>
    ${items.map(x => x.base + (tag ?? '') + '</item>').join('')}
  </rdf:RDF>`;

  let body = makeFeed();
  t.mock.method(globalThis, 'fetch', async () => response(body, 'application/rss+xml'));
  const baseline = await mapFeed({ url: origin + '/feed.rdf', limit: 12, maxUtf8Bytes: 4500 });
  const exactBudget = Buffer.byteLength(baseline.content[0].text);
  assert.ok(exactBudget >= 1000, 'baseline must exceed the 1000-byte minimum budget floor');
  const noSourceBudget = Buffer.byteLength(JSON.stringify({
    ...baseline.structuredContent,
    links: baseline.structuredContent.links.map(({ firstSource, ...row }) => row),
  }));
  assert.ok(noSourceBudget >= 1000);

  for (const [label, tag, field] of [
    ['dc:date', '<dc:date>2026-12-23</dc:date>', 'date'],
    ['dcterms:issued', '<dcterms:issued>2026-12-23</dcterms:issued>', 'published'],
  ]) {
    body = makeFeed(tag);
    const tight = await mapFeed({ url: origin + '/feed.rdf', limit: 12, maxUtf8Bytes: exactBudget });
    assert.equal(tight.structuredContent.links.length, 12, label);
    assert.equal(tight.structuredContent.continuation, undefined, label);
    assert.ok(tight.structuredContent.links.every(row => row.firstSource === 'publication-feed'), label);
    assert.ok(tight.structuredContent.links.every(row => row[field] === undefined), label);

    const tighter = await mapFeed({ url: origin + '/feed.rdf', limit: 12, maxUtf8Bytes: noSourceBudget });
    assert.equal(tighter.structuredContent.links.length, 12, label);
    assert.equal(tighter.structuredContent.continuation, undefined, label);

    const slack = await mapFeed({ url: origin + '/feed.rdf', limit: 12, maxUtf8Bytes: exactBudget + 60 });
    assert.equal(slack.structuredContent.links.length, 12, label);
    assert.equal(slack.structuredContent.continuation, undefined, label);
    assert.ok(slack.structuredContent.links.filter(row => row[field] === '2026-12-23').length >= 2, label);
  }
});
