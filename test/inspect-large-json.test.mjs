import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const inspectDef = full.find(tool => tool.name === 'nue_mcp_inspect_page');
const readOutDef = full.find(tool => tool.name === 'nue_mcp_read_output');
const url = 'https://api.example.org/repos/astral-sh/uv/releases/latest';

async function inspect(args) {
  const res = await callTool(inspectDef, inspectDef.input.parse({ url, engine: 'local', ...args }), { fetch: { publicOnly: true } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  return res;
}

test('large complete native JSON > 90 KB preserves exact field coordinates across chunk boundaries, arrays, duplicates, escapes, and cache', async t => {
  const assets = Array.from({ length: 42 }, (_, i) => ({
    id: 1000 + i,
    name: `uv-asset-${i}.tar.gz`,
    html_url: `https://example.org/nested/asset-${i}`,
    tag_name: `nested-wrong-${i}`,
    notes: 'x'.repeat(1650),
  }));
  const bodyObj = {
    html_url: 'https://github.com/astral-sh/uv/releases/tag/0.14.0',
    author: { login: 'bot', html_url: 'https://github.com/bot', tag_name: 'nested-author' },
    draft: false,
    prerelease: false,
    nullable_field: null,
    zero_count: 0,
    empty_str: '',
    escaped_quote: 'a"b\\c/d\te',
    unicode_emoji: '雪🚀',
    assets,
    body: 'Release notes mentioning tag_name: fake-prose and ```json\n{"tag_name":"fake-fence"}\n``` ' + 'p'.repeat(30000),
    tag_name: '0.14.0',
    published_at: '2026-12-17T22:59:47Z',
  };
  const raw = JSON.stringify(bodyObj).replace('"0.14.0"', '"0.14\\u002e0"');
  assert.ok(raw.length > 105000, 'fixture must cross the 90000-byte section boundary');
  assert.ok(raw.lastIndexOf('"tag_name"') > 95000, 'top-level tag_name must sit beyond the 90000-byte boundary');

  t.mock.method(globalThis, 'fetch', async () => new Response(raw, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  }));

  const scalarSchema = {
    type: 'object',
    properties: {
      tag_name: { type: 'string' },
      published_at: { type: 'string', format: 'date-time' },
      prerelease: { type: 'boolean' },
      draft: { type: 'boolean' },
      html_url: { type: 'string' },
      nullable_field: { type: 'null' },
      zero_count: { type: 'integer' },
      empty_str: { type: 'string' },
      escaped_quote: { type: 'string' },
      unicode_emoji: { type: 'string' },
    },
    required: ['tag_name', 'published_at', 'prerelease', 'draft', 'html_url', 'nullable_field', 'zero_count', 'empty_str', 'escaped_quote', 'unicode_emoji'],
  };

  // 1. Tight consumer budget (6500B / 4000c) returns all requested scalars inline with exact source coordinates.
  const res = await inspect({ schema: scalarSchema, maxChars: 4000, maxUtf8Bytes: 6500 });
  assert.ok(Buffer.byteLength(res.content[0].text) <= 6500);
  const sc = res.structuredContent;
  assert.equal(sc.extraction.status, 'complete');
  assert.equal(sc.extraction.totalSections, 1);
  assert.deepEqual(sc.fields, {
    tag_name: '0.14.0',
    published_at: '2026-12-17T22:59:47Z',
    prerelease: false,
    draft: false,
    html_url: 'https://github.com/astral-sh/uv/releases/tag/0.14.0',
    nullable_field: null,
    zero_count: 0,
    empty_str: '',
    escaped_quote: 'a"b\\c/d\te',
    unicode_emoji: '雪🚀',
  });
  // Distinct offsets for duplicate primitive values (draft: false vs prerelease: false) and exact verbatim escapes.
  const byPath = new Map(sc.evidence.map(row => [row.path, row]));
  for (const row of sc.evidence) {
    assert.equal(raw.slice(row.start, row.end), row.quote, row.path);
  }
  assert.notEqual(byPath.get('/draft').start, byPath.get('/prerelease').start);
  assert.equal(byPath.get('/tag_name').quote, '"0.14\\u002e0"');
  assert.ok(byPath.get('/tag_name').start > 95000);
  assert.equal(byPath.get('/html_url').quote, '"https://github.com/astral-sh/uv/releases/tag/0.14.0"');

  // Saved source cache returns exact raw slice at the cited UTF-16 offset without a second fetch.
  assert.ok(sc.extraction.source?.id);
  const tagEv = byPath.get('/tag_name');
  const sliceRes = await callTool(readOutDef, readOutDef.input.parse({
    id: sc.extraction.source.id, offset: tagEv.start, maxOutputChars: 100,
  }), {});
  assert.ok(sliceRes.structuredContent.text.startsWith(tagEv.quote));

  // 2. Typed assets array projects only requested `{ name }` properties with leaf coordinates (fitting inline in 6500B).
  const withAssetsSchema = {
    type: 'object',
    properties: {
      tag_name: { type: 'string' },
      published_at: { type: 'string', format: 'date-time' },
      prerelease: { type: 'boolean' },
      draft: { type: 'boolean' },
      html_url: { type: 'string' },
      assets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } },
    },
    required: ['tag_name', 'published_at', 'prerelease', 'draft', 'html_url', 'assets'],
  };
  const withAssets = await inspect({ schema: withAssetsSchema, maxChars: 4000, maxUtf8Bytes: 6500 });
  assert.ok(Buffer.byteLength(withAssets.content[0].text) <= 6500);
  assert.equal(withAssets.structuredContent.extraction.status, 'complete');
  assert.equal(withAssets.structuredContent.fields.tag_name, '0.14.0');
  assert.equal(withAssets.structuredContent.fields.assets.length, 42);
  assert.deepEqual(Object.keys(withAssets.structuredContent.fields.assets[0]), ['name']);
  assert.equal(withAssets.structuredContent.fields.assets[0].name, 'uv-asset-0.tar.gz');
  assert.equal(withAssets.structuredContent.fields.assets[41].name, 'uv-asset-41.tar.gz');

  // Full budget returns all 6 projected fields and all 47 exact leaf evidence pointers.
  const fullAssets = await inspect({ schema: withAssetsSchema, maxChars: 4000, maxOutputChars: 200000, maxUtf8Bytes: 200000 });
  assert.equal(fullAssets.structuredContent.extraction.status, 'complete');
  assert.equal(fullAssets.structuredContent.fields.assets.length, 42);
  assert.equal(fullAssets.structuredContent.evidence.length, 47);
  for (const row of fullAssets.structuredContent.evidence) {
    assert.equal(raw.slice(row.start, row.end), row.quote, row.path);
  }
  assert.equal(fullAssets.structuredContent.evidence.find(row => row.path === '/assets/0/name')?.quote, '"uv-asset-0.tar.gz"');
  assert.equal(fullAssets.structuredContent.evidence.find(row => row.path === '/assets/41/name')?.quote, '"uv-asset-41.tar.gz"');

  // 3. Open compound `{ type: 'array' }` (no `items`) retains full unprojected compound objects + single `/assets` quote.
  const openCompoundSchema = {
    ...withAssetsSchema,
    properties: { ...withAssetsSchema.properties, assets: { type: 'array' } },
  };
  const compoundClipped = await inspect({ schema: openCompoundSchema, maxChars: 4000, maxUtf8Bytes: 6500 });
  assert.ok(Buffer.byteLength(compoundClipped.content[0].text) <= 6500);
  assert.equal(compoundClipped.structuredContent.extraction.status, 'complete');
  assert.ok(compoundClipped.structuredContent.continuation?.id);
  let archivedJson = '';
  for (let offset = 0; ; ) {
    const chunk = await callTool(readOutDef, readOutDef.input.parse({
      id: compoundClipped.structuredContent.continuation.id, offset, maxOutputChars: 80000, maxUtf8Bytes: 100000,
    }), {});
    archivedJson += chunk.structuredContent.text;
    if (chunk.structuredContent.nextOffset === undefined) break;
    offset = chunk.structuredContent.nextOffset;
  }
  const archived = JSON.parse(archivedJson);
  assert.equal(archived.fields.assets.length, 42);
  assert.equal(archived.fields.assets[0].id, 1000);
  assert.equal(archived.evidence.length, 6);
  const assetsEv = archived.evidence.find(row => row.path === '/assets');
  assert.equal(raw.slice(assetsEv.start, assetsEv.end), assetsEv.quote);
});

test('large native JSON rejects duplicate sibling keys, resists prose-inside-string leakage, and falls back honestly on malformed/partial JSON', async t => {
  let payload = '';
  let status = 200;
  let headers = { 'content-type': 'application/json; charset=utf-8' };
  t.mock.method(globalThis, 'fetch', async () => new Response(payload, { status, headers }));

  // 1. Duplicate top-level sibling key is withheld; non-duplicate sibling still succeeds; nested/prose decoy is never borrowed.
  payload = `{"tag_name":"0.13.0","tag_name":"0.14.0","draft":false,"nested":{"only_nested":"bad"},"notes":"only_nested: prose-decoy ${'z'.repeat(95000)}"}`;
  const dupRes = await inspect({
    schema: {
      type: 'object',
      properties: { tag_name: { type: 'string' }, draft: { type: 'boolean' }, only_nested: { type: 'string' } },
      required: ['tag_name', 'draft', 'only_nested'],
    },
    maxChars: 4000,
    maxUtf8Bytes: 6500,
  });
  assert.deepEqual(dupRes.structuredContent.fields, { draft: false });
  assert.equal(dupRes.structuredContent.extraction.status, 'partial');
  assert.deepEqual(dupRes.structuredContent.extraction.verification.missing, ['tag_name', 'only_nested']);

  // 2. Escaped key names and JSON Pointer special chars (~ and /) respect the depth<=64 guard (64 accepted, 65 rejected).
  payload = `{"tag\\u005fname":"0.14.0","a/b~c":"slash-tilde","deep":${'['.repeat(63)}1${']'.repeat(63)},"pad":"${'y'.repeat(95000)}"}`;
  const escRes = await inspect({
    schema: {
      type: 'object',
      properties: { tag_name: { type: 'string' }, 'a/b~c': { type: 'string' } },
      required: ['tag_name', 'a/b~c'],
    },
    maxChars: 4000,
    maxUtf8Bytes: 6500,
  });
  assert.equal(escRes.structuredContent.extraction.status, 'complete');
  assert.deepEqual(escRes.structuredContent.fields, { tag_name: '0.14.0', 'a/b~c': 'slash-tilde' });
  for (const row of escRes.structuredContent.evidence) {
    assert.equal(payload.slice(row.start, row.end), row.quote, row.path);
  }

  payload = `{"tag_name":"0.14.0","deep":${'['.repeat(64)}1${']'.repeat(64)},"pad":"${'y'.repeat(95000)}"}`;
  const deep65 = await inspect({
    schema: { type: 'object', properties: { tag_name: { type: 'string' } }, required: ['tag_name'] },
    maxChars: 4000,
    maxUtf8Bytes: 6500,
  });
  assert.equal(deep65.structuredContent.extraction.status, 'partial');
  assert.deepEqual(deep65.structuredContent.fields, {});
  assert.equal(deep65.structuredContent.extraction.totalSections, 2);

  // 3. Compound arrays/objects and root schemas reject duplicate keys at any depth (including escaped keys) while keeping independent scalars.
  for (const dupAssets of [
    `{"tag_name":"0.14.0","assets":[{"name":"alpha","name":"beta"}],"pad":"${'x'.repeat(95000)}"}`,
    `{"tag_name":"0.14.0","assets":[{"name":"alpha","na\\u006de":"beta"}],"pad":"${'x'.repeat(95000)}"}`,
  ]) {
    payload = dupAssets;
    const dupArr = await inspect({
      schema: {
        type: 'object',
        properties: {
          tag_name: { type: 'string' },
          assets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } },
        },
        required: ['tag_name', 'assets'],
      },
      maxChars: 4000,
      maxUtf8Bytes: 6500,
    });
    assert.deepEqual(dupArr.structuredContent.fields, { tag_name: '0.14.0' });
    assert.equal(dupArr.structuredContent.extraction.status, 'partial');
    assert.deepEqual(dupArr.structuredContent.extraction.verification.withheld, [{ path: '/assets', section: 1, reason: 'unverified' }]);
  }

  // >300 KB nested object schema must not bypass projectDirectJSON's 256 KiB guard.
  payload = `{"nested":{"name":"alpha","name":"beta"},"pad":"${'x'.repeat(300000)}"}`;
  const over256k = await inspect({
    schema: {
      type: 'object',
      properties: { nested: { type: 'object', properties: { name: { type: 'string' } } } },
      required: ['nested'],
    },
    maxChars: 4000,
    maxUtf8Bytes: 6500,
  });
  assert.deepEqual(over256k.structuredContent.fields, {});
  assert.equal(over256k.structuredContent.extraction.status, 'partial');
  assert.ok(over256k.structuredContent.extraction.totalSections > 1);

  // Root schemas without properties must reject duplicate keys in root object or root array (small inline and >95 KB).
  for (const [rootBody, rootSchema, expectInline] of [
    [`{"name":"alpha","name":"beta"}`, { type: 'object' }, true],
    [`[{"name":"alpha","name":"beta"}]`, { type: 'array' }, true],
    [`{"name":"alpha","name":"beta","pad":"${'x'.repeat(95000)}"}`, { type: 'object' }, false],
    [`[{"name":"alpha","name":"beta"},{"pad":"${'x'.repeat(95000)}"}]`, { type: 'array' }, false],
  ]) {
    payload = rootBody;
    const rootDup = await inspect({ schema: rootSchema, maxChars: 4000, maxUtf8Bytes: 6500 });
    assert.equal(rootDup.structuredContent.extraction.status, 'partial');
    assert.deepEqual(rootDup.structuredContent.evidence, []);
    assert.ok(!rootDup.structuredContent.fields || Object.keys(rootDup.structuredContent.fields).length === 0);
    if (expectInline) assert.equal(rootDup.structuredContent.unverifiedEvidence[0].path, '');
    else assert.ok(rootDup.structuredContent.continuation?.id);
  }

  // 4. Truncated / malformed / non-RFC-8259 whitespace >90 KB application/json falls back without crashing or fabricating fields.
  for (const bad of [
    `{"tag_name":"0.14.0","pad":"${'x'.repeat(95000)}"`,
    `\u00A0{"tag_name":"0.14.0","pad":"${'x'.repeat(95000)}"}`,
  ]) {
    payload = bad;
    const malformed = await inspect({
      schema: { type: 'object', properties: { tag_name: { type: 'string' } }, required: ['tag_name'] },
      maxChars: 4000,
      maxUtf8Bytes: 6500,
    });
    assert.equal(malformed.structuredContent.extraction.status, 'partial');
    assert.deepEqual(malformed.structuredContent.fields, {});
    assert.equal(malformed.structuredContent.extraction.totalSections, 2);
  }

  // 4. HTTP 206 partial application/json stays on the honest partial_response observation path.
  payload = `{"tag_name":"0.14.0"}`;
  status = 206;
  headers = { 'content-type': 'application/json; charset=utf-8', 'content-range': 'bytes 0-20/105559' };
  const partialRes = await inspect({
    schema: { type: 'object', properties: { tag_name: { type: 'string' } }, required: ['tag_name'] },
    maxChars: 4000,
    maxUtf8Bytes: 6500,
  });
  assert.equal(partialRes.structuredContent.extraction.status, 'unavailable');
  assert.equal(partialRes.structuredContent.extraction.reason, 'partial_response');
});
