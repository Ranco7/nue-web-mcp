import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { sourceSnapshot } from '../lib/output-budget.mjs';

const host = 'https://docs.example.com';
const url = host + '/guide';
const alternate = host + '/format/publisher-copy';
const caps = { maxOutputChars: 1000, maxUtf8Bytes: 1000 };
const htmlTag = (href = alternate, attrs = '', rel = 'alternate') =>
  '<link rel="' + rel + '" type="text/markdown" href="' + href + '" ' + attrs + '>';
const shell = (head = htmlTag(), body = '') =>
  '<!doctype html><html lang="en"><head><title>Documentation</title>' + head + '</head><body>' + body + '</body></html>';
const html = (s = shell(), status = 200, plus = {}) =>
  new Response(s, { status, headers: { 'content-type': 'text/html', etag: '"html-1"', ...plus } });
const mdText = '# Publisher Copy\n\nProject name: Orchid\n\n' + '文档里的取证句🌙。\n'.repeat(150);
const md = (s = mdText, status = 200, more = {}) =>
  new Response(s, { status, headers: { 'content-type': 'text/markdown; charset=UTF-8', etag: '"md-2"', ...more } });
const ack = etag => new Response(null, { status: 304, headers: { etag } });
const redirect = to => new Response(null, { status: 302, headers: { location: to } });
const relevantSchema = {
  type: 'object', properties: { name: { type: 'string', title: 'Project name' } },
  required: ['name'], additionalProperties: false,
};

async function connect(t, options = {}) {
  const server = createServer({ toolset: 'full', apiKey: '', ...options });
  const client = new Client({ name: 'local-markdown-alternate-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return {
    client,
    inspect: args => client.callTool({ name: 'nue_mcp_inspect_page', arguments: { url, engine: 'local', preferMarkdown: true, ...args } }),
    output: args => client.callTool({ name: 'nue_mcp_read_output', arguments: args }),
  };
}
function result(x) {
  assert.equal(x.isError, undefined, x.content[0]?.text);
  assert.deepEqual(x.structuredContent, JSON.parse(x.content[0].text));
  return x.structuredContent;
}
function fails(x, code) {
  assert.equal(x.isError, true, JSON.stringify(x));
  assert.ok(x.content[0].text.startsWith(code + ':'), x.content[0].text);
}
function track(t, fn) {
  const trace = [];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(init.redirect, 'manual');
    assert.ok(init.dispatcher);
    assert.equal(init.headers.authorization, undefined);
    assert.equal(init.headers.cookie, undefined);
    const row = { target: String(target), headers: init.headers, signal: init.signal, dispatcher: init.dispatcher };
    trace.push(row);
    return fn(row, trace.length);
  });
  return trace;
}

test('SDK: opted-in complete empty HTML follows exactly one advertised address; source, archive and rechecks use that address', async t => {
  const s = await connect(t);
  const trace = track(t, ({ target, headers }) => {
    if (target === url || target === url + '#body') {
      if (headers['if-none-match'] === '"html-1"') return ack('"html-1"');
      return html(shell('<base href="/unrelated/">' + htmlTag(alternate)));
    }
    assert.equal(target, alternate);
    if (headers['if-none-match'] === '"md-2"') return ack('"md-2"');
    return md();
  });
  const full = result(await s.inspect({ schema: relevantSchema, fresh: true }));
  assert.equal(full.url, url);
  assert.equal(full.finalUrl, alternate);
  assert.equal(full.sourceMediaType, 'text/markdown');
  assert.equal(full.sourceEncoding, 'utf-8');
  assert.equal(full.text, mdText);
  assert.deepEqual(full.fields, { name: 'Orchid' });
  for (const q of full.evidence) assert.equal(full.text.slice(q.start, q.end), q.quote);
  assert.deepEqual(full.validator, { url: alternate, preferMarkdown: true, etag: '"md-2"' });
  assert.equal(full.changes, undefined);
  assert.deepEqual(trace.map(x => x.target), [url, alternate]);
  assert.ok(trace.every(x => x.headers.accept.startsWith('text/markdown,')));
  assert.ok(trace.every(x => x.headers['cache-control'] === 'no-cache'));
  assert.equal(trace[0].signal, trace[1].signal);
  assert.equal(trace[0].dispatcher, trace[1].dispatcher);
  assert.ok(trace.every(x => !x.headers['if-none-match']));

  const compact = result(await s.inspect(caps));
  assert.equal(compact.finalUrl, alternate);
  assert.ok(compact.continuation);
  const saved = result(await s.output({ id: compact.continuation.id, maxOutputChars: 12000, maxUtf8Bytes: 12000 }));
  assert.equal(JSON.parse(saved.text).text, mdText);
  assert.equal(JSON.parse(saved.text).validator.url, alternate);
  assert.equal(trace.length, 4);
  const first = result(await s.inspect({ maxChars: 1000 }));
  const next = result(await s.inspect({ url: first.finalUrl, offset: first.nextOffset, maxChars: 1000 }));
  assert.equal(first.nextOffset, 1000);
  assert.equal(first.text + next.text, mdText.slice(0, 2000));
  assert.equal(trace.length, 7); // explicit finalUrl does not fetch the HTML

  for (const args of [{ url: url + '#body' }, { offset: 1000 }, { previousText: 'Earlier HTML' },
    { previousValidator: full.validator }]) {
    trace.length = 0;
    fails(await s.inspect(args), 'EMPTY');
    assert.equal(trace.length, 1);
    assert.equal(trace[0].headers['if-none-match'], undefined);
  }
  trace.length = 0;
  const original = { url, etag: '"html-1"', preferMarkdown: true };
  for (const [target, validator] of [[url, original], [alternate, full.validator]]) {
    const same = result(await s.inspect({ url: target, previousValidator: validator, changes: true }));
    assert.equal(same.text, '');
    assert.equal(same.changes.httpStatus, 304);
    assert.equal(same.validator.url, target);
  }
  const checked = result(await s.inspect({ url: alternate, previousValidator: original, changes: true }));
  assert.equal(checked.changes.status, 'unavailable');
  assert.equal(trace[0].headers['if-none-match'], '"html-1"');
  assert.equal(trace[1].headers['if-none-match'], '"md-2"');
  assert.equal(trace[2].headers['if-none-match'], undefined);
});

test('SDK: absent, ambiguous, scoped or unusable HTML advertisements never cause another GET', async t => {
  const s = await connect(t);
  let make;
  const trace = track(t, () => make());
  const noSecond = async (name, fn, args = {}, code = 'EMPTY') => {
    trace.length = 0;
    make = fn;
    fails(await s.inspect(args), code);
    assert.equal(trace.length, 1, name);
  };
  for (const [name, head] of [
    ['not present', ''],
    ['distinct Markdown copies', htmlTag() + htmlTag(alternate + '/other')],
    ['duplicate source declarations', htmlTag() + htmlTag()],
    ['other language', htmlTag(alternate, 'hreflang="ja"')],
    ['different media', htmlTag(alternate, 'media="print"')],
    ['template example', '<template><head>' + htmlTag() + '</head></template>'],
    ['noscript link', '<noscript>' + htmlTag() + '</noscript>'],
    ['self', htmlTag(url)],
    ['cross-origin', htmlTag('https://www.docs.example.com/copy')],
    ['relative address', htmlTag('/format/publisher-copy')],
    ['fragmented address', htmlTag(alternate + '#chapter')],
    ['marked nofollow', htmlTag(alternate, '', 'alternate nofollow')],
    ['publisher robots directive', '<meta name="robots" content="none">' + htmlTag()],
    ['imperfect explicit head', '<div></div>' + htmlTag()],
    ['publisher refresh', '<meta http-equiv="refresh" content="0; url=/chapter">' + htmlTag()],
    ['out of bounded head', '<!--' + ' '.repeat(65536) + '-->' + htmlTag()],
  ]) await noSecond(name, () => html(shell(head)));
  await noSecond('missing explicit end', () => html('<html><head>' + htmlTag() + '<body></body></html>'));
  await noSecond('publisher HTTP alternative metadata', () => html(shell(), 200, { link: '</copy>; rel="alternate"; type="text/html"' }));
  await noSecond('publisher X-Robots-Tag', () => html(shell(), 200, { 'x-robots-tag': 'nofollow' }));
  await noSecond('declined', () => html(), { preferMarkdown: false });
  await noSecond('query variant', () => html(), { url: url + '?region=elsewhere' });
  await noSecond('initial authorization error', () => html(shell(), 403), {}, 'AUTH');
  await noSecond('initial rate limit', () => html(shell(), 429), {}, 'RATE_LIMIT');
  await noSecond('recognized interstitial', () => html(shell().replace('Documentation', 'Access Denied')));
  await noSecond('200 with Content-Range', () => html(shell(), 200, { 'content-range': 'bytes 1-80/900' }));
  await noSecond('206 empty partial', () => html(shell(), 206));
  trace.length = 0;
  make = () => html(shell(undefined, '<p>Only the observed fragment.</p>'), 206);
  const fragment = result(await s.inspect({}));
  assert.match(fragment.partialSource, /HTTP 206/u);
  assert.equal(fragment.validator, undefined);
  assert.equal(trace.length, 1);
});

test('SDK: normal bodies keep original negotiation; an alternate never retries, redirects or promotes partial content', async t => {
  const s = await connect(t);
  let route;
  const trace = track(t, row => route(row));
  const one = async (answer, type, expected) => {
    trace.length = 0;
    route = answer;
    const r = result(await s.inspect({}));
    assert.equal(r.sourceMediaType, type);
    assert.match(r.text, expected);
    assert.deepEqual(trace.map(x => x.target), [url]);
  };
  await one(() => md(), 'text/markdown', /Publisher Copy/u);
  await one(() => html(shell(undefined, '<main><p>Original HTML is readable.</p></main>')), 'text/html', /Original HTML is readable/u);
  trace.length = 0;
  route = () => trace.length === 1 ? html('Other format', 406) : html();
  fails(await s.inspect({}), 'EMPTY');
  assert.deepEqual(trace.map(x => x.target), [url, url]);
  assert.ok(trace[1].headers.accept.startsWith('text/html,'));
  trace.length = 0;
  route = () => trace.length === 1 ? redirect(host + '/canonical') : html();
  fails(await s.inspect({}), 'EMPTY');
  assert.deepEqual(trace.map(x => x.target), [url, host + '/canonical']);

  for (const [answer, code] of [
    [() => redirect(alternate + '/other'), 'INVALID_RESPONSE'],
    [() => redirect('https://example.net/other'), 'INVALID_RESPONSE'],
    [() => html('Other format', 406), 'INVALID_RESPONSE'],
    [() => html('Unauthorized', 401), 'AUTH'],
    [() => html('Wait', 429), 'RATE_LIMIT'],
    [() => html('Unavailable', 404), 'NOT_FOUND'],
    [() => html('Not the advertised MIME'), 'INVALID_RESPONSE'],
    [() => md(mdText, 206), 'INVALID_RESPONSE'],
    [() => md(mdText, 200, { 'content-range': 'bytes 1-80/900' }), 'INVALID_RESPONSE'],
    [() => md('\u200b'), 'EMPTY'],
  ]) {
    trace.length = 0;
    route = ({ target }) => {
      if (target === url) return html(shell('<template><head>' + htmlTag(url) + '</head></template>' + htmlTag()));
      assert.equal(target, alternate);
      return answer();
    };
    fails(await s.inspect({}), code);
    assert.deepEqual(trace.map(x => x.target), [url, alternate]);
  }
});

test('SDK: the alternate uses remaining decoded bytes and the original abort signal', async t => {
  const s = await connect(t);
  const capacity = 12 * 1024 * 1024;
  const complete = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const pad = n => shell(htmlTag(), '<script>' + ' '.repeat(n) + '</script>');
  let primaryBytes = capacity - Buffer.byteLength(complete);
  let cancelled, read;
  const trace = track(t, ({ target }) => {
    if (target === url) return html(pad(primaryBytes - Buffer.byteLength(pad(0))));
    assert.equal(target, alternate);
    let sent = false;
    return new Response(new ReadableStream({
      pull(c) {
        if (sent) c.close();
        else {
          c.enqueue(new TextEncoder().encode(complete));
          sent = true;
          read = true;
        }
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/markdown' } });
  });
  assert.equal(result(await s.inspect({})).text, complete);
  assert.equal(trace[0].signal, trace[1].signal);
  trace.length = 0;
  cancelled = read = false;
  primaryBytes++;
  fails(await s.inspect({}), 'TOO_LARGE');
  assert.ok(read && cancelled, 'unknown-length stream canceled when it overruns the remaining allowance');
  assert.equal(trace.length, 2);
  trace.length = 0;
  primaryBytes = capacity;
  fails(await s.inspect({}), 'EMPTY');
  assert.equal(trace.length, 1);
});

test('SDK: an unfittable alternate is not fetched when certain; even a late budget error leaves the earlier archive intact', async t => {
  const s = await connect(t);
  const capacity = 8 * 1024 * 1024;
  const old = await sourceSnapshot('Pre-existing archive. ' + 'x'.repeat(capacity - 100));
  let linked;
  const trace = track(t, ({ target }) => {
    if (target === url) return html(shell(htmlTag(linked)));
    assert.equal(target, linked);
    return md();
  });
  linked = alternate + '/' + 'example-path-segment/'.repeat(58);
  fails(await s.inspect(caps), 'BUDGET_TOO_SMALL');
  assert.deepEqual(trace.map(x => x.target), [url]);
  assert.match(result(await s.output({ id: old.id, ...caps })).text, /^Pre-existing archive./u);
  trace.length = 0;
  // Both URLs alone fit; the real mandatory envelope with the source type
  // and usable archive cursor does not. #53 must keep old data even here.
  linked = alternate + '/' + 'example-path-segment/'.repeat(38);
  fails(await s.inspect({ ...caps, schema: relevantSchema }), 'BUDGET_TOO_SMALL');
  assert.deepEqual(trace.map(x => x.target), [url, linked]);
  assert.match(result(await s.output({ id: old.id, ...caps })).text, /^Pre-existing archive./u);
});
