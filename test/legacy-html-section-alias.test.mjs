import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { evidenceRegion } from '../lib/passages.mjs';
import worker from '../src/worker.mjs';

const doc = 'https://manual.example.org/lang_vacuum.html';
const alias = doc + '#vacuuminto';
const named = '<a name="vacuuminto"></a>';
const principal = doc + '#vacuum_with_an_into_clause';
const heading = '<h2 id="vacuum_with_an_into_clause"><span>2.1. </span>VACUUM with an INTO clause</h2>';
const needle = 'The file named by the INTO clause must not previously exist, or\nelse it must be an empty file, or the VACUUM INTO command will\nfail with an error.';
const quoted = '"' + needle + '"';
const next = '<h3 id="other_topic">A separately headed topic</h3><p>' + needle +
  '</p><p>' + 'Supplementary notes. '.repeat(110) + '</p>';
const source = pair => '<html><body><div class="fancy"><p>' + 'Unrelated explanatory prelude. '.repeat(170) +
  '</p>' + pair + '<p>' + needle + '</p>' + next + '</div></body></html>';
const core = source(named + '\n\n' + heading);
const baselineRegion = (text, url) => {
  const { kind, start, end } = evidenceRegion(text, url);
  return { kind, start, end };
};
const sourceText = (html, page) => htmlToText(html, page).text.replace(/\r\n?/gu, '\n');
const limits = { maxOutputChars: 6000, maxUtf8Bytes: 6000 };

async function surface(t, platform, config) {
  if (platform === 'worker') return async (name, args) => {
    const response = await worker.fetch(new Request('https://worker.example.org/mcp/alias-proof', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'alias-proof' });
    assert.equal(response.status, 200);
    return verified((await response.json()).result);
  };
  const server = createServer({ toolset: 'full', apiKey: '', ...config });
  const client = new Client({ name: 'section-alias-proof', version: '1' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); });
  return async (name, args) => verified(await client.callTool({ name: 'nue_mcp_' + name, arguments: args }));
}

function verified(reply) {
  assert.ok(!reply.isError, reply.content[0]?.text);
  return reply.structuredContent;
}

function publisher(t, html, { type = 'text/html', status = 200 } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input).split('#', 1)[0], doc);
    calls.push(String(input));
    return new Response(html, { status, headers: { 'content-type': type } });
  });
  return calls;
}

function assertQuote(passages, canonical, start, end) {
  assert.equal(passages.length, 1);
  const [p] = passages;
  assert.equal(p.queryMatch, 'exact');
  assert.equal(p.text, needle);
  assert.equal(canonical.slice(p.start, p.end), needle);
  assert.equal(p.start, start);
  assert.ok(p.end <= end);
}

for (const platform of ['node', 'worker']) {
  test(platform + ' reads a published legacy alias without changing source text, offsets, or the batch request count', async t => {
    const calls = publisher(t, core);
    const call = await surface(t, platform);
    const canonical = sourceText(core, doc);
    const old = baselineRegion(canonical, alias), standard = baselineRegion(canonical, principal);
    const { results: [legacy, modern] } = await call('read_pages', { urls: [alias, principal],
      query: quoted, reader: 'direct', ...limits });
    assert.deepEqual(calls, [alias]); // A shared HTTP representation, two independent scopes.
    assert.deepEqual(modern.passageScope, standard);
    assert.equal(legacy.passageScope.start, old.start);
    assert.equal(legacy.passageScope.end, canonical.indexOf('### A separately headed topic'));
    assertQuote(legacy.passages, canonical, canonical.indexOf(needle), legacy.passageScope.end);
    assert.equal(modern.passages.length, 2); // Its existing lower-subheading contract is unchanged.
    assertQuote([modern.passages[0]], canonical, canonical.indexOf(needle), legacy.passageScope.end);

    const first = await call('fetch', { url: alias, reader: 'direct', maxChars: 1000, ...limits });
    assert.equal(first.metadata.textStart, old.start);
    assert.equal(first.metadata.nextOffset, old.start + 1000);
    assert.equal(first.text, canonical.slice(old.start, old.start + first.text.length));
    const second = await call('fetch', { url: alias, reader: 'direct',
      maxChars: 1000,
      offset: first.metadata.nextOffset, sourceVersion: first.metadata.sourceVersion, ...limits });
    assert.equal(second.text, canonical.slice(old.start + 1000, old.start + 1000 + second.text.length));
  });
}

test('Unicode HTML names and URL decoding still refer to the same one publisher heading', async t => {
  const target = doc + '#' + encodeURIComponent('旧锚');
  const html = source('<a name="旧&#x951A;"></a>\r\n\t' + heading);
  publisher(t, html);
  const call = await surface(t, 'worker');
  const { results: [r] } = await call('read_pages', { urls: [target], query: quoted, reader: 'direct', ...limits });
  const canonical = sourceText(html, doc);
  assert.equal(r.passageScope.start, baselineRegion(canonical, target).start);
  assertQuote(r.passages, canonical, canonical.indexOf(needle), canonical.indexOf('### A separately headed topic'));
});

test('uncertified or ambiguous adjacency keeps the original evidence region', async t => {
  const candidates = [
    { id: 'authored intervening prose', html: source(named + '<p>This introduces something separate.</p>' + heading) },
    { id: 'comment removed when rendering', html: source(named + '<!-- editorial boundary -->' + heading) },
    { id: 'different parent with its closing tag hidden in the text', html: source('<section>' + named + '</section>' + heading) },
    { id: 'first named link of a chain', html: source(named + '<a name="older"></a>' + heading) },
    { id: 'last named link of a chain', html: source('<a id="older"></a>' + named + heading) },
    { id: 'visible earlier anchor', html: source('<a name="vacuuminto">Previous entry</a>' + heading) },
    { id: 'link rather than a named position', html: source('<a name="vacuuminto" href="#vacuuminto"></a>' + heading) },
    { id: 'duplicate named target outside retained prose', html: source(named + heading).replace('</body>', '<footer>' + named + '</footer></body>') },
    { id: 'duplicate heading id elsewhere', html: source(named + heading).replace('</body>', '<footer><h2 id="vacuum_with_an_into_clause">Duplicate</h2></footer></body>') },
    { id: 'heading without a canonical id', html: source(named + '<h2>New topic</h2>') },
    { id: 'named position not actually closed before the heading', html: source('<a name="vacuuminto">' + heading + '</a>') },
    { id: 'partial HTTP document', html: core, status: 206 },
    { id: 'plain Markdown-lookalike', html: sourceText(core, doc), type: 'text/markdown' },
  ];
  const call = await surface(t, 'worker');
  for (const { id, html, status, type } of candidates) await t.test(id, async t => {
    publisher(t, html, { status, type });
    const { results: [r] } = await call('read_pages', { urls: [alias], query: quoted, reader: 'direct', ...limits });
    if (status === 206) {
      // An observed HTTP fragment cannot claim even the legacy anchor's
      // former narrow fallback coordinates, regardless of its markup.
      assert.match(r.partialSource, /^HTTP 206/u);
      assert.ok(r.text.length > 0);
      assert.equal(r.passageScope, undefined);
      assert.equal(r.passages, undefined);
      assert.equal(r.sourceContinuation, undefined);
      return;
    }
    assert.deepEqual(r.passageScope, baselineRegion(type ? html : sourceText(html, doc), alias));
    // For first-window fallbacks, old behavior may legitimately search the
    // whole first window. The assertion above locks that behavior too.
    if (r.passageScope.kind === 'fragment') assert.deepEqual(r.passages, []);
  });
});

test('closed parents or new semantic regions cannot lend evidence to an earlier alias', async t => {
  const fact = '<p>' + needle + '</p>';
  const sections = [
    ['named sibling section', '<section aria-label="Backup">', '</section>',
      '<section aria-label="Restrictions">', '</section>'],
    ['plain sibling div', '<div>', '</div>', '<div>', '</div>'],
    ['named sibling div below an outer section', '<section><div aria-label="Backup">', '</div>',
      '<div aria-label="Restrictions">', '</div></section>'],
  ].map(([name, left, closeLeft, right, closeRight]) =>
    [name, core.replace(named, left + named).replace(fact,
      '<p>First section has its own statement.</p>' + closeLeft + right + fact + closeRight)]);
  const negative = [...sections,
    ['new section under the same open outer parent', core.replace(fact, '<section>' + fact + '</section>')],
    ['named div under the same open outer parent', core.replace(fact, '<div aria-label="Restrictions">' + fact + '</div>')],
    ['region role under the same open outer parent', core.replace(fact, '<div role="region">' + fact + '</div>')],
    ['right heading has no provable marker', core.replace(' id="other_topic"', '')],
    ['no right boundary', core.replace(next, '')],
    ['duplicated right id outside rendered body', core.replace('</body>',
      '<footer><h3 id="other_topic">Duplicate</h3></footer></body>')],
    ['native search landmark', core.replace(fact, '<search aria-label="Filterable index">' + fact + '</search>')],
    ['explicit search role', core.replace(fact, '<div role="search">' + fact + '</div>')],
    ['another native grouping element', core.replace(fact, '<fieldset><legend>Checklist</legend>' + fact + '</fieldset>')],
    ['an unrecognized role on a known element', core.replace(fact, '<p role="future-container">' + needle + '</p>')],
    ['ARIA on known markup', core.replace(fact, '<p aria-label="Separate notes">' + needle + '</p>')],
    ['a custom wrapper', core.replace(fact, '<reference-panel>' + fact + '</reference-panel>')],
    ['a bare nested div', core.replace(fact, '<div>' + fact + '</div>')],
    ['an intervening heading not represented in the visible prose', core.replace(fact,
      '<h4 hidden id="other_record">Another record</h4>' + fact)],
  ];
  const call = await surface(t, 'worker');
  for (const [label, html] of negative) await t.test(label, async t => {
    assert.ok(sourceText(html, doc).includes(needle));
    publisher(t, html);
    const { results: [row] } = await call('read_pages', { urls: [alias], query: quoted, reader: 'direct', ...limits });
    assert.deepEqual(row.passageScope, baselineRegion(sourceText(html, doc), alias));
    assert.deepEqual(row.passages, []);
  });
});

test('a named region may contain a proven opening and a proven right boundary', async t => {
  const html = core.replace(named, '<section aria-label="Backup documentation">' + named)
    .replace('</div></body>', '</section></div></body>');
  publisher(t, html);
  const call = await surface(t, 'worker');
  const { results: [row] } = await call('read_pages', { urls: [alias], query: quoted, reader: 'direct', ...limits });
  const text = sourceText(html, doc);
  assert.equal(row.passageScope.start, baselineRegion(text, alias).start);
  assert.equal(row.passageScope.end, text.indexOf('### A separately headed topic'));
  assertQuote(row.passages, text, text.indexOf(needle), row.passageScope.end);
});

test('Node Research records the aliased exact quote but never checkpoints the source HTML', async t => {
  const endpoint = 'https://search.example.org/mcp';
  const requests = [];
  const stateDirectory = await mkdtemp(join(tmpdir(), 'nue-legacy-section-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input));
    if (input === endpoint) return Response.json({ result: { content: [{
      type: 'text', text: 'Title: VACUUM statement\nURL: ' + alias + '\nHighlights: VACUUM INTO command',
    }] } });
    assert.equal(String(input), alias);
    return new Response(core, { headers: { 'content-type': 'text/html' } });
  });
  const call = await surface(t, 'node', {
    researchDir: stateDirectory, search: { providers: ['exa'], endpoints: { exa: endpoint } },
  });
  const { threadId } = await call('research', { action: 'start', query: quoted,
    maxProviders: 1, maxPages: 1, ...limits });
  let final;
  for (let i = 0; i < 100; i++) {
    final = await call('research', { action: 'status', threadId, ...limits });
    if (final.status !== 'running') break;
    await delay(10);
  }
  const [found] = final.sources;
  assert.deepEqual(requests, [endpoint, alias]);
  assert.deepEqual(final.used, { providers: 1, pages: 1 });
  assert.equal(found.url, alias);
  const canonical = sourceText(core, doc);
  assert.equal(found.passageScope.start, baselineRegion(canonical, alias).start);
  assertQuote(found.passages, canonical, canonical.indexOf(needle), canonical.indexOf('### A separately headed topic'));
  assert.doesNotMatch(await readFile(join(stateDirectory, threadId + '.json'), 'utf8'), /<div class|<a name=/u);
});

test('a shared document retains separate legacy proofs, including owners outside its visible text', async t => {
  const urls = [doc + '#prior_backup', doc + '#' + encodeURIComponent('旧名')];
  const phrases = ['This copy reserves the first available record.', 'The second receipt contains a 🌙 symbol.'];
  const firstHeading = '<h2 id="backup">Backup procedure</h2>';
  const page = '<html><body><p>Publisher introduction.</p>' +
    '<a name="prior_backup"></a>' + firstHeading + '<p>' + phrases[0] + '</p>' +
    '<h2 id="preparation">Preparation</h2><p>Prepare the right record.</p>' +
    '<a name="旧&#x540D;"></a><h2 id="receipt">Receipt procedure</h2><p>' + phrases[1] + '</p>' +
    '<h2 id="appendix">Appendix</h2><p>Additional unrelated guidance.</p></body></html>';
  const duplicate = '<x-publisher id="旧名" hidden></x-publisher>';
  const withTail = tail => page.replace('</body>', '<div hidden>' + tail + duplicate + '</div></body>');
  const cases = [
    ['both old anchors', page, [1, 1]],
    ['one publisher-authored permalink', page.replace(firstHeading,
      '<h2 id="backup">Backup procedure<a href="#backup"></a></h2>'), [0, 1]],
    ['owner hidden outside the render', withTail(''), [1, 0]],
    ['more events than the retained tape can hold', withTail('<span></span>'.repeat(17000)), [1, 0]],
    ['more attributes than the retained tape can hold', withTail('<span title="note"></span>'.repeat(4200)), [1, 0]],
    ['more attribute text than the retained tape can hold', withTail('<span title="' + 'x'.repeat(66000) + '"></span>'), [1, 0]],
  ];
  const call = await surface(t, 'worker');
  for (const [label, html, matches] of cases) await t.test(label, async t => {
    const calls = publisher(t, html);
    const selections = urls.map((url, i) => ({ url, query: '"' + phrases[i] + '"' }));
    const { results } = await call('read_pages', { urls, sourceQueries: selections, reader: 'direct', ...limits });
    assert.deepEqual(calls, [urls[0]]);
    assert.equal(results[1].attempts[0].reusedDocument, true);
    assert.deepEqual(results.map(row => row.passages.length), matches);
    const canonical = sourceText(html, doc);
    for (const [i, row] of results.entries()) {
      const { results: [single] } = await call('read_pages', { urls: [urls[i]], query: selections[i].query,
        reader: 'direct', ...limits });
      assert.deepEqual(row.passageScope, single.passageScope);
      assert.deepEqual(row.passages, single.passages);
      if (matches[i]) {
        const [p] = row.passages;
        assert.equal(p.queryMatch, 'exact');
        assert.equal(p.text, phrases[i]);
        assert.equal(canonical.slice(p.start, p.end), phrases[i]);
      }
    }
    assert.deepEqual(calls, [urls[0], ...urls]);
  });
});

test('Read Pages keeps Texinfo option anchors inside their proven section and respects the window', async t => {
  const id = 'Advanced-options';
  const target = doc + '#' + id;
  const marker = (name, label) => '<a name="' + name + '"></a><h3 class="section">' + label +
    '<span class="pull-right"><a href="#' + name + '" aria-hidden="true">#</a></span></h3>';
  const body = '<dl class="table"><dt><samp class="option">An option</samp></dt>' +
    '<dd><p>An exact option explanation.</p><a class="anchor" id="inline-option"></a></dd></dl>';
  const next = marker('Preset-files', 'Preset files') + '<p>Neighbor-only sentence.</p>';
  const page = extra => '<main>' + marker(id, 'Advanced options') + body + extra + next + '</main>';

  for (const [kind, extra] of [
    ['short', ''],
    ['capped', '<p>' + 'Padding text. '.repeat(1300) + '</p><p>Late in the same section.</p>'],
    ['interrupted', '<div class="example"><h3 hidden>Independent heading</h3></div>'],
  ]) await t.test(kind, async t => {
    const html = page(extra);
    publisher(t, html);
    const call = await surface(t, 'worker');
    const find = async text => (await call('read_pages', {
      urls: [target], query: '"' + text + '"', reader: 'direct', ...limits,
    })).results[0];
    const headingText = sourceText(html, doc);
    const row = await find('An exact option explanation.');
    const boundary = headingText.indexOf('[](' + doc + '#Preset-files)');
    const end = kind === 'interrupted' ? headingText.indexOf('### Advanced options')
      : Math.min(boundary, 16000);
    assert.deepEqual(row.passageScope, { kind: 'fragment', start: 0, end });
    if (kind === 'interrupted') {
      assert.deepEqual(row.passages, []);
      return;
    }

    const [hit] = row.passages;
    assert.equal(hit.queryMatch, 'exact');
    assert.equal(headingText.slice(hit.start, hit.end), 'An exact option explanation.');
    assert.deepEqual((await find('Neighbor-only sentence.')).passages, []);
    if (kind === 'capped') {
      assert.ok(boundary > 16000);
      assert.equal(row.truncated, true);
      assert.deepEqual((await find('Late in the same section.')).passages, []);
    }
  });
});

test('Read Pages ends a Texinfo section at the first paired anchor only after raw proof', async t => {
  const left = 'Format-Options';
  const compatibility = 'Format-stream-specifiers';
  const namedNext = compatibility + '-1';
  const heading = (tag, id, label) => '<' + tag + '>' + label + '<span class="pull-right">' +
    '<a href="#' + id + '" aria-hidden="true">#</a></span></' + tag + '>';
  const marker = id => '<a name="' + id + '"></a>';
  const evidence = 'Packet buffering has a time limit.';
  const neighbor = 'Neighbor-only stream selection.';
  const page = (gap = '', suffix = '') => '<main>' + marker(left) + '\n' +
    heading('h2', left, 'Format Options') + '<dl class="table"><dt><samp class="samp">muxing</samp></dt>' +
    '<dd><p>' + evidence + '</p><p><code class="command">ffmpeg</code></p></dd></dl>' +
    '<a class="anchor" id="' + compatibility + '"></a>' + gap + marker(namedNext) + '\n' +
    heading('h3', namedNext, 'Format stream specifiers') + '<p>' + neighbor + '</p>' + suffix + '</main>';
  const canonical = sourceText(page(), doc);

  for (const [kind, html] of [
    ['authored pair', page()],
    ['hidden heading between the anchors', page('<h3 hidden>Independent heading</h3>')],
    ['comment between the anchors', page('<!-- independent position -->')],
    ['hidden duplicate compatibility owner', page('', '<div hidden id="' + compatibility + '">Duplicate</div>')],
  ]) await t.test(kind, async t => {
    assert.equal(sourceText(html, doc), canonical);
    publisher(t, html);
    const call = await surface(t, 'worker');
    const find = async text => (await call('read_pages', {
      urls: [doc + '#' + left], query: '"' + text + '"', reader: 'direct', ...limits,
    })).results[0];
    const row = await find(evidence);
    const accepted = kind === 'authored pair';
    const end = accepted ? canonical.indexOf('[](' + doc + '#' + compatibility + ')')
      : canonical.indexOf('## Format Options');
    assert.deepEqual(row.passageScope, { kind: 'fragment', start: 0, end });
    if (!accepted) return assert.deepEqual(row.passages, []);

    const [hit] = row.passages;
    assert.equal(hit.queryMatch, 'exact');
    assert.equal(canonical.slice(hit.start, hit.end), evidence);
    assert.deepEqual((await find(neighbor)).passages, []);
  });
});
