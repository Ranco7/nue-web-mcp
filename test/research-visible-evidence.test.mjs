import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const url = 'https://manual.example.org/docs/calibration-prologue';
const endpoint = 'https://search.example.org/mcp';
const path = '/reference/hydrostatic-reference-offset';
const href = 'https://manual.example.org' + path;
const phrase = 'hydrostatic reference offset';
const quoted = '"' + phrase + '"';
const library = 'The library desk posts weekend hours, reminders, and notices about new collections. ';
const anchor = '<a href="' + href + '">Browse the index</a>.';
const page = (content = library.repeat(6) + anchor) => '<html><title>Public library notices</title>' +
  '<body><main><h2 id="manual">Public library notices</h2><p>' + content + '</p></main></body></html>';

async function fixture(t, { target = url, body = page(), contentType = 'text/html' } = {}) {
  const calls = [];
  const researchDir = await mkdtemp(join(tmpdir(), 'nue-visible-research-'));
  let document = body, media = contentType;
  t.mock.method(globalThis, 'fetch', async (address, init) => {
    if (String(address) === endpoint) {
      const { arguments: args } = JSON.parse(init.body).params;
      calls.push({ search: args.query });
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text',
        text: 'Title: Public library notices\nURL: ' + target + '\nHighlights: An index of notices and resources.' }] } });
    }
    // A Markdown link is returned as evidence, never followed by research itself.
    const requested = new URL(address);
    assert.equal(requested.origin + requested.pathname, url);
    calls.push({ read: requested.href });
    return new Response(document, { headers: { 'content-type': media } });
  });
  const server = createServer({ toolset: 'full', researchDir, apiKey: '', defaultPreset: 'none',
    search: { providers: ['exa'], endpoints: { exa: endpoint } }, fetch: { reader: 'direct' } });
  const client = new Client({ name: 'visible-evidence-test', version: '1' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(researchDir, { recursive: true, force: true });
  });
  await server.connect(s);
  await client.connect(c);
  const view = result => {
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  };
  const call = async (name, args) => view(await client.callTool({ name: 'nue_mcp_' + name, arguments: args }));
  const research = args => call('research', args);
  const settled = async threadId => {
    for (let i = 0; i < 150; i++) {
      const state = await research({ action: 'status', threadId });
      if (state.status !== 'running') return state;
      await delay(10);
    }
    assert.fail('Research did not settle');
  };
  const start = async (args, caps) => {
    const { threadId } = await research({ action: 'start', maxPages: 1, maxProviders: 1, ...caps, ...args });
    return settled(threadId);
  };
  const workerCall = async (name, args) => {
    const result = await worker.fetch(new Request('https://worker.example/mcp/offline-fixture', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'offline-fixture' });
    return view((await result.json()).result);
  };
  return { calls, research, settled, start, workerCall, replace(next, type = media) { document = next; media = type; } };
}

function assertUsedExactlyOne(status) {
  assert.equal(status.budget.maxPages, 1);
  assert.equal(status.used.pages, 1);
  assert.equal(status.pageProgress.remainingAttempts, 0);
  assert.equal(status.pageProgress.settledAttempts, 1);
  assert.equal(status.pageProgress.deduplicatedSources, 1);
}

test('research cannot quote hidden destination keywords, with or without a wholly quoted query', async t => {
  const f = await fixture(t);
  for (const query of [quoted, phrase, 'unrelated ' + quoted]) {
    const before = f.calls.length;
    const status = await f.start({ query });
    assert.equal(status.status, 'completed', 'all work is done, even when there is no matching evidence');
    assert.equal(status.partial, true);
    assert.equal(status.sources.length, 1);
    assert.deepEqual(status.sources[0].passages, []);
    assert.equal(status.coverage[0].quotedSources, 0);
    assert.equal(status.coverage[0].evidenceGap, 'no_recorded_matching_passage');
    assertUsedExactlyOne(status);
    assert.equal(f.calls.length, before + 2);
    assert.equal(f.calls[before + 1].read, url);
  }
  for (const value of [url, url + '#manual']) {
    const { results: [part] } = await f.workerCall('read_pages', { urls: [value], query: quoted, reader: 'direct' });
    assert.deepEqual(part.passages, []);
  }
});

test('a true quoted phrase in a section keeps its very same UTF-16 offset and does not cite outside the section', async t => {
  const real = 'For gauge calibration, the ' + phrase + ' is 27 millimetres.';
  const outside = 'An appendix repeats ' + phrase + ' with different numbers.';
  const f = await fixture(t, { target: url + '#manual',
    body: page('🌙 ' + library.repeat(2) + anchor + ' ' + real).replace('</main>', '<h2>Appendix</h2><p>' + outside + '</p></main>') });
  const status = await f.start({ query: quoted });
  assertUsedExactlyOne(status);
  assert.equal(status.coverage[0].quotedSources, 1);
  assert.equal(status.partial, false);
  assert.equal(status.sources[0].passageScope.kind, 'fragment');
  assert.equal(status.sources[0].passages.length, 1);
  assert.equal(f.calls.length, 2);
  const normalized = (await f.workerCall('fetch', {
    url, reader: 'direct', maxChars: 5000, maxOutputChars: 6000,
  })).text;
  const [evidence] = status.sources[0].passages;
  assert.deepEqual(evidence, {
    start: normalized.indexOf(phrase), end: normalized.indexOf(phrase) + phrase.length, text: phrase, queryMatch: 'exact',
  });
  assert.equal(normalized.slice(evidence.start, evidence.end), phrase);
  assert.ok(evidence.end < status.sources[0].passageScope.end);
  assert.ok(normalized.lastIndexOf(phrase) >= status.sources[0].passageScope.end);
  f.replace(page());
  const missing = await f.start({ query: quoted });
  assertUsedExactlyOne(missing);
  assert.equal(missing.sources[0].passageScope.kind, 'fragment');
  assert.equal(missing.coverage[0].quotedSources, 0);
  assert.equal(missing.partial, true);
});

test('literal public URLs, fenced Markdown examples and real links in prose remain intact source text', async t => {
  const genuineLink = '[hydrostatic reference offset](' + href + ')';
  const text = library + '🌙 ' + genuineLink + ' can be used by visitors.';
  const f = await fixture(t, { body: text, contentType: 'text/markdown' });
  const result = await f.start({ query: phrase });
  assertUsedExactlyOne(result);
  assert.equal(result.coverage[0].quotedSources, 1);
  assert.ok(result.sources[0].passages.some(p => p.text.includes(genuineLink)));
  for (const { start, end, text: passage } of result.sources[0].passages)
    assert.equal(passage, text.slice(start, end));

  for (const visible of ['A printed link: ' + href, '\x60\x60\x60md\n[Browse](' + href + ')\n\x60\x60\x60']) {
    f.replace(visible);
    const positive = await f.start({ query: '"' + href + '"' });
    assertUsedExactlyOne(positive);
    assert.equal(positive.coverage[0].quotedSources, 1);
    assert.deepEqual(positive.sources[0].passages, [{
      start: visible.indexOf(href), end: visible.indexOf(href) + href.length, text: href, queryMatch: 'exact',
    }]);
  }
  f.replace(library + '[Browse the index](' + path + ')');
  for (const query of [phrase, '"' + path + '"']) {
    const negative = await f.start({ query });
    assertUsedExactlyOne(negative);
    assert.equal(negative.coverage[0].quotedSources, 0, 'relative Markdown destinations are also hidden');
  }
});

test('resuming a split query attributes only verified passages to a shared source, without another read', async t => {
  const f = await fixture(t);
  const broad = 'library desk weekend hours';
  for (const [visible, expected] of [[false, 0], [true, 1]]) {
    f.replace(page(library + anchor + (visible ? ' The ' + phrase + ' is recorded here.' : '')));
    const before = f.calls.length;
    const first = await f.start({ queries: [broad, quoted] });
    assert.equal(first.status, 'budget_exhausted');
    assert.equal(first.coverage[0].quotedSources, 1);
    assertUsedExactlyOne(first);
    await f.research({ action: 'resume', threadId: first.threadId, maxProviders: 2 });
    const second = await f.settled(first.threadId);
    assertUsedExactlyOne(second);
    assert.equal(second.used.providers, 2);
    assert.deepEqual(second.coverage.map(x => x.quotedSources), [1, expected]);
    assert.equal(second.partial, !visible);
    assert.deepEqual(f.calls.slice(before), [{ search: broad }, { read: url }, { search: quoted }]);
  }
});

test('saved Read Pages excerpts still hide an absolute destination when the opening label was clipped', async t => {
  const lead = library.repeat(10).slice(0, 620);
  const text = lead + '[' + 'library catalogue label '.repeat(20) + '](' + href +
    ') distinct needle. ' + library.repeat(20);
  const f = await fixture(t, { body: text, contentType: 'text/markdown' });
  const clipped = await f.workerCall('read_pages', {
    urls: [url], reader: 'direct', query: 'distinct needle', maxOutputChars: 1000,
  });
  assert.ok(clipped.continuation);
  const { id } = clipped.continuation;
  const snapshot = JSON.parse((await f.workerCall('read_output', { id, maxOutputChars: 30000 })).text);
  const [evidence] = snapshot.results[0].passages;
  assert.ok(evidence.start > text.indexOf('['));
  assert.ok(evidence.text.includes('](' + href + ')'));
  assert.equal(evidence.text, text.slice(evidence.start, evidence.end));
  const hidden = await f.workerCall('read_output', { id, find: href, sourceUrl: url });
  assert.deepEqual(hidden.matches, []);
  assert.deepEqual(f.calls, [{ read: url }]);
});

test('a normal source cut inside an inline target never makes its address visible', async t => {
  const before = library.repeat(300).slice(0, 19900);
  const address = href + '?edition=' + '2026'.repeat(350);
  const complete = before + ' [Browse](' + address + ')';
  const f = await fixture(t, { contentType: 'text/markdown', body: complete });
  const status = await f.start({ query: phrase });
  assertUsedExactlyOne(status);
  assert.deepEqual(f.calls, [{ search: phrase }, { read: url }]);
  assert.ok(status.sources[0].truncated);
  assert.equal(status.coverage[0].quotedSources, 0);
  const full = await f.workerCall('read_pages', { urls: [url], reader: 'direct', query: phrase });
  assert.deepEqual(full.results[0].passages, []);

  // Identical visible bytes without a truncation flag are genuine plain
  // notation in this document, because the inline target never closes.
  f.replace(complete.slice(0, 20000));
  const invalid = await f.start({ query: phrase });
  assertUsedExactlyOne(invalid);
  assert.equal(invalid.sources[0].truncated, false);
  assert.equal(invalid.coverage[0].quotedSources, 1);

  // Do not drop a real occurrence earlier in the same truncated document.
  f.replace(phrase + complete.slice(phrase.length));
  const positive = await f.start({ query: quoted });
  assertUsedExactlyOne(positive);
  assert.equal(positive.sources[0].truncated, true);
  assert.deepEqual(positive.sources[0].passages, [
    { start: 0, end: phrase.length, text: phrase, queryMatch: 'exact' },
  ]);

  // The same bytes in an open code example are literal, even at the cap.
  const example = before + '\n\n\x60\x60\x60md\n[Browse](' + address + ')\n\x60\x60\x60';
  f.replace(example);
  const visible = await f.start({ query: '"' + href + '"' });
  assertUsedExactlyOne(visible);
  assert.equal(visible.coverage[0].quotedSources, 1);
  assert.equal(visible.sources[0].passages[0].start, example.indexOf(href));
});

test('only proven Markdown is interpreted as links; escaped ticks do not make its links code', async t => {
  const token = 'calibration-reference-offset';
  const query = '"' + token + '"';
  const literal = 'Record [gauge](' + token + ') is retained as plain notation.';
  const f = await fixture(t, { body: literal, contentType: 'text/plain' });
  const expected = { start: 15, end: 15 + token.length, text: token, queryMatch: 'exact' };
  const plain = await f.start({ query });
  assertUsedExactlyOne(plain);
  assert.deepEqual(plain.sources[0].passages, [expected]);
  // Worker does not offer research; its existing read_pages view must keep
  // working on exactly the same plain-text bytes without a format heuristic.
  const { results: [row] } = await f.workerCall('read_pages', { urls: [url], reader: 'direct', query });
  assert.deepEqual(row.passages, [{ ...expected,
    before: literal.slice(0, expected.start), after: literal.slice(expected.end),
  }]);

  const escapedTick = String.fromCharCode(92, 96);
  const markdown = [
    literal,
    'Type ' + escapedTick + ' to insert a tick. [Gauge manual](./' + token + ') is its link. A second ' + escapedTick + ' is visible.',
    'Open [Gauge manual](./notes(site(2026))/' + token + ') for unspecified extra details.',
  ];
  for (const reference of markdown) {
    f.replace(reference, 'text/markdown');
    const before = f.calls.length;
    const found = await f.start({ query });
    assertUsedExactlyOne(found);
    assert.equal(found.coverage[0].quotedSources, 0);
    assert.deepEqual(f.calls.slice(before), [{ search: query }, { read: url }]);
  }

  const code = 'An example of printable text: `[Gauge manual](./' + token + ')`.';
  f.replace(code, 'text/markdown');
  const visible = await f.start({ query });
  assertUsedExactlyOne(visible);
  assert.deepEqual(visible.sources[0].passages, [{
    ...expected, start: code.indexOf(token), end: code.indexOf(token) + token.length,
  }]);
});

test('indentation preserves a clear Markdown code block, not ordinary links or list continuation', async t => {
  const token = 'calibration-reference-offset';
  const query = '"' + token + '"';
  const prefix = 'This visible example section is deliberately rendered as literal code.\n\n';
  const link = '[Gauge manual](./' + token + ')';
  const suffix = '\n\nOrdinary sample documentation about the library catalog.';
  const reviewer = prefix + '    ' + link + suffix;
  assert.equal(reviewer.indexOf(token), 93);
  const f = await fixture(t, { body: reviewer, contentType: 'text/markdown' });
  const cases = [
    [reviewer, true],
    [prefix + '\t' + link + suffix, true],
    [prefix + '  \t' + link + suffix, true],
    [prefix + '    command:\n    ' + link + suffix, true],
    [reviewer + '\n\nOpen ' + link + ' for information.', true],
    ['The archive contains references. Open ' + link + ' for information.', false],
    ['A continuing paragraph.\n    ' + link + suffix, false],
    ['- A public manual:\n\n    ' + link + suffix, false],
  ];
  for (const [text, visible] of cases) {
    f.replace(text);
    const before = f.calls.length;
    const outcome = await f.start({ query });
    assertUsedExactlyOne(outcome);
    assert.deepEqual(f.calls.slice(before), [{ search: query }, { read: url }]);
    assert.equal(outcome.coverage[0].quotedSources, Number(visible), JSON.stringify(text));
    assert.equal(outcome.partial, !visible);
    const at = text.indexOf(token);
    assert.deepEqual(outcome.sources[0].passages, visible
      ? [{ start: at, end: at + token.length, text: token, queryMatch: 'exact' }]
      : []);
  }
});

test('only a surrounding list affects top-level indentation, not an unrelated appendix', async t => {
  const word = 'calibration-reference-offset';
  const query = '"' + word + '"';
  const prefix = 'This visible example section is deliberately rendered as literal code.\n\n';
  const reference = '[Gauge manual](./' + word + ')';
  const exact = prefix + '    ' + reference + '\n\n- An unrelated appendix item may contain file dates.\n';
  const f = await fixture(t, { body: exact, contentType: 'text/markdown' });
  assert.equal(exact.indexOf(word), 93);
  for (const [text, visible] of [
    [exact, true],
    ['- A list of revisions.\n\n' + exact, true],
    ['- A list of revisions.\n\n~~~text\nA standalone source block.\n~~~\n\n    ' + reference, true],
    ['- A list of references.\n\n    ' + reference, false],
    ['- A list of references.\n  - Nested notes.\n\n    ' + reference, false],
    ['- A list of references.\n\n  ~~~text\n  Example.\n  ~~~\n\n    ' + reference, false],
    ['- A list item with a lazy continuation.\nIts paragraph continues here.\n\n    ' + reference, false],
  ]) {
    f.replace(text);
    const before = f.calls.length;
    const result = await f.start({ query });
    assertUsedExactlyOne(result);
    assert.deepEqual(f.calls.slice(before), [{ search: query }, { read: url }]);
    assert.equal(result.coverage[0].quotedSources, Number(visible), JSON.stringify(text));
    assert.equal(result.partial, !visible);
    const start = text.indexOf(word);
    assert.deepEqual(result.sources[0].passages, visible
      ? [{ start, end: start + word.length, text: word, queryMatch: 'exact' }] : []);
  }
});
