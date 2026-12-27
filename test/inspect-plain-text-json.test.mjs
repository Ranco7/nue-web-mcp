import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const inspectDef = full.find(t => t.name === 'nue_mcp_inspect_page');
const readOutDef = full.find(t => t.name === 'nue_mcp_read_output');
const fetchDef = full.find(t => t.name === 'nue_mcp_fetch');

const strictNestedSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['main'],
  properties: {
    main: {
      type: 'object',
      additionalProperties: false,
      required: ['zh-Hant'],
      properties: {
        'zh-Hant': {
          type: 'object',
          additionalProperties: false,
          required: ['dates'],
          properties: {
            dates: {
              type: 'object',
              additionalProperties: false,
              required: ['calendars'],
              properties: {
                calendars: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['gregorian'],
                  properties: {
                    gregorian: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['dateFormats', 'timeFormats'],
                      properties: {
                        dateFormats: {
                          type: 'object',
                          additionalProperties: false,
                          required: ['full', 'long', 'medium', 'short'],
                          properties: {
                            full: { type: 'string' },
                            long: { type: 'string' },
                            medium: { type: 'string' },
                            short: { type: 'string' },
                          },
                        },
                        timeFormats: {
                          type: 'object',
                          additionalProperties: false,
                          required: ['full', 'long', 'medium', 'short'],
                          properties: {
                            full: { type: 'string' },
                            long: { type: 'string' },
                            medium: { type: 'string' },
                            short: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function cldrPayload() {
  return JSON.stringify({
    main: {
      'zh-Hant': {
        identity: { version: { _cldrVersion: '48' }, language: 'zh', script: 'Hant' },
        dates: {
          calendars: {
            gregorian: {
              months: { format: { wide: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(i + 1), `${i + 1}月`])) } },
              extraNoise: '佔位文字'.repeat(2500),
              dateFormats: { full: 'y年M月d日 EEEE', long: 'y年M月d日', medium: 'y年M月d日', short: 'y/M/d' },
              timeFormats: { full: 'Bh:mm:ss [zzzz]', long: 'Bh:mm:ss [z]', medium: 'Bh:mm:ss', short: 'Bh:mm' },
            },
          },
        },
      },
    },
  });
}

test('complete lossless UTF-8 text/plain and +json responses project identically to application/json while preserving sourceMediaType and plain-source find', async t => {
  const raw = cldrPayload();
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(raw, 'utf8')]);
  const url = 'https://raw.example.org/cldr/zh-Hant/ca-gregorian.json';
  let body = raw;
  let contentType = 'application/json; charset=utf-8';

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(body, { status: 200, headers: { 'content-type': contentType } }));

  const run = async () => {
    const res = await callTool(
      inspectDef,
      inspectDef.input.parse({ url, engine: 'local', schema: strictNestedSchema, maxUtf8Bytes: 6500 }),
      { fetch: { publicOnly: true } },
    );
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    return res;
  };

  const jsonRef = (await run()).structuredContent;
  assert.equal(jsonRef.extraction.status, 'complete');
  assert.equal(jsonRef.extraction.verification.matchesRequestedSchema, true);
  assert.equal(jsonRef.sourceMediaType, 'application/json');

  for (const [ct, payload, expectedMediaType] of [
    ['text/plain; charset=utf-8', raw, 'text/plain'],
    ['text/plain', raw, 'text/plain'],
    ['text/plain; charset=utf-8', bomBytes, 'text/plain'],
    ['application/problem+json; charset=utf-8', raw, 'application/problem+json'],
    ['application/geo+json', raw, 'application/geo+json'],
    ['application/ld+json', raw, 'application/ld+json'],
  ]) {
    contentType = ct;
    body = payload;
    const sc = (await run()).structuredContent;
    assert.equal(sc.extraction.status, 'complete', ct);
    assert.equal(sc.extraction.verification.matchesRequestedSchema, true, ct);
    assert.equal(sc.sourceMediaType, expectedMediaType, ct);
    assert.deepEqual(sc.fields, jsonRef.fields, ct);
    assert.deepEqual(sc.evidence, jsonRef.evidence, ct);
    for (const row of sc.evidence) {
      assert.equal(raw.slice(row.start, row.end), row.quote, `${ct} ${row.path}`);
    }
  }

  // Saved text/plain source snapshot retains exact UTF-16 coordinates and sourceUrl find.
  contentType = 'text/plain; charset=utf-8';
  body = raw;
  const plainRes = (await run()).structuredContent;
  assert.ok(plainRes.extraction.source?.id);
  const fullEv = plainRes.evidence.find(e => e.path === '/main/zh-Hant/dates/calendars/gregorian/dateFormats/full');
  const found = await callTool(
    readOutDef,
    readOutDef.input.parse({ id: plainRes.extraction.source.id, sourceUrl: url, find: 'y年M月d日 EEEE', maxUtf8Bytes: 2500 }),
    {},
  );
  assert.equal(found.isError, undefined);
  assert.equal(found.structuredContent.matches[0].matchStart, fullEv.start + 1);

  // Large (>95 KB) UTF-8 text/plain JSON with flat schema rejects duplicates and avoids prose-inside-string leakage.
  body = `{"tag":"0.14.0","dup":"a","dup":"b","notes":"missing_key: prose-decoy ${'p'.repeat(95000)}"}`;
  const flatRes = (await callTool(
    inspectDef,
    inspectDef.input.parse({
      url, engine: 'local',
      schema: {
        type: 'object',
        properties: { tag: { type: 'string' }, dup: { type: 'string' }, missing_key: { type: 'string' } },
        required: ['tag', 'dup', 'missing_key'],
      },
      maxUtf8Bytes: 6500,
    }),
    { fetch: { publicOnly: true } },
  )).structuredContent;
  assert.deepEqual(flatRes.fields, { tag: '0.14.0' });
  assert.equal(flatRes.extraction.status, 'partial');
  assert.deepEqual(flatRes.extraction.verification.missing, ['dup', 'missing_key']);
});

test('non-JSON text/plain, non-UTF-8 charsets, non-plain media types, partial/lossy/invisible-char payloads, and fetch/raw stay unaffected', async t => {
  const url = 'https://raw.example.org/doc.txt';
  let status = 200;
  let headers = { 'content-type': 'text/plain; charset=utf-8' };
  let payload = '';

  t.mock.method(globalThis, 'fetch', async () => new Response(payload, { status, headers }));

  const runInspect = async schema => {
    const res = await callTool(
      inspectDef,
      inspectDef.input.parse({ url, engine: 'local', schema, maxUtf8Bytes: 6500 }),
      { fetch: { publicOnly: true } },
    );
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    return res;
  };

  // 1. Ordinary non-JSON text/plain prose still extracts key:value cleanly.
  payload = 'Name: Alice\nCount: 42\n';
  const prose = (await runInspect({
    type: 'object',
    properties: { Name: { type: 'string' }, Count: { type: 'integer' } },
    required: ['Name', 'Count'],
  })).structuredContent;
  assert.equal(prose.extraction.status, 'complete');
  assert.deepEqual(prose.fields, { Name: 'Alice', Count: 42 });

  // 2. Non-whole JSON text/plain (NDJSON, JSONC, truncated, >256 KiB, depth>64, primitive, embedded \uFEFF) stays off projectDirectJSON.
  const nestedObjSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['a'],
    properties: { a: { type: 'object', additionalProperties: false, required: ['b'], properties: { b: { type: 'string' } } } },
  };
  for (const bad of [
    '{"a":{"b":"ok"}}\n{"a":{"b":"second"}}',
    '/* comment */ {"a":{"b":"ok"}}',
    '{"a":{"b":"ok"}',
    '{not-json prose line',
    `{"a":{"b":"ok"},"pad":"${'x'.repeat(270000)}"}`,
    `{"a":{"b":"ok"},"deep":${'['.repeat(64)}1${']'.repeat(64)}}`,
    '"just a string"',
    '{"a":{"b":"\uFEFFhidden","extra":1}}',
  ]) {
    payload = bad;
    const sc = (await runInspect(nestedObjSchema)).structuredContent;
    assert.deepEqual(sc.fields, {}, bad.slice(0, 40));
    assert.equal(sc.extraction.status, 'partial', bad.slice(0, 40));
  }

  // 3. Mislabelled ISO-8859-1 / Windows-1252 text/plain carrying UTF-8 bytes must NOT certify mojibake via wholeJSON.
  headers = { 'content-type': 'text/plain; charset=iso-8859-1' };
  payload = Buffer.from('{"a":{"b":"café","extra":1}}', 'utf8');
  const mislabelled = (await runInspect(nestedObjSchema)).structuredContent;
  assert.deepEqual(mislabelled.fields, {});
  assert.equal(mislabelled.extraction.status, 'partial');

  // 4. Non-text/plain & non-JSON media types (text/html, text/markdown, text/csv, text/javascript) do not trigger wholeJSON.
  for (const ct of ['text/html; charset=utf-8', 'text/markdown; charset=utf-8', 'text/csv; charset=utf-8', 'text/javascript; charset=utf-8']) {
    headers = { 'content-type': ct };
    payload = '{"a":{"b":"ok","extra":1}}';
    const sc = (await runInspect(nestedObjSchema)).structuredContent;
    assert.deepEqual(sc.fields, {}, ct);
    assert.equal(sc.extraction.status, 'partial', ct);
  }

  // 5. HTTP 206 partial and lossy UTF-8 text/plain stay unavailable (never certified).
  headers = { 'content-type': 'text/plain; charset=utf-8', 'content-range': 'bytes 0-17/100' };
  status = 206;
  payload = '{"a":{"b":"ok"}}  ';
  const partial = (await runInspect(nestedObjSchema)).structuredContent;
  assert.equal(partial.extraction.status, 'unavailable');
  assert.equal(partial.extraction.reason, 'partial_response');

  status = 200;
  headers = { 'content-type': 'text/plain' };
  payload = Buffer.concat([Buffer.from('{"a":{"b":"'), Buffer.from([0x8c, 0x87]), Buffer.from('"}}')]);
  const lossy = (await runInspect(nestedObjSchema)).structuredContent;
  assert.equal(lossy.extraction.status, 'unavailable');
  assert.equal(lossy.extraction.reason, 'lossy_decode');

  // 6. Direct fetch / format:raw remain verbatim untouched.
  headers = { 'content-type': 'text/plain; charset=utf-8' };
  payload = '{"a":{"b":"ok"}}';
  const rawFetch = await callTool(
    fetchDef,
    fetchDef.input.parse({ url, reader: 'direct', format: 'raw' }),
    { fetch: { publicOnly: true } },
  );
  assert.equal(rawFetch.structuredContent.text, payload);
});
