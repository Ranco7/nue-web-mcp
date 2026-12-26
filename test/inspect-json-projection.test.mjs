import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explicitJsonPlan } from '../lib/direct-json-projection.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const inspectDef = full.find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://api.example.org/works/10.1038/nature14539';

async function inspect(args) {
  const res = await callTool(inspectDef, inspectDef.input.parse({ url, engine: 'local', ...args }), { fetch: { publicOnly: true } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  return res;
}

function crossrefLikeJson() {
  const references = Array.from({ length: 103 }, (_, i) => ({
    key: `ref${i + 1}`,
    DOI: `10.1000/ref-${i + 1}`,
    unstructured: 'Unrequested bibliographic reference entry padding. '.repeat(6),
  }));
  return JSON.stringify({
    status: 'ok',
    'message-type': 'work',
    'message-version': '1.0.0',
    message: {
      DOI: '10.1038/nature14539',
      title: ['Deep learning'],
      'published-print': { 'date-parts': [[2015, 5, 28]] },
      'published-online': { 'date-parts': [[2015, 5, 27]] },
      published: { 'date-parts': [[2015, 5, 27]] },
      author: [
        { given: 'Yann', family: 'LeCun', sequence: 'first', affiliation: [], role: [{ role: 'author' }] },
        { given: 'Yoshua', family: 'Bengio', sequence: 'additional', affiliation: [] },
        { given: 'Geoffrey', family: 'Hinton', sequence: 'additional', affiliation: [] },
      ],
      resource: { primary: { URL: 'https://www.nature.com/articles/nature14539' } },
      reference: references,
    },
  });
}

test('projects nested objects and typed arrays with leaf evidence inline under tight budgets (with and without additionalProperties:false)', async t => {
  const raw = crossrefLikeJson();
  assert.ok(raw.length > 35000);
  t.mock.method(globalThis, 'fetch', async () => new Response(raw, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));

  const dateSchema = ap => ({
    type: 'object',
    properties: { 'date-parts': { type: 'array', items: { type: 'array', items: { type: 'integer' } } } },
    required: ['date-parts'],
    ...(ap !== undefined ? { additionalProperties: ap } : {}),
  });
  const makeSchema = ap => ({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      message: {
        type: 'object',
        properties: {
          DOI: { type: 'string' },
          title: { type: 'array', items: { type: 'string' } },
          'published-print': dateSchema(ap),
          'published-online': dateSchema(ap),
          published: dateSchema(ap),
          author: {
            type: 'array',
            items: {
              type: 'object',
              properties: { given: { type: 'string' }, family: { type: 'string' } },
              required: ['given', 'family'],
              ...(ap !== undefined ? { additionalProperties: ap } : {}),
            },
          },
        },
        required: ['DOI', 'title', 'published-print', 'published-online', 'published', 'author'],
        ...(ap !== undefined ? { additionalProperties: ap } : {}),
      },
    },
    required: ['message'],
    ...(ap !== undefined ? { additionalProperties: ap } : {}),
  });

  for (const ap of [undefined, false]) {
    const res = await inspect({ schema: makeSchema(ap), maxUtf8Bytes: 4500 });
    assert.ok(Buffer.byteLength(res.content[0].text) <= 4500);
    const sc = res.structuredContent;
    assert.equal(sc.extraction.status, 'complete');
    assert.equal(sc.extraction.verification.matchesRequestedSchema, true);
    assert.deepEqual(sc.fields, {
      message: {
        DOI: '10.1038/nature14539',
        title: ['Deep learning'],
        'published-print': { 'date-parts': [[2015, 5, 28]] },
        'published-online': { 'date-parts': [[2015, 5, 27]] },
        published: { 'date-parts': [[2015, 5, 27]] },
        author: [
          { given: 'Yann', family: 'LeCun' },
          { given: 'Yoshua', family: 'Bengio' },
          { given: 'Geoffrey', family: 'Hinton' },
        ],
      },
    });
    assert.equal(sc.evidence.length, 17);
    for (const row of sc.evidence) {
      assert.equal(raw.slice(row.start, row.end), row.quote, row.path);
    }
    assert.equal(sc.evidence.find(e => e.path === '/message/DOI')?.quote, '"10.1038/nature14539"');
    assert.equal(sc.evidence.find(e => e.path === '/message/title/0')?.quote, '"Deep learning"');
    assert.equal(sc.evidence.find(e => e.path === '/message/published-print/date-parts/0/2')?.quote, '28');
    assert.equal(sc.evidence.find(e => e.path === '/message/author/2/family')?.quote, '"Hinton"');
  }

  // Mixing projected fields with an open compound `{ type: 'object' }` retains the compound whole.
  const mixed = await inspect({
    schema: {
      type: 'object',
      properties: {
        message: {
          type: 'object',
          properties: { DOI: { type: 'string' }, resource: { type: 'object' } },
          required: ['DOI', 'resource'],
        },
      },
      required: ['message'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(mixed.structuredContent.extraction.status, 'complete');
  assert.deepEqual(mixed.structuredContent.fields, {
    message: { DOI: '10.1038/nature14539', resource: { primary: { URL: 'https://www.nature.com/articles/nature14539' } } },
  });
  const resEv = mixed.structuredContent.evidence.find(e => e.path === '/message/resource');
  assert.equal(raw.slice(resEv.start, resEv.end), resEv.quote);
});

test('enforces atomic arrays, empty arrays/objects, leaf constraints, unknown format abstention, evidence caps, and strict fallbacks', async t => {
  let payload = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(payload, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));

  // 1. Atomic array rejection: never silently shifts indices on bad item, duplicate key, or strict-AP zero-match item.
  const authorSchema = ap => ({
    type: 'object',
    properties: {
      DOI: { type: 'string' },
      author: {
        type: 'array',
        items: {
          type: 'object',
          properties: { given: { type: 'string' }, family: { type: 'string' } },
          required: ['family'],
          ...(ap !== undefined ? { additionalProperties: ap } : {}),
        },
      },
    },
    required: ['DOI', 'author'],
  });
  for (const [badBody, ap] of [
    ['{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun"},{"given":"Bad","family":123}]}', undefined],
    ['{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun","family":"Dup"}]}', undefined],
    ['{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun"},{"org":"Consortium"}]}', false],
    ['{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun"},"not-an-object"]}', undefined],
  ]) {
    payload = badBody;
    const r = await inspect({ schema: authorSchema(ap), maxUtf8Bytes: 4500 });
    assert.deepEqual(r.structuredContent.fields, { DOI: '10.1/a' }, badBody);
    assert.equal(r.structuredContent.extraction.status, 'partial', badBody);
    assert.deepEqual(r.structuredContent.extraction.verification.withheld, [{ path: '/author', section: 1, reason: 'unverified' }]);
  }

  // Open schema with missing required item property preserves array indices via compound fallback and reports partial.
  payload = '{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun"},{"org":"Consortium"}]}';
  const sparseMissingReq = await inspect({ schema: authorSchema(undefined), maxUtf8Bytes: 4500 });
  assert.equal(sparseMissingReq.structuredContent.fields.author.length, 2);
  assert.equal(sparseMissingReq.structuredContent.extraction.verification.matchesRequestedSchema, false);
  assert.equal(sparseMissingReq.structuredContent.extraction.status, 'partial');

  // Partial item that still has a verified property keeps index parity and fails required honestly.
  payload = '{"DOI":"10.1/a","author":[{"given":"Yann","family":"LeCun"},{"given":"OnlyGiven"}]}';
  const missingReq = await inspect({ schema: authorSchema(undefined), maxUtf8Bytes: 4500 });
  assert.deepEqual(missingReq.structuredContent.fields, {
    DOI: '10.1/a',
    author: [{ given: 'Yann', family: 'LeCun' }, { given: 'OnlyGiven' }],
  });
  assert.equal(missingReq.structuredContent.extraction.verification.matchesRequestedSchema, false);
  assert.equal(missingReq.structuredContent.extraction.status, 'partial');

  // 1b. Sparse optional-property arrays (Crossref reference pattern: 37 w/ DOI, 66 w/o DOI):
  //     open schema falls back to verified whole-array compound preserving order/completeness;
  //     strict additionalProperties:false conservatively withholds without fabricating `{}` or shifting indices;
  //     duplicate/bad-type/lossy items inside sparse arrays are ALWAYS rejected.
  const sparseRefs = Array.from({ length: 10 }, (_, i) => i % 3 === 1
    ? { key: `CR${i}`, DOI: `10.1000/r${i}`, note: 'cited' }
    : { key: `CR${i}`, author: `Author ${i}`, year: 2015 });
  payload = JSON.stringify({ message: { DOI: '10.1038/nature14539', reference: sparseRefs, ignored: 'x'.repeat(2000) } });
  const sparseRefSchema = ap => ({
    type: 'object',
    properties: {
      message: {
        type: 'object',
        properties: {
          DOI: { type: 'string' },
          reference: {
            type: 'array',
            items: {
              type: 'object',
              properties: { DOI: { type: 'string' } },
              ...(ap !== undefined ? { additionalProperties: ap } : {}),
            },
          },
        },
        required: ['DOI', 'reference'],
      },
    },
    required: ['message'],
  });
  const openSparse = await inspect({ schema: sparseRefSchema(undefined), maxOutputChars: 20000, maxUtf8Bytes: 20000 });
  assert.equal(openSparse.structuredContent.extraction.status, 'complete');
  assert.equal(openSparse.structuredContent.extraction.verification.matchesRequestedSchema, true);
  assert.equal(openSparse.structuredContent.fields.message.DOI, '10.1038/nature14539');
  assert.equal(openSparse.structuredContent.fields.message.reference.length, 10);
  assert.equal(openSparse.structuredContent.fields.message.reference.filter(r => r.DOI).length, 3);
  assert.equal(openSparse.structuredContent.fields.message.ignored, undefined);
  const refEv = openSparse.structuredContent.evidence.find(e => e.path === '/message/reference');
  assert.equal(payload.slice(refEv.start, refEv.end), refEv.quote);

  const strictSparse = await inspect({ schema: sparseRefSchema(false), maxOutputChars: 20000, maxUtf8Bytes: 20000 });
  assert.equal(strictSparse.structuredContent.extraction.status, 'partial');
  assert.deepEqual(strictSparse.structuredContent.fields, { message: { DOI: '10.1038/nature14539' } });
  assert.deepEqual(strictSparse.structuredContent.extraction.verification.withheld, [{ path: '/message/reference', section: 1, reason: 'unverified' }]);

  for (const badSparse of [
    '{"message":{"DOI":"10.1/a","reference":[{"key":"CR0"},{"key":"CR1","DOI":123}]}}',
    '{"message":{"DOI":"10.1/a","reference":[{"key":"CR0"},{"key":"CR1","extra":1,"extra":2}]}}',
    '{"message":{"DOI":"10.1/a","reference":[{"key":"CR0","ts":1610833757080706620},{"DOI":"10.1/b"}]}}',
  ]) {
    payload = badSparse;
    const r = await inspect({ schema: sparseRefSchema(undefined), maxUtf8Bytes: 4500 });
    assert.equal(r.structuredContent.extraction.status, 'partial', badSparse);
    assert.deepEqual(r.structuredContent.fields, { message: { DOI: '10.1/a' } }, badSparse);
    assert.deepEqual(r.structuredContent.extraction.verification.withheld, [{ path: '/message/reference', section: 1, reason: 'unverified' }]);
  }

  // Required open nested non-array sparse object falls back to compound; optional nested sparse object stays omitted.
  payload = '{"message":{"DOI":"10.1/a","journal-issue":{"issue":"7553"},"extra-blob":{"pad":"' + 'z'.repeat(8000) + '"}}}';
  const nestedSparse = await inspect({
    schema: {
      type: 'object',
      properties: {
        message: {
          type: 'object',
          properties: {
            DOI: { type: 'string' },
            'journal-issue': { type: 'object', properties: { 'published-online': { type: 'string' } } },
            'extra-blob': { type: 'object', properties: { note: { type: 'string' } } },
          },
          required: ['DOI', 'journal-issue'],
        },
      },
      required: ['message'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(nestedSparse.structuredContent.extraction.status, 'complete');
  assert.deepEqual(nestedSparse.structuredContent.fields, { message: { DOI: '10.1/a', 'journal-issue': { issue: '7553' } } });

  // 2D nested array with sparse inner element switches uniformly at the outer array.
  payload = '{"matrix":[[{"DOI":"10.1/a"}],[{"key":"CR1"}]]}';
  const sparse2d = await inspect({
    schema: {
      type: 'object',
      properties: {
        matrix: { type: 'array', items: { type: 'array', items: { type: 'object', properties: { DOI: { type: 'string' } } } } },
      },
      required: ['matrix'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(sparse2d.structuredContent.extraction.status, 'complete');
  assert.deepEqual(sparse2d.structuredContent.fields, { matrix: [[{ DOI: '10.1/a' }], [{ key: 'CR1' }]] });
  assert.deepEqual(sparse2d.structuredContent.evidence.map(e => e.path), ['/matrix']);

  // Required sparse nested object inside open array items collapses uniformly at the array (no mixed raw vs projected shapes).
  payload = '{"items":[{"meta":{"other":1}},{"meta":{"x":"hi","other":2}}]}';
  const nestedInArrOpen = await inspect({
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { meta: { type: 'object', properties: { x: { type: 'string' } } } },
            required: ['meta'],
          },
        },
      },
      required: ['items'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(nestedInArrOpen.structuredContent.extraction.status, 'complete');
  assert.deepEqual(nestedInArrOpen.structuredContent.fields, { items: [{ meta: { other: 1 } }, { meta: { x: 'hi', other: 2 } }] });
  assert.deepEqual(nestedInArrOpen.structuredContent.evidence.map(e => e.path), ['/items']);

  // Strict array item with open required sparse child still strips the item's extra key while keeping the open child.
  payload = '{"items":[{"unused":9,"meta":{"other":1}},{"unused":8,"meta":{"x":"hi","other":2}}]}';
  const nestedInArrStrictParent = await inspect({
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { meta: { type: 'object', properties: { x: { type: 'string' } } } },
            required: ['meta'],
          },
        },
      },
      required: ['items'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(nestedInArrStrictParent.structuredContent.extraction.status, 'complete');
  assert.deepEqual(nestedInArrStrictParent.structuredContent.fields, { items: [{ meta: { other: 1 } }, { meta: { x: 'hi' } }] });

  // 2. Empty arrays `[]` and minItems/maxItems validation.
  payload = '{"message":{"tags":[],"emptyObj":{}}}';
  const emptyOk = await inspect({
    schema: {
      type: 'object',
      properties: {
        message: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            emptyObj: { type: 'object', properties: { note: { type: 'string' } } },
          },
          required: ['tags', 'emptyObj'],
        },
      },
      required: ['message'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.equal(emptyOk.structuredContent.extraction.status, 'complete');
  assert.deepEqual(emptyOk.structuredContent.fields, { message: { tags: [], emptyObj: {} } });
  assert.equal(emptyOk.structuredContent.evidence.find(e => e.path === '/message/tags')?.quote, '[]');
  assert.equal(emptyOk.structuredContent.evidence.find(e => e.path === '/message/emptyObj')?.quote, '{}');

  const minFail = await inspect({
    schema: {
      type: 'object',
      properties: { message: { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' }, minItems: 1 } } } },
    },
    maxUtf8Bytes: 4500,
  });
  assert.deepEqual(minFail.structuredContent.fields, { message: { tags: [] } });
  assert.equal(minFail.structuredContent.extraction.verification.matchesRequestedSchema, false);
  assert.equal(minFail.structuredContent.extraction.status, 'partial');

  // 3. Large scalar leaves (e.g. 31 KB release changelog alongside projected assets array) are NEVER dropped by an internal
  //    leaf quote cap; outer output budgeting handles inline vs archive cleanly.
  const longBody = 'Release changelog line with details.\n'.repeat(850); // ~31,450 chars
  const assets42 = Array.from({ length: 42 }, (_, i) => ({
    name: `uv-${i}.tar.gz`,
    size: 10000 + i,
    browser_download_url: `https://example.org/dl/uv-${i}.tar.gz`,
    extra_noise: 'n'.repeat(1200),
  }));
  payload = JSON.stringify({ tag_name: '0.14.0', body: longBody, assets: assets42 });
  assert.ok(payload.length > 85000);
  const uvRes = await inspect({
    schema: {
      type: 'object',
      properties: {
        tag_name: { type: 'string' },
        body: { type: 'string' },
        assets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              size: { type: 'integer' },
              browser_download_url: { type: 'string' },
            },
            required: ['name', 'size', 'browser_download_url'],
          },
        },
      },
      required: ['tag_name', 'body', 'assets'],
    },
    maxChars: 4000,
    maxOutputChars: 450000,
    maxUtf8Bytes: 450000,
  });
  assert.equal(uvRes.structuredContent.extraction.status, 'complete');
  assert.equal(uvRes.structuredContent.fields.body, longBody);
  assert.equal(uvRes.structuredContent.fields.assets.length, 42);
  assert.deepEqual(Object.keys(uvRes.structuredContent.fields.assets[0]), ['name', 'size', 'browser_download_url']);
  const bodyEv = uvRes.structuredContent.evidence.find(e => e.path === '/body');
  assert.equal(payload.slice(bodyEv.start, bodyEv.end), bodyEv.quote);

  // Leaf constraints: nullable primitive types, Unicode code-point minLength, and unknown format abstention + type check.
  const longTitle = 'A'.repeat(1200);
  payload = JSON.stringify({
    message: {
      title: [longTitle],
      URL: 'https://doi.org/10.1038/nature14539',
      subtitle: null,
      code: '🚀x',
      badUrlType: 42,
    },
  });
  const longRes = await inspect({
    schema: {
      type: 'object',
      properties: {
        message: {
          type: 'object',
          properties: {
            title: { type: 'array', items: { type: 'string', minLength: 1000 } },
            subtitle: { type: ['string', 'null'] },
            code: { type: 'string', minLength: 2, maxLength: 2 },
          },
          required: ['title', 'subtitle', 'code'],
        },
      },
      required: ['message'],
    },
    maxUtf8Bytes: 6000,
  });
  assert.equal(longRes.structuredContent.extraction.status, 'complete');
  assert.equal(longRes.structuredContent.fields.message.title[0].length, 1200);
  assert.equal(longRes.structuredContent.fields.message.subtitle, null);

  // Unknown format ("uri"): projects cleanly but stays honestly schemaUnverified/partial, and still enforces type!
  const uriRes = await inspect({
    schema: {
      type: 'object',
      properties: {
        message: {
          type: 'object',
          properties: {
            URL: { type: 'string', format: 'uri' },
            badUrlType: { type: 'string', format: 'uri' },
          },
        },
      },
    },
    maxUtf8Bytes: 4500,
  });
  assert.deepEqual(uriRes.structuredContent.fields, { message: { URL: 'https://doi.org/10.1038/nature14539' } });
  assert.equal(uriRes.structuredContent.extraction.status, 'partial');
  assert.equal(uriRes.structuredContent.extraction.verification.matchesRequestedSchema, undefined);
  assert.deepEqual(uriRes.structuredContent.extraction.verification.withheld, [{ path: '/message/badUrlType', section: 1, reason: 'unverified' }]);

  // 4. Leaf-evidence cap (> 512 elements): open/scalar array falls back to verified compound (no `#141` data loss);
  //    strict additionalProperties:false object array with extra keys is conservatively withheld without silent truncation.
  payload = JSON.stringify({ DOI: '10.1/big', nums: Array.from({ length: 600 }, (_, i) => i) });
  const bigScalar = await inspect({
    schema: {
      type: 'object',
      properties: { DOI: { type: 'string' }, nums: { type: 'array', items: { type: 'integer' } } },
      required: ['DOI', 'nums'],
    },
    maxOutputChars: 20000,
    maxUtf8Bytes: 20000,
  });
  assert.equal(bigScalar.structuredContent.extraction.status, 'complete');
  assert.equal(bigScalar.structuredContent.fields.nums.length, 600);
  assert.deepEqual(bigScalar.structuredContent.evidence.map(e => e.path), ['/DOI', '/nums']);

  payload = JSON.stringify({ DOI: '10.1/big', items: Array.from({ length: 600 }, (_, i) => ({ id: i, extra: 1 })) });
  const strictCapped = await inspect({
    schema: {
      type: 'object',
      properties: {
        DOI: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: false } },
      },
      required: ['DOI', 'items'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.deepEqual(strictCapped.structuredContent.fields, { DOI: '10.1/big' });
  assert.equal(strictCapped.structuredContent.extraction.status, 'partial');
  assert.deepEqual(strictCapped.structuredContent.extraction.verification.withheld, [{ path: '/items', section: 1, reason: 'unverified' }]);

  // Two 300-item sibling open arrays (300 + 300 > 512): second cleanly falls back to verified compound (300 + 1 <= 512).
  payload = JSON.stringify({ a: Array.from({ length: 300 }, (_, i) => i), b: Array.from({ length: 300 }, (_, i) => i) });
  const two300 = await inspect({
    schema: {
      type: 'object',
      properties: {
        a: { type: 'array', items: { type: 'integer' } },
        b: { type: 'array', items: { type: 'integer' } },
      },
      required: ['a', 'b'],
    },
    maxOutputChars: 30000,
    maxUtf8Bytes: 30000,
  });
  assert.equal(two300.structuredContent.extraction.status, 'complete');
  assert.equal(two300.structuredContent.fields.a.length, 300);
  assert.equal(two300.structuredContent.fields.b.length, 300);
  assert.equal(two300.structuredContent.evidence.length, 301);

  // 512-item array followed by sibling leaf must reserve 1 slot for the leaf rather than starving it.
  payload = JSON.stringify({ a: Array.from({ length: 512 }, (_, i) => i), b: 'ok' });
  const arrThenLeaf = await inspect({
    schema: {
      type: 'object',
      properties: { a: { type: 'array', items: { type: 'integer' } }, b: { type: 'string' } },
      required: ['a', 'b'],
    },
    maxOutputChars: 20000,
    maxUtf8Bytes: 20000,
  });
  assert.equal(arrThenLeaf.structuredContent.extraction.status, 'complete');
  assert.equal(arrThenLeaf.structuredContent.fields.a.length, 512);
  assert.equal(arrThenLeaf.structuredContent.fields.b, 'ok');
  assert.deepEqual(arrThenLeaf.structuredContent.evidence.map(e => e.path), ['/a', '/b']);

  // Multi-leaf object array (200 * 3 = 600 > 512) collapses uniformly to compound fallback; bad element past 512 still fails atomically.
  payload = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ a: i, b: i + 1, c: i + 2 })) });
  const multiLeafCap = await inspect({
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' }, c: { type: 'integer' } } },
        },
      },
      required: ['items'],
    },
    maxOutputChars: 30000,
    maxUtf8Bytes: 30000,
  });
  assert.equal(multiLeafCap.structuredContent.extraction.status, 'complete');
  assert.equal(multiLeafCap.structuredContent.fields.items.length, 200);
  assert.deepEqual(multiLeafCap.structuredContent.evidence.map(e => e.path), ['/items']);

  for (const badPast512 of [
    JSON.stringify({ DOI: '10.1/bad', nums: [...Array.from({ length: 512 }, (_, i) => i), 'oops'] }),
    `{"DOI":"10.1/dup","nums":[${Array.from({ length: 512 }, (_, i) => `{"id":${i}}`).join(',')},{"id":512,"id":513}]}`,
  ]) {
    payload = badPast512;
    const isObj = badPast512.includes('"id"');
    const badRes = await inspect({
      schema: {
        type: 'object',
        properties: {
          DOI: { type: 'string' },
          nums: { type: 'array', items: isObj ? { type: 'object', properties: { id: { type: 'integer' } } } : { type: 'integer' } },
        },
        required: ['DOI', 'nums'],
      },
      maxUtf8Bytes: 4500,
    });
    assert.deepEqual(badRes.structuredContent.fields, { DOI: isObj ? '10.1/dup' : '10.1/bad' });
    assert.equal(badRes.structuredContent.extraction.status, 'partial');
    assert.deepEqual(badRes.structuredContent.extraction.verification.withheld, [{ path: '/nums', section: 1, reason: 'unverified' }]);
  }

  // Duplicate 512-element key must NOT starve a valid sibling sitting between the 1st and 2nd duplicate occurrence.
  payload = `{"a":[${Array.from({ length: 512 }, (_, i) => i).join(',')}],"b":"ok","a":[1]}`;
  const dupBetween = await inspect({
    schema: {
      type: 'object',
      properties: { a: { type: 'array', items: { type: 'integer' } }, b: { type: 'string' } },
      required: ['a', 'b'],
    },
    maxUtf8Bytes: 4500,
  });
  assert.deepEqual(dupBetween.structuredContent.fields, { b: 'ok' });
  assert.equal(dupBetween.structuredContent.extraction.status, 'partial');
  assert.deepEqual(dupBetween.structuredContent.extraction.verification.withheld, [{ path: '/a', section: 1, reason: 'unverified' }]);

  // Depth >= 65 on <= 90 KB JSON must NOT bypass MAX_DIRECT_JSON_DEPTH via localExtractor fallback.
  for (const [deepBody, deepSchema] of [
    [`{"m":{"c":${'['.repeat(63)}1${']'.repeat(63)}}}`, { type: 'object', properties: { m: { type: 'object', properties: { c: { type: 'array' } } } } }],
    [`{"m":{"c":"ok"},"pad":${'['.repeat(64)}1${']'.repeat(64)}}`, { type: 'object', properties: { m: { type: 'object', properties: { c: { type: 'string' } } } } }],
  ]) {
    payload = deepBody;
    const deepRes = await inspect({ schema: deepSchema, maxUtf8Bytes: 4500 });
    assert.deepEqual(deepRes.structuredContent.fields, {}, deepBody.slice(0, 40));
    assert.equal(deepRes.structuredContent.extraction.status, 'partial', deepBody.slice(0, 40));
  }

  // 5. Unsupported schema constructs stay outside explicitJsonPlan (honest fallback, no false certification).
  for (const unsupported of [
    { type: 'object', properties: { m: { type: 'object', properties: { a: { type: 'string' } }, minProperties: 2 } } },
    { type: 'object', properties: { m: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: { type: 'number' } } } },
    { type: 'object', properties: { a: { type: 'array', items: { type: 'integer' }, uniqueItems: true } } },
    { type: 'object', properties: { a: { type: 'array', prefixItems: [{ type: 'integer' }] } } },
    { type: 'object', properties: { m: { type: 'object', properties: { a: { type: 'string' } } } }, allOf: [{ required: ['m'] }] },
    { type: 'object', properties: { m: { type: 'object', properties: { n: { type: 'number', multipleOf: 2 } } } } },
  ]) {
    assert.equal(explicitJsonPlan(unsupported), undefined, JSON.stringify(unsupported));
  }
});
