import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const origin = 'https://manual.example.org';
const seed = origin + '/docs/gauge';
const child = origin + '/docs/inspection-records';
const html = body => new Response(body, { headers: { 'content-type': 'text/html' } });
const document = body => '<html><head><title>Approved gauge procedure</title></head><body>' + body + '</body></html>';
const fact = 'The threshold for this gauge review is exactly 27 millimetres.';
const main = '<main><h1>Approved gauge procedure</h1><p>' + fact +
  '</p><a href="/docs/inspection-records">Inspection records</a></main>';
const navItems = n => Array.from({ length: n }, (_, j) =>
  '<a href="/catalog/reference-' + j + '">Reference section ' + j +
  ' Navigation menu for the municipality quarterly observations archive</a>').join(' ');

function fixture(t, pages) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    requests.push(href);
    const target = href.split('#', 1)[0];
    assert.ok(pages.has(target), 'unexpected request: ' + href);
    return html(pages.get(target));
  });
  return requests;
}

async function caller(t, runtime) {
  if (runtime === 'Worker') return async (name, args) => {
    const res = await worker.fetch(new Request('https://worker.example/mcp/offline-fixture', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'offline-fixture' });
    assert.equal(res.status, 200);
    const { result, error } = await res.json();
    assert.equal(error, undefined);
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return result.structuredContent;
  };
  const server = createServer({ toolset: 'full' });
  const client = new Client({ name: 'crawl-landmark-contract', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, res.content[0]?.text);
    return res.structuredContent;
  };
}

const crawl = (call, args) => call('nue_mcp_crawl_site', {
  url: seed, pathPrefix: '/docs', engine: 'local', limit: 2, depth: 1,
  maxChars: 500, maxOutputChars: 30000, ...args,
});

for (const runtime of ['Node', 'Worker']) {
  test(runtime + ' reads short main after a role navigation menu at each existing page cap', async t => {
    const pages = new Map([[child, document('<main><p>Inspection records.</p></main>')]]);
    const requests = fixture(t, pages);
    const call = await caller(t, runtime);
    for (const [size, maxChars] of [[20, 500], [64, 3000], [128, 8000]]) {
      const menu = navItems(size);
      pages.set(seed, document('<nav aria-label="Documentation menu">' + menu + '</nav>' + main));
      const native = await crawl(call, { maxChars });
      assert.deepEqual(requests.splice(0), [seed, child]);
      assert.ok(native.results[0].text.includes(fact));
      assert.equal(native.results[0].truncated, false);
      pages.set(seed, document('<div role="navigation" aria-label="Documentation menu">' + menu + '</div>' + main));
      const landmark = await crawl(call, { maxChars });
      assert.deepEqual(requests.splice(0), [seed, child]);
      assert.equal(landmark.results[0].text, native.results[0].text, 'cap ' + maxChars);
      assert.deepEqual(landmark, native);
    }
  });
}

test('nested navigation wrappers stay out of prose without removing their in-scope links from the crawl', async t => {
  const sidebar = origin + '/docs/sidebar';
  const pages = new Map([[sidebar, document('<p>Sidebar follow-up.</p>')]]);
  const requests = fixture(t, pages);
  const call = await caller(t, 'Worker');
  for (const role of ['ROLE = navigation', 'role="navigation group"']) {
    const menu = '<div title="Municipality > archives" ' + role + '><div><div>' +
      '<a href="/docs/sidebar">Sidebar manual</a></div>' + navItems(30) + '</div></div>';
    pages.set(seed, document(menu + main.replace('<h1>', '<h1 id="threshold">')));
    const result = await crawl(call);
    assert.deepEqual(requests.splice(0), [seed, sidebar]);
    assert.deepEqual(result.results.map(({ url, depth }) => [url, depth]), [[seed, 0], [sidebar, 1]]);
    assert.equal(result.remaining, 1);
    assert.ok(result.results[0].text.includes(fact));
    assert.doesNotMatch(result.results[0].text, /Sidebar manual|Reference section/u);
    assert.ok(result.results[0].text.includes(seed + '#threshold'));
  }
});

test('ordinary roles, authored text, and unclosed markup remain readable', async t => {
  const pages = new Map([[seed, document(
    '<div role="main">Ordinary main.</div><div role="group navigation">Leading role retained.</div>' +
    '<div role="navigation-item">Distinct role retained.</div><div title="Example role=navigation">Attribute prose.</div>' +
    '<div data-role="navigation">Data attribute does not define a landmark.</div>' +
    '<div role="main" role="navigation">First attribute retained.</div>' +
    '<div role="future-role navigation">Unknown leading role is not guessed.</div>' +
    '<div role="navigation"><main><p>Primary content not removed.</p></main></div>' +
    '<div role="navigation"><p>Unclosed wrapper keeps its prose.</p>',
  )]]);
  const requests = fixture(t, pages);
  const result = await crawl(await caller(t, 'Worker'), { limit: 1, depth: 0 });
  assert.deepEqual(requests, [seed]);
  for (const line of ['Ordinary main.', 'Leading role retained.', 'Distinct role retained.',
    'Attribute prose.', 'Data attribute does not define a landmark.', 'First attribute retained.', 'Unknown leading role is not guessed.',
    'Primary content not removed.', 'Unclosed wrapper keeps its prose.']) assert.ok(result.results[0].text.includes(line), line);
});

test('single long articles and multiple substantial articles retain their existing main extraction', async t => {
  const pages = new Map();
  const requests = fixture(t, pages);
  const call = await caller(t, 'Worker');
  const first = '<article><h1>First procedure</h1><p>' + 'Measure before maintenance. '.repeat(18) + '</p></article>';
  const second = '<article><h2>Second procedure</h2><p>' + 'Record the signed result. '.repeat(18) + '</p></article>';
  for (const articles of [first, first + second]) {
    for (const nav of ['<nav>' + navItems(20) + '</nav>', '<div role="navigation">' + navItems(20) + '</div>']) {
      pages.set(seed, document(nav + '<main>' + articles + '</main>'));
      const r = await crawl(call, { limit: 1, depth: 0, maxChars: 3000 });
      assert.ok(r.results[0].text.includes('Measure before maintenance.'));
      assert.equal(r.results[0].text.includes('Record the signed result.'), articles !== first);
      assert.doesNotMatch(r.results[0].text, /Reference section/u);
    }
  }
  assert.deepEqual(requests, [seed, seed, seed, seed]);
});

test('shared direct fetch keeps the same role-bearing representation and its exact continuation', async t => {
  const pages = new Map([[seed, document('<div role="navigation">' + navItems(64) + '</div>' + main.replace('<h1>', '<h1 id="threshold">'))]]);
  const requests = fixture(t, pages);
  const call = await caller(t, 'Worker');
  const read = args => call('nue_mcp_fetch', { url: seed, reader: 'direct', maxOutputChars: 30000, ...args });
  const whole = await read({ maxChars: 20000 });
  const first = await read({ maxChars: 1000 });
  assert.ok(first.metadata.sourceContinuation);
  const second = await read({ ...first.metadata.sourceContinuation.arguments, maxChars: 19000 });
  assert.ok(whole.text.includes('Reference section 0'));
  assert.ok(whole.text.includes(fact));
  assert.equal(first.text + second.text, whole.text);
  const located = await call('nue_mcp_read_pages', { urls: [seed + '#threshold'],
    query: 'gauge threshold exactly 27 millimetres', reader: 'direct', maxChars: 12000, maxOutputChars: 30000 });
  const row = located.results[0];
  assert.equal(row.error, undefined, row.error);
  assert.equal(row.passageScope.kind, 'fragment');
  assert.ok(row.passages.some(p => p.text.includes(fact) && whole.text.slice(p.start, p.end) === p.text));
  assert.deepEqual(requests, [seed, seed, seed, seed + '#threshold']);
});

test('primary landmark roles protect the content from a mislabelled outer navigation div', async t => {
  for (const role of ['main region', 'article region', 'group main']) {
    await t.test(role, async t => {
      const ownText = 'Publisher guidance outside the wrapper.';
      const wrapped = '<div role="navigation"><div role="' + role + '"><h1 id="threshold">Procedure</h1><p>' +
        fact + '</p></div></div><p>' + ownText + '</p>';
      const requests = fixture(t, new Map([[seed, document(wrapped)]]));
      const result = await crawl(await caller(t, 'Worker'), { limit: 1, depth: 0, maxChars: 500 });
      assert.deepEqual(requests, [seed]);
      const [{ text, truncated }] = result.results;
      assert.equal(truncated, false);
      assert.ok(text.includes(ownText));
      const primary = role !== 'group main';
      assert.equal(text.includes(fact), primary);
      assert.equal(text.includes(seed + '#threshold'), primary);
    });
  }
});

for (const runtime of ['Node', 'Worker']) {
  test(runtime + ' crawl retains the ordinary preview only when role stripping empties it', async t => {
    const appendixPath = '/docs/reference?edition=2025';
    const appendix = origin + appendixPath;
    const evidence = 'Gauge verification takes 27 minutes.';
    const section = '<div><section aria-labelledby="verification"><h1 id="verification">Official gauge verification</h1><p>' +
      evidence + '</p></section></div>';
    const link = '<a href="' + appendixPath + '#appendix">View appendix</a>';
    const doc = content => '<html><title>Public reference</title><body>' + content + '</body></html>';
    const pages = new Map([[appendix, doc('<main><h1 id="appendix">Reference</h1><p>A block of municipal appendix evidence.</p></main>')]]);

    await t.test('mislabelled section retains evidence and a discovered appendix', async t => {
      const requests = fixture(t, pages);
      const call = await caller(t, runtime);
      pages.set(seed, doc('<div>' + section + link + '</div>'));
      const plain = await crawl(call, { maxOutputChars: 4000 });
      assert.deepEqual(requests.splice(0), [seed, appendix]);

      pages.set(seed, doc('<div role="navigation">' + section + link + '</div>'));
      const mislabelled = await crawl(call, { maxOutputChars: 4000 });
      assert.deepEqual(requests, [seed, appendix]);
      assert.deepEqual(mislabelled.results.map(({ url, depth }) => [url, depth]), [[seed, 0], [appendix, 1]]);
      assert.equal(mislabelled.attempted, 2);
      assert.equal(mislabelled.remaining, 0);
      assert.equal(mislabelled.stopReason, 'frontier_exhausted');
      assert.ok(plain.results[0].text.includes(evidence));
      assert.ok(plain.results[0].text.includes(seed + '#verification'));
      assert.equal(mislabelled.results[0].truncated, false);
      assert.deepEqual(mislabelled, plain);
    });

    await t.test('a native navigation menu still follows links without claiming prose', async t => {
      pages.set(seed, doc('<nav>' + link + '</nav>'));
      const requests = fixture(t, pages);
      const r = await crawl(await caller(t, runtime), { maxOutputChars: 4000 });
      assert.deepEqual(requests, [seed, appendix]);
      assert.deepEqual(r.results.map(({ text, url }) => [url, Boolean(text.trim())]), [[seed, false], [appendix, true]]);
      assert.equal(r.results[0].truncated, false);
    });

    await t.test('a genuinely empty role wrapper cannot synthesize body text', async t => {
      pages.set(seed, doc('<div role="navigation"><span>&nbsp;</span></div>'));
      const requests = fixture(t, pages);
      const r = await crawl(await caller(t, runtime), { maxOutputChars: 4000 });
      assert.deepEqual(requests, [seed]);
      assert.equal(r.results[0].text, '');
      assert.equal(r.results[0].truncated, false);
    });
  });
}

test('crawl does not mistake headings and link-only controls for the surviving body', async t => {
  const appendixPath = '/docs/reference?edition=2025';
  const appendix = origin + appendixPath;
  const heading = '<h1 id="page-title">Municipal water department</h1>';
  const controls = '<p><a href="/support">Contact support</a> <button>Print</button></p>' +
    '<ul><li><a href="/catalogue">Catalogue</a></li></ul>';
  const section = '<div><section aria-labelledby="verification"><h1 id="verification">Official gauge verification</h1>' +
    '<p>Gauge verification takes 27 minutes.</p></section></div>';
  const link = '<a href="' + appendixPath + '#appendix">View appendix</a>';
  const doc = content => '<html><title>Public reference</title><body>' + content + '</body></html>';
  const pages = new Map([[appendix, doc('<main><h1 id="appendix">Reference</h1><p>A block of municipal appendix evidence.</p></main>')]]);
  const requests = fixture(t, pages);
  const call = await caller(t, 'Worker');

  async function read(fragment, maxOutputChars) {
    pages.set(seed, doc(fragment));
    const r = await crawl(call, { maxOutputChars });
    assert.deepEqual(requests.splice(0), [seed, appendix]);
    assert.deepEqual(r.results.map(page => page.url), [seed, appendix]);
    assert.equal(r.results[0].truncated, false);
    assert.equal(r.continuation, undefined);
    assert.ok(JSON.stringify(r).length <= maxOutputChars);
    return r;
  }

  for (const [title, budget] of [[heading, 4000], [heading + controls, 1000]]) {
    await t.test(budget === 4000 ? 'title-only remainder' : 'title, CTA and linked list under tight output cap', async () => {
      const ordinary = await read(title + '<div>' + section + link + '</div>', budget);
      const r = await read(title + '<div role="navigation">' + section + link + '</div>', budget);
      assert.match(ordinary.results[0].text, /Gauge verification takes 27 minutes/u);
      assert.deepEqual(r, ordinary);
    });
  }

  await t.test('true menu remains suppressed beside ordinary body or only a title', async () => {
    const menu = '<ul><li><a href="/catalogue">Browse the complete municipal catalogue</a></li></ul>';
    const r = await read(heading + '<div role="navigation"><p>Pick a navigation category.</p>' + menu + '</div>' +
      '<main><p>Authored instructions remain visible.</p>' + link + '</main>', 1000);
    assert.match(r.results[0].text, /Authored instructions remain visible/u);
    assert.doesNotMatch(r.results[0].text, /Pick a navigation category|Browse the complete municipal catalogue/u);
    const onlyLinks = await read(heading + '<div role="navigation">' + menu + link + '</div>', 1000);
    assert.match(onlyLinks.results[0].text, /Municipal water department/u);
    assert.doesNotMatch(onlyLinks.results[0].text, /Browse the complete municipal catalogue|View appendix/u);
  });
});

test('crawl distinguishes a chevron between real links from authored symbols and prose', async t => {
  const appendixPath = '/docs/reference?edition=2025';
  const appendix = origin + appendixPath;
  const heading = '<h1 id="page-title">Municipal water department</h1>';
  const link = '<a href="' + appendixPath + '#appendix">View appendix</a>';
  const section = '<section aria-labelledby="verification"><h2 id="verification">Official verification</h2>' +
    '<p>Gauge verification takes 27 minutes.</p></section>';
  const div = '<div role="navigation">';
  const crumb = separator => '<div aria-label="Breadcrumb"><a href="/home">首页</a> ' + separator +
    ' <a href="/archive">公共档案</a></div>';
  const doc = content => '<html><title>Public reference</title><body>' + content + '</body></html>';
  const pages = new Map([[appendix, doc('<main><h1 id="appendix">Reference</h1><p>A block of municipal appendix evidence.</p></main>')]]);
  const requests = fixture(t, pages);
  const call = await caller(t, 'Worker');
  async function read(fragment) {
    pages.set(seed, doc(heading + fragment));
    const r = await crawl(call, { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 });
    assert.deepEqual(requests.splice(0), [seed, appendix]);
    assert.deepEqual(r.results.map(page => page.url), [seed, appendix]);
    assert.equal(r.results[0].truncated, false);
    assert.equal(r.continuation, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 1000);
    return r.results[0].text;
  }

  await t.test('breadcrumb alone does not conceal the ordinary verification section', async () => {
    const visible = await read(crumb('›') + div + section + link + '</div>');
    assert.equal(visible.length, 362);
    assert.ok(visible.includes('Gauge verification takes 27 minutes.'));
    assert.ok(visible.includes(seed + '#verification'));
  });

  await t.test('link-only chevrons do not restore a real menu', async () => {
    const navigation = div + '<a href="/catalog">Reference index</a> › ' + link + '</div>';
    assert.equal((await read(navigation)).length, 80);
    const withBody = await read(navigation + '<main><p>Authored instructions remain visible.</p></main>');
    assert.ok(withBody.includes('Authored instructions remain visible.'));
    assert.doesNotMatch(withBody, /Reference index|View appendix/u);
  });

  await t.test('other marks, short prose and a chevron without two links still count as text', async () => {
    for (const [html, text] of [
      [crumb('*'), '*'], [crumb('+'), '+'], [crumb('2 &gt; 1'), '2 > 1'], [crumb('Read first.'), 'Read first.'],
      ['<p>›</p>', '›'], ['<a id="term">Named anchor</a> › <a href="/archive">Archive</a>', '›'],
    ]) {
      const visible = await read(html + div + section + link + '</div>');
      assert.ok(visible.includes(text));
      assert.doesNotMatch(visible, /Gauge verification takes 27 minutes/u);
    }
  });
});
