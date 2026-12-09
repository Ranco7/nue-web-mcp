import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { callTool, getTools } from '../lib/tools.mjs';
import worker from '../src/worker.mjs';

const origin = 'https://sqlite.org', index = origin + '/index.html';
const robots = origin + '/robots.txt', sitemap = origin + '/sitemap.xml';
const about = origin + '/about.html', docs = origin + '/docs.html', download = origin + '/download.html';
const copyright = origin + '/copyright.html', history = origin + '/changes.html';
const anchored = index + '#sponsors';
const options = { engine: 'local', limit: 6, query: 'history',
  maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
const name = 'nue_mcp_map_site';
const tool = getTools('full').find(def => def.name === name);
const html = body => new Response('<!doctype html><html><body>' + body + '</body></html>',
  { headers: { 'content-type': 'text/html; charset=utf-8' } });
const text = body => new Response(body, { headers: { 'content-type': 'text/plain' } });
const xml = url => new Response('<urlset><url><loc>' + url + '</loc></url></urlset>',
  { headers: { 'content-type': 'application/xml' } });
const redirect = url => new Response(null, { status: 302, headers: { location: url } });
const missing = () => new Response(null, { status: 404 });
const noLinks = () => html('<p>Public SQLite documentation.</p>');

// The first five same-origin link targets on SQLite's archived home page,
// the published #sponsors anchor, and the documentation index's real link.
const home = '<a href="index.html">Home</a><a href="about.html">About</a>' +
  '<a href="docs.html">Documentation</a><a href="download.html">Download</a>' +
  '<a href="copyright.html">License</a><a name="sponsors"></a>';
const docsBody = '<a class="sh_link" href="changes.html">Release History</a>';

function site(t, route) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const target = new URL(input);
    // Fragments don't form part of the HTTP request-target.
    target.hash = '';
    calls.push(target.href);
    const response = route(target.href, init);
    assert.ok(response, 'unexpected network request ' + target.href);
    return response;
  });
  return calls;
}

async function entryPoint(t, runtime) {
  if (runtime === 'Node') {
    const server = createServer({ toolset: 'full' });
    const client = new Client({ name: 'site-map-fragment-fixture', version: '1' });
    const [front, back] = InMemoryTransport.createLinkedPair();
    await server.connect(back);
    await client.connect(front);
    t.after(async () => { await client.close(); await server.close(); });
    return args => client.callTool({ name, arguments: args });
  }
  return async args => {
    const reply = await worker.fetch(new Request('https://worker.example.org/mcp/offline-fixture', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'offline-fixture' });
    assert.equal(reply.status, 200);
    return (await reply.json()).result;
  };
}

function result(reply) {
  assert.ok(!reply.isError, reply.content[0]?.text);
  assert.ok(Buffer.byteLength(reply.content[0].text) <= 1000);
  return reply.structuredContent;
}

for (const runtime of ['Node', 'Worker']) {
  test(runtime + ' map skips a read fragment-only duplicate without adding a probe', async t => {
    const variant = index + '?lang=ja';
    const calls = site(t, target => {
      if (target === robots) return text('User-agent: *\nAllow: /');
      if (target === sitemap) return missing();
      if (target === index || target === variant) return html(home);
      if (target === docs) return html(docsBody);
      if ([about, download, copyright].includes(target)) return noLinks();
    });
    const call = await entryPoint(t, runtime);
    const lead = result(await call({ ...options, url: anchored }));
    assert.deepEqual(calls.splice(0), [index, robots, sitemap, about, docs, download]);
    assert.deepEqual(lead.links, [{ url: history, title: 'Release History', firstSource: 'linked-page' }]);
    assert.deepEqual(lead.stages, ['sitemap', 'homepage-crawl']);
    assert.deepEqual(lead.warnings, [sitemap + ': direct fetch returned HTTP 404']);

    assert.deepEqual(result(await call({ ...options, url: index })), lead);
    assert.deepEqual(calls.splice(0), [index, robots, sitemap, about, docs, download, copyright]);

    assert.deepEqual(result(await call({ ...options, url: variant + '#sponsors' })), lead);
    assert.deepEqual(calls.splice(0), [variant, robots, sitemap, index, about, docs, download]);

    const early = result(await call({ ...options, url: anchored, query: 'download' }));
    assert.deepEqual(early.links, [{ url: download, title: 'Download', firstSource: 'input-page' }]);
    assert.deepEqual(early.stages, ['sitemap']);
    assert.deepEqual(calls, [index, robots, sitemap]);
  });
}

test('a sitemap self link can recover an unsuccessful initial read', async t => {
  let reads = 0;
  const calls = site(t, target => target === index ? (++reads === 1 ? new Response(null, { status: 503 }) : html(home)) :
    target === robots ? text('User-agent: *\nAllow: /') : target === sitemap ? xml(index) : undefined);
  const recovered = result(await callTool(tool, { ...options, url: anchored, query: 'download' }));
  assert.deepEqual(recovered.links, [{ url: download, title: 'Download', firstSource: 'linked-page' }]);
  assert.equal(recovered.warnings.length, 1);
  assert.match(recovered.warnings[0], /index\.html#sponsors:.*HTTP 503/u);
  assert.deepEqual(calls, [index, robots, sitemap, index]);
});

test('successful but unparsed or clipped input can still be probed', async t => {
  for (const [label, first] of [
    ['no parseable self link', () => text('Library catalogue')],
    ['clipped input', () => html('<a href="index.html">Home</a>' + 'x'.repeat(200000))],
  ]) {
    await t.test(label, async t => {
      let reads = 0;
      const calls = site(t, target => target === index ? (++reads === 1 ? first() : html(docsBody)) :
        target === robots ? text('User-agent: *\nAllow: /') : target === sitemap ? xml(index) : undefined);
      const mapped = result(await callTool(tool, { ...options, url: anchored }));
      assert.deepEqual(mapped.links, [{ url: history, title: 'Release History', firstSource: 'linked-page' }]);
      assert.deepEqual(mapped.warnings, []);
      assert.deepEqual(calls, [index, robots, sitemap, index]);
    });
  }
});

test('redirected reads do not prove that the fragmentless input was read', async t => {
  for (const destination of [origin + '/preferred.html', index + '?lang=ja', 'https://mirror.example.org/index.html']) {
    await t.test(destination, async t => {
      const calls = site(t, target => target === index ? redirect(destination) : target === destination ? noLinks() :
        target === robots ? text('User-agent: *\nAllow: /') : target === sitemap ? xml(index) : undefined);
      const mapped = result(await callTool(tool, { ...options, url: anchored }));
      assert.deepEqual(calls, [index, robots, destination, sitemap, index, destination]);
      assert.deepEqual(mapped.links, []);
      assert.deepEqual(mapped.stages, ['sitemap', 'homepage-crawl']);
      assert.deepEqual(mapped.warnings, []);
    });
  }
});

test('reusing a read seed does not mark an otherwise complete small site as truncated', async t => {
  const calls = site(t, target => target === index ? html('<a href="index.html">Home</a><a href="docs.html">Docs</a>') :
    target === docs ? noLinks() : target === robots ? text('User-agent: *\nAllow: /') : target === sitemap ? missing() : undefined);
  const mapped = result(await callTool(tool, { ...options, query: undefined, url: anchored }));
  assert.deepEqual(calls, [index, robots, sitemap, docs]);
  assert.deepEqual(mapped.links, [
    { url: index, title: 'Home', firstSource: 'input-page' },
    { url: docs, title: 'Docs', firstSource: 'input-page' },
  ]);
  assert.equal(mapped.discovered, 2);
  assert.equal(mapped.truncated, false);
});

test('the remaining original probes still respect the overall discovery deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = site(t, target => {
    if (target === robots) return text('User-agent: *\nAllow: /');
    if (target === index) return html(home);
    if (target === sitemap) {
      now += 24000;
      return missing();
    }
  });
  const mapped = result(await callTool(tool, { ...options, url: anchored }));
  assert.deepEqual(calls, [index, robots, sitemap]);
  assert.deepEqual(mapped.links, []);
  assert.deepEqual(mapped.warnings, [sitemap + ': direct fetch returned HTTP 404',
    ...[about, docs, download].map(target => target + ': discovery deadline reached')]);
});
