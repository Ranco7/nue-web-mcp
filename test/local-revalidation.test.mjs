import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const inspect = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://example.org/article';
const reading = (body, tag, mime = 'text/plain') => new Response(body, {
  headers: { etag: tag, 'content-type': mime },
});
const invoke = args => callTool(inspect, { url, engine: 'local', ...args });

test('a local validator survives clipping and revalidates without a response body', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (target, { headers }) => {
    assert.equal(target, url);
    if (headers['if-none-match'] === undefined) return reading('Source paragraph. '.repeat(160), 'W/"revision-1"');
    assert.equal(headers['if-none-match'], 'W/"revision-1"');
    assert.equal(headers['cache-control'], 'no-cache');
    return new Response(null, { status: 304 });
  });
  const first = await invoke({ maxOutputChars: 1200 });
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.ok(first.structuredContent.continuation);
  const validator = first.structuredContent.validator;
  assert.deepEqual(validator, { url, etag: 'W/"revision-1"', preferMarkdown: false });

  const second = await invoke({ previousValidator: validator, changes: true });
  assert.equal(second.isError, undefined, second.content[0].text);
  assert.equal(second.structuredContent.text, '');
  assert.deepEqual(second.structuredContent.changes, { status: 'same', basis: 'http_etag', httpStatus: 304 });
  assert.deepEqual(second.structuredContent.validator, validator);
  assert.equal(fetch.mock.callCount(), 2);
});

test('a new response keeps the text diff and replaces the saved validator', async t => {
  t.mock.method(globalThis, 'fetch', async (target, { headers }) => {
    assert.equal(target, url);
    assert.equal(headers['if-none-match'], '"revision-1"');
    return reading('After\n', '"revision-2"');
  });
  const previousValidator = { url, etag: '"revision-1"', preferMarkdown: false };
  const diff = await invoke({ previousValidator, previousText: 'Before\n' });
  assert.equal(diff.isError, undefined, diff.content[0].text);
  assert.equal(diff.structuredContent.validator.etag, '"revision-2"');
  assert.equal(diff.structuredContent.text, 'After\n');
  assert.deepEqual(diff.structuredContent.changes.lines, [
    { type: 'removed', text: 'Before\n' },
    { type: 'added', text: 'After\n' },
  ]);
  const withoutText = await invoke({ previousValidator });
  assert.deepEqual(withoutText.structuredContent.changes, { status: 'unavailable', reason: 'previous_text_required' });
});

test('local inspection revalidates a page with only Last-Modified', async t => {
  const lastModified = 'Fri, 24 Dec 1999 23:25:39 GMT';
  t.mock.method(globalThis, 'fetch', async (target, { headers }) => {
    assert.equal(target, url);
    assert.equal(headers['if-none-match'], undefined);
    if (headers['if-modified-since'] === undefined)
      return new Response('Original text.', { headers: { 'last-modified': lastModified } });
    assert.equal(headers['if-modified-since'], lastModified);
    return new Response(null, { status: 304 });
  });
  const first = await invoke();
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.deepEqual(first.structuredContent.validator, { url, lastModified, preferMarkdown: false });

  const second = await invoke({ previousValidator: first.structuredContent.validator });
  assert.equal(second.isError, undefined, second.content[0].text);
  assert.equal(second.structuredContent.text, '');
  assert.deepEqual(second.structuredContent.changes, { status: 'same', basis: 'http_last_modified', httpStatus: 304 });
});

test('conditional requests are bound to the saved final URL and Accept preference', async t => {
  const target = 'https://docs.example.com/article';
  const next = 'https://docs.example.com/latest';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (uri, { headers }) => {
    requests.push([uri, headers['if-none-match']]);
    if (uri === url) return new Response(null, { status: 302, headers: { location: target } });
    if (uri === target && headers['if-none-match'])
      return new Response(null, { status: 302, headers: { location: next } });
    assert.ok(uri === target || uri === next);
    return reading('# Article\n\nPublic text.', '"another-tag"', 'text/markdown');
  });
  const previousValidator = { url: target, etag: '"old-tag"', preferMarkdown: true };
  const usual = await invoke({ previousValidator });
  assert.equal(usual.isError, undefined, usual.content[0].text);
  assert.equal(usual.structuredContent.validator.preferMarkdown, false);
  assert.deepEqual(requests.splice(0), [[url, undefined], [target, undefined]]);

  const redirected = await invoke({ previousValidator, preferMarkdown: true });
  assert.equal(redirected.isError, undefined, redirected.content[0].text);
  assert.equal(redirected.structuredContent.validator.url, next);
  assert.deepEqual(requests, [[url, undefined], [target, '"old-tag"'], [next, undefined]]);
});

test('an unsolicited 304 is an error and a wildcard validator is rejected before fetching', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 304 }));
  const invalid = await invoke({ previousValidator: { url, etag: '*', preferMarkdown: false } });
  assert.equal(invalid.isError, true);
  assert.equal(fetch.mock.callCount(), 0);
  const unsolicited = await invoke();
  assert.equal(unsolicited.isError, true);
  assert.match(unsolicited.content[0].text, /HTTP 304/u);
});

test('304 with previousText reports no text comparison, including an explicit empty string', async t => {
  const previousValidator = { url, etag: '"current-revision"', preferMarkdown: false };
  const fetch = t.mock.method(globalThis, 'fetch', async (target, { headers }) => {
    assert.equal(target, url);
    assert.equal(headers['if-none-match'], previousValidator.etag);
    return new Response(null, { status: 304 });
  });
  for (const previousText of ['Unrelated previous text.', '']) {
    const reply = await invoke({ previousValidator, previousText, maxOutputChars: 1000, maxUtf8Bytes: 1000 });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    assert.deepEqual(reply.structuredContent.changes, {
      status: 'same', basis: 'http_etag', httpStatus: 304, textCompared: false,
    });
    assert.equal(reply.structuredContent.text, '');
    assert.deepEqual(reply.structuredContent.validator, previousValidator);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('budget-clipped 304 retains the explicit comparison status and saves the existing validator', async t => {
  const previousValidator = { url, etag: '"' + 'x'.repeat(850) + '"', preferMarkdown: false };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 304 }));
  const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
  const reply = await invoke({ previousValidator, previousText: '', ...caps });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.equal(reply.structuredContent.changes.textCompared, false);
  const { continuation } = reply.structuredContent;
  assert.ok(continuation);
  assert.ok(Buffer.byteLength(reply.content[0].text) <= 1000);
  const read = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
  let saved = '', offset = 0;
  do {
    const part = await callTool(read, { id: continuation.id, offset, ...caps });
    assert.equal(part.isError, undefined, part.content[0].text);
    saved += part.structuredContent.text;
    offset = part.structuredContent.nextOffset;
  } while (offset !== undefined);
  assert.equal(saved.length, continuation.totalChars);
  assert.deepEqual(JSON.parse(saved).validator, previousValidator);
  assert.equal(JSON.parse(saved).changes.textCompared, false);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the optional comparison note does not displace a previously fitting 304 result', async t => {
  const finalUrl = 'https://e.io/a';
  const inputUrl = 'https://publisher.example.org/article?p=' + 'a'.repeat(697);
  const previousValidator = { url: finalUrl, preferMarkdown: false, etag: '"o"' };
  const fetch = t.mock.method(globalThis, 'fetch', async target => target === inputUrl
    ? new Response(null, { status: 302, headers: { location: finalUrl } })
    : new Response(null, { status: 304 }));
  const reply = await invoke({ url: inputUrl, previousValidator, previousText: '', maxOutputChars: 1000, maxUtf8Bytes: 1000 });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  const view = reply.structuredContent;
  assert.equal(Buffer.byteLength(reply.content[0].text), 980);
  assert.equal(view.url, inputUrl);
  assert.equal(view.finalUrl, finalUrl);
  assert.deepEqual(view.validator, previousValidator);
  assert.deepEqual(view.changes, { status: 'same', basis: 'http_etag', httpStatus: 304 });
  assert.equal(view.continuation, undefined);
  assert.equal(fetch.mock.callCount(), 2);
});

test('archive growth cannot push a fitting 304 preview over a cursor digit boundary', async t => {
  const finalUrl = 'https://e.io/a';
  const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1000, maxTokens: 1000 };
  const fetch = t.mock.method(globalThis, 'fetch', async target => target !== finalUrl
    ? new Response(null, { status: 302, headers: { location: finalUrl } })
    : new Response(null, { status: 304 }));
  const read = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
  for (const [pad, etagLength, savedLength, compared] of [[635, 82, 999, undefined], [634, 83, 1020, false]]) {
    const inputUrl = 'https://publisher.example.org/article?p=' + 'a'.repeat(pad);
    const previousValidator = { url: finalUrl, preferMarkdown: false, etag: '"' + 'é'.repeat(etagLength) + '"' };
    const reply = await invoke({ url: inputUrl, previousValidator, previousText: '', ...caps });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    assert.equal(Buffer.byteLength(reply.content[0].text), 1000);
    const { changes, continuation } = reply.structuredContent;
    assert.equal(changes.textCompared, undefined);
    assert.equal(continuation.totalChars, savedLength);
    assert.equal(continuation.expiresInSeconds, 600);
    let raw = '', offset = 0;
    do {
      const part = await callTool(read, { id: continuation.id, offset, ...caps });
      assert.equal(part.isError, undefined, part.content[0].text);
      raw += part.structuredContent.text;
      offset = part.structuredContent.nextOffset;
    } while (offset !== undefined);
    assert.equal(raw.length, continuation.totalChars);
    const saved = JSON.parse(raw);
    assert.equal(saved.changes.textCompared, compared);
    assert.equal(saved.finalUrl, finalUrl);
    assert.deepEqual(saved.validator, previousValidator);
  }
  assert.equal(fetch.mock.callCount(), 4);
});
