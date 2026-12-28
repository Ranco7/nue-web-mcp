import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOtherTextMediaType, isStructuredJsonMediaType } from '../lib/reader-registry.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const fetchDef = full.find(tool => tool.name === 'nue_mcp_fetch');
const readOutDef = full.find(tool => tool.name === 'nue_mcp_read_output');
const readPagesDef = full.find(tool => tool.name === 'nue_mcp_read_pages');
const inspectDef = full.find(tool => tool.name === 'nue_mcp_inspect_page');
const crawlDef = full.find(tool => tool.name === 'nue_mcp_crawl_site');

const invoke = (def, args) => callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });

test('RFC 6838 media type helpers validate text/* and structured +json bounds strictly', () => {
  for (const ok of [
    'text/turtle', 'text/calendar', 'text/css', 'text/javascript', 'text/x-python',
    'text/yaml', 'text/vcard', 'text/vtt', 'text/tab-separated-values', 'text/json',
    'text/csv-preview', 'text/plain-foo',
  ]) {
    assert.equal(isOtherTextMediaType(ok), true, `expected other text/*: ${ok}`);
  }
  for (const no of [
    undefined, '', 'text/html', 'text/xml', 'text/csv', 'text/plain',
    'text/markdown', 'text/x-markdown', 'text/', 'text/a/b', 'text/plain foo',
    `text/${'a'.repeat(128)}`, 'application/json', 'application/xhtml+xml',
  ]) {
    assert.equal(isOtherTextMediaType(no), false, `expected non-other-text: ${String(no)}`);
  }

  for (const ok of [
    'application/json', 'application/ld+json', 'application/problem+json',
    'application/vnd.api+json', 'application/geo+json',
  ]) {
    assert.equal(isStructuredJsonMediaType(ok), true, `expected structured JSON: ${ok}`);
  }
  for (const no of [
    undefined, '', 'text/json', 'text/plain', '+json', '/+json', 'text/+json',
    'text/a/b+json', 'text/html; profile="urn:example+json"',
    `application/${'a'.repeat(123)}+json`, `${'a'.repeat(128)}/b+json`,
  ]) {
    assert.equal(isStructuredJsonMediaType(no), false, `expected non-structured-JSON: ${String(no)}`);
  }
});

test('non-HTML text/* formats preserve IRIs, angle brackets, short calendars, source code, and tight-budget continuation', async t => {
  let fetches = 0;
  const provUrl = 'https://www.w3.org/ns/prov-o.ttl';
  const icsUrl = 'https://example.org/short.ics';
  const pyUrl = 'https://example.org/setup.py';
  const cssUrl = 'https://example.org/site.css';
  const htmlSourceUrl = 'https://raw.githubusercontent.com/mdn/learning-area/main/html/introduction-to-html/getting-started/index.html';
  const mdHtmlUrl = 'https://example.org/doc.md';
  const paramJsonHtmlUrl = 'https://example.org/param-json.html';

  const turtleDoc = [
    '@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .',
    '@prefix : <http://www.w3.org/ns/prov#> .',
    '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
    '',
    ...Array.from({ length: 40 }, (_, i) =>
      `:Term${i} a rdfs:Class ; rdfs:isDefinedBy <http://www.w3.org/ns/prov-o#> ; rdfs:comment "Line ${i} with <!DOCTYPE html> literal" .`),
  ].join('\n');
  const shortIcs = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nSUMMARY:Sync <https://example.org/meet>\r\nEND:VEVENT\r\nEND:VCALENDAR';
  const pythonSrc = '#!/usr/bin/env python\nCURRENT = (3, 8)\nREQUIRED = (3, 9)\nif CURRENT < REQUIRED:\n    raise SystemExit("need >= 3.9")\n';
  const cssSrc = '/* a > b */\nnav > ul > li::after { content: "<b>&amp;</b>"; }\n';
  const mdnHtmlSource = '<!DOCTYPE html>\n<html lang="en-US">\n  <head>\n    <meta charset="utf-8">\n    <title>My test page</title>\n  </head>\n  <body>\n    <p>This is my page</p>\n  </body>\n</html>';
  const mdWithHtml = '<!-- lead -->\n<!DOCTYPE html><html><title>Sample</title></html>\n\nBody paragraph.';
  const paramHtml = '<!doctype html><html><head><title>Param JSON HTML</title></head><body><nav>Skip Nav</nav><main><p>' + 'Ordinary HTML document with +json parameter. '.repeat(10) + '</p></main></body></html>';

  t.mock.method(globalThis, 'fetch', async input => {
    fetches++;
    const href = String(input).split('#', 1)[0];
    if (href === provUrl) return new Response(turtleDoc + '\n', { status: 200, headers: { 'content-type': 'text/turtle; charset=utf-8' } });
    if (href === icsUrl) return new Response(shortIcs, { status: 200, headers: { 'content-type': 'text/calendar; charset=utf-8' } });
    if (href === pyUrl) return new Response(pythonSrc, { status: 200, headers: { 'content-type': 'text/x-python; charset=utf-8' } });
    if (href === cssUrl) return new Response(cssSrc, { status: 200, headers: { 'content-type': 'text/css; charset=utf-8' } });
    if (href === htmlSourceUrl) return new Response(mdnHtmlSource + '\n', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (href === mdHtmlUrl) return new Response(mdWithHtml, { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
    if (href === paramJsonHtmlUrl) return new Response(paramHtml, { status: 200, headers: { 'content-type': 'text/html; profile="urn:example+json"' } });
    return new Response('Not Found', { status: 404 });
  });

  // 1. Turtle preserves all HTTP IRIs verbatim across fetch, read_pages, inspect_page, and tight-budget continuation.
  const ttlFetch = await invoke(fetchDef, { url: provUrl, reader: 'direct', maxChars: 20000, maxUtf8Bytes: 25000 });
  assert.equal(ttlFetch.isError, undefined);
  assert.equal(ttlFetch.structuredContent.text, turtleDoc);
  assert.equal(ttlFetch.structuredContent.metadata.truncated, false);
  assert.equal(ttlFetch.structuredContent.metadata.totalChars, turtleDoc.length);

  const iriNeedle = '<http://www.w3.org/ns/prov#>';
  const ttlRead = await invoke(readPagesDef, { urls: [provUrl], reader: 'direct', query: `"${iriNeedle}"`, maxUtf8Bytes: 4500 });
  const row = ttlRead.structuredContent.results[0];
  assert.equal(row.attempts[0].ok, true);
  assert.equal(row.passages[0].text, iriNeedle);
  assert.equal(row.passages[0].start, turtleDoc.indexOf(iriNeedle));
  assert.equal(turtleDoc.slice(row.passages[0].start, row.passages[0].end), iriNeedle);

  const ttlInsp = await invoke(inspectDef, { url: provUrl, engine: 'local', captureObservation: true, maxChars: 20000, maxUtf8Bytes: 25000 });
  assert.equal(ttlInsp.isError, undefined);
  assert.equal(ttlInsp.structuredContent.sourceMediaType, 'text/turtle');
  assert.equal(ttlInsp.structuredContent.text, turtleDoc + '\n');
  assert.equal(ttlInsp.structuredContent.observation, undefined, 'text/turtle stays outside HTML/plain/md receipt allowlist');
  assert.deepEqual(ttlInsp.structuredContent.warnings, []);

  const beforeTight = fetches;
  const tight = await invoke(fetchDef, { url: provUrl, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 1500 });
  assert.equal(fetches, beforeTight + 1);
  assert.ok(Buffer.byteLength(tight.content[0].text, 'utf8') <= 1500);
  let archJson = '';
  let aOff = 0;
  while (true) {
    const chunk = await invoke(readOutDef, { id: tight.structuredContent.continuation.id, offset: aOff, maxOutputChars: 4000 });
    archJson += chunk.structuredContent.text;
    if (chunk.structuredContent.nextOffset === undefined) break;
    aOff = chunk.structuredContent.nextOffset;
  }
  const arch = JSON.parse(archJson);
  let fullTtl = arch.text;
  let sOff = arch.metadata.savedText.arguments.offset;
  while (true) {
    const chunk = await invoke(readOutDef, { ...arch.metadata.savedText.arguments, offset: sOff, maxOutputChars: 4000 });
    fullTtl += chunk.structuredContent.text;
    if (chunk.structuredContent.nextOffset === undefined) break;
    sOff = chunk.structuredContent.nextOffset;
  }
  assert.equal(fullTtl, turtleDoc);
  assert.equal(fetches, beforeTight + 1, 'tight archive->savedText continuation must use 1 GET');

  // 2. Short <280c text/calendar, text/x-python with < ... >, and text/css stay verbatim.
  const icsRes = await invoke(fetchDef, { url: icsUrl, reader: 'direct' });
  assert.equal(icsRes.isError, undefined);
  assert.equal(icsRes.structuredContent.text, shortIcs.replace(/\r\n/g, '\n'));

  const pyRes = await invoke(fetchDef, { url: pyUrl, reader: 'direct' });
  assert.equal(pyRes.isError, undefined);
  assert.equal(pyRes.structuredContent.text, pythonSrc.trim());

  const cssRes = await invoke(fetchDef, { url: cssUrl, reader: 'direct' });
  assert.equal(cssRes.isError, undefined);
  assert.equal(cssRes.structuredContent.text, cssSrc.trim());

  // 3. Critical anti-regression: HTML source served as text/plain (GitHub raw) and text/markdown stay verbatim.
  const mdnRes = await invoke(fetchDef, { url: htmlSourceUrl, reader: 'direct' });
  assert.equal(mdnRes.isError, undefined);
  assert.equal(mdnRes.structuredContent.text, mdnHtmlSource);
  assert.equal(mdnRes.structuredContent.metadata.totalChars, mdnHtmlSource.length);

  const mdRes = await invoke(fetchDef, { url: mdHtmlUrl, reader: 'direct' });
  assert.equal(mdRes.isError, undefined);
  assert.equal(mdRes.structuredContent.text, mdWithHtml);

  // 4. text/html with "+json" parameter stays HTML-rendered (no substring hijack).
  const htmlParamRes = await invoke(fetchDef, { url: paramJsonHtmlUrl, reader: 'direct' });
  assert.equal(htmlParamRes.isError, undefined);
  assert.equal(htmlParamRes.structuredContent.title, 'Param JSON HTML');
  assert.ok(!htmlParamRes.structuredContent.text.includes('Skip Nav'));
  assert.ok(!htmlParamRes.structuredContent.text.includes('<main>'));
});

test('mislabelled HTML challenge and soft-503 pages under non-HTML text/* or JSON reject across tools while valid JSON errors, lossy/206, and wholeJSON boundaries hold', async t => {
  const challengeHtml = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking your browser before accessing example.org.</p></body></html>';
  const navLinks = Array.from({ length: 120 }, (_, i) => `<li><a href="/park/section-${i}.htm">Park Section ${i} Information</a></li>`).join('\n');
  const npsSoft503Html = `<!doctype html><html lang="en"><head><title>Temporary Server Error - CMSB</title></head><body><div id="top-nav"><ul>${navLinks}</ul></div><div id="content"><h1>Temporary Server Error (503)</h1><div>We're sorry, but we cannot provide the page you requested right now.</div></div></body></html>`;
  const jsonBiz503 = JSON.stringify({ status: 503, title: 'Temporary Server Error - CMSB', detail: "We're sorry, but we cannot provide the page you requested right now.", html: '<!DOCTYPE html><html></html>' });
  const sjisTurtle = Buffer.concat([Buffer.from('# ', 'ascii'), Buffer.from([0x93, 0x8c, 0x8b, 0x9e]), Buffer.from('\n<http://example.org/a> a <http://example.org/B> .', 'ascii')]);

  const mislabelled = [
    ['csv-alias-challenge', 'application/csv', challengeHtml],
    ['csv-alias-503', 'application/csv', npsSoft503Html],
    ['turtle-challenge', 'text/turtle; charset=utf-8', challengeHtml],
    ['turtle-503', 'text/turtle; charset=utf-8', npsSoft503Html],
    ['calendar-503', 'text/calendar; charset=utf-8', npsSoft503Html],
    ['css-challenge', 'text/css; charset=utf-8', challengeHtml],
    ['python-503', 'text/x-python; charset=utf-8', npsSoft503Html],
    ['plain-foo-challenge', 'text/plain-foo; charset=utf-8', challengeHtml],
    ['json-challenge', 'application/json; charset=utf-8', challengeHtml],
    ['problem-json-503', 'application/problem+json; charset=utf-8', npsSoft503Html],
  ];
  const mislabelledMap = new Map(mislabelled.map(([slug, ct, body]) => [`https://example.org/bad/${slug}`, [ct, body]]));

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input).split('#', 1)[0];
    if (mislabelledMap.has(href)) {
      const [ct, body] = mislabelledMap.get(href);
      return new Response(body, { status: 200, headers: { 'content-type': ct, 'cache-control': 'max-age=60' } });
    }
    if (href === 'https://example.org/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    if (href === 'https://example.org/biz-503.json') return new Response(jsonBiz503, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
    if (href === 'https://example.org/text-json.txt') return new Response('{"a":{"b":"ok","extra":1}}', { status: 200, headers: { 'content-type': 'text/json; charset=utf-8' } });
    if (href === 'https://example.org/lossy.ttl') return new Response(sjisTurtle, { status: 200, headers: { 'content-type': 'text/turtle' } });
    if (href === 'https://example.org/partial.ttl')
      return new Response('@prefix : <http://example.org/> .', { status: 206, headers: { 'content-type': 'text/turtle', 'content-range': 'bytes 0-32/200' } });
    return new Response('Not Found', { status: 404 });
  });

  // 1. Mislabelled HTML challenges & soft-503 pages fail across fetch, read_pages, inspect_page; format:raw stays verbatim.
  for (const [slug, , rawBody] of mislabelled) {
    const target = `https://example.org/bad/${slug}`;
    assert.equal((await invoke(fetchDef, { url: target, reader: 'direct' })).isError, true, `fetch must reject: ${slug}`);
    const rp = await invoke(readPagesDef, { urls: [target], reader: 'direct', maxUtf8Bytes: 4000 });
    assert.equal(rp.structuredContent.results[0].attempts[0].ok, false, `read_pages must reject: ${slug}`);
    assert.equal(rp.structuredContent.results[0].attempts[0].code, 'EMPTY', slug);
    assert.equal((await invoke(inspectDef, { url: target, engine: 'local', maxUtf8Bytes: 4000 })).isError, true, `inspect must reject: ${slug}`);
    const raw = await invoke(fetchDef, { url: target, reader: 'direct', format: 'raw', maxChars: 20000, maxUtf8Bytes: 30000 });
    assert.equal(raw.isError, undefined, `format:raw must work: ${slug}`);
    assert.equal(raw.structuredContent.text, rawBody);
  }

  // Batched fragments & crawl_site also reject mislabelled HTML under text/turtle.
  const batchedBad = await invoke(readPagesDef, {
    urls: ['https://example.org/bad/turtle-challenge#a', 'https://example.org/bad/turtle-challenge#b'],
    reader: 'direct',
    maxUtf8Bytes: 4000,
  });
  assert.equal(batchedBad.structuredContent.results[0].attempts[0].ok, false);
  assert.equal(batchedBad.structuredContent.results[1].attempts[0].ok, false);

  const crawled = await invoke(crawlDef, { url: 'https://example.org/bad/turtle-503', engine: 'local', depth: 1, limit: 1, maxUtf8Bytes: 4000 });
  assert.ok(crawled.structuredContent.results[0].error, 'crawl_site must reject mislabelled HTML-as-text/turtle soft-503');

  // 2. Valid HTTP-200 JSON 503 error stays verbatim & still projects wholeJSON cleanly.
  const bizRes = await invoke(inspectDef, {
    url: 'https://example.org/biz-503.json',
    engine: 'local',
    schema: { type: 'object', properties: { status: { type: 'integer' }, title: { type: 'string' } }, required: ['status', 'title'], additionalProperties: false },
    maxUtf8Bytes: 6000,
  });
  assert.equal(bizRes.isError, undefined, bizRes.content?.[0]?.text);
  assert.equal(bizRes.structuredContent.extraction.status, 'complete');
  assert.deepEqual(bizRes.structuredContent.fields, { status: 503, title: 'Temporary Server Error - CMSB' });

  // 3. text/json stays verbatim literal text without triggering wholeJSON.
  const textJson = await invoke(inspectDef, {
    url: 'https://example.org/text-json.txt',
    engine: 'local',
    schema: { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } }, additionalProperties: false } }, additionalProperties: false },
  });
  assert.deepEqual(textJson.structuredContent.fields, {});
  assert.equal(textJson.structuredContent.extraction.status, 'partial');

  // 4. Lossy Shift_JIS & HTTP 206 on text/turtle keep partialSource/warnings and explicit encoding recovers.
  const lossy = await invoke(inspectDef, { url: 'https://example.org/lossy.ttl', engine: 'local' });
  assert.ok(lossy.structuredContent.partialSource?.includes('Lossy decoding'));
  const fixed = await invoke(fetchDef, { url: 'https://example.org/lossy.ttl', reader: 'direct', encoding: 'shift_jis' });
  assert.equal(fixed.structuredContent.text, '# 東京\n<http://example.org/a> a <http://example.org/B> .');

  const partial = await invoke(readPagesDef, { urls: ['https://example.org/partial.ttl'], reader: 'direct' });
  assert.ok(partial.structuredContent.results[0].partialSource?.includes('HTTP 206'));
  assert.equal(partial.structuredContent.results[0].nextOffset, undefined);
});
