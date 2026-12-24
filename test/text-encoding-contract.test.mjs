import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDocumentText } from '../lib/text-encoding.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const call = async (name, args, expectError = false) => {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  const r = await callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
  if (expectError) {
    assert.equal(r.isError, true, r.content?.[0]?.text);
    return r.content[0].text;
  }
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent;
};

// Shift-JIS CSV sample mirroring Japan Cabinet Office syukujitsu.csv (header + rows + 2027 tail).
const sjisCsv = Buffer.concat([
  Buffer.from('8d9196af82cc8f6a93fa2c96bc8fcc0d0a', 'hex'), // 国民の祝日,名称\r\n
  Buffer.from('1955/1/1,'), Buffer.from('8cb393fa0d0a', 'hex'), // 元日\r\n
  ...Array.from({ length: 120 }, (_, i) => Buffer.concat([
    Buffer.from(`202${i % 7}/1/${(i % 28) + 1},`),
    Buffer.from('90ac906c82cc93fa0d0a', 'hex'), // 成人の日\r\n
  ])),
  Buffer.from('2027/3/22,'), Buffer.from('8b7893fa0d0a', 'hex'), // 休日\r\n
  Buffer.from('2027/5/3,'), Buffer.from('8c9b96408b4c944f93fa0d0a', 'hex'), // 憲法記念日\r\n
]);

test('undeclared Shift-JIS CSV warns honestly without guessing and decodes cleanly with explicit encoding across Fetch, Raw, Inspect, Read Pages, and cache', async t => {
  const url = 'https://holidays.example.jp/syukujitsu.csv';
  t.mock.method(globalThis, 'fetch', async () => new Response(sjisCsv, {
    status: 200,
    headers: { 'content-type': 'text/csv', 'cache-control': 'no-store' },
  }));

  // Without explicit encoding: observed-only contract (never lies utf-8, never emits mojibake passages/savedText).
  const fDef = await call('fetch', { url, reader: 'direct', maxUtf8Bytes: 2500 });
  assert.equal(fDef.metadata.sourceEncoding, undefined);
  assert.equal(fDef.metadata.savedText, undefined);
  assert.equal(fDef.metadata.sourceContinuation, undefined);
  assert.match(fDef.metadata.partialSource ?? '', /^Lossy decoding/u);
  assert.match(fDef.metadata.warnings?.[0] ?? '', /declared no charset.*not valid UTF-8/u);

  const iDef = await call('inspect_page', { url, engine: 'local', maxUtf8Bytes: 2500 });
  assert.equal(iDef.sourceEncoding, undefined);
  assert.match(iDef.partialSource ?? '', /^Lossy decoding/u);
  assert.match(iDef.warnings?.[0] ?? '', /declared no charset.*not valid UTF-8/u);

  // Read Pages under tight 1000/1200/1500/2500B budgets never certifies mojibake passages and keeps Lossy decoding marker.
  for (const maxUtf8Bytes of [1000, 1200, 1500, 2500]) {
    const rpDef = await call('read_pages', { urls: [url], query: '2027/3/22', reader: 'direct', maxChars: 1000, maxUtf8Bytes });
    const row = rpDef.results[0];
    assert.equal(row.passages, undefined);
    assert.match(row.partialSource ?? '', /^Lossy decoding/u);
    if (maxUtf8Bytes >= 1500) assert.match(row.warning ?? '', /declared no charset.*not valid UTF-8/u);
    if (rpDef.continuation?.id) {
      assert.match(await call('read_output', { id: rpDef.continuation.id, find: '2027/3/22', sourceUrl: url }, true), /no verified source coordinates/u);
    }
  }

  // Explicit encoding: clean Japanese, canonical sourceEncoding, 0 warnings, exact offsets & cache.
  const fFull = await call('fetch', { url, reader: 'direct', encoding: 'Shift-JIS', maxChars: 10000, maxUtf8Bytes: 20000 });
  assert.equal(fFull.metadata.sourceEncoding, 'shift_jis');
  assert.equal(fFull.metadata.warnings, undefined);
  assert.ok(fFull.text.startsWith('国民の祝日,名称\n1955/1/1,元日\n'));
  assert.ok(fFull.text.includes('2027/3/22,休日\n2027/5/3,憲法記念日'));

  const fClip = await call('fetch', { url, reader: 'direct', encoding: 'sjis', maxChars: 1200, maxUtf8Bytes: 12000 });
  assert.equal(fClip.metadata.sourceEncoding, 'shift_jis');
  assert.equal(fClip.metadata.sourceContinuation.arguments.encoding, 'shift_jis');
  const savedCont = await call('read_output', { ...fClip.metadata.savedText.arguments, maxOutputChars: 5000 });
  assert.equal(savedCont.text, fFull.text.slice(1200));
  const refetchCont = await call('fetch', { ...fClip.metadata.sourceContinuation.arguments, maxChars: 5000, maxUtf8Bytes: 15000 });
  assert.equal(refetchCont.text, fFull.text.slice(1200));

  const fRaw = await call('fetch', { url, reader: 'direct', format: 'raw', encoding: 'shift_jis', maxChars: 10000, maxUtf8Bytes: 20000 });
  assert.equal(fRaw.metadata.sourceEncoding, 'shift_jis');
  assert.ok(fRaw.text.includes('2027/3/22,休日\r\n2027/5/3,憲法記念日\r\n'));

  const iSjis = await call('inspect_page', { url, engine: 'local', encoding: 'shift_jis', maxChars: 10000, maxUtf8Bytes: 20000 });
  assert.equal(iSjis.sourceEncoding, 'shift_jis');
  assert.deepEqual(iSjis.warnings, []);
  assert.ok(iSjis.text.includes('2027/5/3,憲法記念日'));
});

test('preserves valid UTF-8 fast path, XML/HTML/HTTP/BOM precedence, binary rejection, and refuses to guess ambiguous or corrupted bytes', async t => {
  // Valid UTF-8 + 1 corrupted byte must keep valid UTF-8 text intact (never switch to windows-1252).
  const oneBadByte = Buffer.concat([Buffer.from('日本語テキスト ', 'utf8'), Buffer.from([0xff]), Buffer.from(' 正常終了', 'utf8')]);
  const badRes = decodeDocumentText(oneBadByte, 'text/plain', 'text/plain');
  assert.equal(badRes.encoding, undefined);
  assert.ok(badRes.text.includes('日本語テキスト') && badRes.text.includes('正常終了'));
  assert.match(badRes.encodingWarning, /1 replacement character\)/u);

  // Ambiguous short Shift-JIS/GB18030 and single-byte inputs never guess.
  for (const hex of ['93fa967b', '636166e9']) {
    const res = decodeDocumentText(Buffer.from(hex, 'hex'), 'text/plain', 'text/plain');
    assert.equal(res.encoding, undefined);
    assert.ok(res.encodingWarning);
  }

  // HTTP 206 partial slice splitting UTF-8 notes partial slices without switching encoding.
  const utf8Full = Buffer.from('国民の祝日・休日名称', 'utf8');
  const sliced = decodeDocumentText(utf8Full.subarray(1, utf8Full.length - 1), 'text/plain', 'text/plain', { partial: true });
  assert.equal(sliced.encoding, undefined);
  assert.match(sliced.encodingWarning, /partial HTTP slices/u);

  // Explicit HTTP charset=utf-8 with invalid bytes obeys declared utf-8 and warns.
  const mislabelled = decodeDocumentText(Buffer.from('93fa967b', 'hex'), 'text/csv; charset=utf-8', 'text/csv');
  assert.equal(mislabelled.encoding, 'utf-8');
  assert.match(mislabelled.encodingWarning, /declared utf-8/u);

  // Wrong explicit caller override warns honestly.
  const wrongOverride = decodeDocumentText(Buffer.from('93fa967b', 'hex'), 'text/csv', 'text/csv', { encoding: 'euc-jp' });
  assert.equal(wrongOverride.encoding, 'euc-jp');
  assert.match(wrongOverride.encodingWarning, /not valid euc-jp/u);

  // Standard XML prolog encoding declaration.
  const sjisXml = Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="Shift_JIS"?><root>'),
    Buffer.from('93fa967b8cea', 'hex'),
    Buffer.from('</root>'),
  ]);
  const xmlRes = decodeDocumentText(sjisXml, 'application/xml', 'application/xml');
  assert.equal(xmlRes.encoding, 'shift_jis');
  assert.equal(xmlRes.encodingWarning, undefined);
  assert.ok(xmlRes.text.includes('<root>日本語</root>'));

  // Normal valid UTF-8 Fetch adds no extra metadata fields; declared invalid UTF-8 keeps sourceEncoding + warning; binary still fails.
  t.mock.method(globalThis, 'fetch', async target => {
    if (String(target).endsWith('.bin')) {
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    if (String(target).endsWith('/bad-utf8.csv')) {
      return new Response(Buffer.from('93fa967b', 'hex'), {
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      });
    }
    return new Response('valid utf-8 日本語', { headers: { 'content-type': 'text/plain' } });
  });
  const okFetch = await call('fetch', { url: 'https://utf8.example.org/doc.txt', reader: 'direct' });
  assert.equal(okFetch.text, 'valid utf-8 日本語');
  assert.equal('sourceEncoding' in okFetch.metadata, false);
  assert.equal('warnings' in okFetch.metadata, false);

  const badDeclared = await call('fetch', { url: 'https://utf8.example.org/bad-utf8.csv', reader: 'direct' });
  assert.equal(badDeclared.metadata.sourceEncoding, 'utf-8');
  assert.match(badDeclared.metadata.warnings?.[0] ?? '', /declared utf-8/u);

  const binErr = await call('fetch', { url: 'https://utf8.example.org/raw.bin', reader: 'direct' }, true);
  assert.match(binErr, /not readable text/u);

  // Multi-source read_pages keeps verified UTF-8 passages first and marks lossy row without mojibake passages.
  t.mock.method(globalThis, 'fetch', async target => {
    if (String(target).includes('good-utf8')) {
      return new Response('Holiday calendar 2027/3/22 verified entry for comparison.\n', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response(sjisCsv.subarray(0, 400), { status: 200, headers: { 'content-type': 'text/csv' } });
  });
  for (const maxUtf8Bytes of [1000, 1500, 2500]) {
    const multi = await call('read_pages', {
      urls: ['https://good-utf8.example.org/cal.txt', 'https://b.example.org/n.csv'],
      query: '2027/3/22',
      reader: 'direct',
      maxChars: 1000,
      maxUtf8Bytes,
    });
    const okRow = multi.results.find(r => r.url.includes('good-utf8'));
    const badRow = multi.results.find(r => r.url.includes('b.example.org'));
    assert.ok(okRow?.passages?.length >= 1);
    if (badRow) {
      assert.equal(badRow.passages, undefined);
      assert.match(badRow.partialSource ?? '', /^Lossy decoding/u);
    }
  }
});

test('rejects unsupported/replacement encodings and incompatible modes before network I/O, and isolates Inspect observation identities by encoding', async t => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    return new Response(sjisCsv, { headers: { 'content-type': 'text/plain' } });
  });
  const url = 'https://obs.example.jp/data.txt';

  for (const args of [
    { url, reader: 'direct', encoding: 'not-a-real-charset' },
    { url, reader: 'direct', encoding: 'replacement' },
    { url, reader: 'direct', encoding: 'iso-2022-kr' },
    { url, reader: 'direct', encoding: 'x-user-defined' },
    { url, reader: 'exa', encoding: 'shift_jis' },
  ]) {
    assert.match(await call('fetch', args, true), /BAD_REQUEST|Unsupported encoding|requires direct/u);
  }
  for (const args of [
    { url, engine: 'firecrawl', encoding: 'shift_jis' },
    { url, engine: 'local', pdfPages: 1, encoding: 'shift_jis' },
    { url, engine: 'local', encoding: 'replacement' },
  ]) {
    assert.match(await call('inspect_page', args, true), /BAD_REQUEST|Unsupported encoding|requires local/u);
  }
  assert.equal(fetches, 0);

  const cap = await call('inspect_page', { url, engine: 'local', encoding: 'shift_jis', captureObservation: true, maxUtf8Bytes: 12000 });
  assert.ok(cap.observation?.id);
  const mismatch = await call('inspect_page', { url, engine: 'local', previousObservationId: cap.observation.id }, true);
  assert.match(mismatch, /different URL or representation request/u);
  const same = await call('inspect_page', { url, engine: 'local', encoding: 'Shift-JIS', previousObservationId: cap.observation.id, maxUtf8Bytes: 12000 });
  assert.equal(same.changes?.status, 'same');

  // Lossy text/plain must never certify schema fields/quotes or complete observation receipts
  // (two distinct Shift-JIS bytes 8c87=欠 vs 8d87=合 collapse to identical U+FFFD if lossy).
  const tokyo = Buffer.concat([Buffer.from('Name: '), Buffer.from('938c8b9e', 'hex'), Buffer.from('\nCount: 42\n')]);
  const ketsu = Buffer.concat([Buffer.from('Name: '), Buffer.from('8c87', 'hex'), Buffer.from('\n')]);
  const gou = Buffer.concat([Buffer.from('Name: '), Buffer.from('8d87', 'hex'), Buffer.from('\n')]);
  let body = tokyo;
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'content-type': 'text/plain' } }));
  const schema = { type: 'object', properties: { name: { type: 'string' }, count: { type: 'integer' } } };

  const lossySchema = await call('inspect_page', { url, engine: 'local', schema });
  assert.equal(lossySchema.extraction?.status, 'unavailable');
  assert.equal(lossySchema.extraction?.reason, 'lossy_decode');
  assert.equal(lossySchema.fields, undefined);
  assert.equal(lossySchema.evidence, undefined);
  assert.match(lossySchema.partialSource ?? '', /^Lossy decoding/u);

  body = ketsu;
  const lossyObs = await call('inspect_page', { url, engine: 'local', captureObservation: true });
  assert.equal(lossyObs.observation, undefined);
  assert.equal(lossyObs.observationUnavailable, 'incomplete_response');

  body = tokyo;
  const okSchema = await call('inspect_page', { url, engine: 'local', encoding: 'shift_jis', schema });
  assert.equal(okSchema.extraction?.status, 'complete');
  assert.deepEqual(okSchema.fields, { name: '東京', count: 42 });
  body = ketsu;
  const okObs = await call('inspect_page', { url, engine: 'local', encoding: 'shift_jis', captureObservation: true });
  assert.ok(okObs.observation?.id);
  body = gou;
  const changed = await call('inspect_page', { url, engine: 'local', encoding: 'shift_jis', previousObservationId: okObs.observation.id });
  assert.equal(changed.changes?.status, 'changed');
});
