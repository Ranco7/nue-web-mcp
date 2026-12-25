import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const fetchDef = full.find(tool => tool.name === 'nue_mcp_fetch');
const readOutDef = full.find(tool => tool.name === 'nue_mcp_read_output');
const readPagesDef = full.find(tool => tool.name === 'nue_mcp_read_pages');
const mapDef = full.find(tool => tool.name === 'nue_mcp_map_site');

const svgUrl = 'https://www.w3.org/Icons/SVG/svg-logo-h.svg';
const sampleSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 195 82">\n' +
  '  <title>SVG logo combined with the W3C logo, set horizontally</title>\n' +
  '  <desc>Verbatim\ttab and entity test: &amp;lt;tag&amp;gt;</desc>\n' +
  `  <g id="layer1">${'<!-- pad -->'.repeat(300)}</g>\n` +
  '</svg>\n';

const call = (def, args) => callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });

test('explicit format:raw on image/svg+xml returns verbatim XML text with savedText continuation while default/auto keeps image block', async t => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    fetches++;
    assert.equal(String(input), svgUrl);
    return new Response(sampleSvg, {
      status: 200,
      headers: { 'content-type': 'image/svg+xml; qs=0.85' },
    });
  });

  // 1. Default and format:"auto" / "text" keep existing SVG image block behavior.
  for (const format of [undefined, 'auto', 'text']) {
    const res = await call(fetchDef, { url: svgUrl, reader: 'direct', ...(format && { format }), maxUtf8Bytes: 4500 });
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    assert.equal(res.structuredContent.text, '');
    assert.equal(res.structuredContent.metadata.kind, 'image');
    assert.equal(res.structuredContent.metadata.mimeType, 'image/svg+xml');
    assert.equal(res.content.filter(b => b.type === 'image').length, 1);
  }

  // 2. Explicit format:"raw" (both default reader:"auto" and reader:"direct") returns verbatim XML text.
  for (const reader of [undefined, 'direct']) {
    const fullRaw = await call(fetchDef, { url: svgUrl, ...(reader && { reader }), format: 'raw', maxChars: 6000, maxUtf8Bytes: 9000 });
    assert.equal(fullRaw.isError, undefined, fullRaw.content?.[0]?.text);
    assert.equal(fullRaw.content.filter(b => b.type === 'image').length, 0);
    assert.equal(fullRaw.structuredContent.text, sampleSvg);
    assert.equal(fullRaw.structuredContent.metadata.truncated, false);
    assert.equal(fullRaw.structuredContent.metadata.kind, undefined);
    assert.equal(fullRaw.structuredContent.metadata.totalChars, sampleSvg.length);
  }

  // 3. Budgeted paging (4500B with maxChars:1000 and tight 1500B archive->savedText) reconstructs full SVG with 0 extra GETs.
  const fetchesBeforeClip = fetches;
  const clipped = await call(fetchDef, { url: svgUrl, reader: 'direct', format: 'raw', maxChars: 1000, maxUtf8Bytes: 4500 });
  assert.equal(clipped.isError, undefined);
  assert.equal(fetches, fetchesBeforeClip + 1);
  assert.equal(clipped.structuredContent.text, sampleSvg.slice(0, 1000));
  assert.ok(clipped.structuredContent.metadata.savedText);
  let rest = '';
  let offset = clipped.structuredContent.metadata.savedText.arguments.offset;
  while (true) {
    const page = await callTool(readOutDef, readOutDef.input.parse({
      ...clipped.structuredContent.metadata.savedText.arguments,
      offset,
      maxOutputChars: 3000,
    }), {});
    rest += page.structuredContent.text;
    if (page.structuredContent.nextOffset === undefined) break;
    offset = page.structuredContent.nextOffset;
  }
  assert.equal(clipped.structuredContent.text + rest, sampleSvg);
  assert.equal(fetches, fetchesBeforeClip + 1, 'continuation must not re-fetch');

  const tight = await call(fetchDef, { url: svgUrl, reader: 'direct', format: 'raw', maxChars: 1000, maxUtf8Bytes: 1500 });
  assert.equal(tight.isError, undefined);
  assert.equal(fetches, fetchesBeforeClip + 2);
  assert.ok(Buffer.byteLength(tight.content[0].text, 'utf8') <= 1500);
  assert.ok(tight.structuredContent.continuation);
  let archiveJson = '';
  let aOff = 0;
  while (true) {
    const chunk = await callTool(readOutDef, readOutDef.input.parse({
      id: tight.structuredContent.continuation.id,
      offset: aOff,
      maxOutputChars: 4000,
    }), {});
    archiveJson += chunk.structuredContent.text;
    if (chunk.structuredContent.nextOffset === undefined) break;
    aOff = chunk.structuredContent.nextOffset;
  }
  const archived = JSON.parse(archiveJson);
  assert.equal(archived.text, sampleSvg.slice(0, 1000));
  let tightRest = '';
  let sOff = archived.metadata.savedText.arguments.offset;
  while (true) {
    const page = await callTool(readOutDef, readOutDef.input.parse({
      ...archived.metadata.savedText.arguments,
      offset: sOff,
      maxOutputChars: 3000,
    }), {});
    tightRest += page.structuredContent.text;
    if (page.structuredContent.nextOffset === undefined) break;
    sOff = page.structuredContent.nextOffset;
  }
  assert.equal(archived.text + tightRest, sampleSvg);
  assert.equal(fetches, fetchesBeforeClip + 2, 'tight-budget continuation must not re-fetch');
});

test('raw SVG honors charset, XML encoding, lossy warnings, 206 partial, XXE safety, and keeps binary images & internal callers untouched', async t => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGvQAAAAASUVORK5CYII=', 'base64');
  const shiftJisSvg = Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="Shift_JIS"?><svg><title>'),
    Buffer.from('93fa967b8cea', 'hex'), // 日本語 in Shift_JIS
    Buffer.from('</title></svg>'),
  ]);
  const lossySvg = Buffer.concat([
    Buffer.from('<svg><title>'),
    Buffer.from([0x80, 0xff]),
    Buffer.from('</title></svg>'),
  ]);
  const xxeSvg = '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "http://169.254.169.254/latest/meta-data/"> ]>' +
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
    '<text>&xxe;</text><image xlink:href="https://evil.example/track.png"/></svg>';

  const routes = new Map([
    ['https://example.org/fake.svg', () => new Response(pngBytes, { headers: { 'content-type': 'image/png' } })],
    ['https://example.org/photo.jpg', () => new Response(pngBytes, { headers: { 'content-type': 'image/jpeg' } })],
    ['https://example.org/sjis.svg', () => new Response(shiftJisSvg, { headers: { 'content-type': 'IMAGE/SVG+XML' } })],
    ['https://example.org/lossy.svg', () => new Response(lossySvg, { headers: { 'content-type': 'image/svg+xml' } })],
    ['https://example.org/xxe.svg', () => new Response(xxeSvg, { headers: { 'content-type': 'image/svg+xml' } })],
    ['https://example.org/partial.svg', () => new Response(sampleSvg.slice(0, 120), {
      status: 206, headers: { 'content-type': 'image/svg+xml', 'content-range': `bytes 0-119/${sampleSvg.length}` },
    })],
    ['https://example.org/empty.svg', () => new Response('   ', { headers: { 'content-type': 'image/svg+xml' } })],
    ['https://example.org/batch.svg', () => new Response(
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://example.org/leaked">Link</a></svg>',
      { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=60' } },
    )],
    ['https://example.org/robots.txt', () => new Response(
      '<svg xmlns="http://www.w3.org/2000/svg">\nSitemap: https://example.org/leaked-map.xml\n</svg>',
      { headers: { 'content-type': 'image/svg+xml' } },
    )],
    ['https://example.org/sitemap.xml', () => new Response('', { status: 404 })],
  ]);

  const seen = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    seen.push(href);
    const make = routes.get(href.split('#', 1)[0]);
    assert.ok(make, `unexpected external fetch: ${href}`);
    return make();
  });

  // 1. Binary PNG served at a .svg URL and JPEG with format:"raw" stay binary image blocks.
  for (const [target, mime] of [['https://example.org/fake.svg', 'image/png'], ['https://example.org/photo.jpg', 'image/jpeg']]) {
    const res = await call(fetchDef, { url: target, reader: 'direct', format: 'raw' });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.text, '');
    assert.equal(res.structuredContent.metadata.kind, 'image');
    assert.equal(res.structuredContent.metadata.mimeType, mime);
    assert.deepEqual(Buffer.from(res.content.find(b => b.type === 'image').data, 'base64'), pngBytes);
  }

  // 2. XML encoding declaration (Shift_JIS) is honored on raw SVG, while default format:"auto" + encoding stays image.
  const sjisRaw = await call(fetchDef, { url: 'https://example.org/sjis.svg', reader: 'direct', format: 'raw' });
  assert.equal(sjisRaw.structuredContent.metadata.sourceEncoding, 'shift_jis');
  assert.ok(sjisRaw.structuredContent.text.includes('<title>日本語</title>'));
  const sjisAuto = await call(fetchDef, { url: 'https://example.org/sjis.svg', reader: 'direct', encoding: 'shift_jis' });
  assert.equal(sjisAuto.structuredContent.metadata.kind, 'image');

  // 3. Lossy bytes carry partialSource + warnings and withhold sourceContinuation/savedText.
  const lossyRaw = await call(fetchDef, { url: 'https://example.org/lossy.svg', reader: 'direct', format: 'raw' });
  assert.ok(lossyRaw.structuredContent.metadata.partialSource);
  assert.ok(lossyRaw.structuredContent.metadata.warnings?.length >= 1);
  assert.equal(lossyRaw.structuredContent.metadata.sourceContinuation, undefined);
  assert.equal(lossyRaw.structuredContent.metadata.savedText, undefined);

  // 4. XXE / external <image xlink:href> is returned verbatim with zero external fetches.
  const beforeXxe = seen.length;
  const xxeRaw = await call(fetchDef, { url: 'https://example.org/xxe.svg', reader: 'direct', format: 'raw' });
  assert.equal(xxeRaw.structuredContent.text, xxeSvg);
  assert.equal(seen.length, beforeXxe + 1);

  // 5. HTTP 206 partial SVG: format:"raw" gives observed partial text, format:"auto" keeps PARTIAL_RESPONSE error.
  const partialRaw = await call(fetchDef, { url: 'https://example.org/partial.svg', reader: 'direct', format: 'raw' });
  assert.equal(partialRaw.isError, undefined);
  assert.equal(partialRaw.structuredContent.text, sampleSvg.slice(0, 120));
  assert.ok(partialRaw.structuredContent.metadata.partialSource);
  assert.equal(partialRaw.structuredContent.metadata.sourceContinuation, undefined);
  const partialAuto = await call(fetchDef, { url: 'https://example.org/partial.svg', reader: 'direct' });
  assert.equal(partialAuto.isError, true);
  assert.match(partialAuto.content[0].text, /PARTIAL_RESPONSE/u);

  // 6. Empty whitespace-only SVG in format:"raw" fails cleanly as EMPTY (no fabricated text).
  const emptyRaw = await call(fetchDef, { url: 'https://example.org/empty.svg', reader: 'direct', format: 'raw' });
  assert.equal(emptyRaw.isError, true);
  assert.match(emptyRaw.content[0].text, /empty response/iu);

  // 7. Batched fragment read_pages (deferHtml:true) and mapSite internal read (rawSvg:false) keep image behavior.
  const rp = await call(readPagesDef, {
    urls: ['https://example.org/batch.svg#a', 'https://example.org/batch.svg#b'],
    reader: 'direct',
    maxUtf8Bytes: 4500,
  });
  assert.equal(rp.isError, undefined);
  assert.equal(rp.structuredContent.results[0].contentKind, 'image');
  assert.equal(rp.structuredContent.results[1].contentKind, 'image');

  const mapped = await call(mapDef, { url: 'https://example.org/batch.svg', engine: 'local' });
  assert.equal(mapped.isError, undefined);
  assert.deepEqual(mapped.structuredContent.links, []);
});
