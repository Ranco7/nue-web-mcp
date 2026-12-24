import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { sourceSnapshot } from '../lib/output-budget.mjs';
import { toolArguments } from '../lib/tool-budgets.mjs';
import worker from '../src/worker.mjs';

const tools = getTools('full');
const tool = name => tools.find(t => t.name === 'nue_mcp_' + name);
const ok = reply => {
  const textBlock = reply.content.find(c => c.type === 'text');
  assert.equal(reply.isError, undefined, textBlock?.text);
  assert.deepEqual(reply.structuredContent, JSON.parse(textBlock.text));
  return reply.structuredContent;
};
const call = (name, args, signal) =>
  callTool(tool(name), args, { fetch: { publicOnly: true } }, signal);

async function pageCursor(cursor, readCaps = {}, invoke = (n, a) => call(n, a)) {
  const id = cursor.arguments?.id ?? cursor.id;
  let text = '', offset = cursor.arguments?.offset ?? cursor.offset ?? 0, pages = 0;
  while (offset !== undefined) {
    const page = ok(await invoke('read_output', { id, offset, ...readCaps }));
    assert.equal(page.offset, offset);
    assert.equal(page.totalChars, cursor.totalChars);
    assert.ok(page.text.isWellFormed());
    if (readCaps.maxOutputChars) assert.ok(JSON.stringify(page).length <= readCaps.maxOutputChars);
    if (readCaps.maxUtf8Bytes) assert.ok(Buffer.byteLength(JSON.stringify(page)) <= readCaps.maxUtf8Bytes);
    text += page.text;
    offset = page.nextOffset;
    pages++;
  }
  return { text, pages };
}

test('default Direct fetch caches full UTF-16 text with exact offsets, multibyte boundaries, zero repeated GETs, and cliff protection', async t => {
  const url = 'https://docs.example.org/long-essay';
  const shortUrl = 'https://docs.example.org/short-note';
  const body = '前言🌙'.repeat(250) + 'A'.repeat(10999) + '🌙' + '中段内容与引用"quote"\\tail。\n'.repeat(1800) + '末段脚注[1]。';
  const shortBody = 'Short complete document.';
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    gets++;
    const href = String(input);
    if (href === url) return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (href === shortUrl) return new Response(shortBody, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    throw new Error('Unexpected fetch: ' + href);
  });

  // Short complete page fitting inline emits no savedText.
  const shortRes = ok(await call('fetch', { url: shortUrl }));
  assert.equal(shortRes.text, shortBody);
  assert.equal(shortRes.metadata.truncated, false);
  assert.equal(shortRes.metadata.savedText, undefined);
  assert.equal(gets, 1);

  // Default Direct fetch clips at surrogate-safe boundary near 12000 and exposes savedText + sourceContinuation.
  gets = 0;
  const first = ok(await call('fetch', { url }));
  assert.equal(gets, 1);
  assert.equal(first.text.length, 11999, 'surrogate pair at 11999..12001 is not split');
  assert.ok(first.text.isWellFormed());
  assert.equal(first.metadata.totalChars, body.length);
  assert.equal(first.metadata.nextOffset, 11999);
  assert.ok(first.metadata.sourceContinuation);
  const st = first.metadata.savedText;
  assert.equal(st.tool, 'nue_mcp_read_saved_output');
  assert.equal(st.format, 'text');
  assert.equal(st.totalChars, body.length);
  assert.equal(st.deliveredEnd, 11999);
  assert.equal(st.remainingChars, body.length - 11999);
  assert.deepEqual(st.arguments, { id: st.arguments.id, offset: 11999 });
  assert.equal(st.expiresInSeconds, 600);

  // Plain-text snapshot rejects inspect-only `find` while supporting raw `findArchive` and full paging with 0 GETs.
  const badFind = await call('read_output', { id: st.arguments.id, find: '末段脚注', sourceUrl: url });
  assert.equal(badFind.isError, true);
  assert.match(badFind.content[0].text, /^BAD_REQUEST:/);
  const found = ok(await call('read_output', { id: st.arguments.id, findArchive: '末段脚注[1]。' }));
  assert.equal(found.archiveMatch.start, body.indexOf('末段脚注[1]。'));

  const rest = await pageCursor(st, { maxOutputChars: 24000 });
  assert.equal(gets, 1, 'zero repeated upstream GETs');
  assert.ok(rest.pages >= 2);
  assert.equal(first.text + rest.text, body);

  // Inline budget cliff with zero slack for savedText stays inline (no compact downgrade) and retains sourceContinuation.
  const { savedText: _drop, ...baseMeta } = first.metadata;
  const baselineBytes = Buffer.byteLength(JSON.stringify({ ...first, metadata: baseMeta }));
  const cliff = ok(await call('fetch', { url, maxUtf8Bytes: baselineBytes + 10 }));
  assert.equal(cliff.continuation, undefined);
  assert.equal(cliff.text, first.text);
  assert.equal(cliff.metadata.savedText, undefined);
  assert.ok(cliff.metadata.sourceContinuation);
});

test('tight 1000B and 3000B budgets preserve full compact text baseline and carry savedText at archived text end', async t => {
  const url = 'https://docs.example.org/tight-article';
  const body = '段落一🌙 "quoted" \\ path。\n'.repeat(2500) + 'TAIL_MARKER_END';
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    gets++;
    assert.equal(String(input), url);
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });

  for (const cap of [3000, 1000]) {
    gets = 0;
    const clipped = ok(await call('fetch', { url, maxUtf8Bytes: cap }));
    assert.equal(gets, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= cap);
    assert.equal(clipped.continuation.format, 'json');
    // Compact view must not squeeze first-screen text to make room for savedText when there is no slack.
    assert.equal(clipped.metadata.savedText, undefined);
    assert.equal(clipped.metadata.sourceContinuation, undefined);
    assert.ok(cap - Buffer.byteLength(JSON.stringify(clipped)) < 20, 'compact text fills available budget');

    // Recover JSON archive -> reveals full 12k archived text + metadata.savedText at offset 12000.
    const jsonArchive = await pageCursor(clipped.continuation, { maxUtf8Bytes: cap });
    const archived = JSON.parse(jsonArchive.text);
    assert.equal(archived.text.length, 12000);
    assert.ok(archived.text.startsWith(clipped.text));
    const st = archived.metadata.savedText;
    assert.ok(st);
    assert.equal(st.format, 'text');
    assert.notEqual(st.arguments.id, clipped.continuation.id);
    assert.equal(st.deliveredEnd, 12000);
    assert.equal(st.arguments.offset, 12000);
    assert.equal(st.totalChars, body.length);
    assert.equal(st.remainingChars, body.length - 12000);
    assert.ok(archived.metadata.sourceContinuation);

    // Continue plain text from offset 12000 with 0 extra GETs.
    const textRest = await pageCursor(st, { maxUtf8Bytes: cap });
    assert.equal(gets, 1);
    assert.equal(archived.text + textRest.text, body);
  }

  // Genuine slack in compact preview (full 1000-char slice fits; only long metadata triggered compact) admits direct savedText.
  const longUrl = 'https://docs.example.org/' + 'segment/'.repeat(18);
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } }));
  const inlineRef = ok(await call('fetch', { url: longUrl, maxChars: 1000, maxOutputChars: 10000 }));
  const { savedText: _omit, ...inlineBaseMeta } = inlineRef.metadata;
  const baselineLen = JSON.stringify({ ...inlineRef, metadata: inlineBaseMeta }).length;
  // Choose a budget slightly below baselineLen so compact mode runs, while full 1000-char text + direct savedText both fit in genuine slack.
  const slackCompact = ok(await call('fetch', { url: longUrl, maxChars: 1000, maxOutputChars: baselineLen - 10 }));
  assert.equal(slackCompact.continuation.format, 'json');
  assert.equal(slackCompact.text.length, 1000);
  assert.equal(slackCompact.metadata.savedText?.deliveredEnd, 1000);
});

test('500k maxChars/maxUtf8Bytes is scoped to nue_mcp_fetch; >500k docs continue seamlessly via JSON->savedText in 1 GET', async t => {
  // Confirm maxUtf8Bytes=500000 applies only to nue_mcp_fetch; unrelated tools keep 200000 clamp.
  assert.equal(toolArguments(tool('fetch'), { url: 'https://a.example', maxUtf8Bytes: 500000 }).args.maxUtf8Bytes, 500000);
  for (const other of ['read_pages', 'read_output', 'search_web', 'inspect_page', 'map_site', 'crawl_site']) {
    assert.equal(toolArguments(tool(other), { maxUtf8Bytes: 500000 }).args.maxUtf8Bytes, 200000, other);
  }

  const url350 = 'https://docs.example.org/spec-350k';
  const url560 = 'https://docs.example.org/spec-560k';
  const doc350 = ('Clause with newline & café 🌙.\n').repeat(11000) + 'END_350K'; // ~341k UTF-16, ~374k UTF-8
  const doc560 = ('RFC section line with "quotes" & newline.\n').repeat(13400) + 'END_560K'; // ~562k UTF-16
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    gets++;
    const href = String(input);
    if (href === url350) return new Response(doc350, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (href === url560) return new Response(doc560, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    throw new Error('Unexpected fetch: ' + href);
  });

  // 341k doc fits in one single shot with maxChars/maxOutputChars/maxUtf8Bytes = 500000 and zero adjustments.
  const oneShot = ok(await call('fetch', {
    url: url350, maxChars: 500000, maxOutputChars: 500000, maxUtf8Bytes: 500000,
  }));
  assert.equal(gets, 1);
  assert.equal(oneShot.text, doc350);
  assert.equal(oneShot.metadata.truncated, false);
  assert.equal(oneShot.metadata.savedText, undefined);
  assert.equal(oneShot.adjustments, undefined);

  // 562k doc with maxChars:500000 & maxOutputChars:500000: JSON archive holds 500k + savedText at offset 500000.
  gets = 0;
  const part1 = ok(await call('fetch', { url: url560, maxChars: 500000, maxOutputChars: 500000 }));
  assert.equal(gets, 1);
  assert.ok(JSON.stringify(part1).length <= 500000);
  const archived = JSON.parse((await pageCursor(part1.continuation, { maxOutputChars: 500000 })).text);
  assert.equal(archived.text.length, 500000);
  const st = archived.metadata.savedText;
  assert.equal(st.deliveredEnd, 500000);
  assert.equal(st.arguments.offset, 500000);
  assert.equal(st.remainingChars, doc560.length - 500000);
  const rest = await pageCursor(st, { maxOutputChars: 500000 });
  assert.equal(gets, 1);
  assert.equal(rest.pages, 1);
  assert.equal(archived.text + rest.text, doc560);
});

test('non-zero offset, #fragment focus, and format:raw preserve exact deliveredEnd and omit redundant savedText', async t => {
  const docUrl = 'https://docs.example.org/manual';
  const html = '<!doctype html><html><head><title>Manual</title></head><body><main>' +
    '<h1 id="intro">Intro</h1><p>' + 'Lead text. '.repeat(250) + '</p>' +
    '<h2 id="sec">Target Section</h2><p>' + 'Section detail 🌙. '.repeat(200) + 'FINAL_SENTENCE</p>' +
    '</main></body></html>';
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    gets++;
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });

  const full = ok(await call('fetch', { url: docUrl, maxChars: 50000, maxOutputChars: 50000 })).text;

  // Non-zero offset: resumes from offset + delivered length without gap; EOF emits no savedText.
  gets = 0;
  const mid = ok(await call('fetch', { url: docUrl, offset: 1500, maxChars: 1000 }));
  assert.equal(mid.metadata.savedText.deliveredEnd, 1500 + mid.text.length);
  assert.equal(mid.metadata.savedText.remainingChars, full.length - (1500 + mid.text.length));
  const midRest = await pageCursor(mid.metadata.savedText);
  assert.equal(gets, 1);
  assert.equal(mid.text + midRest.text, full.slice(1500));

  const eof = ok(await call('fetch', { url: docUrl, offset: full.length - 500, maxChars: 1000 }));
  assert.equal(eof.metadata.truncated, false);
  assert.equal(eof.metadata.savedText, undefined);

  // #fragment focus when truncated and budget-clipped: JSON archive holds [start, start+1000) + savedText at start+1000.
  gets = 0;
  const focusedTrunc = ok(await call('fetch', { url: docUrl + '#sec', maxChars: 1000, maxOutputChars: 1000 }));
  const start = focusedTrunc.metadata.textStart;
  assert.ok(start > 2000);
  const fArchived = JSON.parse((await pageCursor(focusedTrunc.continuation, { maxOutputChars: 1000 })).text);
  assert.equal(fArchived.metadata.textStart, start);
  const fSt = fArchived.metadata.savedText;
  assert.equal(fSt.deliveredEnd, start + fArchived.text.length);
  assert.equal(fSt.arguments.offset, start + fArchived.text.length);
  const fRest = await pageCursor(fSt, { maxOutputChars: 1200 });
  assert.equal(gets, 1);
  assert.equal(fArchived.text + fRest.text, full.slice(start));

  // #fragment focus when NOT maxChars-truncated (JSON archive already holds all text): no redundant savedText.
  const focusedWhole = ok(await call('fetch', { url: docUrl + '#sec', maxChars: 50000, maxOutputChars: 1200 }));
  const wholeArch = JSON.parse((await pageCursor(focusedWhole.continuation, { maxOutputChars: 50000 })).text);
  assert.equal(wholeArch.text, full);
  assert.equal(wholeArch.metadata.savedText, undefined);

  // format:raw caches exact raw source markup cleanly.
  gets = 0;
  const rawFirst = ok(await call('fetch', { url: docUrl, reader: 'direct', format: 'raw', maxChars: 1000 }));
  assert.equal(rawFirst.metadata.savedText.totalChars, html.length);
  const rawRest = await pageCursor(rawFirst.metadata.savedText);
  assert.equal(gets, 1);
  assert.equal(rawFirst.text + rawRest.text, html);
});

test('expired savedText supports Direct version + latest nextOffset resume and honest compact-expiry refetch; non-complete readers stay excluded', async t => {
  const url = 'https://docs.example.org/expiry-check';
  let body = 'Version one body line. '.repeat(900) + 'END_V1';
  let gets = 0;
  let now = 1796782000000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const href = String(input);
    if (href === 'https://mcp.exa.ai/mcp') {
      const { params } = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: '# Title\nURL: ' + url + '\n\n' + body.slice(0, params.arguments.maxCharacters) },
      ] } });
    }
    if (href === 'https://r.jina.ai/' + url)
      return new Response('Title: Jina\n\nMarkdown Content:\n' + body, { headers: { 'content-type': 'text/plain' } });
    if (href === 'https://docs.example.org/img.png')
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { headers: { 'content-type': 'image/png' } });
    gets++;
    if (href.endsWith('/partial'))
      return new Response(body.slice(0, 5000), { status: 206, headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-4999/20000' } });
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });

  // Exa, Jina, HTTP 206, and Direct images must never emit savedText.
  for (const args of [
    { url, reader: 'exa', maxChars: 1000 },
    { url, reader: 'jina', maxChars: 1000 },
    { url: url + '/partial', reader: 'direct', maxChars: 1000 },
    { url: 'https://docs.example.org/img.png', reader: 'direct' },
  ]) {
    assert.equal(ok(await call('fetch', args)).metadata.savedText, undefined);
  }

  // Aborted fetch must not commit a snapshot or evict an existing readable snapshot.
  const keep = await sourceSnapshot('keep-me-alive');
  const ac = new AbortController();
  ac.abort();
  assert.equal((await call('fetch', { url, reader: 'direct', maxChars: 1000 }, ac.signal)).isError, true);
  assert.equal(ok(await call('read_output', { id: keep.id })).text, 'keep-me-alive');

  // Tight-budget expiry BEFORE opening continuation: compact reply has no sourceContinuation; OUTPUT_EXPIRED directs clean refetch.
  gets = 0;
  const compact = ok(await call('fetch', { url, reader: 'direct', maxUtf8Bytes: 1000 }));
  assert.equal(compact.metadata.sourceContinuation, undefined);
  assert.equal(compact.metadata.savedText, undefined);
  now += 600001;
  const expiredJson = await call('read_output', { id: compact.continuation.id, offset: 0 });
  assert.equal(expiredJson.isError, true);
  assert.match(expiredJson.content[0].text, /^OUTPUT_EXPIRED:/);

  // Mid-paging expiry AFTER receiving Direct sourceVersion: advance offset to latest nextOffset instead of rereading cached pages.
  gets = 0;
  const first = ok(await call('fetch', { url, reader: 'direct', maxChars: 1000 }));
  assert.equal(gets, 1);
  const page2 = ok(await call('read_output', { ...first.metadata.savedText.arguments, maxOutputChars: 3000 }));
  const latestOff = page2.nextOffset;
  assert.ok(latestOff > 3000);
  now += 600001;
  const expiredText = await call('read_output', { id: first.metadata.savedText.arguments.id, offset: latestOff });
  assert.equal(expiredText.isError, true);
  assert.match(expiredText.content[0].text, /^OUTPUT_EXPIRED:/);

  const resumed = ok(await call('fetch', { ...first.metadata.sourceContinuation.arguments, offset: latestOff, maxChars: 1000 }));
  assert.equal(gets, 2);
  assert.equal(resumed.text, body.slice(latestOff, latestOff + resumed.text.length));
  const rest = await pageCursor(resumed.metadata.savedText);
  assert.equal(gets, 2);
  assert.equal(first.text + page2.text + resumed.text + rest.text, body);

  // Changed upstream rejects sourceContinuation with SOURCE_CHANGED.
  body = 'CHANGED ' + body;
  const changed = await call('fetch', { ...first.metadata.sourceContinuation.arguments, offset: latestOff, maxChars: 1000 });
  assert.equal(changed.isError, true);
  assert.match(changed.content[0].text, /SOURCE_CHANGED/);

  // > 8 MiB Direct body omits savedText without failing and preserves sourceContinuation.
  const hugeUrl = 'https://docs.example.org/huge-9m';
  const hugeBody = 'h'.repeat(8 * 1024 * 1024 + 32);
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(hugeBody, { headers: { 'content-type': 'text/plain' } }));
  const huge = ok(await call('fetch', { url: hugeUrl, reader: 'direct', maxChars: 1000 }));
  assert.equal(huge.metadata.totalChars, hugeBody.length);
  assert.equal(huge.metadata.savedText, undefined);
  assert.equal(huge.metadata.sourceContinuation.arguments.offset, 1000);
});

test('Worker caches.default cold-read atomically serves JSON archive and linked savedText under opaque UUID keys with zero repeated GETs', async t => {
  let now = 1796783000000;
  t.mock.method(Date, 'now', () => now);
  const saved = new Map();
  const keys = [];
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async put(req, res) {
      keys.push({ url: req.url, headers: Object.fromEntries(res.headers.entries()) });
      saved.set(req.url, { text: await res.text(), headers: Object.fromEntries(res.headers.entries()) });
    },
    async match(req) {
      const hit = saved.get(req.url);
      if (hit) return new Response(hit.text, { headers: hit.headers });
    },
  } } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'caches', prior);
    else delete globalThis.caches;
  });

  const url = 'https://docs.example.org/worker-secret-path?token=private';
  const body = 'Worker cold-read paragraph 🌙.\n'.repeat(1200) + 'WORKER_END';
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    gets++;
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });

  async function wCall(name, args) {
    const reply = await worker.fetch(new Request('https://worker.example/mcp/offline-tok', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nue_mcp_' + name, arguments: args } }),
    }), { MCP_AUTH_TOKEN: 'offline-tok' });
    return (await reply.json()).result;
  }

  await sourceSnapshot('existing-entry');
  keys.length = 0;

  const first = ok(await wCall('fetch', { url, maxUtf8Bytes: 3000 }));
  assert.equal(gets, 1);
  assert.equal(first.continuation.format, 'json');
  assert.equal(first.metadata.savedText, undefined);
  // Both fullText and JSON archive were atomically written under opaque UUID keys; URL/query never appears in key/headers.
  assert.equal(keys.length, 2);
  for (const k of keys) {
    assert.match(k.url, /^https:\/\/mcp-output\.invalid\/[0-9a-f-]{36}$/u);
    assert.equal(JSON.stringify(k).includes('worker-secret-path'), false);
    assert.equal(JSON.stringify(k).includes('private'), false);
  }

  // Expire in-process memory so Worker reads BOTH JSON archive and linked savedText cold from caches.default.
  now += 600001;
  const archived = JSON.parse((await pageCursor(first.continuation, { maxUtf8Bytes: 3000 }, wCall)).text);
  const st = archived.metadata.savedText;
  assert.equal(st.deliveredEnd, 12000);
  const rest = await pageCursor(st, { maxUtf8Bytes: 3000 }, wCall);
  assert.equal(gets, 1, 'Worker cold-read served from caches.default with 0 upstream GETs');
  assert.equal(archived.text + rest.text, body);
});
