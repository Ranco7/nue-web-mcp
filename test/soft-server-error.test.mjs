import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interstitialReason, unreadableReason } from '../lib/reader-quality.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const npsUrl = 'https://www.nps.gov/yell/learn/nature/geysers.htm';
const healthyBody = 'Yellowstone National Park contains more than half of the world\'s active geysers, driven by an active volcanic heat source beneath the caldera. '.repeat(6);

function npsSoft503Html() {
  const navLinks = Array.from({ length: 120 }, (_, i) =>
    `<li><a href="/park/section-${i}.htm">Park Section ${i} Information</a></li>`).join('\n');
  return `<!doctype html><html lang="en"><head><title>Temporary Server Error - CMSB</title></head><body>
    <div id="top-nav"><h4>Skip within this page:</h4><ul>${navLinks}</ul></div>
    <div id="content"><h1 class="page-title">Temporary Server Error (503)</h1>
      <div class="textWrappedAroundImage">We're sorry, but we cannot provide the page you requested right now.</div>
    </div>
    <div id="site-map"><p>Site Map</p><ul><li><a href="http://www.doi.gov/">\n</a></li></ul><p>Last Updated: 04/13/2012</p></div>
  </body></html>`;
}

async function invoke(name, args) {
  const def = full.find(t => t.name === `nue_mcp_${name}`);
  return callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
}

test('rejects HTTP-200 soft-503 error pages wrapped in site navigation and falls back in auto mode', async t => {
  const errorHtml = npsSoft503Html();
  let exaCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (url.startsWith('https://mcp.exa.ai')) {
      exaCalls++;
      return Response.json({
        jsonrpc: '2.0', id: 1,
        result: { content: [{ type: 'text', text: `Title: Geysers - Yellowstone\n\n${healthyBody}` }] },
      });
    }
    if (url.startsWith('https://r.jina.ai/')) {
      return new Response(`Title: Temporary Server Error - CMSB\nURL Source: ${npsUrl}\n\n# Temporary Server Error (503)\n\nWe're sorry, but we cannot provide the page you requested right now.`);
    }
    return new Response(errorHtml, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-cache': 'Hit from cloudfront' },
    });
  });

  // Explicit Direct Read Pages fails cleanly instead of returning attempts.ok: true.
  const directRp = await invoke('read_pages', { urls: [npsUrl], reader: 'direct', maxUtf8Bytes: 6000 });
  assert.equal(directRp.isError, undefined);
  const directRow = directRp.structuredContent.results[0];
  assert.ok(directRow.error, 'soft-503 must produce an error row on explicit Direct');
  assert.equal(directRow.attempts[0].ok, false);
  assert.equal(directRow.attempts[0].code, 'EMPTY');

  // Explicit Jina returning the same cached soft-503 HTML is also rejected.
  const jinaRp = await invoke('read_pages', { urls: [npsUrl], reader: 'jina', maxUtf8Bytes: 6000 });
  assert.ok(jinaRp.structuredContent.results[0].error);
  assert.equal(jinaRp.structuredContent.results[0].attempts[0].ok, false);

  // Auto mode rejects Direct soft-503 and recovers real content from Exa.
  const autoRp = await invoke('read_pages', { urls: [npsUrl], reader: 'auto', maxUtf8Bytes: 6000 });
  const autoRow = autoRp.structuredContent.results[0];
  assert.equal(autoRow.error, undefined);
  assert.equal(autoRow.reader, 'exa');
  assert.ok(autoRow.text.includes('Yellowstone National Park contains more than half'));
  assert.ok(autoRow.attempts.some(a => a.extractor === 'direct' && a.ok === false));
  assert.ok(exaCalls >= 1);

  // Explicit format: raw still allows inspecting the raw 200 HTML response.
  const rawFetch = await invoke('fetch', { url: npsUrl, reader: 'direct', format: 'raw', maxChars: 20000, maxUtf8Bytes: 40000 });
  assert.equal(rawFetch.isError, undefined);
  assert.ok(rawFetch.structuredContent.text.includes('Temporary Server Error (503)'));

  // Local inspect_page rejects soft-503 instead of certifying an observation receipt.
  const inspected = await invoke('inspect_page', { url: npsUrl, engine: 'local', captureObservation: true });
  assert.equal(inspected.isError, true);
  assert.match(inspected.content[0].text, /upstream error page/i);
});

test('does not false-positive on 503 docs, terse RFC references, postmortems, plain/partial/excerpt responses, or hostile links', async t => {
  // 1. MDN-style 503 documentation page.
  assert.equal(
    interstitialReason(
      '# 503 Service Unavailable\n\nThe HTTP 503 Service Unavailable server error response status code indicates that the server is not ready to handle the request. ' +
      'Common causes are a server that is down for maintenance or overloaded. '.repeat(8),
      '503 Service Unavailable - HTTP | MDN',
    ),
    undefined,
  );

  // 2. Terse third-person RFC 9110 / status reference page (low word count, error-only title).
  assert.equal(
    interstitialReason(
      '# 503 Service Unavailable\n\nThe 503 status code indicates that the server is currently unable to handle the request due to a temporary overload or scheduled maintenance.',
      '503 Service Unavailable',
    ),
    undefined,
  );

  // 3. Troubleshooting / postmortem article quoting the exact NPS apology inside real prose.
  assert.equal(
    interstitialReason(
      `# Troubleshooting Temporary Server Error (503)\n\nDuring the outage, users saw "We're sorry, but we cannot provide the page you requested right now." ` +
      'To diagnose origin saturation behind CloudFront, inspect edge cache headers and backend pool utilization. '.repeat(8),
      'Temporary Server Error - Postmortem',
    ),
    undefined,
  );

  // 4. Short docs example with a Markdown code fence.
  assert.equal(
    interstitialReason(
      "Custom template:\n```html\n<p>We're sorry, but we cannot provide the page you requested right now.</p>\n```",
      'Temporary Server Error',
    ),
    undefined,
  );

  // 5. Direct plain text, HTTP 206 partial, and Parallel excerpts must skip low-prose soft-503 detection.
  const terseApology = "We're sorry, but we cannot provide the page you requested right now.";
  assert.equal(unreadableReason({ text: terseApology, title: 'Temporary Server Error', plain: true, extractor: 'direct' }, false), undefined);
  assert.equal(unreadableReason({ text: terseApology, title: 'Temporary Server Error', semantic: true, extractor: 'direct' }, false, { partial: true }), undefined);
  assert.equal(unreadableReason({ text: terseApology, title: 'Temporary Server Error', semantic: true, extractor: 'parallel' }, false), undefined);

  // 6. Real HTTP 206 partial HTML through fetchDirect must not be rejected as soft-503.
  const partialUrl = 'https://docs.example.org/partial-503.html';
  t.mock.method(globalThis, 'fetch', async () => new Response(npsSoft503Html(), {
    status: 206,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-range': 'bytes 0-12000/35000' },
  }));
  const partialRes = await invoke('fetch', { url: partialUrl, reader: 'direct', maxChars: 12000, maxUtf8Bytes: 20000 });
  assert.equal(partialRes.isError, undefined);

  // 7. Continuous CJK technical prose quoting an English apology must not under-count as 1 word.
  const cjkArticle =
    '这是一段详细的中文技术文档，解释为什么上游源站会出现临时不可用错误以及如何排查边缘缓存配置策略。'.repeat(14) +
    " We're sorry, but we cannot provide the page you requested right now.";
  assert.equal(interstitialReason(cjkArticle, 'Temporary Server Error'), undefined);

  // 8. Two-sentence temporary unavailability copy is caught when corroborated by error title and low prose.
  assert.equal(
    interstitialReason('# 503 Service Unavailable\n\nThis service is temporarily unavailable. Please try again later.', '503 Service Unavailable'),
    'access challenge or upstream error page',
  );

  // 9. Strict linear-time behavior on adversarial repeated unclosed link targets.
  for (const hostile of [
    '['.repeat(50000) + 'a](' + '('.repeat(50000),
    '[a]('.repeat(16000),
  ]) {
    const t0 = performance.now();
    assert.equal(interstitialReason(hostile, 'Temporary Server Error'), undefined);
    assert.ok(performance.now() - t0 < 100, 'boundedNonLinkProse must stay strictly linear on hostile links');
  }
});
