import assert from 'node:assert/strict';
import { test } from 'node:test';
import { equalsAnchorFragment, requestedReadUrl } from '../lib/page-url.mjs';
import { callTool, getTools } from '../lib/tools.mjs';
import { jsonSnapshot } from '../lib/output-budget.mjs';

const tools = getTools('full');
const tool = name => tools.find(t => t.name === 'nue_mcp_' + name);
const call = (name, args, config = { fetch: { publicOnly: true } }) => callTool(tool(name), args, config);
const ok = reply => { assert.equal(reply.isError, undefined, reply.content[0]?.text); return reply.structuredContent; };
const caps = n => ({ maxOutputChars: n, maxUtf8Bytes: n });
const requestOf = row => row.requestedUrl ?? (row.unresolvedFragment || row.unscopedFragment
  ? row.url + (row.unresolvedFragment ?? row.unscopedFragment) : row.url);

const docUrl = 'https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html';
const onCalendarNeedle = 'the timer will only result in a single service activation';
const persistentNeedle = 'the time when the service unit was last triggered is stored on disk';

const systemdLikeHtml = `<!doctype html><html><head><title>systemd.timer</title>
<style>a.headerlink { visibility: hidden; }</style></head><body>
<div class="refentry">
  <div class="refsect1"><h2 id="Description">Description<a class="headerlink" href="#Description">¶</a></h2>
    <p>A unit configuration file whose name ends in .timer encodes timer information controlled by systemd.</p>
  </div>
  <div class="refsect1"><h2 id="Options">Options<a class="headerlink" href="#Options">¶</a></h2>
    <div class="variablelist"><dl class="variablelist">
      <dt id="OnActiveSec="><span class="term"><code>OnActiveSec=</code>, </span><span class="term"><code>OnBootSec=</code></span><a class="headerlink" href="#OnActiveSec=">¶</a></dt>
      <dd><p>Defines monotonic timers relative to different starting points.</p></dd>
      <dt id="OnCalendar="><span class="term"><code>OnCalendar=</code></span><a class="headerlink" href="#OnCalendar=">¶</a></dt>
      <dd><p>Defines realtime timers with calendar event expressions. Note that if a calendar timer elapsed more than once while sleeping ${onCalendarNeedle}. ${'Calendar details. '.repeat(45)}</p></dd>
      <dt id="Persistent="><span class="term"><code>Persistent=</code></span><a class="headerlink" href="#Persistent=">¶</a></dt>
      <dd><p>Takes a boolean argument. If true, ${persistentNeedle}. ${'Persistent details. '.repeat(45)}</p></dd>
      <dt id="RemainAfterElapse="><span class="term"><code>RemainAfterElapse=</code></span><a class="headerlink" href="#RemainAfterElapse=">¶</a></dt>
      <dd><p>Takes a boolean argument. If true, an elapsed timer will stay loaded so its state remains queryable.</p></dd>
    </dl></div>
  </div>
</div></body></html>`;

test('equalsAnchorFragment syntax accepts directive tokens and rejects routes, directives, multi-param, and double-escapes', () => {
  assert.deepEqual(equalsAnchorFragment(docUrl + '#Persistent='), { raw: 'Persistent=', id: 'Persistent=' });
  assert.deepEqual(equalsAnchorFragment(docUrl + '#Persistent%3D'), { raw: 'Persistent%3D', id: 'Persistent=' });
  assert.deepEqual(equalsAnchorFragment(docUrl + '#--flag=value'), { raw: '--flag=value', id: '--flag=value' });
  for (const bad of [
    '#Description', '#=', '#==', '#=leading', '#a=1&b=2', '#/foo=1', '#!/foo=1',
    '#%2Ffoo=1', '#%21/foo=1', '#:~:text=foo', '#Persistent=:~:text=foo',
    '#Persistent%253D', '#Persistent%ZZ', '#?a=1', '#' + 'a'.repeat(160) + '=',
  ]) {
    assert.equal(equalsAnchorFragment(docUrl + bad), undefined, bad);
  }
});

test('rendered same-document [¶] self-link witnesses cite whole document as not_scoped across Read Pages (1-GET batch), Fetch, and Read Saved Output find', async t => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    return new Response(systemdLikeHtml, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'max-age=120' },
    });
  });

  const uDesc = docUrl + '#Description';
  const uBogus = docUrl + '#BogusAnchor';
  const uActive = docUrl + '#OnActiveSec=';
  const uCal = docUrl + '#OnCalendar=';
  const uPers = docUrl + '#Persistent=';
  const uRem = docUrl + '#RemainAfterElapse=';
  const uMissingEq = docUrl + '#NueNonexistentAnchor=';
  const uBoot = docUrl + '#OnBootSec=';

  // Mixed batch shares 1 HTTP GET + 1 document.rendered; each URL is checked against the rendered text.
  const batch = ok(await call('read_pages', {
    urls: [uDesc, uBogus, uActive, uCal, uPers, uRem, uMissingEq, uBoot],
    query: `"${onCalendarNeedle}"`,
    reader: 'direct',
    ...caps(40000),
  }));
  assert.equal(fetches, 1, 'mixed batch on cacheable document should issue 1 HTTP GET');
  const [rDesc, rBogus, rActive, rCal, rPers, rRem, rMissingEq, rBoot] = batch.results;

  assert.equal(rDesc.url, uDesc);
  assert.equal(rDesc.passageScope.kind, 'fragment');
  assert.equal(rDesc.fragmentStatus, undefined);
  assert.deepEqual(rDesc.passages, []);

  assert.equal(rBogus.url, docUrl);
  assert.equal(rBogus.requestedUrl, uBogus);
  assert.equal(rBogus.fragmentStatus, 'unresolved');
  assert.equal(rBogus.passageScope.kind, 'first_window');

  for (const [row, req] of [[rActive, uActive], [rCal, uCal], [rPers, uPers], [rRem, uRem]]) {
    assert.equal(row.url, docUrl, req);
    assert.equal(row.finalUrl, docUrl, req);
    assert.equal(row.requestedUrl, req, req);
    assert.equal(row.fragmentStatus, 'not_scoped', req);
    assert.equal(row.passageScope, undefined, req);
    assert.equal(row.passages[0].text, onCalendarNeedle, req);
  }

  // Absent = anchors (and unlinked alias #OnBootSec=) stay opaque.
  for (const [row, req] of [[rMissingEq, uMissingEq], [rBoot, uBoot]]) {
    assert.equal(row.url, req, req);
    assert.equal(row.requestedUrl, undefined, req);
    assert.equal(row.fragmentStatus, undefined, req);
  }

  // Plain preview (no query) + Fetch + sourceContinuation round-trip.
  const preview = ok(await call('read_pages', { urls: [uPers], reader: 'direct', maxChars: 1000 })).results[0];
  assert.equal(preview.url, docUrl);
  assert.equal(preview.requestedUrl, uPers);
  assert.equal(preview.fragmentStatus, 'not_scoped');
  assert.equal(preview.sourceContinuation?.arguments?.url, uPers);

  const fetched = ok(await call('fetch', { url: uPers, reader: 'direct', maxChars: 1000 }));
  assert.equal(fetched.url, docUrl);
  assert.equal(fetched.id, uPers);
  assert.equal(fetched.metadata.finalUrl, docUrl);
  assert.equal(fetched.metadata.fragmentStatus, 'not_scoped');
  assert.equal(fetched.metadata.sourceContinuation.arguments.url, uPers);

  const continued = ok(await call('fetch', { ...fetched.metadata.sourceContinuation.arguments, maxChars: 1000 }));
  assert.equal(continued.url, docUrl);
  assert.equal(continued.id, uPers);
  assert.equal(continued.metadata.fragmentStatus, 'not_scoped');

  // Tight 1000B archive + Read Saved Output find round-trip (including unscopedFragment compaction).
  const tight = ok(await call('read_pages', {
    urls: [uCal, uPers],
    query: `"${onCalendarNeedle}"`,
    reader: 'direct',
    ...caps(1000),
  }));
  assert.ok(tight.continuation?.id);
  const { id } = tight.continuation;
  const fetchesBeforeFind = fetches;

  const findWide = ok(await call('read_output', { id, find: onCalendarNeedle, ...caps(4000) }));
  assert.deepEqual(findWide.matches.map(m => m.url), [docUrl, docUrl]);
  assert.deepEqual(findWide.matches.map(m => m.fragmentStatus), ['not_scoped', 'not_scoped']);
  assert.deepEqual(findWide.matches.map(m => m.requestedUrl), [uCal, uPers]);

  const findTight = ok(await call('read_output', { id, find: onCalendarNeedle, ...caps(1000) }));
  assert.deepEqual(findTight.matches.map(m => m.url), [docUrl, docUrl]);
  assert.deepEqual(findTight.matches.map(requestOf), [uCal, uPers]);

  const findOne = ok(await call('read_output', { id, sourceUrl: uPers, find: onCalendarNeedle, ...caps(2000) }));
  assert.equal(findOne.matches.length, 1);
  assert.equal(findOne.matches[0].url, docUrl);
  assert.equal(findOne.matches[0].fragmentStatus, 'not_scoped');
  assert.equal(findOne.matches[0].requestedUrl, uPers);

  const ambiguous = await call('read_output', { id, sourceUrl: docUrl, find: onCalendarNeedle, ...caps(2000) });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /several saved inputs.*requestedUrl/u);

  const compacted = await jsonSnapshot({
    results: [{ url: docUrl, unscopedFragment: '#Persistent=', text: `Before ${onCalendarNeedle} after.` }],
  }, 'read_pages');
  assert.equal(requestedReadUrl({ url: docUrl, unscopedFragment: '#Persistent=' }), uPers);
  const fromCompact = ok(await call('read_output', { id: compacted.id, sourceUrl: uPers, find: onCalendarNeedle, ...caps(2000) }));
  assert.equal(fromCompact.matches[0].url, docUrl);
  assert.equal(fromCompact.matches[0].fragmentStatus, 'not_scoped');
  assert.equal(fromCompact.matches[0].requestedUrl, uPers);

  assert.equal(fetches, fetchesBeforeFind);
});

test('Astra SPA/CSS/inline-style #page=6 counterexamples and non-permalink decoys stay opaque', async t => {
  const url = 'https://app.example.org/viewer.html';
  const body = 'Shared initial document prose for counterexample check.';
  const counterexamples = [
    ['JS hash-mutated SPA div#page=6',
      `<!doctype html><html><body><main><div id="page=6">${body}</div></main><script>if(location.hash==="#page=6")document.querySelector("main").textContent="Page 6 has entirely different content.";</script></body></html>`,
      '#page=6'],
    ['CSS class .inactive{display:none} div#page=6',
      `<!doctype html><html><head><style>.inactive{display:none}</style></head><body><main><p>${body}</p><div class="inactive" id="page=6">Hidden panel</div></main></body></html>`,
      '#page=6'],
    ['inline style="display:/**/none" div#page=6',
      `<!doctype html><html><body><main><p>${body}</p><div style="display:/**/none" id="page=6">Commented display none</div></main></body></html>`,
      '#page=6'],
    ['prose sentence ending with pilcrow link',
      `<!doctype html><html><body><main><p>${body}</p><p>Persistent= is explained at <a href="#Persistent=">¶</a></p></main></body></html>`,
      '#Persistent='],
    ['TOC bullet list with pilcrow link',
      `<!doctype html><html><body><main><p>${body}</p><ul><li>Persistent=<a href="#Persistent=">¶</a></li></ul></main></body></html>`,
      '#Persistent='],
    ['TOC ordinary link without pilcrow',
      `<!doctype html><html><body><main><p>${body}</p><p><a href="#Persistent=">Persistent=</a></p></main></body></html>`,
      '#Persistent='],
    ['fenced pre code block containing literal permalink markdown',
      `<!doctype html><html><body><main><p>${body}</p><pre>Persistent=[¶](${url}#Persistent=)</pre></main></body></html>`,
      '#Persistent='],
    ['cross-document pilcrow link',
      `<!doctype html><html><body><main><p>${body}</p><dt>Persistent=<a href="https://other.example.org/viewer.html#Persistent=">¶</a></dt></main></body></html>`,
      '#Persistent='],
  ];

  let html = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));

  for (const [label, markup, hash] of counterexamples) {
    html = markup;
    const u = url + hash;
    const rp = ok(await call('read_pages', { urls: [u], query: `"${body}"`, reader: 'direct' })).results[0];
    assert.equal(rp.url, u, `read_pages must keep opaque: ${label}`);
    assert.equal(rp.fragmentStatus, undefined, label);
    assert.equal(rp.requestedUrl, undefined, label);

    const ft = ok(await call('fetch', { url: u, reader: 'direct', maxChars: 1000 }));
    assert.equal(ft.url, u, `fetch must keep opaque: ${label}`);
    assert.equal(ft.metadata.fragmentStatus, undefined, label);
  }
});

test('<base>, redirects, HTTP 206, raw, plain text, percent-encoding, and hosted readers preserve boundaries', async t => {
  const url = 'https://docs.example.org/spec.html';
  const sentence = 'Canonical normative sentence in the document body.';
  const validHtml = `<html><body><main><dt id="Persistent="><code>Persistent=</code><a href="#Persistent=">¶</a></dt><dd><p>${sentence}</p></dd></main></body></html>`;
  let body = validHtml;
  let headers = { 'content-type': 'text/html; charset=utf-8' };
  let status = 200;
  let redirectLocation;

  t.mock.method(globalThis, 'fetch', async (input) => {
    const href = String(input);
    if (redirectLocation && href.startsWith(url))
      return new Response(null, { status: 302, headers: { location: redirectLocation } });
    if (href.startsWith('https://r.jina.ai/'))
      return new Response(`Title: Spec\nURL Source: ${url}\n\nPersistent=[¶](${url}#Persistent=)\n${sentence}\n${'More prose. '.repeat(20)}`, {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    return new Response(body, { status, headers });
  });

  // Single-decoded #Persistent%3D matches rendered #Persistent= permalink.
  const enc = ok(await call('read_pages', { urls: [url + '#Persistent%3D'], query: `"${sentence}"`, reader: 'direct' })).results[0];
  assert.equal(enc.url, url);
  assert.equal(enc.requestedUrl, url + '#Persistent%3D');
  assert.equal(enc.fragmentStatus, 'not_scoped');

  // Fragment-free 302 redirect still matches rendered permalink on final document.
  redirectLocation = 'https://docs.example.org/final.html';
  const cleanRedir = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'direct' })).results[0];
  assert.equal(cleanRedir.url, 'https://docs.example.org/final.html');
  assert.equal(cleanRedir.requestedUrl, url + '#Persistent=');
  assert.equal(cleanRedir.fragmentStatus, 'not_scoped');

  // Explicit redirect fragment refuses downgrade.
  for (const loc of ['https://docs.example.org/final.html#Other=', 'https://docs.example.org/final.html#']) {
    redirectLocation = loc;
    const redir = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'direct' })).results[0];
    assert.equal(redir.url, url + '#Persistent=', loc);
    assert.equal(redir.fragmentStatus, undefined, loc);
  }
  redirectLocation = undefined;

  // <base href> pointing elsewhere resolves href="#Persistent=" to the other URL, so same-doc check rejects it automatically.
  body = `<html><head><base href="https://other.example.org/spec.html"></head><body><main><dt id="Persistent=">Persistent=<a href="#Persistent=">¶</a></dt><p>${sentence}</p></main></body></html>`;
  const withBase = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'direct' })).results[0];
  assert.equal(withBase.url, url + '#Persistent=');
  assert.equal(withBase.fragmentStatus, undefined);

  // HTTP 206, format:"raw", text/plain, and Hosted reader (Jina) all stay unchanged.
  body = validHtml;
  status = 206;
  headers = { 'content-type': 'text/html; charset=utf-8', 'content-range': 'bytes 0-99/500' };
  const partial = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'direct' })).results[0];
  assert.equal(partial.url, url + '#Persistent=');
  assert.equal(partial.fragmentStatus, undefined);

  status = 200;
  headers = { 'content-type': 'text/html; charset=utf-8' };
  const rawFetch = ok(await call('fetch', { url: url + '#Persistent=', reader: 'direct', format: 'raw', maxChars: 1000 }));
  assert.equal(rawFetch.url, url + '#Persistent=');
  assert.equal(rawFetch.metadata.fragmentStatus, undefined);

  headers = { 'content-type': 'text/plain; charset=utf-8' };
  const plainResp = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'direct' })).results[0];
  assert.equal(plainResp.url, url + '#Persistent=');
  assert.equal(plainResp.fragmentStatus, undefined);

  const hosted = ok(await call('read_pages', { urls: [url + '#Persistent='], query: `"${sentence}"`, reader: 'jina' })).results[0];
  assert.equal(hosted.url, url + '#Persistent=');
  assert.equal(hosted.fragmentStatus, undefined);
});
