import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { evidenceRegion } from '../lib/passages.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const doc = 'https://manual.example.org/help/';
const target = doc + '#real-part';
const titled = '<h2><a name="real-part"></a>Actual heading</h2>';
const fact = 'This sentence is within the actual heading.';
const nextFact = 'This sentence is exclusive to the neighboring heading.';
const next = '<h2><a name="next-part"></a>Next heading</h2><p>' + nextFact + '</p>';
const prefix = '<p>' + 'Background with published guidance. '.repeat(60) + '</p>';
const page = inner => '<html><body><main>' + prefix + inner + '</main></body></html>';
const source = (html, url = target) => htmlToText(html, url).text.replace(/\r\n?/gu, '\n').replace(/\n{4,}/gu, '\n\n\n').trim();
const body = (text) => '<p>' + text + '</p>';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_read_pages');
function publish(t, html, type = 'text/html; charset=utf-8', status = 200) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    assert.equal(url.split('#', 1)[0], doc);
    requests.push(url);
    return new Response(html, { status, headers: { 'content-type': type, 'cache-control': 'public,max-age=600' } });
  });
  return requests;
}
async function query(q, { url = target, cap = 1850 } = {}) {
  const reply = await callTool(def, def.input.parse({ urls: [url], reader: 'direct', query: '"' + q + '"',
    maxOutputChars: cap, maxUtf8Bytes: cap }), { fetch: { publicOnly: true } });
  assert.equal(reply.isError, undefined, reply.content[0]?.text);
  assert.ok(Buffer.byteLength(reply.content[0].text) <= cap);
  assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
  return reply.structuredContent.results[0];
}
const scope = ({ kind, start, end }) => ({ kind, start, end });

test('a previously unresolved leading named anchor binds the real title and excludes its sibling', async t => {
  const html = page(titled + body(fact) + '<h3>Subheading</h3><p>Its detail remains inside.</p>' + next);
  const requests = publish(t, html);
  const canonical = source(html);
  const start = canonical.indexOf('## Actual heading'), end = canonical.indexOf('## Next heading');
  assert.equal(evidenceRegion(canonical, target).kind, 'first_window');
  for (const cap of [1000, 1850, 15000]) {
    const chosen = await query(fact, { cap }), negative = await query(nextFact, { cap });
    assert.equal(chosen.url, target);
    assert.equal(chosen.requestedUrl, undefined);
    assert.deepEqual(chosen.passageScope, { kind: 'fragment', start, end });
    assert.deepEqual(negative.passageScope, chosen.passageScope);
    assert.deepEqual(negative.passages, []);
    const [hit] = chosen.passages;
    assert.equal(hit.text, fact); assert.equal(hit.queryMatch, 'exact');
    assert.equal(canonical.slice(hit.start, hit.end), fact);
    assert.ok(hit.start - (hit.before?.length ?? 0) >= start);
    assert.ok(hit.end + (hit.after?.length ?? 0) <= end);
  }
  const encoded = doc + '#real%2Dpart';
  const detail = await query('Its detail remains inside.', { url: encoded });
  assert.equal(detail.url, encoded);
  assert.equal(detail.passages.length, 1);
  assert.deepEqual(detail.passageScope, { kind: 'fragment', start, end });
  assert.deepEqual(requests, [target, target, target, target, target, target, encoded]);
});

test('an inert template copy does not own the document anchor', async t => {
  const html = page('<template>' + titled + '</template>' + titled + body(fact) + next +
    '<template><h2>Ignored template sibling</h2></template>');
  const calls = publish(t, html);
  const located = await query(fact), neighbor = await query(nextFact);
  assert.equal(located.passageScope.kind, 'fragment');
  assert.equal(located.passages[0].text, fact);
  assert.deepEqual(neighbor.passages, []);
  assert.deepEqual(calls, [target, target]);
});

test('ambiguous or incomplete named headings keep their ordinary document fallback', async t => {
  const fixtures = [
    ['live duplicate owner', page(titled + body(fact) + next + '<i id="real-part">Another owner</i>')],
    ['nonempty named link', page(titled.replace('</a>', 'A separate link</a>') + body(fact) + next)],
    ['literal markup in a comment', page('<!--' + titled + '-->' + body(fact) + next)],
    ['intervening separate parent', page(titled + body(fact) + '<section><p>A different region.</p></section>' + next)],
    ['hidden following heading', page(titled + body(fact) + next.replace('<h2>', '<h2 hidden>'))],
    ['no following sibling', page(titled + body(fact))],
    ['named element is not the first child', page(titled.replace('<h2>', '<h2>Prior title ') + body(fact) + next)],
    ['lookalike in plain text', page(titled + body(fact) + next), 'text/plain'],
    ['partial HTTP body', page(titled + body(fact) + next), undefined, 206],
  ];
  for (const [label, html, type, status] of fixtures) await t.test(label, async t => {
    const calls = publish(t, html, type, status);
    const row = await query(fact);
    assert.deepEqual(calls, [target]);
    if (status === 206) {
      assert.ok(row.partialSource); assert.equal(row.passageScope, undefined);
    } else {
      assert.equal(row.passageScope.kind, 'first_window');
      assert.equal(row.url, doc); assert.equal(row.requestedUrl, target);
      assert.equal(row.fragmentStatus, 'unresolved');
    }
  });
});

test('existing heading owners and compatible historical permalinks retain their old source ranges', async t => {
  const anchor = '<a href="#real-part">¶</a>';
  const old = '<h2 id="real-part">Actual heading</h2>';
  const fixtures = [
    ['section ID owns a Sphinx heading', '<section id="real-part"><h2>Actual heading' + anchor + '</h2>' + body(fact) + '</section>'],
    ['inline span owns the target', '<h2><span id="real-part">Actual heading</span>' + anchor + '</h2>' + body(fact)],
    ['quoted greater-than in label', old.replace('<h2 ', '<h2 aria-label="Tips > tricks" ') + body(fact)],
    ['visible scroll layout style', old.replace('<h2 ', '<h2 style="scroll-margin-top:70px" ') + body(fact)],
    ['native role heading', old.replace('<h2 ', '<h2 role="heading" ') + body(fact)],
    ['guaranteed-visible open details', '<details open><summary>More results</summary>' + old + body(fact) + '</details>'],
    ['visible ancestor minimum height', '<div style="min-height:50vh">' + old + body(fact) + '</div>'],
    ['historical permalink with no HTML owner', '<h2>Actual heading<a href="#real-part">#</a></h2>' + body(fact)],
  ];
  for (const [label, example] of fixtures) await t.test(label, async t => {
    const html = page(example + '<h2 id="next-part">Next heading</h2>' + body(nextFact));
    const calls = publish(t, html);
    const oldRange = evidenceRegion(source(html), target);
    assert.equal(oldRange.kind, 'fragment');
    const [positive, negative] = [await query(fact), await query(nextFact)];
    assert.equal(positive.url, target); assert.equal(negative.url, target);
    assert.deepEqual(positive.passageScope, scope(oldRange));
    assert.deepEqual(negative.passageScope, scope(oldRange));
    assert.deepEqual(positive.passages.map(p => p.text), [fact]);
    assert.deepEqual(negative.passages, []);
    assert.deepEqual(calls, [target, target]);
  });
});


test('an inert template tail stays on the document fallback, including in a saved batch', async t => {
  const catalog = 'https://manual.example.org/catalog', requested = catalog + '#real-part';
  const hidden = 'This proposal appears only inside an uninstantiated preview.';
  const neighbor = 'The independent neighbor was measured at sixty-six degrees.';
  const html = '<html><body><main><h1>Overview</h1><p>Original public information for this registry and its released topics.</p>' +
    '<h2><a name="real-part"></a>Measured conclusion</h2><p>The approved stable result measures the green reference channel.</p>' +
    '<template id="tool-panel"><template id="preview-card"><p>Card boilerplate.</p></template><p>' + hidden + '</p></template>' +
    '<h2 id="next">Neighbor chapter</h2><p>' + neighbor + '</p></main></body></html>';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input)); assert.equal(String(input).split('#', 1)[0], catalog);
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=300' } });
  });
  const readOutput = getTools('full').find(t => t.name === 'nue_mcp_read_output');
  for (const cap of [1000, 10000]) {
    const reply = await callTool(def, def.input.parse({ reader: 'direct', urls: [requested, catalog + '#next'],
      sourceQueries: [{ url: requested, query: '"' + hidden + '"' }, { url: catalog + '#next', query: '"' + neighbor + '"' }],
      maxOutputChars: cap, maxUtf8Bytes: cap }), { fetch: { publicOnly: true } });
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    assert.ok(Buffer.byteLength(reply.content[0].text) <= cap);
    const clipped = reply.structuredContent;
    let rows = clipped.results;
    if (clipped.continuation) {
      const id = clipped.continuation.id;
      const archive = await callTool(readOutput, readOutput.input.parse({ id, maxUtf8Bytes: 10000 }));
      assert.equal(archive.isError, undefined, archive.content[0]?.text);
      rows = JSON.parse(archive.structuredContent.text).results;
      const find = await callTool(readOutput, readOutput.input.parse({ id, sourceUrl: requested, find: hidden, maxUtf8Bytes: 1000 }));
      assert.equal(find.isError, undefined);
      assert.equal(find.structuredContent.matches[0].url, catalog);
      assert.equal(find.structuredContent.matches[0].requestedUrl, requested);
    }
    const [fallback, positive] = rows;
    assert.equal(fallback.url, catalog); assert.equal(fallback.requestedUrl ?? fallback.url + fallback.unresolvedFragment, requested);
    assert.equal(fallback.passageScope.kind, 'first_window'); assert.ok(fallback.fragmentStatus === 'unresolved' || fallback.unresolvedFragment);
    assert.deepEqual(fallback.passages.map(p => [p.start, p.end, p.text]), [[171, 231, hidden]]);
    assert.equal(positive.url, catalog + '#next');
    assert.equal(positive.passageScope.kind, 'fragment');
    assert.deepEqual(positive.passages.map(p => p.text), [neighbor]);
  }
  assert.deepEqual(requests, [requested, requested]);
});

test('visibility hazards block only the new named range, not material outside its boundaries', async t => {
  const hidden = 'This is not visible body evidence.';
  const nested = '<template><template><p>Inner.</p></template><p>' + hidden + '</p></template>';
  const variants = [
    ['a single template is not required for the proof', '<template><p>' + hidden + '</p></template>'],
    ['nested template with inert heading clone', nested.replace('<p>Inner.</p>', titled)],
    ['tag-like text in a raw script', '<template><script>const x = "</template>";</script><p>' + hidden + '</p></template>'],
    ['bare display-none CSS', '<p style=display:none>' + hidden + '</p>'],
    ['closed details', '<details><summary>More</summary><p>' + hidden + '</p></details>'],
    ['literal closing angle inside title', '<p title="Tips > ' + hidden + '">Visible content.</p>'],
    ['literal closing angle inside a link attribute', '<p><a href="https://other.example.org/" title="More > ' + hidden + '">Visible link.</a></p>'],
    ['hidden datalist options', '<label>Search categories <input list="categories"></label><datalist id="categories"><option value="draft">' + hidden + '</option></datalist>'],
    ['video fallback not visible with video support', '<video controls src="/reference-demo.webm"><p>' + hidden + '</p></video>'],
    ['audio fallback not visible with audio support', '<audio controls src="/reference-demo.ogg"><p>' + hidden + '</p></audio>'],
    ['MathML semantic annotation', '<math><semantics><mi>x</mi><annotation encoding="text/plain">' + hidden + '</annotation></semantics></math>'],
  ];
  for (const [label, markup] of variants) await t.test(label, async t => {
    const html = page(titled + body(fact) + markup + next);
    publish(t, html);
    const row = await query(hidden);
    assert.equal(row.passageScope.kind, 'first_window');
    assert.equal(row.url, doc); assert.equal(row.requestedUrl, target);
  });
  for (const [label, html] of [['before', page(nested + titled + body(fact) + next)],
    ['after', page(titled + body(fact) + next + nested)]]) await t.test(label, async t => {
    publish(t, html);
    const found = await query(fact), rejected = await query(hidden);
    assert.equal(found.passageScope.kind, 'fragment'); assert.equal(found.url, target);
    assert.deepEqual(found.passages.map(p => p.text), [fact]);
    assert.deepEqual(rejected.passages, []);
  });
});


test('Research SDK retains exact verified offsets at normal budget and does not mint a scope on an unsafe window', async t => {
  const endpoint = 'https://search.example.org/mcp';
  const hidden = 'This is unpublished fallback text in a media element.';
  for (const [label, markup, q, verified] of [
    ['new named heading', titled + body(fact) + next, fact, true],
    ['ordinary heading already supported by the renderer', '<h2 id="real-part">Actual heading</h2>' + body(fact) + next, fact, true],
    ['unsupported audio fallback', titled + body(fact) + '<audio controls src="/demo.ogg">' + body(hidden) + '</audio>' + next, hidden, false],
  ]) await t.test(label, async t => {
    const html = page(markup), requests = [];
    const checkpoint = await mkdtemp(join(tmpdir(), 'nue-named-section-research-'));
    const server = createServer({ toolset: 'full', apiKey: '', researchDir: checkpoint, defaultPreset: 'none',
      search: { providers: ['exa'], endpoints: { exa: endpoint } } });
    const client = new Client({ name: 'named-section-proof', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a); await client.connect(b);
    t.after(async () => { await client.close(); await server.close(); await rm(checkpoint, { recursive: true, force: true }); });
    t.mock.method(globalThis, 'fetch', async input => {
      const url = String(input);
      requests.push(url);
      if (url === endpoint) return Response.json({ result: { content: [{ type: 'text',
        text: 'Title: Published heading\nURL: ' + target + '\nHighlights: ' + q }] } });
      assert.equal(url, target);
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    });
    const call = async (args, n = 1000) => {
      const reply = await client.callTool({ name: 'nue_mcp_research', arguments: { ...args, maxUtf8Bytes: n, maxOutputChars: n } });
      assert.equal(reply.isError, undefined, reply.content[0]?.text);
      assert.ok(Buffer.byteLength(reply.content[0].text) <= n);
      assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
      return reply.structuredContent;
    };
    const { threadId } = await call({ action: 'start', query: '"' + q + '"', maxProviders: 1, maxPages: 1 });
    let compact;
    for (let i = 0; i < 100; i++) {
      compact = await call({ action: 'status', threadId });
      if (compact.status !== 'running') break;
      await delay(10);
    }
    assert.notEqual(compact.status, 'running');
    const wide = await call({ action: 'status', threadId }, 15000);
    const [row] = wide.sources;
    assert.equal(row.url, verified ? target : doc);
    assert.equal(row.reader, 'direct');
    assert.deepEqual(row.passages.map(p => p.text), [q]);
    const canonical = source(html);
    assert.equal(canonical.slice(row.passages[0].start, row.passages[0].end), q);
    if (verified) {
      assert.equal(row.passageScope.kind, 'fragment');
      assert.ok(row.passages[0].start >= row.passageScope.start);
      assert.equal(row.passageScope.end, canonical.indexOf('## Next heading'));
    } else {
      assert.equal(row.passageScope, undefined);
      assert.equal(row.requestedUrl, target);
      assert.equal(row.fragmentStatus, 'unresolved');
    }
    assert.equal(wide.coverage[0].quotedSources, 1);
    for (const preview of compact.sources ?? []) {
      assert.equal(preview.url, row.url);
      if (preview.passageScope) assert.deepEqual(preview.passageScope, row.passageScope);
    }
    assert.deepEqual(requests, [endpoint, target]);
  });
});

// The source evidence showed each legacy name followed by one explicitly
// closed list/member. Keep only the method boundaries and distinguishing text.
const methodEntry = (id, name, signature, detail) => `<a name="${id}">
<!--   -->
</a>
<ul class="blockList"><li class="blockList"><h4>${name}</h4><pre>${signature}</pre>
<div class="block">Method description.</div><dl><dt><span class="returnLabel">Returns:</span></dt><dd>${detail}</dd></dl>
</li></ul>`;
const nanoReturn = 'the nanoseconds within the second part of the length of the duration';
const secondsReturn = 'the whole seconds part of the length';
const nextReturn = 'this operation changes the whole second count';
const nanoUrl = doc + '#getNano--';
const nextMethodUrl = doc + '#withSeconds-long-';
const methodList = methodEntry('getSeconds--', 'getSeconds', 'public&nbsp;long&nbsp;getSeconds()', secondsReturn) +
  methodEntry('getNano--', 'getNano', 'public&nbsp;int&nbsp;getNano()', nanoReturn) +
  methodEntry('withSeconds-long-', 'withSeconds',
    'public&nbsp;<a href="./Duration.html" title="class">Duration</a>&nbsp;withSeconds(long&nbsp;seconds)', nextReturn);

test('a proven method-list preserves its own Returns without consuming either neighbor', async t => {
  const html = page(methodList);
  const requests = publish(t, html);
  const canonical = source(html, nanoUrl);
  const bound = { kind: 'fragment', start: canonical.indexOf('[](' + nanoUrl + ')'),
    end: canonical.indexOf('[](' + nextMethodUrl + ')') };
  assert.ok(bound.start >= 0 && bound.end > bound.start);
  const located = await query(nanoReturn, { url: nanoUrl, cap: 3000 });
  assert.deepEqual(located.passageScope, bound);
  assert.equal(located.url, nanoUrl);
  assert.deepEqual(located.passages.map(p => p.text), [nanoReturn]);
  for (const outside of [secondsReturn, nextReturn]) {
    const row = await query(outside, { url: nanoUrl, cap: 3000 });
    assert.deepEqual(row.passageScope, bound);
    assert.deepEqual(row.passages, []);
  }
  assert.deepEqual(requests, [nanoUrl, nanoUrl, nanoUrl]);
});

test('a second owner of a method-list name retains the old narrow range', async t => {
  const html = page(methodList + '<a name="getNano--"></a><p>Another editorial reference.</p>');
  const requests = publish(t, html);
  const baseline = evidenceRegion(source(html, nanoUrl), nanoUrl);
  const row = await query(nanoReturn, { url: nanoUrl, cap: 3000 });
  assert.deepEqual(row.passageScope, scope(baseline));
  assert.deepEqual(row.passages, []);
  assert.deepEqual(requests, [nanoUrl]);
});

test('a stale zero-argument method-list anchor does not claim a same-name overload', async t => {
  const html = page(methodList.replace('getNano()</pre>', 'getNano(int&nbsp;precision)</pre>'));
  const requests = publish(t, html);
  const baseline = evidenceRegion(source(html, nanoUrl), nanoUrl);
  const row = await query(nanoReturn, { url: nanoUrl, cap: 3000 });
  assert.deepEqual(row.passageScope, scope(baseline));
  assert.deepEqual(row.passages, []);
  assert.deepEqual(requests, [nanoUrl]);
});
