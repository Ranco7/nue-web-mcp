import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { callTool, getTools } from '../lib/tools.mjs';
import { MAX_SITEMAP_BYTES, parseSitemap } from '../lib/sitemap.mjs';

const origin = 'https://docs.example.org';
const root = origin + '/', robots = origin + '/robots.txt', xml = origin + '/sitemap.xml';
const list = origin + '/published-paths.txt';
const target = origin + '/guides/localization?lang=zh&layout=print';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_map_site');
const plain = (body, init) => new Response(body, { headers: { 'content-type': 'text/plain' }, ...init });
const html = body => new Response(body, { headers: { 'content-type': 'text/html' } });
const notFound = () => new Response(null, { status: 404 });
const advertised = 'User-agent: *\r\nSitemap: ' + list + '\r\n';
const xmlUrls = (...urls) => '<urlset>' + urls.map(url => '<url><loc>' + url + '</loc></url>').join('') + '</urlset>';
const redirect = address => new Response(null, { status: 302, headers: { location: address } });

function mockHttp(t, updates = {}) {
  const requests = [], unexpected = [];
  const pages = {
    [root]: () => html('<h1>Documentation</h1>'),
    [robots]: () => plain(advertised),
    [list]: () => plain(target),
    [xml]: notFound,
    ...updates,
  };
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (!Object.hasOwn(pages, url)) {
      unexpected.push(url);
      return notFound();
    }
    return pages[url]();
  });
  t.after(() => assert.deepEqual(unexpected, [], 'unexpected direct requests'));
  return requests;
}

async function map(args = {}) {
  const result = await callTool(def, { url: root, engine: 'local', maxUtf8Bytes: 1000, ...args }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert(Buffer.byteLength(result.content[0].text) <= 1000);
  return result.structuredContent;
}

test('explicit local reads a complete robots-advertised URL list as sitemap evidence only', async t => {
  const incumbent = origin + '/overview', duplicate = origin + '/guides/legacy';
  const requests = mockHttp(t, {
    [root]: () => html('<h1>Documentation</h1><a href="/overview">Published overview</a>'),
    [incumbent]: () => html('<h1>Page linked by the homepage</h1>'),
    [duplicate]: () => html('<h1>Known legacy guide</h1>'),
    [list]: () => plain('\ufeff\r\n' + [
      target + '#note',
      target,
      incumbent,
      duplicate,
      'https://other.example.org/guides/localization',
      'http://docs.example.org/guides/localization',
    ].join('\r\n')),
    [xml]: () => plain(xmlUrls(duplicate)),
  });
  const result = await map({query: 'localization'});
  assert.deepEqual(result.links, [{url: target, firstSource: 'sitemap'}]);
  assert.equal(result.discovered, 3);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(requests, [root, robots, list, xml, incumbent, duplicate]);
  assert.deepEqual((await map({limit: 3})).links, [
    {url: incumbent, title: 'Published overview', firstSource: 'input-page'},
    {url: duplicate, firstSource: 'sitemap'},
  ]);
  assert.deepEqual(requests, [root, robots, list, xml, incumbent, duplicate, root, robots, list, xml, incumbent, duplicate]);
});

test('text-only discoveries do not create a homepage crawl when there were no legacy seeds', async t => {
  const requests = mockHttp(t);
  const result = await map({limit: 10});
  assert.deepEqual(result.links, [{url: target, firstSource: 'sitemap'}]);
  assert.deepEqual(result.stages, ['sitemap']);
  assert.deepEqual(requests, [root, robots, list, xml]);
});

test('omitted engine keeps its existing discovery and output', async t => {
  const requests = mockHttp(t, {[root]: () => html('<a href="/guide">Existing guide</a>')});
  const result = await map({engine: undefined, query:'guide'});
  assert.deepEqual(result.links, [{url: origin+'/guide', title:'Existing guide', firstSource:'input-page'}]);
  assert.equal(result.discovered, 1);
  assert.deepEqual(requests, [root, robots, list, xml]);
  assert.match(result.warnings[0], /Invalid XML sitemap/);
});

test('legacy and ambiguous representations do not get interpreted as text sitemaps', async t => {
  const child = origin + '/child.txt';
  const replacement = origin + '/different.txt';
  const htmlRobots = () => html('<html><body>Example:<pre>\n' + advertised + '\n</pre></body></html>');
  const partial = body => plain(body, { status: 206 });
  const apparentFull = body => plain(body, { headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-10/99' } });
  for (const [name, updates, requests] of [
    ['unadvertised fallback', {[robots]: () => plain('User-agent: *'), [xml]: () => plain(target)}, [root, robots, xml]],
    ['unadvertised child', {[robots]: () => plain('User-agent: *'), [xml]: () => plain(
      '<sitemapindex><sitemap><loc>' + child + '</loc></sitemap></sitemapindex>'), [child]: () => plain(target)}, [root, robots, xml, child]],
    ['relative robots directive', {[robots]: () => plain('Sitemap: /published-paths.txt')}, [root, robots, list, xml]],
    ['HTML robots', {[robots]: htmlRobots}, [root, robots, list, xml]],
    ['line-separator inside comment', {[robots]: () => plain('# comment\u2028Sitemap: '+list)}, [root, robots, list, xml]],
    ['paragraph-separator inside comment', {[robots]: () => plain('# comment\u2029Sitemap: '+list)}, [root, robots, list, xml]],
    ['partial robots', {[robots]: () => partial(advertised)}, [root, robots, list, xml]],
    ['truncated robots', {[robots]: () => plain(advertised + '#' + 'comment text '.repeat(15500))}, [root, robots, list, xml]],
    ['partial list', {[list]: () => partial(target)}, [root, robots, list, xml]],
    ['range marked list', {[list]: () => apparentFull(target)}, [root, robots, list, xml]],
    ['wrong sitemap MIME', {[list]: () => html(target)}, [root, robots, list, xml]],
    ['mixed content', {[list]: () => plain(target + '\nPublished example ends here')}, [root, robots, list, xml]],
    ['redirected list', {[list]: () => redirect(replacement), [replacement]: () => plain(target)}, [root, robots, list, replacement, xml]],
    ['cross-origin sitemap redirect', {[list]: () => redirect('https://other.example.org/index.txt')}, [root, robots, list, xml]],
  ]) {
    await t.test(name, async t => {
      const actual = mockHttp(t, updates);
      const result = await map();
      assert.deepEqual(result.links, []);
      assert.equal(result.discovered, 0);
      assert.deepEqual(actual, requests);
    });
  }
});

test('a plain MIME type behind a robots directive still supports existing XML and gzip indexes', async t => {
  const child = origin + '/child.xml.gz';
  mockHttp(t, {
    [list]: () => plain('<sitemapindex><sitemap><loc>' + child + '</loc></sitemap></sitemapindex>'),
    [child]: () => new Response(gzipSync(xmlUrls(target.replace('&', '&amp;'))), {headers:{'content-type':'application/gzip'}}),
  });
  assert.deepEqual((await map({query: 'localization'})).links, [{url: target, firstSource:'sitemap'}]);
});

test('text decode keeps literal URL chars at the 64 KiB UTF-8/CRLF boundary and the final unterminated line', async () => {
  const prefix = origin + '/';
  const ascii = prefix + 'x'.repeat(2015) + '\r\n';
  const repeat = Math.floor((65535 - Buffer.byteLength(prefix)) / Buffer.byteLength(ascii));
  const rest = 65535 - Buffer.byteLength(prefix) - repeat * Buffer.byteLength(ascii);
  const head = ' '.repeat(rest ? rest - 1 : 0) + (rest ? '\n' : '') + ascii.repeat(repeat) + prefix;
  assert.equal(Buffer.byteLength(head), 65535);
  const last = origin + '/末';
  const input = head + '中?sort=a&lang=中文\r\n' + last;
  for (const bytes of [Buffer.from(input), gzipSync(input)]) {
    const parsed = await parseSitemap(bytes, undefined, {allowText:true});
    assert.deepEqual(parsed.locations.slice(-2), [prefix + '中?sort=a&lang=中文', last]);
    assert.equal(parsed.truncated, false);
  }
  const crIndex = 65535;
  const nextBody = ascii.repeat(repeat) + prefix + 'x'.repeat(crIndex - repeat * Buffer.byteLength(ascii) - Buffer.byteLength(prefix)) + '\r\n' + last;
  assert.equal(nextBody[crIndex], '\r');
  assert.equal((await parseSitemap(Buffer.from(nextBody), undefined, {allowText:true})).locations.at(-1), last);
});

test('shared existing URL capacity cannot displace conventional sitemap links', async t => {
  const exact = origin + '/guides/primaryindex';
  const earlier = origin + '/guides/canonicalpage';
  const line = origin + '/archive/' + 'n'.repeat(1700);
  const many = Array.from({length: 5000}, (_, i) => line + i.toString().padStart(5, '0'));
  const data = [earlier, ...many].join('\n');
  assert(Buffer.byteLength(data) > 8*1024*1024 && Buffer.byteLength(data) < MAX_SITEMAP_BYTES);
  const requests = mockHttp(t, {
    [list]: () => plain(data),
    [xml]: () => plain(xmlUrls(earlier, exact)),
  });
  const result = await map({query:'primaryindex canonicalpage'});
  assert.deepEqual(result.links, [{url: earlier, firstSource:'sitemap'}, {url: exact, firstSource:'sitemap'}]);
  assert.equal(result.truncated, false);
  assert.equal(result.discovered, 2);
  assert.deepEqual(requests, [root, robots, list, xml]);
});

test('text discovery observes the existing 50,000 entry and decoded size limits', async () => {
  const prefix = origin + '/release-';
  const rows = Array.from({length: 50001}, (_, i) => prefix + i);
  const encoded = Buffer.from(rows.join('\n'));
  const parsed = await parseSitemap(encoded, undefined, {allowText:true});
  assert.equal(parsed.locations.length, 50000);
  assert.equal(parsed.locations.at(-1), prefix + '49999');
  assert.equal(parsed.truncated, true);
  const longDecoded = Buffer.from((prefix + 'archive\n').repeat(1+Math.floor(MAX_SITEMAP_BYTES / (prefix.length+8))));
  await assert.rejects(parseSitemap(gzipSync(longDecoded), undefined, {allowText:true}), {code:'INVALID_RESPONSE',message:'Invalid XML sitemap'});
  await assert.rejects(parseSitemap(Buffer.from(prefix + 'x'.repeat(2048)), undefined, {allowText:true}), {code:'INVALID_RESPONSE',message:'Invalid XML sitemap'});
});

test('a path with more matching words never displaces a conventional title at the same limit', async t => {
  const address = origin + '/limits';
  const draft = origin + '/archive/old-storage-snapshot-quota-migration-draft';
  const requests = mockHttp(t, {
    [root]: () => html('<a href="/limits">Storage snapshot limits</a>'),
    [list]: () => plain(draft),
  });
  const result = await map({query:'storage snapshot quota', limit:1});
  assert.deepEqual(result.links, [{url:address,title:'Storage snapshot limits',firstSource:'input-page'}]);
  assert.equal(result.discovered, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.continuation, undefined);
  assert.deepEqual(requests,[root,robots,list,xml]);
});

test('conventional links retain their own firstSource when a text list independently mentions them', async t => {
  const landing=origin+'/guides', duplicate=origin+'/entry';
  const requests=mockHttp(t,{
    [root]:()=>html('<a href="/guides">Index</a>'),
    [landing]:()=>html('<a href="/entry">Storage reference</a>'),
    [list]:()=>plain(duplicate+'\n'+origin+'/storage-draft'),
  });
  const result=await map({query:'storage'});
  assert.deepEqual(result.links,[{url:duplicate,title:'Storage reference',firstSource:'linked-page'}]);
  assert.deepEqual(requests,[root,robots,list,xml,landing]);
});

test('a complete sitemap link must fit without shortening its address or allocating an archive', async t => {
  const long = origin + '/guide/localization?display=' + 'a'.repeat(1200);
  const requests = mockHttp(t, {[list]: () => plain(long)});
  const result = await map({query:'localization'});
  assert.deepEqual(result.links, []);
  assert.equal(result.continuation, undefined);
  assert.equal(result.discovered, 0);
  assert.match(result.warnings[0], /Invalid XML sitemap/u);
  assert.deepEqual(requests,[root,robots,list,xml]);
});

test('a compact fallback includes whole sourced addresses and says when fewer matched links fit', async t => {
  const rows=Array.from({length:3},(_,i)=>origin+'/guide/localization/'+i+'?display='+'m'.repeat(420));
  const requests=mockHttp(t,{[list]:()=>plain(rows.join('\n'))});
  const result=await map({query:'localization',limit:3});
  assert.deepEqual(result.links,rows.slice(0,1).map(url=>({url,firstSource:'sitemap'})));
  assert.equal(result.truncated,true);
  assert.equal(result.discovered,3);
  assert.equal(result.continuation,undefined);
  assert.deepEqual(requests,[root,robots,list,xml]);
});

test('a conventional zero-link response with an actual archive is not replaced by text evidence', async t => {
  const missing=Array.from({length:3},(_,i)=>origin+'/sitemap-'+i+'-'+'M'.repeat(350)+'.xml');
  const requests=mockHttp(t,{
    [robots]:()=>plain(advertised+missing.map(url=>'Sitemap: '+url).join('\r\n')),
    ...Object.fromEntries(missing.map(url=>[url,notFound])),
  });
  const response=await map({query:'localization'});
  assert.deepEqual(response.links,[]);
  const pointer=response.continuation;
  assert.ok(pointer?.id);
  const saveDef=getTools('full').find(tool=>tool.name===pointer.tool);
  const read=await callTool(saveDef,{id:pointer.id,maxUtf8Bytes:3500});
  assert.equal(read.isError,undefined);
  const complete=JSON.parse(read.structuredContent.text);
  assert.deepEqual(complete.links,[]);
  assert.equal(complete.warnings.length,5);
  assert.match(complete.warnings[0], /Invalid XML sitemap/u);
  assert.deepEqual(requests,[root,robots,list,...missing,xml]);
});
