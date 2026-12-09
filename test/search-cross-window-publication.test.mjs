import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceSnapshot } from '../lib/output-budget.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const edited = 'https://www.rfc-editor.org/info/rfc8470/';
const mirror = 'https://httpwg.org/specs/rfc8470.html';
const admitted = '2018-09-21T00:00:00.000Z', rejected = '2018-10-01T00:05:00Z';
const title = 'RFC 8470: Using Early Data in HTTP';
const baseText = 'RFC 8470 explains 425 Too Early, retries, and early data in HTTP. ';
const withheld = 'Japanese translation checkpoint: this body was excluded by the publication window.';
const bounded = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
const day = { since: '2018-09-21', until: '2018-09-21' };
const defs = getTools('full');
const tool = name => defs.find(x => x.name === 'nue_mcp_' + name);
const excerpt = (url = edited, date = admitted, text = baseText) => ({ url, title, publishedDate: date, text });
const copy = (url = mirror, date = rejected, extra = {}) => ({ url, title, publish_date: date, excerpts: [withheld], ...extra });
const provenance = (provider, date) => ({ provider, date, kind: 'provider_reported' });
const expected = [provenance('exa', admitted), provenance('parallel', rejected)];
const ready = r => { assert.equal(r.isError, undefined, r.content[0].text); return r.structuredContent; };

function harness(t) {
  let replies, calls = [];
  t.mock.method(performance, 'now', () => 42);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    const provider = { 'https://mcp.exa.ai/mcp':'exa', 'https://search.parallel.ai/mcp':'parallel' }[url];
    assert.ok(provider, url);
    assert.equal(init.method, 'POST');
    calls.push(provider);
    return Response.json({ result: { structuredContent: { results: replies[provider] } } });
  });
  return {
    run: async (exa, parallel, options = {}) => {
      replies = { exa, parallel };
      calls = [];
      const search = await callTool(tool('search_web'), { query: 'Find RFC 8470 section on 425 Too Early, retries and early data HTTP',
        mode: 'auto', providers: ['exa','parallel'], maxProviders:2, limit:3, ...day, ...options });
      assert.deepEqual(calls, options.maxProviders === 1 ? ['exa'] : ['exa','parallel']);
      return ready(search);
    },
    read: async c => {
      let raw = '', offset = 0, n = 0;
      const before = calls.length;
      do {
        const part = await callTool(tool('read_output'), { id:c.id, offset, ...bounded });
        assert.ok(Buffer.byteLength(part.content[0].text) <= 1000);
        const a = ready(part);
        assert.equal(a.offset, offset);
        assert.equal(a.totalChars, c.totalChars);
        raw += a.text;
        offset = a.nextOffset;
        if (offset !== undefined) assert.equal(offset, raw.length);
        assert.ok(++n < 30);
      } while (offset !== undefined);
      assert.equal(raw.length, c.totalChars);
      assert.equal(calls.length, before);
      return JSON.parse(raw);
    },
  };
}

function verifyOnlyRetained(response, url = edited) {
  assert.equal(response.results.length, 1);
  const [row] = response.results;
  assert.equal(row.url, url);
  assert.equal(row.id, url);
  assert.equal(row.publishedAt, admitted);
  assert.equal(row.rank, 1);
  assert.deepEqual(row.providers, ['exa']);
  assert.deepEqual(row.sourceRanks, { exa:1 });
  for (const key of ['alternateUrls','snippetSource','evidence']) assert.equal(row[key], undefined);
  assert.equal(JSON.stringify(response).includes(withheld), false);
  return row;
}

test('a confirmed RFC representation joins only the alternate date across the admitted window', async t => {
  const f = harness(t);
  for (const mode of ['auto', 'merge']) {
    const text = baseText.repeat(34).trim();
    const wide = await f.run([excerpt(edited, admitted, text)], [copy()], { mode });
    assert.deepEqual(wide.dateFilter.candidateRows, { considered:2, inWindow:1, outsideWindow:1, withoutUsableDate:0 });
    const row = verifyOnlyRetained(wide);
    assert.equal(row.dateConflict, true);
    assert.deepEqual(row.publicationDates, expected);
    const tight = await f.run([excerpt(edited, admitted, text)], [copy()], { mode, ...bounded });
    const saved = await f.read(tight.continuation);
    const whole = verifyOnlyRetained(saved);
    assert.equal(whole.snippet, text);
    assert.equal(whole.dateConflict, true);
    assert.deepEqual(whole.publicationDates, expected);
  }
});

test('cross-window identity requires a proved selected publication and comparable original dates', async t => {
  const f = harness(t);
  const cases = [
    [edited, copy(mirror.replace('8470','8471'))],
    [edited, copy('https://friendly.example.org/specs/rfc8470.html', rejected, {canonicalUrl:edited})],
    ['https://friendly.example.org/specs/rfc8470.html', copy(mirror)],
    [edited, copy(mirror+'?edition=annotated')],
    [edited, copy(mirror+'?sig=x&utm_source=external')],
    [edited, copy(mirror+'#section-1')],
    [edited, copy(mirror.replace('.org/','.org:8443/'))],
    [edited, copy(mirror.replace('https:', 'http:'))],
    [edited, copy(mirror, rejected, {publish_date:undefined})],
    [edited, copy(mirror, '2018-10-01')],
    [edited, copy(mirror, '2018-11-31T00:05:00Z')],
    [edited, copy(), {excludeDomains:['httpwg.org']}],
    [edited, copy(), {query:'Find RFC 8470 site:www.rfc-editor.org/info/rfc8470/',includeDomains:['rfc-editor.org','httpwg.org']}],
    [edited, copy(), {mode:'merge',query:'Find RFC 8470 site:www.rfc-editor.org/info/rfc8470/'}],
  ];
  for (const [url, alternate, options] of cases) {
    const row = verifyOnlyRetained(await f.run([excerpt(url)], [alternate], options), url);
    assert.equal(row.dateConflict, undefined, JSON.stringify([url,alternate,options]));
    assert.equal(row.publicationDates, undefined);
  }
  const tracked = await f.run([excerpt(edited+'?utm_source=reported')], [copy(mirror+'?gclid=track')]);
  const row = verifyOnlyRetained(tracked);
  assert.deepEqual(row.publicationDates, expected);
  const sameDay = await f.run([excerpt()], [copy(mirror, '2018-09-20T22:00:00-02:00')]);
  assert.deepEqual(sameDay.dateFilter.candidateRows, {considered:2,inWindow:2,outsideWindow:0,withoutUsableDate:0});
  assert.equal(sameDay.results[0].dateConflict, undefined);
});

test('an already-visible two-report date conflict remains the original proof', async t => {
  const f = harness(t);
  const previous = '2018-08-19T02:00:00Z';
  const out = await f.run([excerpt()], [copy(edited, previous),copy()]);
  const row = verifyOnlyRetained(out);
  assert.equal(row.dateConflict, true);
  assert.deepEqual(row.publicationDates,[provenance('exa',admitted),provenance('parallel',previous)]);
});

test('existing and cross-window optional date notes use slack without evicting older archives', async t => {
  assert.equal(globalThis.caches?.default, undefined);
  const f = harness(t);
  const total = 8 * 1024 * 1024;
  const text = baseText.repeat(30).trim();
  const oldPiece = '已保存的引文 🌙。'.repeat(27);
  const exactCut = '2018-09-21T00:10:00+01:00'; // Same written day, distinct UTC day.
  for (const crossWindow of [false,true]) {
    async function run(rich) {
      if (crossWindow)
        return f.run([excerpt(edited,admitted,text)],[copy(rich ? mirror : 'https://different.example.org/specs/rfc8470.html')],bounded);
      return f.run([excerpt(edited,admitted,text),excerpt(mirror,exactCut,baseText)],[],{
        ...bounded, maxProviders:1, mode:'merge', since:undefined, until:undefined,
      });
    }
    const base = crossWindow ? await run(false) : await f.run([excerpt(edited,admitted,text),{...excerpt(mirror,exactCut,baseText),publishedDate:undefined}],[],{
      ...bounded,maxProviders:1,mode:'merge',since:undefined,until:undefined,
    });
    const wide = await run(true);
    const short = base.continuation.totalChars;
    const growth = wide.continuation.totalChars - short;
    assert.ok(growth > 0);
    for (const slack of [0,growth-1,growth]) {
      await sourceSnapshot('x'.repeat(total));
      const older = await sourceSnapshot(oldPiece);
      await sourceSnapshot('x'.repeat(total - older.totalChars - short - slack));
      const n = await run(true);
      const archived = await f.read(n.continuation);
      assert.equal(n.continuation.totalChars,short + (slack === growth ? growth : 0));
      assert.equal(archived.results[0].dateConflict,slack === growth ? true : undefined);
      assert.equal(archived.results[0].snippet,text);
      const old = ready(await callTool(tool('read_output'),{id:older.id,...bounded}));
      assert.equal(old.text,oldPiece);
    }
  }
});
