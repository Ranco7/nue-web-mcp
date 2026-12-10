import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { acquiredSectionLocation, decodeResearchCheckpoint, hasSectionAcquisition } from '../lib/research-checkpoint-proof.mjs';
import { researchPreview } from '../lib/research-output.mjs';

const endpoint = 'https://search.example.org/mcp';
const doc = 'https://manual.example.org/reference?locale=en';
const a = doc + '#missing-first';
const b = doc + '#missing-second';
const valid = doc + '#verified';
const alpha = 'The first phrase is valid evidence in the document body.';
const beta = 'The second passage belongs to another visible part of the document.';
const gamma = 'This exact phrase is in the verified heading.';
const quote = s => '"' + s + '"';
const html = '<main><h2 id="intro">A real introduction</h2><p>' + alpha + '</p><p>' + beta + '</p><p>' +
  'Public publisher material with visible words. '.repeat(80) + '</p><h2 id="verified">The verified heading</h2><p>' +
  gamma + '</p><h2 id="next">The next heading</h2><p>Other words.</p></main>';
const canonical = htmlToText(html, doc).text;
const caps = n => ({ maxUtf8Bytes: n, maxOutputChars: n });
function literal(text) {
  const start = canonical.indexOf(text);
  assert.ok(start >= 0);
  return { start, end: start + text.length, text, queryMatch: 'exact' };
}
function owns(m) { return m.requestedUrl ?? (m.unresolvedFragment ? m.url + m.unresolvedFragment : m.url); }
async function sdk(t, { result = q => q.includes(beta) ? b : q.includes(gamma) ? valid : a, publisher, reader = 'direct' } = {}) {
  const requests = [], dir = await mkdtemp(join(tmpdir(), 'nue-research-citation-'));
  const server = createServer({ toolset: 'full', apiKey: '', researchDir: dir, defaultPreset: 'none',
    search: { providers: ['exa'], endpoints: { exa: endpoint } }, fetch: { reader } });
  const client = new Client({ name: 'research-citation-proof', version: '1' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); await rm(dir, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    if (url === endpoint) {
      const { query } = JSON.parse(init.body).params.arguments;
      const found = result(query);
      requests.push(['search', found]);
      const text = [found].flat().map(url => 'Title: Publisher reference\nURL: ' + url + '\nHighlights: Official documentation.').join('\n---\n');
      return Response.json({ result: { content: [{ type: 'text', text }] } });
    }
    requests.push(['page', url]);
    if (publisher) return publisher(url, init);
    assert.ok([a, b, valid].includes(url), url);
    return new Response(html, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=600' },
    });
  });
  const call = async (tool, args, n = 25000) => {
    const budget = typeof n === 'number' ? caps(n) : n;
    const r = await client.callTool({ name: 'nue_mcp_' + tool, arguments: { ...args, ...budget } });
    assert.equal(r.isError, undefined, r.content[0]?.text);
    assert.ok(r.content[0].text.length <= budget.maxOutputChars);
    assert.ok(Buffer.byteLength(r.content[0].text) <= budget.maxUtf8Bytes);
    assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
    return r.structuredContent;
  };
  const status = (threadId, n) => call('research', { action: 'status', threadId }, n);
  const settled = async id => {
    for (let i = 0; i < 120; i++) {
      const state = await status(id);
      if (state.status !== 'running') return state;
      await delay(10);
    }
    assert.fail('Research did not settle');
  };
  const start = async args => settled((await call('research', { action: 'start', ...args })).threadId);
  const resume = async (threadId, args = {}) => {
    await call('research', { action: 'resume', threadId, ...args });
    return settled(threadId);
  };
  const expanded = async compact => {
    if (!compact.continuation) return compact;
    const saved = await call('read_output', { id: compact.continuation.id }, 30000);
    assert.equal(saved.nextOffset, undefined);
    return JSON.parse(saved.text);
  };
  return { call, status, start, resume, settled, expanded, requests, dir };
}

function fallback(row, requested, evidence, document = doc) {
  assert.equal(row.url, document);
  assert.equal(owns(row), requested);
  assert.ok(row.fragmentStatus === 'unresolved' || row.unresolvedFragment);
  assert.equal(row.passageScope, undefined);
  assert.deepEqual(row.passages.map(p => p.text), [evidence]);
}

test('Research cites the document for the same unlocated anchor as Read Pages, without losing the exact hit', async t => {
  const f = await sdk(t);
  const read = (await f.call('read_pages', { urls: [a], query: quote(alpha), reader: 'direct' })).results[0];
  const job = await f.start({ query: quote(alpha), maxProviders: 1, maxPages: 1 });
  assert.equal(job.coverage[0].quotedSources, 1);
  fallback(job.sources[0], a, alpha);
  assert.equal(read.url, job.sources[0].url);
  assert.equal(read.fragmentStatus, job.sources[0].fragmentStatus);
  assert.equal(job.sources[0].passages[0].start, read.passages[0].start);
  assert.equal(job.sources[0].passages[0].end, read.passages[0].end);
  for (const cap of [1000, 1850, 25000]) {
    const compact = await f.status(job.threadId, cap);
    if (compact.sources) fallback(compact.sources[0], a, alpha);
    const recovered = await f.expanded(compact);
    fallback(recovered.sources[0], a, alpha);
    assert.equal(recovered.coverage[0].quotedSources, 1);
  }
  assert.deepEqual(f.requests, [['page', a], ['search', a], ['page', a]]);
});

test('different requests to the same document keep their own offsets and coverage across resume', async t => {
  const f = await sdk(t);
  const first = await f.start({ queries: [quote(alpha), quote(beta), quote(gamma)], maxProviders: 3, maxPages: 2 });
  assert.equal(first.status, 'budget_exhausted');
  assert.deepEqual(first.coverage.map(r => r.quotedSources), [1, 1, 0]);
  const finished = await f.resume(first.threadId, { maxPages: 3 });
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.coverage.map(r => r.quotedSources), [1, 1, 1]);
  const assertSources = state => {
    assert.deepEqual(state.sources.map(owns), [a, b, valid]);
    fallback(state.sources[0], a, alpha); fallback(state.sources[1], b, beta);
    assert.equal(state.sources[2].url, valid);
    assert.equal(state.sources[2].passageScope.kind, 'fragment');
    assert.deepEqual(state.sources[2].passages.map(p => p.text), [gamma]);
    assert.deepEqual(state.sources.map(r => r.passages[0].start), [alpha, beta, gamma].map(q => canonical.indexOf(q)));
  };
  assertSources(finished);
  const tight = await f.status(finished.threadId, 1000);
  assert.ok(tight.continuation);
  assertSources(await f.expanded(tight));
  const saved = JSON.parse(await readFile(join(f.dir, finished.threadId + '.json'), 'utf8'));
  assert.deepEqual(saved.sources.map(r => r.url), [a, b, valid]);
  assert.deepEqual(f.requests, [['search', a], ['search', b], ['search', valid], ['page', a], ['page', b], ['page', valid]]);
});

test('a saved #46 research job projects safely without rewriting its bytes and attaches the old quote on resume', async t => {
  const f = await sdk(t, { result: () => a, publisher: () => assert.fail('the previously acquired document must not be read again') });
  const id = crypto.randomUUID(), firstQuery = quote(alpha), laterQuery = quote(beta);
  const path = join(f.dir, id + '.json');
  const data = JSON.stringify({
    threadId: id, status: 'budget_exhausted', phase: 'reading', queries: [firstQuery, laterQuery],
    nextQuery: 1, nextPage: 1, queue: [{ query: firstQuery, url: a, title: 'Publisher reference', chargedPageAttempts: 1 }],
    sources: [{
      url: a, title: 'Publisher reference', query: firstQuery, reader: 'direct', preview: canonical.slice(0, 500),
      passages: [literal(alpha)], pendingPassages: [{ query: laterQuery, url: a, passages: [literal(beta)] }],
    }],
    used: { providers: 1, pages: 1 }, settledPageAttempts: 1,
    budget: { maxProviders: 1, maxPages: 1 }, errors: [], updatedAt: '2026-12-09T00:00:00.000Z',
  });
  await writeFile(path, data);
  fallback((await f.status(id)).sources[0], a, alpha);
  assert.equal(await readFile(path, 'utf8'), data);
  const resumed = await f.resume(id, { maxProviders: 2 });
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(resumed.used, { providers: 2, pages: 1 });
  assert.deepEqual(resumed.coverage.map(r => r.quotedSources), [1, 1]);
  fallback(resumed.sources[0], a, alpha);
  fallback(resumed.sources[0].relatedPassages[0], a, beta);
  assert.deepEqual(resumed.sources[0].relatedPassages[0].passages, [literal(beta)]);
  assert.deepEqual(f.requests, [['search', a]]);
  const reread = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(reread.sources[0].url, a);
  assert.equal(reread.sources[0].relatedPassages[0].url, a);
});

test('legacy pending quotes can reuse only their own stored acquisition proof', async t => {
  const final = 'https://publisher.example.org/manual?edition=5';
  const foreign = 'https://manual.example.org/copy#verified';
  for (const [label, request, finalUrl, pendingUrl, certified] of [
    ['genuine Direct redirect', a, final, a, false],
    ['verified section', valid, undefined, valid, true],
    ['legacy merged alias has no proof', valid, undefined, foreign, false],
  ]) await t.test(label, async t => {
    const f = await sdk(t, { result: () => request, publisher: () => assert.fail('resume must not reread') });
    const id = crypto.randomUUID(), firstQuery = quote(gamma), laterQuery = quote(beta);
    const canonicalWithBeta = htmlToText(html.replace('</p><h2 id="next">', '</p><p>' + beta + '</p><h2 id="next">'), doc).text;
    const section = request === valid ? {
      kind: 'fragment', start: canonicalWithBeta.indexOf('## The verified heading'),
      end: canonicalWithBeta.indexOf('## The next heading'),
    } : undefined;
    const checkpointPassage = evidence => {
      const start = section ? canonicalWithBeta.indexOf(evidence, section.start) : canonical.indexOf(evidence);
      assert.ok(start >= 0);
      return { start, end: start + evidence.length, text: evidence, queryMatch: 'exact' };
    };
    const pending = checkpointPassage(beta);
    const path = join(f.dir, id + '.json');
    const data = JSON.stringify({
      threadId: id, status: 'budget_exhausted', phase: 'reading', queries: [firstQuery, laterQuery],
      nextQuery: 1, nextPage: 1, queue: [{ query: firstQuery, url: request, title: 'Publisher reference', chargedPageAttempts: 1 }],
      sources: [{ url: request, finalUrl, passageScope: section, title: 'Publisher reference', query: firstQuery,
        reader: 'direct', preview: canonical.slice(0, 500), passages: [checkpointPassage(gamma)],
        pendingPassages: [{ query: laterQuery, url: pendingUrl, passages: [pending] }] }],
      used: { providers: 1, pages: 1 }, settledPageAttempts: 1,
      budget: { maxProviders: 1, maxPages: 1 }, errors: [], updatedAt: '2026-12-09T00:00:00.000Z',
    });
    await writeFile(path, data);
    assert.equal((await f.status(id)).status, 'budget_exhausted');
    assert.equal(await readFile(path, 'utf8'), data);
    const resumed = await f.resume(id, { maxProviders: 2 });
    const [related] = resumed.sources[0].relatedPassages;
    assert.deepEqual(related.passages, [pending]);
    assert.deepEqual(resumed.coverage.map(row => row.quotedSources), [1, 1]);
    if (certified) {
      assert.equal(related.url, request);
      assert.equal(related.requestedUrl, undefined);
      assert.equal(related.fragmentStatus, undefined);
    } else {
      const cited = pendingUrl === request ? final : new URL(pendingUrl).origin + new URL(pendingUrl).pathname;
      fallback(related, pendingUrl, beta, cited);
    }
    assert.deepEqual(f.requests, [['search', request]]);
  });
});


test('related hits reuse a verified Direct redirect but a hosted location hint cannot move an unresolved citation', async t => {
  await t.test('a stored related hit retains its acquisition proof', async t => {
    const final = 'https://publisher.example.org/manual?edition=5';
    const f = await sdk(t, { result: () => a, publisher: url => {
      if (url === a) return new Response(null, { status: 302, headers: { location: final } });
      assert.equal(url, final);
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    } });
    const job = await f.start({ queries: [quote(alpha), quote(beta)], maxProviders: 1, maxPages: 1 });
    fallback(job.sources[0], a, alpha, final);
    assert.equal(job.sources[0].finalUrl, final);
    const later = await f.resume(job.threadId, { maxProviders: 2 });
    fallback(later.sources[0].relatedPassages[0], a, beta, final);
    const checkpoint = await readFile(join(f.dir, job.threadId + '.json'), 'utf8');
    const fallbackGroup = JSON.parse(checkpoint).sources[0].relatedPassages[0];
    assert.deepEqual(Object.keys(fallbackGroup), ['query', 'url', 'passages']);
    assert.equal(acquiredSectionLocation(decodeResearchCheckpoint(checkpoint).sources[0].relatedPassages[0]), final);
    assert.deepEqual(f.requests, [['search', a], ['page', a], ['page', final], ['search', a]]);
  });
  await t.test('a hosted location hint is never used as the main citation', async t => {
    const claimed = 'https://unrelated.example.org/elsewhere#missing-first';
    const f = await sdk(t, { reader: 'firecrawl', result: () => a, publisher: (url, init) => {
      assert.equal(url, 'https://api.firecrawl.dev/v2/scrape');
      assert.equal(JSON.parse(init.body).url, a);
      return Response.json({ success: true, data: {
        markdown: alpha, metadata: { sourceURL: a, url: claimed, title: 'Hosted index' },
      } });
    } });
    const job = await f.start({ query: quote(alpha), maxProviders: 1, maxPages: 1 });
    fallback(job.sources[0], a, alpha);
    assert.equal(job.sources[0].finalUrl, undefined);
    assert.ok(!JSON.stringify(job).includes(claimed));
  });
});


test('Research returns both original short facts in the old English and Chinese mixed-evidence budgets', async t => {
  const from = 'https://longstanding.instrument.example.org/documentation/inspection-and-measurement/current/bulletin?edition=2024&lang=en#verified';
  const other = 'https://mirror.example.org/library/technical-requirements/measurement-calibration?category=authority-instruments&locale=en#second-procedure';
  const final = 'https://standards.example.org/reference/measurement/calibration/public-release?sectionFormat=all-reference-assertions&audience=regional-compliance-departments&projection=official-certified-bulletin-technical-report';
  const native = final + '#verified';
  for (const [primary, q1, q2, cap] of [
    [native, 'Maximum 25 W.', 'Draft only.', 1700],
    [from, 'Maximum 25 W.', 'Draft only.', 1900],
    [native, '最大功率為二十五瓦。', '僅作校準草案。', 1850],
    [from, '最大功率為二十五瓦。', '僅作校準草案。', 2000],
  ]) await t.test(q1 + ' at ' + cap, async t => {
    const body = '<!doctype html><html><body><main><h1>Measurement bulletin</h1><h2 id="verified">Checks</h2><p>' +
      q1 + '</p><h2>Adjacent information</h2><p>' + q2 +
      '</p><h2>Inspection notes</h2><p>Reconcile set points with the authority instrument before publishing any comparison, and record the tested configuration on the permanent instrument tag. Use the published collection schedule after instrument changes.</p></main></body></html>';
    const f = await sdk(t, { result: query => query.includes(q1) ? primary : other, publisher: url => {
      if (url === from || url === other) return new Response(null, { status: 302, headers: { location: final } });
      assert.ok(url === final || url === native, url);
      return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=60' } });
    } });
    const full = await f.start({ queries: [q1, q2].map(quote), maxProviders: 2, maxPages: 2 });
    const tight = await f.status(full.threadId, cap);
    const [source] = tight.sources;
    const [related] = source.relatedPassages;
    assert.equal(source.url, primary);
    assert.equal(source.finalUrl, full.sources[0].finalUrl);
    assert.deepEqual(source.passageScope, full.sources[0].passageScope);
    assert.equal(source.passageScope.kind, 'fragment');
    assert.deepEqual(source.passages, full.sources[0].passages);
    fallback(related, other, q2, final);
    const text = htmlToText(body, final).text;
    for (const [row, phrase] of [[source, q1], [related, q2]]) {
      const [p] = row.passages;
      assert.equal(text.slice(p.start, p.end), phrase);
      assert.equal(p.queryMatch, 'exact');
      assert.equal(row.sourceLocation, undefined);
      assert.equal(row.queryIndexes, undefined);
    }
    assert.deepEqual(tight.coverage, full.coverage);
    assert.ok(tight.continuation);
    assert.deepEqual(await f.expanded(tight), full);
    assert.deepEqual(f.requests, [['search', primary], ['search', other], ['page', primary],
      ...(primary === native ? [] : [['page', final]]), ['page', other], ['page', final]]);
  });
});

test('the short evidence for a second question still fits when the first cannot, and archive coverage stays honest', async t => {
  const firstBody = 'The retained first calibration record states ' + 'measurement '.repeat(130) + 'end of the protocol.';
  const secondBody = 'Only checked observations enter the public measurement ledger.';
  const first = 'https://publisher.example.org/reference/first#missing', second = 'https://reader.example.org/ledger#missing';
  const fixture = await sdk(t, { result: query => query.includes(secondBody) ? second : first, publisher: url =>
    new Response('<main><h1>Measurement bulletin</h1><p>' + (url === first ? firstBody : secondBody) + '</p></main>',
      { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
  const complete = await fixture.start({ queries: [firstBody, secondBody].map(quote), maxProviders: 2, maxPages: 2 });
  const narrow = await fixture.status(complete.threadId, 1000);
  assert.equal(narrow.status, 'completed');
  assert.equal(narrow.partial, false);
  assert.equal(narrow.coverage, undefined);
  assert.ok(narrow.continuation);
  assert.equal(narrow.sources.length, 1);
  fallback(narrow.sources[0], second, secondBody, second.split('#')[0]);
  const recovered = await fixture.expanded(narrow);
  assert.deepEqual(recovered, complete);
  assert.deepEqual(recovered.coverage.map(x => x.quotedSources), [1, 1]);
  assert.deepEqual(fixture.requests, [['search', first], ['search', second], ['page', first], ['page', second]]);
});

test('a compact related-only quote uses its own citation and does not assert the main has no passages', async t => {
  const source = 'https://publisher.example.org/reference/both#missing';
  const firstBody = 'The retained first calibration record states ' + 'measurement '.repeat(130) + 'end of the protocol.';
  const secondBody = 'Only checked observations enter the public measurement ledger.';
  const f = await sdk(t, { result: () => source, publisher: url => {
    assert.equal(url, source);
    return new Response('<main><h1>Measurement bulletin</h1><p>' + firstBody + '</p><p>' + secondBody + '</p></main>',
      { headers: { 'content-type': 'text/html; charset=utf-8' } });
  } });
  const first = await f.start({ queries: [firstBody, secondBody].map(quote), maxProviders: 1, maxPages: 1 });
  const complete = await f.resume(first.threadId, { maxProviders: 2 });
  const tight = await f.status(first.threadId, 1000);
  const [main] = tight.sources;
  assert.equal(main.passages, undefined);
  assert.equal(main.passageScope, undefined);
  fallback(main.relatedPassages[0], source, secondBody, source.split('#')[0]);
  assert.ok(tight.continuation);
  assert.deepEqual(await f.expanded(tight), complete);
  assert.deepEqual(complete.coverage.map(x => x.quotedSources), [1, 1]);
  assert.deepEqual(f.requests, [['search', source], ['page', source], ['search', source]]);
});

test('when one true redirected citation itself exceeds the budget, Research returns a readable continuation', async t => {
  const from = 'https://alias.example.org/reference?edition=' + 'a'.repeat(460) + '#missing';
  const to = 'https://publisher.example.org/reference?edition=' + 'b'.repeat(500);
  const f = await sdk(t, { result: () => from, publisher: url => {
    if (url === from) return new Response(null, { status: 302, headers: { location: to } });
    assert.equal(url, to);
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  } });
  const complete = await f.start({ query: quote(alpha), maxProviders: 1, maxPages: 1 });
  const narrow = await f.status(complete.threadId, 1000);
  assert.equal(narrow.sources, undefined);
  assert.equal(narrow.coverage[0].quotedSources, 1);
  const saved = await f.expanded(narrow);
  fallback(saved.sources[0], from, alpha, to);
  assert.deepEqual(saved, complete);
  assert.deepEqual(f.requests, [['search', from], ['page', from], ['page', to]]);
});

test('a clipped actionable Research status keeps its actual resume and archive handles', async t => {
  const f = await sdk(t, { result: () => a });
  const prior = await f.start({ queries: [alpha, beta].map(quote), maxProviders: 1, maxPages: 1 });
  assert.equal(prior.status, 'budget_exhausted');
  const tight = await f.status(prior.threadId, 1000);
  assert.equal(tight.status, prior.status);
  assert.equal(tight.partial, prior.partial);
  assert.equal(tight.resumable, true);
  assert.deepEqual(tight.nextAction, prior.nextAction);
  fallback(tight.sources[0], a, alpha);
  assert.deepEqual(await f.expanded(tight), prior);
  await f.call('research', tight.nextAction);
  const result = await f.settled(tight.threadId);
  assert.deepEqual(result.coverage.map(row => row.quotedSources), [1, 1]);
  assert.deepEqual(f.requests, [['search', a], ['page', a], ['search', a]]);
});

test('Research never promotes a final Direct 206 observation to a source quotation', async t => {
  const section = 'https://authority.example.org/calibration#approved';
  const plain = 'https://authority.example.org/calibration-notes.txt';
  const other = 'https://authority.example.org/faq/approved';
  const target = 'https://authority.example.org/updated-calibration';
  const first = quote('The separate verification worksheet is not listed on this page.');
  const query = quote(gamma);
  const lead = '<main><h1>Public calibration register</h1><p>' +
    'The public circuit reference records the identity of the certified equipment. '.repeat(30) + '</p>';
  const snippet = '<h2 id="approved">Approved limits</h2><p>' + gamma +
    '</p><h2 id="next">Independent material</h2><p>Details of the next published test.</p>';
  const broad = '<main><h1>Overview of settings</h1><p>' + gamma +
    '</p><p>Independent guidance from the public training reference.</p></main>';
  for (const type of ['inert HTML', 'visible HTML', 'plain text after a redirect']) await t.test(type, async t => {
    const text = type === 'plain text after a redirect';
    const hidden = type === 'inert HTML';
    const requested = text ? plain : section;
    const start = hidden ? lead + '<script type="text/plain">' : lead;
    const fullBody = start + snippet + (hidden ? '</script>' : '') + '<p>End of the register.</p></main>';
    const range = 'bytes ' + start.length + '-' + (start.length + snippet.length - 1) + '/' + fullBody.length;
    assert.equal(fullBody.slice(start.length, start.length + snippet.length), snippet);
    let partial = true;
    const f = await sdk(t, {
      result: q => q === first ? [requested] : [requested, other],
      publisher(url) {
        if (text && url === plain) return new Response(null, { status: 302, headers: { location: target } });
        if (url === other) return new Response(broad, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        assert.equal(url, text ? target : section);
        const value = text ? gamma : partial ? snippet : fullBody;
        return new Response(value, { status: partial ? 206 : 200, headers: {
          'content-type': text ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8',
          ...(!text && partial && { 'content-range': range, 'cache-control': 'public,max-age=60' }),
        } });
      },
    });
    const observation = (await f.call('read_pages', { urls: [requested], reader: 'direct', query })).results[0];
    assert.match(observation.partialSource, /^HTTP 206/u);
    assert.ok(observation.text.includes(gamma));
    for (const key of ['passages', 'passageScope', 'nextOffset', 'sourceContinuation'])
      assert.equal(observation[key], undefined);

    const prior = await f.start({ queries: [first, query], maxProviders: 1, maxPages: 1 });
    assert.equal(prior.status, 'budget_exhausted');
    assert.deepEqual(prior.sources, []);
    assert.deepEqual(prior.errors.map(row => [row.url, row.code, row.retryable]), [[requested, 'PARTIAL_RESPONSE', undefined]]);
    assert.equal(prior.coverage[0].gap, 'no_readable_source');
    const final = await f.resume(prior.threadId, { maxProviders: 2, maxPages: 2 });
    assert.equal(final.status, 'completed');
    assert.deepEqual(final.used, { providers: 2, pages: 2 });
    assert.deepEqual(final.sources.map(row => row.url), [other]);
    assert.deepEqual(final.coverage.map(row => row.quotedSources), [0, 1]);
    const low = await f.status(prior.threadId, 1000);
    assert.deepEqual(low.sources.map(row => row.url), [other]);
    assert.deepEqual(await f.expanded(low), final);
    const raw = JSON.parse(await readFile(join(f.dir, prior.threadId + '.json'), 'utf8'));
    assert.deepEqual(raw.sources.map(row => row.url), [other]);
    assert.equal(raw.sources[0].relatedPassages, undefined);

    partial = false;
    const full = await f.start({ query, maxProviders: 1, maxPages: 2 });
    assert.deepEqual(full.errors, []);
    const acquired = full.sources[0];
    assert.deepEqual(full.coverage.map(row => row.quotedSources), [hidden ? 1 : 2]);
    assert.equal(acquired.sectionAcquisitionVerified, undefined);
    if (hidden) {
      assert.equal(acquired.url, section.split('#')[0]);
      assert.equal(acquired.requestedUrl, section);
      assert.equal(acquired.passageScope, undefined);
      assert.deepEqual(acquired.passages, []);
    } else {
      assert.equal(acquired.url, requested);
      if (!text) assert.equal(acquired.passageScope.kind, 'fragment');
      const canon = text ? gamma : htmlToText(fullBody, requested).text;
      const [actual] = acquired.passages;
      assert.equal(actual.start, canon.indexOf(gamma));
      assert.equal(canon.slice(actual.start, actual.end), gamma);
      if (!text) assert.ok(actual.start > 1800);
    }
    const served = text ? [['page', requested], ['page', target]] : [['page', requested]];
    assert.deepEqual(f.requests, [...served, ['search', [requested]], ...served,
      ['search', [requested, other]], ['page', other], ['search', [requested, other]], ...served, ['page', other]]);
  });
});

test('Research does not confuse the status of a hosted response with a publisher byte range', async t => {
  const request = 'https://authority.example.org/calibration#approved';
  const exa = 'https://mcp.exa.ai/mcp';
  const indexed = 'Title: Public calibration guidelines\nURL: ' + request + '\n\n' +
    '## [Approved calibration reference](' + request + ')\n\n' + gamma +
    '\n\nUse the inspection log to identify each published test.\n\n## Adjacent topic\n\nIndependent text.';
  const f = await sdk(t, { reader: 'exa', result: () => request, publisher: (url, init) => {
    assert.equal(url, exa);
    assert.deepEqual(JSON.parse(init.body).params.arguments.urls, [request]);
    return Response.json({ result: { content: [{ type: 'text', text: indexed }] } }, { status: 206 });
  } });
  const full = await f.start({ query: quote(gamma), maxProviders: 1, maxPages: 1 });
  assert.deepEqual(full.errors, []);
  assert.equal(full.sources[0].reader, 'exa');
  assert.equal(full.sources[0].passageScope.kind, 'fragment');
  assert.deepEqual(full.sources[0].passages.map(p => p.text), [gamma]);
  assert.deepEqual(f.requests, [['search', request], ['page', exa]]);
});

test('Research keeps its image metadata contract for a partial image without claiming text', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO57fN0AAAAASUVORK5CYII=', 'base64');
  const f = await sdk(t, { result: () => valid, publisher: () => new Response(png.subarray(0, 42), {
    status: 206, headers: { 'content-type': 'image/png', 'content-range': 'bytes 0-41/' + png.length },
  }) });
  const full = await f.start({ query: quote(gamma), maxProviders: 1, maxPages: 1 });
  assert.deepEqual(full.errors, []);
  assert.equal(full.sources[0].url, valid);
  assert.equal(full.sources[0].contentKind, 'image');
  assert.deepEqual(full.sources[0].passages, []);
  assert.equal(full.sources[0].passageScope, undefined);
  assert.equal(full.coverage[0].quotedSources, 0);
  assert.deepEqual(f.requests, [['search', valid], ['page', valid]]);
});

test('resuming a legacy Research job keeps its old pending quote but ranks a newly acquired section independently', async t => {
  const first = quote('No published section describes this unrelated instrument.');
  const next = quote(gamma);
  const previous = valid;
  const newest = 'https://standards.example.org/calibration/current-edition#source';
  const competing = 'https://training.example.org/public-faq';
  const markup = {
    [previous]: html,
    [newest]: '<main><h1>Calibration standards</h1><h2 id="source">Current audit</h2><p>' + gamma +
      '</p><h2>Previous editions</h2><p>Earlier editions are available separately from the maintained standard.</p></main>',
    [competing]: '<main><h1>Quick notes</h1><p>' + gamma + '</p><p>The independent public training manual states this on its cover.</p></main>',
  };
  const f = await sdk(t, {
    result: q => q === first ? [previous] : [previous, competing, newest],
    publisher: url => new Response(markup[url], { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  });
  const before = await f.start({ queries: [first, next], maxProviders: 1, maxPages: 1 });
  const legacy = JSON.parse(await readFile(join(f.dir, before.threadId + '.json'), 'utf8'));
  const originalPending = legacy.sources[0].pendingPassages[0];
  legacy.threadId = crypto.randomUUID();
  delete legacy.sectionAcquisitionLedger;
  const path = join(f.dir, legacy.threadId + '.json'), bytes = JSON.stringify(legacy);
  await writeFile(path, bytes);
  const opening = await f.status(legacy.threadId);
  assert.equal(await readFile(path, 'utf8'), bytes);
  assert.equal(opening.status, 'budget_exhausted');
  assert.equal(opening.nextAction.threadId, legacy.threadId);
  const full = await f.resume(legacy.threadId, { maxProviders: 2, maxPages: 3 });
  const saved = decodeResearchCheckpoint(await readFile(path, 'utf8'));
  const old = saved.sources.find(row => row.url === previous);
  const acquired = saved.sources.find(row => row.url === newest);
  assert.equal(hasSectionAcquisition(old), false);
  assert.equal(hasSectionAcquisition(old.relatedPassages[0]), false);
  assert.deepEqual(old.relatedPassages[0].passages, originalPending.passages);
  assert.equal(hasSectionAcquisition(acquired), true);
  assert.deepEqual(full.coverage.map(row => row.quotedSources), [0, 3]);
  const tight = await f.status(legacy.threadId, 1000);
  assert.ok(tight.sources.some(row => row.url === newest && row.passageScope.kind === 'fragment'));
  assert.deepEqual(await f.expanded(tight), full);
  assert.deepEqual(f.requests, [['search', [previous]], ['page', previous], ['search', [previous, competing, newest]],
    ['page', competing], ['page', newest]]);
});

test('a shared Direct redirect must reach each requested section to keep the anchored citation', async t => {
  const host = 'https://authority.example.org';
  const original = host + '/legacy', document = host + '/manual';
  const urls = [original + '#limit', original + '#packaging'];
  const facts = ['The public limit is 25 watts.', 'The packaging label is green.'];
  const body = '<main><h1>Reference measurements</h1><h2 id="limit">Declared limit</h2><p>' +
    facts[0] + '</p><h2 id="packaging">Declared packaging</h2><p>' + facts[1] + '</p>' +
    '<h2>Further data</h2><p>This published record includes two independent observations.</p></main>';
  for (const [name, destinations, scoped] of [
    ['implicit inheritance on the shared route', ['/manual'], [true, true]],
    ['the reached anchor is checked separately for each row', ['/manual#packaging'], [false, true]],
    ['an explicit replacement survives a second implicit hop', ['/middle#packaging', '/manual'], [false, true]],
    ['a later explicit equal fragment supersedes an earlier replacement', ['/middle#packaging', '/manual#%6cimit'], [true, false]],
    ['explicit empty clears rather than inherits on following hops', ['/middle#', '/manual'], [false, false]],
    ['an app route cannot prove an ordinary heading', ['/manual#%2Fapp'], [false, false]],
  ]) await t.test(name, async t => {
    const f = await sdk(t, {
      result: () => urls[0],
      publisher(url) {
        const path = new URL(url).pathname;
        if (path === '/legacy' || path === '/middle') {
          return new Response(null, { status: 302, headers: {
            location: destinations[path === '/legacy' ? 0 : 1], 'cache-control': 'public,max-age=600',
          } });
        }
        assert.equal(url, document);
        return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=600' } });
      },
    });
    const batch = await f.call('read_pages', { reader: 'direct', urls,
      sourceQueries: urls.map((url, i) => ({url, query: quote(facts[i])})) });
    assert.equal(f.requests.length, destinations.length + 1);
    const canon = htmlToText(body, document).text;
    const check = (row, i) => {
      assert.equal(row.url, scoped[i] ? urls[i] : document);
      assert.equal(row.requestedUrl, scoped[i] ? undefined : urls[i]);
      assert.equal(row.fragmentStatus, scoped[i] ? undefined : 'unresolved');
      const [passage] = row.passages;
      assert.equal(passage.queryMatch, 'exact');
      assert.equal(canon.slice(passage.start, passage.end), facts[i]);
    };
    batch.results.forEach((row, i) => {
      check(row, i);
      assert.equal(row.passageScope.kind, scoped[i] ? 'fragment' : 'first_window');
    });
    const full = await f.start({ query: quote(facts[0]), maxPages: 1, maxProviders: 1 });
    const source = full.sources[0];
    check(source, 0);
    assert.equal(source.passageScope?.kind, scoped[0] ? 'fragment' : undefined);
    const saved = decodeResearchCheckpoint(await readFile(join(f.dir, full.threadId + '.json'), 'utf8'));
    assert.equal(hasSectionAcquisition(saved.sources[0]), scoped[0]);
    assert.equal(f.requests.length, 2 * (destinations.length + 1) + 1);
  });
});

function proofAtoms(view) {
  return (view.sources ?? []).flatMap(source => [source, ...(source.relatedPassages ?? [])]
    .flatMap(group => (group.passages ?? []).map(p => JSON.stringify({
      query: group.query, url: group.url, requestedUrl: group.requestedUrl,
      fragmentStatus: group.fragmentStatus, scope: group.passageScope, p,
    }))));
}

test('a larger Research budget cannot trade away a shorter verified proof or lose a question', async t => {
  const q1 = 'The accepted threshold is 25 watts.';
  const prefix = 'https://authority.example.org/library/approved-thresholds?print=';
  const short = 'https://authority.example.org/reference/threshold#latest';
  const second = 'https://authority.example.org/installation/cables#recommended';
  const html = (title, section, fragment, body, extra) => '<!doctype html><html><body><main><h1>' + title +
      '</h1><h2' + (fragment ? ' id="' + fragment + '"' : '') + '>' + section + '</h2><p>' + body +
      '</p><h2>Supporting material</h2><p>' + extra + '</p></main></body></html>';
  for (const [length, rejectedCap, q2] of [
    [426, 1405, 'Use shielded cables for the reference measurement.'],
    [681, 1930, 'Use shielded cables for the reference measurement.'],
    [681, 1930, '參考測量應使用屏蔽電纜🌙。'],
  ]) await t.test(length + ': ' + q2, async t => {
    const host = prefix + 'a'.repeat(length - prefix.length - '#old-limit'.length);
    const outdated = host + '#old-limit';
    const docs = {
      [outdated]: html('Threshold statement: extensive reference', 'Publisher introduction', '', q1,
        'The published test laboratory distinguishes calibrated channels from uninspected units. These are reviewed values.'),
      [short]: html('Threshold statement: topic reference', 'Accepted power', 'latest', q1,
        'This closes the current public record, following an internal cross-reference to the measured appendix.'),
      [second]: html('Wiring configuration', 'Reference wiring', 'recommended', q2,
        'The installation instructions cite gauge assemblies and controlled grounding as part of the configuration.'),
    };
    const f = await sdk(t, { result: query => query.includes(q1) ? [outdated, short] : second, publisher: url =>
      new Response(docs[url], { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=45' } }) });
    const full = await f.start({ queries: [q1, q2].map(quote), maxProviders: 2, maxPages: 3 });
    assert.deepEqual(full.coverage.map(row => row.quotedSources), [2, 1]);
    assert.equal(full.sources.length, 3);
    const fullProof = new Set(proofAtoms(full));
    fallback(full.sources.find(row => row.requestedUrl === outdated), outdated, q1, host);
    const budgets = [1000, 1120, rejectedCap, rejectedCap + 1, rejectedCap + 375, 3300];
    const observations = [];
    for (const chars of budgets) for (const bytes of budgets) {
      const view = await f.status(full.threadId, { maxOutputChars: chars, maxUtf8Bytes: bytes });
      const proofs = new Set(proofAtoms(view));
      assert.ok([...proofs].every(atom => fullProof.has(atom)));
      for (const earlier of observations) if (earlier.chars <= chars && earlier.bytes <= bytes)
        assert.ok([...earlier.proofs].every(atom => proofs.has(atom)), 'larger comparable budgets keep all earlier proofs');
      observations.push({ chars, bytes, proofs });
      if (view.coverage) assert.deepEqual(view.coverage, full.coverage);
      if (chars === bytes && (chars === 1000 || chars === rejectedCap)) {
        assert.deepEqual(view.sources.map(row => row.url).sort(), [short, second].sort());
        assert.ok(view.sources.every(row => row.passageScope.kind === 'fragment'));
        assert.ok(view.continuation);
        assert.deepEqual(await f.expanded(view), full);
      }
    }
    assert.deepEqual(f.requests, [['search', [outdated, short]], ['search', second],
      ['page', outdated], ['page', second], ['page', short]]);
  });
});

test('Research ranks a retained related section by its own proof after resume', async t => {
  const root = 'https://authority.example.org/reference/';
  const broad = 'https://authority.example.org/faq/power';
  const q2 = 'The measured threshold is 25 watts.';
  for (const [label, first, path, boundary] of [
    ['a related-only match', 'The national index gives a different historical humidity reading.',
      'releases/power-test-limits?entry=approval-cycle&audience=instrument-engineers&edition=2026Q4&notes=reference-reading-inclusion-and-documentary-examples&format=historical-and-current-comparison', 0],
    ['two verified quotes share a row', 'Testing reached baseline.',
      'approved-measurement?edition=2026Q4&reviewClass=original-reference-body&view=full', 0],
    ['the floor fits a weaker quote; a higher budget adds the stronger one', 'Testing reached baseline.',
      'approved-measurement?edition=2026Q4&reviewClass=original-reference-body&view=complete-record', 1268],
  ]) await t.test(label, async t => {
    const actual = root + path + '#limit';
    const firstMatches = first === 'Testing reached baseline.';
    const actualBody = '<!doctype html><html><body><main><h1>Authority test document</h1><h2 id="limit">Approved setting</h2><p>' +
      q2 + '</p>' + (firstMatches ? '<p>' + first + '</p>' : '') +
      '<p>Official calibration limits are reviewed at publication, using the independent measurement report from this chapter.' +
      '</p><h2>Additional tables</h2><p>Contact the program office for the publication ledger.</p></main></body></html>';
    const broadBody = '<!doctype html><html><body><main><h1>Public overview of power metrics</h1><p>' + q2 +
      '</p><p>Laboratory procedures have no effect on the public register. Guidance for other devices appears elsewhere.</p></main></body></html>';
    const [firstQuery, secondQuery] = [first, q2].map(quote);
    const f = await sdk(t, {
      result: q => q === firstQuery ? [actual] : [actual, broad],
      publisher: url => {
        assert.ok(url === actual || url === broad, url);
        return new Response(url === actual ? actualBody : broadBody, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public,max-age=600' },
        });
      },
    });
    const prior = await f.start({ queries: [firstQuery, secondQuery], maxProviders: 1, maxPages: 1 });
    const full = await f.resume(prior.threadId, { maxProviders: 2, maxPages: 2 });
    const [source, other] = full.sources;
    assert.equal(source.url, actual);
    assert.equal(other.url, broad);
    assert.equal(source.passageScope.kind, 'fragment');
    const [verified] = source.relatedPassages;
    const [passage] = verified.passages;
    assert.equal(passage.text, q2);
    assert.equal(passage.queryMatch, 'exact');
    assert.equal(htmlToText(actualBody, root + path).text.slice(passage.start, passage.end), q2);
    assert.ok(passage.start >= source.passageScope.start && passage.end <= source.passageScope.end);
    assert.equal(verified.verifiedFragment, undefined);
    assert.deepEqual(full.coverage.map(row => row.quotedSources), [Number(firstMatches), 2]);
    const checkpoint = await readFile(join(f.dir, full.threadId + '.json'), 'utf8');
    const saved = JSON.parse(checkpoint);
    const withProof = decodeResearchCheckpoint(checkpoint).sources[0];
    assert.deepEqual(Object.keys(saved.sources[0].relatedPassages[0]), ['query', 'url', 'passages']);
    assert.equal(saved.sources[0].relatedPassages[0].sectionAcquisitionVerified, undefined);
    assert.equal(hasSectionAcquisition(withProof.relatedPassages[0]), true);
    assert.equal(acquiredSectionLocation(withProof.relatedPassages[0]), true);
    assert.equal(hasSectionAcquisition(withProof), firstMatches);
    assert.equal(full.sectionAcquisitionLedger, undefined);
    assert.equal(verified.sectionAcquisitionVerified, undefined);

    const observations = [];
    for (const cap of [1000, 1100, ...(boundary ? [boundary - 1, boundary, boundary + 1] : [])]) {
      const status = await f.status(full.threadId, cap);
      const hits = proofAtoms(status);
      assert.deepEqual(await f.expanded(status), full);
      assert.ok(observations.every(previous => previous.every(hit => hits.includes(hit))));
      observations.push(hits);
      if (firstMatches) {
        assert.deepEqual(status.sources[0].passages, source.passages);
        assert.deepEqual(status.sources[0].passageScope, source.passageScope);
      } else assert.equal(status.sources[0].passages, undefined);
      if (!boundary || cap >= boundary) assert.deepEqual(status.sources[0].relatedPassages, [verified]);
      else assert.equal(status.sources[0].relatedPassages, undefined);
      if (boundary) assert.deepEqual(status.sources[1].passages, other.passages);
      else assert.equal(status.sources.length, 1);
    }

    if (!firstMatches) {
      // v8 attested where it saw a passage, not whether it read a complete
      // Direct response. Keep its saved citation but don't rank it higher.
      const legacyV8 = structuredClone(saved);
      legacyV8.threadId = crypto.randomUUID();
      delete legacyV8.sectionAcquisitionLedger;
      legacyV8.sources[0].relatedPassages[0].verifiedFragment = true;
      const legacyFile = join(f.dir, legacyV8.threadId + '.json');
      const legacyBytes = JSON.stringify(legacyV8);
      await writeFile(legacyFile, legacyBytes);
      const legacyTight = await f.status(legacyV8.threadId, 1000);
      assert.deepEqual(legacyTight.sources.map(row => row.url), [broad]);
      assert.deepEqual((await f.expanded(legacyTight)).sources, full.sources);
      assert.equal(await readFile(legacyFile, 'utf8'), legacyBytes);

      // An old merged record may have the very same URI and coordinates,
      // but no stored proof tying those coordinates to its acquisition.
      saved.threadId = crypto.randomUUID();
      delete saved.sectionAcquisitionLedger;
      await writeFile(join(f.dir, saved.threadId + '.json'), JSON.stringify(saved));
      const tight = await f.status(saved.threadId, 1000);
      assert.deepEqual(tight.sources.map(row => row.url), [broad]);
      const [legacy] = (await f.expanded(tight)).sources[0].relatedPassages;
      assert.equal(legacy.url, root + path);
      assert.equal(legacy.requestedUrl, actual);
      assert.equal(legacy.fragmentStatus, 'unresolved');
      assert.deepEqual(legacy.passages, [passage]);
    }
    assert.deepEqual(f.requests, [['search', [actual]], ['page', actual], ['search', [actual, broad]], ['page', broad]]);
  });
});

test('the base coverage plan charges a shared source row once', () => {
  const queries = [quote('Stable result A.'), quote('Stable result B.')];
  const address = (path, n) => 'https://example.org/' + path + '?revision=' + 'a'.repeat(n);
  const record = (url, q, text) => ({
    url, query: q, passages: [{ start: 0, end: text.length, text, queryMatch: 'exact' }],
  });
  const first = record(address('one', 180), queries[0], 'Stable result A.');
  const second = record(address('two', 180), queries[1], 'Stable result B.');
  const related = [record(address('a', 10), queries[0], 'Stable result A.'),
    record(address('b', 10), queries[1], 'Stable result B.')];
  const shared = { url: address('shared', 130), query: queries[0], reader: 'direct', passages: [], relatedPassages: related };
  const state = { threadId: crypto.randomUUID(), status: 'completed', phase: 'reading', partial: false, resumable: false,
    queries, sources: [{ ...first, reader: 'direct' }, { ...second, reader: 'direct' }, shared] };
  const cursor = { tool: 'nue_mcp_read_output', id: crypto.randomUUID(), offset: 0, format: 'json',
    totalChars: JSON.stringify(state).length, expiresInSeconds: 600 };
  const view = researchPreview(state, cursor, { maxChars: 1000, maxBytes: 1000 });
  assert.deepEqual(view.sources, [{ url: shared.url, relatedPassages: related }]);
  assert.equal(Buffer.byteLength(JSON.stringify(view)) <= 1000, true);
});
