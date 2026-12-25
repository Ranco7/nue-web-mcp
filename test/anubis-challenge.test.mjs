import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anubisChallengeReason } from '../lib/reader-quality.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const invoke = (name, args) => {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  return callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
};

function anubisV117Html({ basePrefix = '', lang = 'en', title = "Making sure you&#39;re not a bot!" } = {}) {
  return `<!DOCTYPE html><html lang="${lang}"><head><title>${title}</title>
<link rel="stylesheet" href="${basePrefix}/.within.website/x/xess/xess.min.css"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<meta name="robots" content="noindex,nofollow"/>
<script id="anubis_version" type="application/json">"v1.17.0"</script>
<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast","difficulty":4},"challenge":"0123456789abcdef"}</script>
<script id="anubis_base_prefix" type="application/json">${JSON.stringify(basePrefix)}</script>
</head><body id="top"><main><h1 id="title" class="centered-div">${title}</h1>
<div class="centered-div">
<img id="image" style="width:100%;max-width:256px;" src="${basePrefix}/.within.website/x/cmd/anubis/static/img/pensive.webp?cacheBuster=v1.17.0"/>
<p id="status">Loading...</p>
<script async type="module" src="${basePrefix}/.within.website/x/cmd/anubis/static/js/main.mjs?cacheBuster=v1.17.0"></script>
<div id="progress" role="progressbar" aria-labelledby="status"><div class="bar-inner"></div></div>
<details><summary>Why am I seeing this?</summary>
<p>You are seeing this because the administrator of this website has set up <a href="https://github.com/TecharoHQ/anubis">Anubis</a> to protect the server against the scourge of AI companies aggressively scraping websites.</p>
<p>Anubis uses a Proof-of-Work scheme in the vein of Hashcash. Please note that Anubis requires the use of modern JavaScript features that plugins like JShelter will disable.</p>
</details>
<noscript><p>Sadly, you must enable JavaScript to get past this challenge.</p></noscript>
<div id="testarea"></div></div>
<footer><p>Protected by <a href="https://github.com/TecharoHQ/anubis">Anubis</a> from <a href="https://techaro.lol">Techaro</a>.</p></footer>
</main></body></html>`;
}

function anubisV129Html({ algorithm = 'fast', lang = 'en', title = "Making sure you're not a bot!", basePrefix = '', body } = {}) {
  const challengeObj = {
    rules: { algorithm, difficulty: 4 },
    challenge: { id: '0195a1b2-c3d4-7000-8000-000000000001', method: algorithm, randomData: 'deadbeef', difficulty: 4 },
  };
  return `<!DOCTYPE html><html lang="${lang}"><head><title>${title}</title>
<meta name="robots" content="noindex,nofollow"/>
<script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">${JSON.stringify(challengeObj)}</script>
<script id="anubis_base_prefix" type="application/json">${JSON.stringify(basePrefix)}</script>
<script id="anubis_public_url" type="application/json">""</script>
</head><body id="top"><main><h1 id="title" class="centered-div">${title}</h1>
${body ?? `<div class="centered-div"><img id="image" src="${basePrefix}/.within.website/x/cmd/anubis/static/img/pensive.webp?cacheBuster=v1.29.1"/><p id="status">Loading...</p></div>`}
</main></body></html>`;
}

function anubisV115Html(basePrefix = '') {
  return `<!DOCTYPE html><html><head><title>Making sure you&#39;re not a bot!</title>
<script id="anubis_version" type="application/json">"v1.15.0"</script>
</head><body id="top"><main><center><h1 id="title">Making sure you&#39;re not a bot!</h1></center>
<div class="centered-div">
<img id="image" src="${basePrefix}/.within.website/x/cmd/anubis/static/img/pensive.webp?cacheBuster=v1.15.0"/>
<p id="status">Loading...</p>
<script async type="module" src="${basePrefix}/.within.website/x/cmd/anubis/static/js/main.mjs?cacheBuster=v1.15.0"></script>
<div id="testarea"></div></div></main></body></html>`;
}

function anubisDenyHtml({ img = 'reject.webp', basePrefix = '' } = {}) {
  return `<!DOCTYPE html><html lang="en"><head><title>Oh noes!</title>
<script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">null</script>
</head><body id="top"><main><h1 id="title" class="centered-div">Oh noes!</h1>
<div class="centered-div"><img id="image" alt="Sad Anubis" src="${basePrefix}/.within.website/x/cmd/anubis/static/img/${img}?cacheBuster=v1.29.1"/>
<p>Access Denied: error code deadbeef.</p></div></main></body></html>`;
}

test('Anubis HTTP-200 challenge fails honestly as terminal AUTH with zero false citations, zero retries, and zero provider failover', async t => {
  const target = 'https://pleiades.stoa.org/places/423025';
  const html = anubisV117Html();
  let directHits = 0;
  let externalProviderHits = 0;
  let noStore = true;

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href.startsWith('https://pleiades.stoa.org/')) {
      directHits++;
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          ...(noStore ? { 'cache-control': 'no-store' } : { 'cache-control': 'max-age=60' }),
        },
      });
    }
    externalProviderHits++;
    throw new Error(`unexpected fallback provider fetch: ${href}`);
  });

  // 1. Direct read_pages (exact consumer scenario): no ok:true, no passages, no false citation.
  const rpDirect = await invoke('read_pages', { urls: [target], query: 'Rome', reader: 'direct', maxUtf8Bytes: 4500 });
  assert.equal(rpDirect.isError, undefined);
  const directRow = rpDirect.structuredContent.results[0];
  assert.match(directRow.error, /Anubis bot-verification challenge/u);
  assert.equal(directRow.passages, undefined);
  assert.equal(directRow.text, undefined);
  assert.equal(directRow.attempts.length, 1);
  assert.equal(directRow.attempts[0].ok, false);
  assert.equal(directRow.attempts[0].code, 'AUTH');
  assert.equal(externalProviderHits, 0);

  // 2. Auto read_pages & Auto fetch: terminal AUTH stops immediately without switching to Exa/Jina/Firecrawl/Parallel.
  const rpAuto = await invoke('read_pages', { urls: [target], reader: 'auto', maxUtf8Bytes: 4500 });
  assert.equal(rpAuto.structuredContent.results[0].attempts.length, 1);
  assert.equal(rpAuto.structuredContent.results[0].attempts[0].code, 'AUTH');
  assert.equal(externalProviderHits, 0);

  const fetchAuto = await invoke('fetch', { url: target, reader: 'auto', maxUtf8Bytes: 4500 });
  assert.equal(fetchAuto.isError, true);
  assert.match(fetchAuto.content[0].text, /^AUTH: .*Anubis bot-verification challenge/u);
  assert.equal(externalProviderHits, 0);

  // 3. Batched shared-URL read_pages even if a proxy strips Cache-Control: no-store: 1 GET, zero reusedDocument retry, zero failover.
  noStore = false;
  directHits = 0;
  const rpBatched = await invoke('read_pages', {
    urls: [`${target}#overview`, `${target}#names`],
    reader: 'auto',
    maxUtf8Bytes: 4500,
  });
  assert.equal(directHits, 1, 'must not trigger reusedDocument retry');
  assert.equal(externalProviderHits, 0);
  for (const row of rpBatched.structuredContent.results) {
    assert.match(row.error, /Anubis bot-verification challenge/u);
    assert.equal(row.attempts.length, 1);
    assert.equal(row.attempts[0].code, 'AUTH');
  }
  noStore = true;

  // 4. Explicit format:"raw" keeps raw HTML verbatim contract.
  const rawFetch = await invoke('fetch', { url: target, reader: 'direct', format: 'raw', maxChars: 10000, maxUtf8Bytes: 16000 });
  assert.equal(rawFetch.isError, undefined);
  assert.equal(rawFetch.structuredContent.text, html);

  // 5. inspect_page (local plain, local preferMarkdown, local captureObservation, local jsonLd) all fail as AUTH without extra fetches.
  for (const extra of [
    {},
    { preferMarkdown: true },
    { captureObservation: true },
    { jsonLd: { type: 'Place' } },
  ]) {
    directHits = 0;
    const inspected = await invoke('inspect_page', { url: target, engine: 'local', ...extra });
    assert.equal(inspected.isError, true);
    assert.match(inspected.content[0].text, /^AUTH: .*Anubis/u);
    assert.equal(directHits, 1);
  }

  // 6. crawl_site (engine:"local") reports error and extracts no text or links.
  const crawled = await invoke('crawl_site', { url: target, engine: 'local', limit: 2, depth: 1 });
  assert.equal(crawled.isError, undefined);
  assert.match(crawled.structuredContent.results[0].error, /Anubis bot-verification challenge/u);
  assert.equal(crawled.structuredContent.results[0].text, undefined);

  // 7. nue_mcp_search bare URL hitting Anubis fails as terminal AUTH with zero provider failover.
  const bareSearch = await invoke('search', { query: target });
  assert.equal(bareSearch.isError, true);
  assert.match(bareSearch.content[0].text, /^AUTH: .*Anubis bot-verification challenge/u);
  assert.equal(externalProviderHits, 0);
});

test('Anubis detector covers v1.15-v1.29+, all challenge methods, locales, BasePrefix, and DENY while preserving docs, bench, StaticHappy, 403, and 206', async t => {
  // Positive structural matches across versions, methods, locales, BasePrefix, and HTTP-200 DENY.
  assert.equal(anubisChallengeReason(anubisV117Html(), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV117Html({ basePrefix: '/rififi' }), 'application/xhtml+xml'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV129Html({ algorithm: 'fast', lang: 'zh-CN', title: '正在确认你不是机器人！' }), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV129Html({ algorithm: 'metarefresh', body: '<div class="centered-div"><p id="status">Loading...</p></div>' }), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV129Html({ algorithm: 'preact', basePrefix: '/myapp' }), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV115Html(), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisV115Html('/rififi'), 'text/html'), 'challenge');
  assert.equal(anubisChallengeReason(anubisDenyHtml({ img: 'reject.webp' }), 'text/html'), 'deny');
  assert.equal(anubisChallengeReason(anubisDenyHtml({ img: 'sad.webp', basePrefix: '/app' }), 'text/html'), 'deny');

  // Negative controls: Anubis bench & StaticHappy pages must NOT be flagged.
  const staticHappy = `<!DOCTYPE html><html><head><title>You are not a bot!</title>
<script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">null</script>
</head><body><main><h1 id="title">You are not a bot!</h1>
<div class="centered-div"><img src="/.within.website/x/cmd/anubis/static/img/happy.webp?cacheBuster=v1.29.1"/><p>Check endpoint.</p></div></main></body></html>`;
  assert.equal(anubisChallengeReason(staticHappy, 'text/html'), undefined);

  const benchPage = `<!DOCTYPE html><html><head><title>Benchmarking Anubis!</title>
<script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">null</script>
</head><body><main><h1 id="title">Benchmarking Anubis!</h1>
<div class="centered-div"><img id="image" src="/.within.website/x/cmd/anubis/static/img/pensive.webp?cacheBuster=v1.29.1"/>
<p id="status">Loading...</p><script async type="module" src="/.within.website/x/cmd/anubis/static/js/bench.mjs?cacheBuster=v1.29.1"></script></div></main></body></html>`;
  assert.equal(anubisChallengeReason(benchPage, 'text/html'), undefined);

  // Docs/tutorials/blogs discussing Anubis, quoting escaped markup, or embedding in inert containers (<pre>/<code>/<template>/<noscript>/<!-- -->).
  const docsWithExamples = `<!DOCTYPE html><html><head><title>Understanding Anubis PoW Challenges</title></head><body>
<article><h1>Making sure you're not a bot!</h1>
<p>When a site deploys Anubis, visitors see "Making sure you're not a bot!" and Loading...</p>
<pre><code>&lt;script id="anubis_version" type="application/json"&gt;"v1.29.1"&lt;/script&gt;
&lt;script id="anubis_challenge" type="application/json"&gt;{"rules":{"algorithm":"fast"},"challenge":"abc"}&lt;/script&gt;</code></pre>
<template><head><script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast"},"challenge":"abc"}</script></head></template>
<!-- <head><script id="anubis_version" type="application/json">"v1.29.1"</script></head> -->
</article></body></html>`;
  assert.equal(anubisChallengeReason(docsWithExamples, 'text/html'), undefined);

  // Non-HTML media types carrying literal Anubis HTML source must never trigger HTML detection.
  assert.equal(anubisChallengeReason(anubisV117Html(), 'text/plain'), undefined);
  assert.equal(anubisChallengeReason(anubisV117Html(), 'application/json'), undefined);
  assert.equal(anubisChallengeReason(anubisV117Html(), 'text/markdown'), undefined);

  // Truncated HTTP 206 cutting off mid-script fails open safely.
  const truncated206 = `<!DOCTYPE html><html><head><script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast"},"challenge":"abc"`;
  assert.equal(anubisChallengeReason(truncated206, 'text/html'), undefined);

  // Cross-origin spoofed .within.website asset URL in v1.15 shape must NOT match.
  const crossOrigin = anubisV115Html().replaceAll('/.within.website/', 'https://cdn.example.org/.within.website/');
  assert.equal(anubisChallengeReason(crossOrigin, 'text/html'), undefined);

  // External <script src="..."> with matching id/type ignores inline text per HTML spec.
  const externalScript = anubisV117Html().replace('<script id="anubis_version"', '<script src="/app.js" id="anubis_version"');
  assert.equal(anubisChallengeReason(externalScript, 'text/html'), undefined);

  // Prototype pollution / empty challenge object must NOT match.
  const emptyChallenge = `<!DOCTYPE html><html><head>
<script id="anubis_version" type="application/json">"v1.29.1"</script>
<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast"},"challenge":{}}</script>
</head><body><main><p>Normal content.</p></main></body></html>`;
  assert.equal(anubisChallengeReason(emptyChallenge, 'text/html'), undefined);

  // Existing HTTP 403 failover contract in auto mode remains intact (Direct 403 -> Exa recovery).
  const body = 'Roman settlements and gazetteer entries documented in Pleiades provide geographic coordinates and historical periods. '.repeat(4);
  let exaCalls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href.startsWith('https://mcp.exa.ai')) {
      exaCalls++;
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: `Title: Article\n\n${body}` }] } });
    }
    if (href === 'https://example.org/403-page') return new Response('Forbidden', { status: 403 });
    if (href === 'https://example.org/partial-html') {
      return new Response('<!doctype html><html><head><title>Doc</title></head><body><main><p>Partial body text.</p></main></body></html>', {
        status: 206,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-range': 'bytes 0-115/500' },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });
  const recovered403 = await invoke('read_pages', { urls: ['https://example.org/403-page'], reader: 'auto', maxUtf8Bytes: 4500 });
  assert.equal(recovered403.structuredContent.results[0].error, undefined);
  assert.equal(recovered403.structuredContent.results[0].reader, 'exa');
  assert.ok(exaCalls >= 1);

  // Existing HTTP 206 normal partial HTML remains intact.
  const partialOk = await invoke('fetch', { url: 'https://example.org/partial-html', reader: 'direct', maxUtf8Bytes: 4500 });
  assert.equal(partialOk.isError, undefined);
  assert.ok(partialOk.structuredContent.text.includes('Partial body text.'));
});

test('map_site rejects Anubis challenge HTML across internal raw paths while preserving legitimate independent robots/sitemap and user format:raw', async t => {
  const origin = 'https://pleiades.stoa.org';
  const target = `${origin}/places/423025`;
  const challengeWithImprint = anubisV129Html({
    body: `<div class="centered-div"><img id="image" src="/.within.website/x/cmd/anubis/static/img/pensive.webp?cacheBuster=v1.29.1"/><p id="status">Loading...</p></div>
<footer><div class="centered-div"><p>Impressum -- <a href="/.within.website/x/cmd/anubis/api/imprint">Imprint</a></p></div></footer>`,
  });
  const xmlSitemap = '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://pleiades.stoa.org/places/423025</loc></url><url><loc>https://pleiades.stoa.org/about</loc></url></urlset>';

  // 1. Challenge HTML with Imprint link + 404 robots/sitemap: stops before extracting/following Imprint (3 GETs only, 0 links).
  let seen = [];
  let mode = 'all-missing';
  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    const baseHref = href.split('#', 1)[0];
    seen.push(href);
    if (baseHref === target) return new Response(challengeWithImprint, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    if (href === `${origin}/robots.txt`) {
      if (mode === 'valid-robots-sitemap') return new Response(`Sitemap: ${origin}/sitemap.xml\n`, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      if (mode === 'all-anubis') return new Response(challengeWithImprint, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return new Response('', { status: 404 });
    }
    if (href === `${origin}/sitemap.xml`) {
      if (mode === 'valid-robots-sitemap') return new Response(xmlSitemap, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8' } });
      if (mode === 'all-anubis') return new Response(challengeWithImprint, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      return new Response('', { status: 404 });
    }
    if (href === `${origin}/about`) {
      return new Response(challengeWithImprint, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (href === `${origin}/llms.txt` || href === `${origin}/places/llms.txt`) {
      return new Response(challengeWithImprint, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  const localEmpty = await invoke('map_site', { url: target, engine: 'local', limit: 30 });
  assert.equal(localEmpty.isError, undefined);
  assert.deepEqual(localEmpty.structuredContent.links, []);
  assert.equal(localEmpty.structuredContent.discovered, 0);
  assert.equal(localEmpty.structuredContent.truncated, false);
  assert.deepEqual(localEmpty.structuredContent.stages, ['sitemap']);
  assert.ok(localEmpty.structuredContent.warnings.some(w => /Anubis bot-verification challenge/u.test(w)));
  assert.deepEqual(seen.sort(), [target, `${origin}/robots.txt`, `${origin}/sitemap.xml`].sort());

  // 2. Default map_site (omitted engine, Firecrawl key set) does NOT fall back to Firecrawl or site-search when home is Anubis.
  seen = [];
  const mapDef = full.find(tool => tool.name === 'nue_mcp_map_site');
  const defaultMap = await callTool(mapDef, mapDef.input.parse({ url: target, limit: 10 }), { apiKey: 'test-key', fetch: { publicOnly: true } });
  assert.equal(defaultMap.isError, undefined);
  assert.deepEqual(defaultMap.structuredContent.links, []);
  assert.deepEqual(seen.sort(), [target, `${origin}/robots.txt`, `${origin}/sitemap.xml`].sort());

  // 3. Independent legitimate robots.txt + sitemap.xml are preserved even when home (with #fragment) and linked /about return Anubis; challenged inputTarget is not re-fetched.
  mode = 'valid-robots-sitemap';
  seen = [];
  const withSitemap = await invoke('map_site', { url: `${target}#top`, engine: 'local', limit: 30 });
  assert.equal(withSitemap.isError, undefined);
  assert.deepEqual(withSitemap.structuredContent.links.map(l => l.url), [target, `${origin}/about`]);
  assert.ok(withSitemap.structuredContent.links.every(l => l.firstSource === 'sitemap'));
  assert.ok(!withSitemap.structuredContent.links.some(l => l.url.includes('imprint')));
  assert.ok(!seen.some(u => u.includes('imprint')));
  assert.equal(seen.filter(u => u.split('#', 1)[0] === target).length, 1, 'confirmed Anubis input URL must not be re-fetched');

  // 4. Anubis HTML returned at robots.txt, sitemap.xml, feed, and llms.txt yields 0 links and Anubis warnings.
  mode = 'all-anubis';
  seen = [];
  const allBlocked = await invoke('map_site', { url: target, engine: 'local', limit: 30 });
  assert.equal(allBlocked.structuredContent.discovered, 0);
  assert.equal(allBlocked.structuredContent.warnings.filter(w => /Anubis bot-verification challenge/u.test(w)).length, 3);
  assert.deepEqual(seen.sort(), [target, `${origin}/robots.txt`, `${origin}/sitemap.xml`].sort());

  const feedBlocked = await invoke('map_site', { url: target, engine: 'feed', limit: 10 });
  assert.deepEqual(feedBlocked.structuredContent.links, []);
  assert.ok(feedBlocked.structuredContent.warnings.some(w => /Anubis bot-verification challenge/u.test(w)));

  const llmsBlocked = await invoke('map_site', { url: target, engine: 'llms', limit: 10 });
  assert.deepEqual(llmsBlocked.structuredContent.links, []);
  assert.ok(llmsBlocked.structuredContent.warnings.some(w => /Anubis bot-verification challenge/u.test(w)));

  // 5. Explicit user format:"raw" fetch still returns raw Anubis HTML verbatim.
  const rawUser = await invoke('fetch', { url: target, reader: 'direct', format: 'raw', maxChars: 12000, maxUtf8Bytes: 16000 });
  assert.equal(rawUser.isError, undefined);
  assert.equal(rawUser.structuredContent.text, challengeWithImprint);
});
