import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findEvidencePassages, findPassages, searchableEvidence, evidenceRegion } from '../lib/passages.mjs';
import { htmlToText, decodeEntities } from '../lib/html-extraction.mjs';
import { visibleText, visibleHtml } from '../lib/reader-quality.mjs';
import { authorSectionAlias } from '../lib/html-section-alias.mjs';
import { projectDirectJSON, explicitJsonPlan } from '../lib/direct-json-projection.mjs';
import { utf8ByteLength, serializedFits } from '../lib/output-measure.mjs';
import { budgetOutput } from '../lib/output-budget.mjs';
import { findInReadSnapshot } from '../lib/output-archive-find.mjs';
import { parseSitemap } from '../lib/sitemap.mjs';
import { mapSite } from '../lib/discovery.mjs';
import { createSearchCache } from '../lib/search-cache.mjs';
import { callTool, getTools } from '../lib/tools.mjs';
import { readPages } from '../lib/research.mjs';
import { cleanDisplayUrl, groupResults } from '../lib/result-identity.mjs';
import { rawAnchor, redundant, makeRedundantMatcher, complementaryEvidence } from '../lib/structured-excerpts.mjs';
import { proseExcerpt } from '../lib/search-excerpts.mjs';

test('passages: astral boundaries, Kelvin U+212A, dotted İ U+0130, and dense/sparse parity', () => {
  // Astral letter (U+10400 DESERET CAPITAL LETTER LONG I) adjacent to ASCII term must NOT form a word boundary.
  const astralLetter = '\u{10400}';
  const astralSymbol = '\u{1F680}';
  const docAstral = `Prefix ${astralLetter}cache${astralLetter} middle ${astralSymbol}cache${astralSymbol} suffix.`;
  const hitsAstral = findEvidencePassages(docAstral, 'cache');
  assert.equal(hitsAstral.length, 1);
  assert.ok(hitsAstral[0].text.includes(`${astralSymbol}cache${astralSymbol}`));

  // Kelvin sign U+212A lowercases to ASCII 'k' in JS/Unicode regexes.
  const docKelvin = 'Padding '.repeat(400) + 'The \u212Aernel parameter controls cache timing.';
  const hitsKelvin = findEvidencePassages(docKelvin, 'kernel parameter');
  assert.ok(hitsKelvin.some(p => p.text.includes('\u212Aernel')));
  const pKelvin = findPassages(docKelvin, 'kernel');
  assert.ok(pKelvin.some(p => p.text.includes('\u212Aernel')));

  // Turkish dotted İ (U+0130) expands length under toLowerCase().
  const docDotted = '\u0130stanbul '.repeat(350) + 'Cache-Control max-age directive behavior.';
  const hitsDotted = findEvidencePassages(docDotted, 'Cache-Control max-age');
  assert.ok(hitsDotted.some(p => p.text.includes('Cache-Control max-age')));
  for (const p of hitsDotted) {
    assert.equal(docDotted.slice(p.start, p.end), p.text);
  }

  // evidenceRegion matches both plain and percent-encoded fragments while rejecting unrelated fragments.
  const url = 'https://example.org/guide';
  const regionDoc = `## Alpha[](${url}#alpha)\n\nAlpha body text.\n\n## Beta[](${url}#beta)\n\nBeta body text.\n`;
  const r1 = evidenceRegion(regionDoc, `${url}#%61lpha`, url);
  assert.equal(r1.kind, 'fragment');
  assert.ok(r1.text.includes('Alpha body text.'));
  assert.ok(!r1.text.includes('Beta body text.'));

  // searchableEvidence fast-skip on plain text and proper masking on markdown links/fences.
  const plain = 'No links or fences here.';
  assert.equal(searchableEvidence(plain), plain);
  const linked = 'See [docs](https://example.org/hidden-term) and `code`.';
  assert.ok(!searchableEvidence(linked).includes('hidden-term'));
});

test('html extraction: whitespace normalization, quoted angle brackets, <link> vs <li>, visibleText, and batch section witnessing', () => {
  // Quoted '<' inside attributes stays out of the rendered prose.
  const quotedHtml = '<html><body><main><div title="a<b">Hello &amp; world</div><link rel="next" href="/x"><ul><li>Item 1</li><li>Item 2</li></ul></main></body></html>';
  const rendered = htmlToText(quotedHtml, 'https://example.org/page');
  assert.ok(rendered.text.includes('Hello & world'));
  assert.ok(rendered.text.includes('- Item 1'));
  assert.ok(rendered.text.includes('- Item 2'));

  // visibleText preserves ZWJ/ZWNJ and strips bidi overrides & control chars.
  const clean = 'Ordinary ASCII text\twith\nnewlines\r\n.';
  assert.equal(visibleText(clean), clean);
  assert.equal(visibleText('a\u200Db\u200Cc\u202Ed\u200Be\u0000f'), 'a\u200Db\u200Ccdef');

  // visibleHtml fast-path when no hidden attribute exists vs hidden subtree removal.
  assert.equal(visibleHtml('<p>visible</p>'), '<p>visible</p>');
  assert.ok(!visibleHtml('<p>keep</p><div hidden><p>secret</p></div>').includes('secret'));

  // decodeEntities fast-path, WHATWG case rules, valid uppercase aliases, and own-key isolation.
  assert.equal(decodeEntities('plain text'), 'plain text');
  assert.equal(decodeEntities('a&nbsp;b &mdash; &amp; &#65; &#x42;'), 'a b — & A B');
  assert.equal(decodeEntities('&prime;|&Prime;|&#8243;|&#x2033;'), '′|″|″|″');
  assert.equal(decodeEntities('&AMP;&LT;&GT;&QUOT;&COPY;&REG;&TRADE;'), '&<>"©®™');
  assert.equal(
    decodeEntities('&PRIME;&NBSP;&Lt;&Gt;&constructor;&toString;&valueOf;&hasOwnProperty;&__proto__;'),
    '&PRIME;&NBSP;&Lt;&Gt;&constructor;&toString;&valueOf;&hasOwnProperty;&__proto__;',
  );
  const symbolTable = htmlToText(
    '<table><tr><td>double prime = seconds = inches</td><td>&Prime;</td><td>&#8243;</td><td>&#x2033;</td><td>&constructor;</td></tr></table>',
    'https://example.org/symbols.html',
  ).text;
  assert.match(symbolTable, /″\s*\|\s*″\s*\|\s*″\s*\|\s*&constructor;/u);

  // Batch witnessHtmlSection index across multiple legacy anchors on one document.
  const url = 'https://example.org/manual';
  const html = '<!DOCTYPE html><html><body><main>' +
    Array.from({ length: 12 }, (_, i) =>
      `<a name="old_${i}"></a><h2 id="sec_${i}">Section ${i}</h2><p>Details for section ${i} with enough body text to exceed minimum readable region size.</p>`
    ).join('\n') + '</main></body></html>';
  const norm = t => visibleText(t).replace(/\r\n?/gu, '\n').replace(/\n{4,}/gu, '\n\n\n').trim();
  const canonical = norm(htmlToText(html, url).text);
  const shared = {};
  for (const idx of [1, 5, 9]) {
    const hAt = canonical.indexOf(`## Section ${idx}`);
    const hEnd = canonical.indexOf('\n', hAt);
    const rLine = `[](${url}#old_${idx + 1})`;
    const rAt = canonical.indexOf(rLine);
    const ok = authorSectionAlias(
      html, canonical, `${url}#old_${idx}`, url, `old_${idx}`,
      { line: canonical.slice(hAt, hEnd), at: hAt },
      { line: rLine, at: rAt },
      norm, shared,
    );
    assert.equal(ok, true, `alias old_${idx} should certify via batch witness index`);
  }
  assert.ok(shared.witnessIndex, 'batch witness index should be populated and reused');
});

test('passages retain overlaps at a chunk boundary and tie-order from the same source', () => {
  const sparse = 'banana lead'.padEnd(1277, '.') + 'bananas'.padEnd(5100, '.');
  const overlapping = findPassages(sparse, 'ana');
  assert.deepEqual(overlapping.map(({ start, end }) => [start, end]), [[0, 900], [1280, 2180]]);

  const tied = [...Array(5).fill('alpha beta gamma'), 'gamma alpha beta', 'gamma']
    .map(line => line.padEnd(2480, '.')).join('');
  const quotes = findEvidencePassages(tied, 'alpha, beta, gamma');
  assert.deepEqual(quotes.map(({ start, end }) => [start, end]),
    [[0, 900], [1920, 2820], [4480, 5380], [7020, 7510], [9540, 10030]]);
  for (const { start, end, text } of quotes) assert.equal(text, tied.slice(start, end));
});

test('extraction preserves the visible text and serializes ordinary link queries', () => {
  const source = 'https://example.org/catalog';
  const html = '<p data-tooltip="Line 1<br>Line 2">Body</p>' +
    "<p><a href=\"/search?q=O'Reilly\">Relative</a> " +
    "<a href=\"https://example.org/search?q=O'Reilly\">Absolute</a></p>";
  assert.equal(htmlToText(html, source).text,
    'Body\n[Relative](https://example.org/search?q=O%27Reilly) [Absolute](https://example.org/search?q=O%27Reilly)');
});

test('search identity deduplicates an empty query and cleans an initial query separator', () => {
  const url = 'https://example.org/setup';
  const groups = groupResults([
    { key: 'exa', results: [{ url: url + '?', title: 'Configuration guide' }] },
    { key: 'keenable', results: [{ url, title: 'Installation steps' }] },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 2);
  assert.equal(cleanDisplayUrl(url + '??utm_source=feed'), url);
});

test('Inspect does not request hosted field extraction when the reader returned no text', async t => {
  const url = 'https://example.org/release';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input));
    return String(input).endsWith('/scrape')
      ? Response.json({ data: { markdown: '', metadata: { url } } })
      : Response.json({ data: { json: { fields: {}, evidence: [] } } });
  });
  const inspect = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
  const reply = await callTool(inspect, { url, engine: 'firecrawl', prompt: 'Read the release version' },
    { apiKey: 'fixture-key' });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.equal(reply.structuredContent.extraction.totalSections, 0);
  assert.deepEqual(requests, ['https://api.firecrawl.dev/v2/scrape']);
});

test('direct JSON projection: escaped keys, duplicate keys, depth 64 vs 65, schema ordering, and strict syntax', () => {
  const plan = explicitJsonPlan({
    type: 'object',
    properties: {
      meta: {
        type: 'object',
        properties: {
          version: { type: 'string' },
          'a/b~c': { type: 'integer' },
        },
      },
      flag: { type: 'boolean' },
    },
  });
  assert.ok(plan);

  const plain = obj => JSON.parse(JSON.stringify(obj));

  // Escaped keys and reversed document order must emit evidence in schema order.
  const json = '{"flag":true,"ignored":{"deep":[1,2,3]},"meta":{"a\\/b~c":42,"ver\\u0073ion":"1.0.0"}}';
  const res = projectDirectJSON(json, plan);
  assert.ok(res?.matched);
  assert.equal(Object.getPrototypeOf(res.json.fields), null);
  assert.deepEqual(plain(res.json.fields), { meta: { version: '1.0.0', 'a/b~c': 42 }, flag: true });
  assert.deepEqual(
    res.json.evidence.map(e => e.path),
    ['/meta/version', '/meta/a~1b~0c', '/flag'],
  );
  for (const e of res.json.evidence) {
    assert.equal(json.slice(e.at, e.at + e.quote.length), e.quote);
  }

  // Duplicate keys (leaf or nested object) are rejected for that field.
  const dupLeaf = '{"meta":{"version":"1.0","version":"2.0"},"flag":true}';
  const dupLeafRes = projectDirectJSON(dupLeaf, plan);
  assert.deepEqual(plain(dupLeafRes.json.fields), { flag: true });
  const dupObj = '{"meta":{"version":"1.0"},"meta":{"version":"2.0"},"flag":false}';
  const dupObjRes = projectDirectJSON(dupObj, plan);
  assert.deepEqual(plain(dupObjRes.json.fields), { flag: false });

  // Depth boundary: 64 nested containers accepted, 65 rejected (even inside skipped branch).
  const ok64 = '{"flag":true,"skip":' + '['.repeat(63) + '1' + ']'.repeat(63) + '}';
  const bad65 = '{"flag":true,"skip":' + '['.repeat(64) + '1' + ']'.repeat(64) + '}';
  assert.equal(projectDirectJSON(ok64, plan)?.matched, true);
  assert.equal(projectDirectJSON(bad65, plan), undefined);

  // Strict JSON: comments, trailing commas, non-object root rejected.
  assert.equal(projectDirectJSON('{"flag":true,}', plan), undefined);
  assert.equal(projectDirectJSON('/* c */{"flag":true}', plan), undefined);
  assert.equal(projectDirectJSON('[1,2,3]', plan), undefined);
});

test('output measure, incremental budgeting, and archive find: UTF-8 parity & leading-newline/Unicode quotes', async () => {
  const enc = new TextEncoder();
  const samples = [
    '',
    'ascii only 123',
    'café naïve résumé',
    '中文测试与日本語テスト',
    'emoji 🚀🎉👨‍👩‍👧‍👦 astral \u{1D11E}',
    'lone high \uD800 and lone low \uDC00 and reversed \uDC00\uD800',
  ];
  for (const s of samples) {
    assert.equal(utf8ByteLength(s), enc.encode(s).length, `UTF-8 mismatch for ${JSON.stringify(s)}`);
  }
  assert.equal(serializedFits('hello', { maxUtf8Bytes: 5, maxOutputChars: 5 }), true);
  assert.equal(serializedFits('héllo', { maxUtf8Bytes: 5, maxOutputChars: 5 }), false);
  assert.equal(serializedFits('héllo', { maxUtf8Bytes: 6, maxOutputChars: 5 }), true);

  // previewPassage via budgetOutput with leading newline, overlapping terms, and U+0130.
  const p1 = '\n\n' + '\u0130stanbul '.repeat(12) + 'aaa cache control policy applies cleanly here. ' + 'Filler words. '.repeat(4);
  const p2 = '\n' + 'Background note. '.repeat(5) + 'aa aaa cache control rule.' + ' Trailing note. '.repeat(7);
  const payload = {
    results: [
      {
        url: 'https://example.org/p1',
        finalUrl: 'https://example.org/p1',
        title: 'Doc 1',
        reader: 'direct',
        passages: [
          { start: 0, end: p1.length, text: p1 },
        ],
        discussion: { coverage: 'not_requested' },
        attempts: [{ extractor: 'direct', ok: true }],
      },
      {
        url: 'https://example.org/p2',
        finalUrl: 'https://example.org/p2',
        title: 'Doc 2',
        reader: 'direct',
        passages: [
          { start: 0, end: p2.length, text: p2 },
        ],
        discussion: { coverage: 'not_requested' },
        attempts: [{ extractor: 'direct', ok: true }],
      },
    ],
  };
  const budgeted = await budgetOutput(payload, { query: 'aa cache control', maxUtf8Bytes: 700, maxOutputChars: 700 }, undefined, 'read_pages');
  const wire = JSON.stringify(budgeted);
  assert.ok(Buffer.byteLength(wire, 'utf8') <= 700);
  const preview = budgeted.results[0].passages[0];
  assert.match(preview.text, /cache control/u);
  assert.ok(preview.end - preview.start < p1.length);
  for (const row of budgeted.results) {
    for (const p of row.passages ?? []) {
      const src = payload.results.find(r => r.url === row.url).passages[0];
      assert.equal(src.text.slice(p.start, p.end), p.text);
    }
  }

  // findInReadSnapshot ignores markdown destinations while finding visible text.
  const snap = JSON.stringify({
    results: [{
      url: 'https://example.org/a',
      finalUrl: 'https://example.org/a',
      title: 'A',
      reader: 'direct',
      text: 'See [link](https://example.org/needle-only-in-url) and visible needle-here text.',
    }],
  });
  const miss = findInReadSnapshot(snap, { id: '00000000-0000-0000-0000-000000000000', find: 'needle-only-in-url', maxOutputChars: 2000, maxUtf8Bytes: 2000 });
  assert.equal(miss.matches.length, 0);
  const hit = findInReadSnapshot(snap, { id: '00000000-0000-0000-0000-000000000000', find: 'needle-here', maxOutputChars: 2000, maxUtf8Bytes: 2000 });
  assert.equal(hit.matches.length, 1);
});

test('sitemap fast-path and mapSite: canonical XML, entities, CR fallback, strict errors, and bucket ranking parity', async t => {
  const enc = new TextEncoder();

  // Canonical urlset + &amp; + whitespace padding + extra sibling tags.
  const xml = '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<url><loc>https://example.org/a?x=1&amp;y=2</loc><lastmod>2026-01-01</lastmod></url>' +
    '<url><loc>  https://example.org/b  </loc><loc>https://example.org/ignored-second-loc</loc></url>' +
    '</urlset>';
  const parsed = await parseSitemap(enc.encode(xml));
  assert.deepEqual(parsed, {
    index: false,
    locations: ['https://example.org/a?x=1&y=2', 'https://example.org/b'],
    truncated: false,
  });

  // CR inside <loc> falls back to SaxesParser for XML 1.0 normalization.
  const crXml = '<urlset><url><loc>https://example.org/cr\r\n</loc></url></urlset>';
  assert.deepEqual((await parseSitemap(enc.encode(crXml))).locations, ['https://example.org/cr']);

  // Malformed XML, DOCTYPE, reserved xmlns URI, duplicate attributes, control chars all reject identically.
  const badCases = [
    '<!DOCTYPE urlset><urlset><url><loc>https://example.org/a</loc></url></urlset>',
    '<urlset xmlns="http://www.w3.org/2000/xmlns/"><url><loc>https://example.org/a</loc></url></urlset>',
    '<urlset a="1" a="2"><url><loc>https://example.org/a</loc></url></urlset>',
    '<urlset><url><loc>https://example.org/\u0007bad</loc></url></urlset>',
    '<urlset><url><loc>https://example.org/a]]>b</loc></url></urlset>',
    '<urlset><url><loc>https://example.org/a</loc></urlset>',
  ];
  for (const bad of badCases) {
    await assert.rejects(parseSitemap(enc.encode(bad)), { code: 'INVALID_RESPONSE' });
  }

  // mapSite bucket sort preserves tie-breaking order, dot-segment normalization, and percent-decoded matching.
  const sitemapBody = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<url><loc>https://example.org/docs/first-alpha</loc></url>' +
    '<url><loc>https://example.org/docs/alpha-beta-1</loc></url>' +
    '<url><loc>https://example.org/docs/dir/../alpha-beta-2</loc></url>' +
    '<url><loc>https://example.org/docs/%E4%B8%AD%E6%96%87-alpha</loc></url>' +
    '</urlset>';
  t.mock.method(globalThis, 'fetch', async input => {
    const u = String(input);
    if (u.endsWith('/robots.txt')) return new Response('Sitemap: https://example.org/sitemap.xml\n');
    if (u.endsWith('/sitemap.xml')) return new Response(sitemapBody, { headers: { 'content-type': 'application/xml' } });
    return new Response('<html><body>Plain home</body></html>', { headers: { 'content-type': 'text/html' } });
  });
  const mapped = await mapSite({ url: 'https://example.org/', query: 'alpha beta', engine: 'local', limit: 3 }, { fetch: { publicOnly: false } });
  assert.deepEqual(mapped.links.map(l => l.url), [
    'https://example.org/docs/alpha-beta-1',
    'https://example.org/docs/alpha-beta-2',
    'https://example.org/docs/first-alpha',
  ]);
  assert.equal(mapped.truncated, true);
  assert.equal(mapped.discovered, 4);

  const mappedZh = await mapSite({ url: 'https://example.org/', query: '中文', engine: 'local', limit: 5 }, { fetch: { publicOnly: false } });
  assert.deepEqual(mappedZh.links.map(l => l.url), ['https://example.org/docs/%E4%B8%AD%E6%96%87-alpha']);
});

test('excerpts: ASCII punctuation fast-path, rawAnchor zero-alloc walk, and proseExcerpt cursor parity', () => {
  const text = 'First sentence — with em-dash and curly’s quote.\n\nSecond sentence about Cache-Control max-age behavior in HTTP/1.1.\n\nThird sentence with no-store directive details.';
  const anchor = rawAnchor(text, 'Second sentence about Cache-Control…');
  assert.equal(text.slice(anchor, anchor + 15), 'Second sentence');

  const base = 'The Cache-Control header — controls shared caching behavior in HTTP/1.1 proxies and clients.';
  const matcher = makeRedundantMatcher([base]);
  assert.equal(matcher(base), redundant(base, [base]));
  assert.equal(matcher('Completely distinct paragraph about TLS certificate rotation schedules.'), false);

  const comp = complementaryEvidence(
    [
      { key: 'exa', url: 'https://a.example/doc', text: base },
      { key: 'parallel', url: 'https://a.example/doc', text: base + '\n\nAnother important detail — stale-while-revalidate allows serving cached responses during background revalidation.' },
    ],
    { key: 'exa', text: base },
    'Cache-Control stale-while-revalidate',
  );
  assert.equal(comp.length, 1);
  assert.ok(comp[0].text.includes('stale-while-revalidate'));

  const longProse = Array.from({ length: 20 }, (_, i) => `Sentence ${i} discusses cache behavior and policy number ${i}.`).join(' ');
  const excerpt = proseExcerpt(longProse, ['cache', 'policy', '15'], 180, longProse.slice(0, 180));
  assert.ok(excerpt.includes('15'));
});

test('search provider cache honors TTL and archives; multi-origin readPages caps per-host concurrency at 3', async t => {
  // 1. Reference search backed by the per-provider cache.
  let now = 0;
  let fetchCalls = 0;
  const cache = createSearchCache(() => now);
  const searchDef = getTools('full').find(tool => tool.name === 'nue_mcp_search');
  const readOutDef = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');

  t.mock.method(globalThis, 'fetch', async input => {
    fetchCalls++;
    const rows = Array.from({ length: 4 }, (_, i) => ({
      url: `https://site${i}.example.org/docs/cache-${i}`,
      title: `Cache-Control documentation reference ${i}`,
      text: `Cache-Control documentation reference ${i}. ` + 'Detailed directive rules. '.repeat(40) + `TAIL_MARKER_${i}`,
    }));
    if (String(input).includes('keenable')) return Response.json({ results: rows.map(r => ({ ...r, snippet: r.text })) });
    return Response.json({ result: { structuredContent: { results: rows } } });
  });

  const cold = await callTool(searchDef, { query: 'Cache-Control documentation reference', limit: 4 }, { searchCache: cache });
  const afterCold = fetchCalls;
  assert.ok(afterCold > 0);
  const warm = await callTool(searchDef, { query: 'Cache-Control documentation reference', limit: 4 }, { searchCache: cache });
  assert.equal(fetchCalls, afterCold, 'warm reference search should issue zero provider requests');
  assert.deepEqual(warm.structuredContent.results, cold.structuredContent.results);
  assert.notEqual(warm.structuredContent.continuation.id, cold.structuredContent.continuation.id);
  const savedCold = (await callTool(readOutDef, { id: cold.structuredContent.continuation.id, maxOutputChars: 60000 })).structuredContent.text;
  const savedWarm = (await callTool(readOutDef, { id: warm.structuredContent.continuation.id, maxOutputChars: 60000 })).structuredContent.text;
  assert.equal(savedWarm, savedCold);
  assert.ok(savedWarm.includes('TAIL_MARKER_0'));

  // Expire cache at t = 60000.
  now = 60000;
  await callTool(searchDef, { query: 'Cache-Control documentation reference', limit: 4 }, { searchCache: cache });
  assert.ok(fetchCalls > afterCold, 'expired provider cache entries must refetch');

  // 2. readPages multi-origin concurrency: >3 across distinct hosts, <=3 per host.
  let activeTotal = 0, maxTotal = 0;
  const activeHost = new Map(), maxHost = new Map();
  t.mock.method(globalThis, 'fetch', async input => {
    const u = new URL(String(input));
    const h = u.hostname;
    activeTotal++;
    maxTotal = Math.max(maxTotal, activeTotal);
    activeHost.set(h, (activeHost.get(h) ?? 0) + 1);
    maxHost.set(h, Math.max(maxHost.get(h) ?? 0, activeHost.get(h)));
    await new Promise(r => setTimeout(r, 25));
    activeTotal--;
    activeHost.set(h, activeHost.get(h) - 1);
    return new Response(`<html><body><main><h1>${h}${u.pathname}</h1><p>${'Content text for page. '.repeat(25)}</p></main></body></html>`, {
      headers: { 'content-type': 'text/html' },
    });
  });

  const mixedUrls = [
    'https://h1.example.org/a',
    'https://h1.example.org/b',
    'https://h1.example.org/c',
    'https://h1.example.org/d',
    'https://h2.example.org/a',
    'https://h3.example.org/a',
    'https://h4.example.org/a',
  ];
  const res = await readPages({ urls: mixedUrls, reader: 'direct' }, { fetch: { publicOnly: false } });
  assert.deepEqual(res.results.map(r => r.url), mixedUrls);
  assert.ok(maxTotal >= 5, `expected multi-origin concurrency >= 5, got ${maxTotal}`);
  assert.ok((maxHost.get('h1.example.org') ?? 0) <= 3, `expected per-host cap <= 3, got ${maxHost.get('h1.example.org')}`);
});
