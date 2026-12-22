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

test('Direct proves a native section only with an adjacent same-parent heading boundary', async t => {
  const left = '<section id="spacing"><h3>Spacing</h3><p>Inside 🌙 ' + fact + '</p></section>';
  const right = '<section id="controls"><h3>Controls</h3>' + body(nextFact) + '</section>';
  const prior = '<h3>Spacing</h3>' + body(fact);
  const atEnd = (html, extra) => html.replace('</body>', extra + '</body>');
  const core = page(prior + left + '\n\t' + right);
  const encoded = doc + '#sp%61cing';
  const entityLeft = left.replace('id="spacing"', 'id="sp&#97;cing"');
  const unrelatedEntity = '<section id="size&#x2D;requirement"><h3>Size</h3><p>Unrelated.</p></section>';
  const unrelatedNamed = '<section id="size&ndash;requirement"><h3>Range</h3><p>Unrelated.</p></section>';
  const cases = [
    ['adjacent native regions', core, doc + '#spacing', true],
    ['encoded fragment and inert lookalikes', atEnd(core,
      '<!-- <section id="spacing">Comment</section> -->' +
      '<template><section id="spacing"><h3>Inert</h3></section></template>'), encoded, true],
    ['hidden live owner', atEnd(core, '<span hidden id="spacing">Duplicate</span>'), doc + '#spacing', false],
    ['literal spelling wins', atEnd(core, '<span hidden id="sp%61cing">Literal owner</span>'), encoded, false],
    ['intervening prose', page(prior + left + '<p>Independent paragraph.</p>' + right), doc + '#spacing', false],
    ['different parents', page(prior + '<div>' + left + '</div>' + right), doc + '#spacing', false],
    ['unrelated entity before entity id', page(prior + unrelatedEntity + entityLeft + '\n\t' + right), doc + '#spacing', true],
    ['unrelated named entity before plain id', page(prior + unrelatedNamed + left + '\n\t' + right), doc + '#spacing', true],
    ['entity id yields to literal spelling', atEnd(page(prior + entityLeft + '\n\t' + right),
      '<span hidden id="sp%61cing">Literal owner</span>'), encoded, false],
  ];
  for (const [label, html, url, proven] of cases) await t.test(label, async t => {
    publish(t, html);
    const row = await query(fact, { url, cap: 1000 });
    if (!proven) {
      assert.equal(row.passageScope.kind, 'first_window');
      assert.equal(row.url, doc);
      if (row.fragmentStatus === 'unresolved') assert.equal(row.requestedUrl, url);
      else assert.equal(row.unresolvedFragment, new URL(url).hash);
      return;
    }
    const canonical = source(html, doc);
    const start = canonical.lastIndexOf('### Spacing'), end = canonical.indexOf('### Controls');
    const at = canonical.indexOf(fact, start);
    assert.equal(row.url, url);
    assert.deepEqual(row.passageScope, { kind: 'fragment', start, end });
    assert.deepEqual(row.passages.map(p => [p.start, p.end, p.text, p.queryMatch]),
      [[at, at + fact.length, fact, 'exact']]);
    assert.deepEqual((await query(nextFact, { url, cap: 1000 })).passages, []);
  });
});

test('a cross-reference in a distinct later heading does not own an earlier prose dfn', async t => {
  const term = 'An independently verified prose definition belongs here.';
  const rule = 'An unrelated style cascade belongs to this heading.';
  const reference = '<h2 id="style-rules">Styling <a href="#real-part">the defined object</a></h2>';
  const html = page('<h2 id="objects">Objects</h2><p>A <dfn class="term" id="real-part">defined object</dfn>. ' +
    term + '</p>' + reference + body(rule) + next);
  const calls = publish(t, html);
  const fetch = getTools().find(t => t.name === 'nue_mcp_fetch');
  const canonical = source(html);
  for (const url of [target, doc + '#re%61l-part']) {
    const r = await callTool(fetch, fetch.input.parse({ url, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 2500 }),
      { fetch: { publicOnly: true } });
    assert.equal(r.isError, undefined, r.content[0]?.text);
    assert.equal(r.structuredContent.url, doc);
    assert.equal(r.structuredContent.metadata.fragmentStatus, 'unresolved');
    assert.equal(r.structuredContent.metadata.fragmentStart, undefined);
    const definition = await query(term, { url });
    assert.equal(definition.url, doc);
    assert.equal(definition.requestedUrl, url);
    assert.equal(definition.fragmentStatus, 'unresolved');
    assert.equal(definition.passageScope.kind, 'first_window');
    const at = canonical.indexOf(term);
    assert.deepEqual(definition.passages.map(x => [x.start, x.end, x.text]), [[at, at + term.length, term]]);
    const outOfScope = await query(rule, { url });
    assert.equal(outOfScope.url, doc);
    assert.equal(outOfScope.fragmentStatus, 'unresolved');
    assert.equal(outOfScope.passages[0].text, rule);
  }
  const neighboring = await query(rule, { url: doc + '#style-rules' });
  assert.equal(neighboring.url, doc + '#style-rules');
  assert.equal(neighboring.passageScope.kind, 'fragment');
  assert.deepEqual(neighboring.passages.map(x => x.text), [rule]);
  assert.equal(calls.length, 7);
});

test('decoded owners and inert copies do not obscure an earlier live dfn', async t => {
  const term = 'A prose definition is shared with neither heading.';
  const dfn = '<dfn id="real-part">The term</dfn>';
  const heading = '<h2 id="different">Styling <a href="#real-part">the term</a></h2>';
  const above = '<p>' + dfn + ' ' + term + '</p>';
  for (const [label, example] of [
    ['entity-spelled definition ID', above.replace('id="real-part"', 'id="real-p&#97;rt"') + heading],
    ['inert duplicate after the heading', above + heading + '<template>' + dfn + '</template>'],
    ['unrelated entity-spelled suffix ID', above + heading + '<p id="sidebar&#45;appendix">An appendix.</p>'],
  ]) await t.test(label, async t => {
    const html = page(example + body(fact) + next);
    const calls = publish(t, html);
    const [defined, citedHeading] = [await query(term), await query(fact, { url: doc + '#different' })];
    assert.equal(defined.url, doc);
    assert.equal(defined.fragmentStatus, 'unresolved');
    assert.equal(defined.passageScope.kind, 'first_window');
    assert.deepEqual(defined.passages.map(x => x.text), [term]);
    assert.equal(citedHeading.url, doc + '#different');
    assert.equal(citedHeading.passageScope.kind, 'fragment');
    assert.deepEqual(citedHeading.passages.map(x => x.text), [fact]);
    assert.deepEqual(calls, [target, doc + '#different']);
  });
});

test('a second marker is not enough to disqualify a heading permalink', async t => {
  const inline = (tag) => '<h2 id="different"><' + tag + ' id="real-part">The term</' + tag +
    '><a href="#real-part">§</a></h2>';
  const ref = '<h2 id="different">The <a href="#real-part">term</a></h2>';
  const earlier = '<p><dfn id="real-part">The term</dfn> starts here.</p>';
  for (const [label, example, url = target] of [
    ['an inline span owns the link', inline('span')],
    ['an inline dfn owns the link', inline('dfn')],
    ['legacy link without an HTML owner', ref],
    ['a template dfn does not prove an owner', '<template>' + earlier + '</template>' + ref],
    ['an inert dfn does not prove a reference', earlier.replace('<p>', '<p inert>') + ref],
    ['two live nodes make ownership ambiguous', earlier + '<i id="real-part">Other owner</i>' + ref],
    ['a late entity-spelled owner is not ruled out', earlier + ref + '<i id="re&#97;l-part">Other owner</i>'],
    ['a literal owner can compete with a decoded spelling',
      earlier + '<i id="re%61l-part">A separate anchor</i>' + ref, doc + '#re%61l-part'],
    ['a dfn after the heading does not prove a preceding definition', ref + earlier],
  ]) await t.test(label, async t => {
    const html = page(example + body(fact) + next);
    publish(t, html);
    const row = await query(fact, { url });
    assert.equal(row.url, url);
    assert.equal(row.passageScope.kind, 'fragment');
    assert.deepEqual(row.passages.map(x => x.text), [fact]);
  });
});

test('a shared definition witness does not rebind a competing percent-spelled owner', async t => {
  const terms = ['real-part', 'another-term', 'third-term'];
  const heading = '<h2 id="different">Styling ' +
    terms.map(id => '<a href="#' + id + '">' + id + '</a>').join(' and ') + '</h2>';
  const html = page(body(terms.map(id => '<dfn id="' + id + '">' + id + '</dfn>').join(', ') + ' are terms.') +
    heading + body(fact) + next + '<p id="re%61l-part">Another owner.</p>');
  const encoded = doc + '#re%61l-part', native = doc + '#different';
  const calls = publish(t, html);
  const urls = [...terms.map(id => doc + '#' + id), native, encoded];
  const r = await callTool(def, def.input.parse({ urls, reader: 'direct',
    query: '"' + fact + '"', maxUtf8Bytes: 8500 }), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content[0]?.text);
  assert.deepEqual(r.structuredContent.results.map(row => [row.url, row.passageScope.kind]),
    [...terms.map(() => [doc, 'first_window']), [native, 'fragment'], [encoded, 'fragment']]);
  assert.deepEqual(calls, [target]);
});

const memberEntry = (id, name, signature, description) => `<a name="${id}"><!--   --></a>
<ul class="blockList"><li class="blockList"><h4>${name}</h4><pre>${signature}</pre>
<div class="block">${description}</div></li></ul>`;
const nanoValue = 'The nanoseconds part is an adjustment to the length in seconds.';
const getterError = 'NoSuchElementException if there is no value present.';
const members = memberEntry('getNano--', 'getNano', 'public&nbsp;int&nbsp;getNano()', nanoValue) +
  memberEntry('get--', 'get', 'public&nbsp;<a href="./Optional.html">T</a>&nbsp;get()', getterError) +
  memberEntry('withSeconds-long-', 'withSeconds', 'public Duration withSeconds(long seconds)', 'Keeps the nanos.');

test('Read Pages retains the complete legacy Java member without taking the next member’s evidence', async t => {
  const html = page(members), calls = publish(t, html), canonical = source(html);
  for (const [id, nextId, inside, outside] of [
    ['getNano--', 'get--', nanoValue, getterError],
    ['get--', 'withSeconds-long-', getterError, nanoValue],
  ]) {
    const url = doc + '#' + id, anchorAt = name => canonical.indexOf('[](' + doc + '#' + name + ')');
    const expected = { kind: 'fragment', start: anchorAt(id), end: anchorAt(nextId) };
    const located = await query(inside, { url, cap: 3000 }), [hit] = located.passages;
    assert.deepEqual(located.passageScope, expected);
    assert.equal(canonical.slice(hit.start, hit.end), inside);
    assert.deepEqual((await query(outside, { url, cap: 3000 })).passages, []);
  }
  assert.equal(calls.length, 4);
});

test('an ambiguous or unclosed member keeps the pre-existing, narrow range', async t => {
  const url = doc + '#getNano--';
  for (const [reason, content] of [
    ['duplicate owner', members + '<i id="getNano--"></i>'],
    ['duplicate following anchor', members + '<a name="get--"></a>'],
    ['same-name overload', members.replace('getNano()</pre>', 'getNano(int precision)</pre>')],
    ['unowned interlude', members.replace('<a name="get--">', '<p>Interlude.</p><a name="get--">')],
    ['second list member', members.replace('</li></ul>', '</li><li>Another member.</li></ul>')],
    ['implicit item closing', members.replace('</li></ul>', '</ul>')],
  ]) await t.test(reason, async t => {
    const html = page(content);
    const calls = publish(t, html);
    const found = await query(nanoValue, { url, cap: 3000 });
    assert.deepEqual(found.passageScope, scope(evidenceRegion(source(html, url), url)));
    assert.deepEqual(found.passages, []);
    assert.deepEqual(calls, [url]);
  });
});
