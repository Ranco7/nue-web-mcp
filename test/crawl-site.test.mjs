import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { Agent } from 'undici';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';

const origin = 'https://docs.example.org';
const seed = origin + '/docs';
const child = origin + '/docs/manual?v=1&lang=zh';
const hosted = 'https://api.firecrawl.dev/v2/scrape';
const html = (body) => new Response(body, { headers: { 'content-type': 'text/html' } });

async function connect(t, apiKey, fetch) {
  const server = createServer({ toolset: 'full', apiKey, fetch });
  const client = new Client({ name: 'crawl-contract', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return async (args = {}) => {
    const reply = await client.callTool({
      name: 'nue_mcp_crawl_site',
      arguments: { url: seed, pathPrefix: '/docs', ...args },
    });
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    return reply.structuredContent;
  };
}

test('keyless site crawl follows public links breadth-first without vendor requests', async (t) => {
  const requests = [];
  const pages = new Map([
    [seed, () => html(`
      <title>Manual home</title><nav>
        <a href="/docs/manual?v=1&amp;lang=zh#heading">Manual</a>
        <a href="/docs/manual?v=1&amp;lang=zh#duplicate">Duplicate</a>
        <a href="/docs/alias">Redirect</a>
        <a href="/docs/exit">Exit</a>
        <a href="/docsets">Similar prefix</a>
        <a href="https://external.example.org/docs">External</a>
        <a data-href="/docs/ignored">No href</a>
        <div data-template='<a href="/docs/example">Example</a>'></div>
      </nav>
      <script>const example = '<a href="/docs/fake">Fake</a>';</script>
      <!-- <a href="/docs/comment">Comment</a> -->
      <main><p>Documentation index.</p></main>`)],
    [child, () => html('<title>Manual</title><main><p>Install with the package manager.</p><a href="/docs/install">Install</a><a href="/docs">Home</a></main>')],
    [origin + '/docs/alias', () => new Response(null, { status: 302, headers: { location: child } })],
    [origin + '/docs/exit', () => new Response(null, { status: 302, headers: { location: '/private' } })],
    [origin + '/docs/install', () => new Response('Installation verified.', { headers: { 'content-type': 'text/plain' } })],
  ]);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'manual');
    assert.ok(options.dispatcher, 'Node crawl should use the public DNS dispatcher');
    assert.ok(pages.has(url), 'unexpected request to ' + url);
    return pages.get(url)();
  });
  const crawl = await connect(t, '');
  const result = await crawl({ depth: 2 });
  assert.equal(result.results.length, 4);
  assert.equal(result.engine, 'local');
  assert.deepEqual(result.results.map(({ url, depth }) => [url, depth]), [
    [seed, 0], [child, 1], [origin + '/docs/exit', 1], [origin + '/docs/install', 2],
  ]);
  assert.match(result.results[1].text, /Install with the package manager/);
  assert.match(result.results[2].error, /Redirect left requested scope/);
  assert.equal(result.remaining, 0);
  assert.deepEqual(requests, [seed, child, origin + '/docs/alias', origin + '/docs/exit', child, origin + '/docs/install']);

  requests.length = 0;
  const bounded = await crawl({ depth: 2, limit: 2 });
  assert.equal(bounded.results.length, 2);
  assert.equal(bounded.remaining, 3);
  assert.deepEqual(requests, [seed, child]);

  requests.length = 0;
  const seedOnly = await crawl({ depth: 0, pathPrefix: '/docs/' });
  assert.equal(seedOnly.results.length, 1);
  assert.equal(seedOnly.remaining, 0);
  assert.deepEqual(requests, [seed]);
});

test('local crawl resolves links after decoding a legacy HTML representation', async t => {
  const target = origin + '/docs/' + encodeURIComponent('中文');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === seed) return html(Buffer.concat([
      Buffer.from('<meta charset="gb2312"><main><a href="/docs/'),
      Buffer.from('d6d0cec4', 'hex'),
      Buffer.from('">Documentation</a></main>'),
    ]));
    assert.equal(url, target);
    return html('<main><p>Documentation found.</p></main>');
  });
  const crawl = await connect(t, '');
  const result = await crawl({ engine: 'local', depth: 1, limit: 2 });
  assert.deepEqual(requests, [seed, target]);
  assert.equal(result.results[1].finalUrl, target);
  assert.match(result.results[1].text, /Documentation found/u);
});

test('configured crawls preserve the Firecrawl default and accept a local override', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    if (url === seed) return html('<main><p>Local fixture.</p></main>');
    assert.equal(url, hosted);
    assert.equal(options.headers.authorization, 'Bearer fixture-key');
    assert.equal(JSON.parse(options.body).url, seed);
    return Response.json({ success: true, data: { markdown: 'Hosted fixture.', links: [] } });
  });
  const crawl = await connect(t, 'fixture-key');
  const result = await crawl();
  assert.equal(result.engine, 'firecrawl');
  assert.equal(result.results[0].text, 'Hosted fixture.');
  assert.equal((await crawl({ engine: 'local' })).results[0].text, 'Local fixture.');
  assert.deepEqual(requests, [hosted, seed]);
});

test('a query prioritizes relevant paths without jumping a depth or extending the page budget', async (t) => {
  const requests = [];
  const generic = origin + '/docs/about';
  const topic = origin + '/docs/http-cookies';
  const deeper = origin + '/docs/http-cookies-policy';
  const fallback = origin + '/docs/about/team';
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === seed) return html('<main><a href="' + generic + '">About</a><a href="' + topic + '">Cookies</a></main>');
    if (url === topic) return html('<main><p>' + 'HTTP cookies store state. '.repeat(90) + '</p><a href="' + deeper + '">Policy</a></main>');
    if (url === generic) return html('<main><p>About these docs.</p><a href="' + fallback + '">Team</a></main>');
    return html('<main><p>Further reading.</p></main>');
  });
  const crawl = await connect(t, '');
  const result = await crawl({ query: 'HTTP cookies policy', depth: 2, limit: 4 });
  assert.deepEqual(requests, [seed, topic, generic, deeper]);
  assert.deepEqual(result.results.map(row => row.depth), [0, 1, 1, 2]);
  assert.equal(result.attempted, 4);
  assert.equal(result.remaining, 1);
  assert.equal(result.stopReason, 'page_limit');
  const preview = await crawl({ query: 'HTTP cookies policy', depth: 2, limit: 4, maxOutputChars: 1000 });
  assert.ok(preview.continuation);
  assert.equal(preview.attempted, 4);
  assert.equal(preview.remaining, 1);
  assert.equal(preview.stopReason, 'page_limit');
});

test('robots rules exclude disallowed links and redirect destinations before requesting them', async t => {
  const rules = 'User-agent: *\nDisallow: /\n\nUser-agent: Nue-Web-MCP\nDisallow: /docs/private\n' +
    'Allow: /docs/private/public$\nDisallow: /docs/download?*\nDisallow: /docs/%C3%A9xample\n\n' +
    'User-agent: nue-web-mcp\nDisallow: /docs/archive/*/draft$\n';
  const docs = origin + '/docs';
  const redirect = docs + '/alias';
  const allowed = docs + '/private/public';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    assert.match(options.headers['user-agent'], /^nue-web-mcp\//);
    if (url === origin + '/robots.txt') return new Response(rules, { headers: { 'content-type': 'text/plain' } });
    if (url === docs) return html('<main><a href="/docs/private">Restricted</a><a href="/docs/private/public">Allowed</a>' +
      '<a href="/docs/download?file=1">Download</a><a href="/docs/éxample">Encoded</a>' +
      '<a href="/docs/archive/issue/draft">Draft</a><a href="/docs/alias">Alias</a></main>');
    if (url === redirect) return new Response(null, { status: 302, headers: { location: '/docs/private' } });
    assert.equal(url, allowed);
    return html('<main><p>Allowed page.</p></main>');
  });
  const crawl = await connect(t, 'fixture-key');
  const result = await crawl({ respectRobots: true });
  assert.equal(result.engine, 'local');
  assert.equal(result.attempted, 3);
  assert.deepEqual(result.robots, { status: 'applied', disallowed: 4 });
  assert.deepEqual(requests, [origin + '/robots.txt', docs, allowed, redirect]);
  assert.match(result.results.at(-1).error, /Redirect disallowed by robots.txt/);
});

test('local robots reporting distinguishes missing, denied and unavailable policies', async t => {
  const requested = [];
  let mode = 'none';
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(url);
    if (!url.endsWith('/robots.txt')) return html('<main><p>Public docs.</p></main>');
    if (mode === 'none') return new Response(null, { status: 404 });
    if (mode === 'error') return new Response(null, { status: 503 });
    return new Response('User-agent: *\nDisallow: /docs', { headers: { 'content-type': 'text/plain' } });
  });
  const crawl = await connect(t, '');
  const missing = await crawl({ respectRobots: true });
  assert.equal(missing.robots.status, 'missing');
  assert.equal(missing.attempted, 1);
  mode = 'error';
  const unavailable = await crawl({ respectRobots: true });
  assert.equal(unavailable.stopReason, 'robots_unavailable');
  assert.equal(unavailable.attempted, 0);
  mode = 'denied';
  const denied = await crawl({ respectRobots: true });
  assert.equal(denied.stopReason, 'robots_denied');
  assert.equal(denied.attempted, 0);
  assert.equal(requested.filter(url => url === seed).length, 1);
});

test('redirected document uses its first active base for both navigation and rendered links', async t => {
  const requests = [];
  const fixture = createHttpServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/docs') { res.writeHead(302, { location: '/docs/v1/index.html' }); res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/docs/v1/index.html'
      ? '<head><!-- <base href="/fake/"> --><template><base href="/fake/"></template>' +
        '<base target="_blank"><base href="../shared/"><base href="/ignored/"></head><body>' +
        '<h2 id="here">Index</h2><a href="manual.html?x=1&amp;y=2">Manual</a></body>'
      : '<p>Destination text.</p>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const dispatcher = new Agent({ connect: { autoSelectFamily: false, lookup: (_host, _opts, cb) => cb(null, '127.0.0.1', 4) } });
  t.after(async () => { await dispatcher.close(); await new Promise(resolve => fixture.close(resolve)); });
  const host = 'http://docs.example.org:' + fixture.address().port;
  const landing = host + '/docs/v1/index.html';
  const target = host + '/docs/shared/manual.html?x=1&y=2';
  const result = await (await connect(t, '', { dispatcher }))({ url: host + '/docs', depth: 1 });
  assert.deepEqual(requests, ['/docs', '/docs/v1/index.html', '/docs/shared/manual.html?x=1&y=2']);
  assert.equal(result.results[0].finalUrl, landing);
  assert.ok(result.results[0].text.includes('[Manual](' + target + ')'));
  assert.ok(result.results[0].text.includes(landing + '#here'));
  assert.match(result.results[1].text, /Destination text/);
});
