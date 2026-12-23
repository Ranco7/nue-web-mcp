import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { fetchDirect, DIRECT_MAX_BYTES } from '../lib/reader-registry.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const fetchTool = getTools('full').find(tool => tool.name === 'nue_mcp_fetch');
const readPagesTool = getTools('full').find(tool => tool.name === 'nue_mcp_read_pages');
const inspectTool = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function stalledResponse(headers, status = 200) {
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull() {
      pulled++;
      // Never enqueue or close: draining this stream would hang until timeout.
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return {
    response: new Response(body, { status, headers }),
    stats: () => ({ pulled, cancelled }),
  };
}

function chunkedBytesResponse(totalBytes, headers) {
  const chunk = new Uint8Array(64 * 1024).fill(0x25);
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const next = Math.min(chunk.byteLength, totalBytes - sent);
      sent += next;
      controller.enqueue(next === chunk.byteLength ? chunk : chunk.subarray(0, next));
    },
  });
  return new Response(body, { status: 200, headers });
}

test('oversized and opaque/generic MIME responses keep TOO_LARGE failover contract', { timeout: 5_000 }, async t => {
  const ndjsonUrl = 'https://storage.example.org/quickdraw/cat.ndjson';
  const gzipUrl = 'https://storage.example.org/logs/events.json.gz';
  const hugeZipUrl = 'https://storage.example.org/releases/huge.zip';
  const chunkedOpaqueUrl = 'https://storage.example.org/stream/big.ndjson';
  const exaUrl = 'https://mcp.exa.ai/mcp';
  const evidence = '{"word":"cat","countrycode":"US","recognized":true,"drawing":[[[10,20],[30,40]]]} '.repeat(6).trim();
  const trackers = [];

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href === exaUrl) {
      return Response.json({ result: { content: [{ type: 'text', text: evidence }] } });
    }
    if (href === ndjsonUrl) {
      const s = stalledResponse({ 'content-type': 'application/octet-stream', 'content-length': '76676944' });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === gzipUrl) {
      const s = stalledResponse({ 'content-type': 'application/gzip', 'content-length': '47035396' });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === hugeZipUrl) {
      const s = stalledResponse({ 'content-type': 'application/zip', 'content-length': '52428800' });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === chunkedOpaqueUrl) {
      return chunkedBytesResponse(DIRECT_MAX_BYTES + 1024 * 1024, { 'content-type': 'application/octet-stream' });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  // 76.7 MB application/octet-stream (e.g. NDJSON dataset) stays TOO_LARGE and falls back to Exa.
  const ndjson = await callTool(fetchTool, { url: ndjsonUrl }, { fetch: { publicOnly: true } });
  assert.equal(ndjson.isError, undefined, ndjson.content[0]?.text);
  assert.equal(ndjson.structuredContent.text, evidence);
  assert.equal(ndjson.structuredContent.metadata.extractor, 'exa');
  assert.equal(ndjson.structuredContent.metadata.attempts[0].code, 'TOO_LARGE');
  assert.deepEqual(trackers[0](), { pulled: 0, cancelled: true });

  // Oversized application/gzip, oversized application/zip, and chunked >12 MiB octet-stream all stay TOO_LARGE.
  for (const [index, target] of [[1, gzipUrl], [2, hugeZipUrl]]) {
    await assert.rejects(
      () => fetchDirect(target, undefined, true),
      error => error.code === 'TOO_LARGE' && error.failover === true,
    );
    assert.deepEqual(trackers[index](), { pulled: 0, cancelled: true });
  }
  await assert.rejects(
    () => fetchDirect(chunkedOpaqueUrl, undefined, true),
    error => error.code === 'TOO_LARGE' && error.failover === true,
  );
});

test('local inspect verifies PDF cap when decoded length is unknown, and cancels early when proven within cap', { timeout: 5_000 }, async t => {
  const chunked13mUrl = 'https://spec.example.org/chunked-13m.pdf';
  const gzip13mUrl = 'https://spec.example.org/gzip-13m.pdf';
  const declared13mUrl = 'https://spec.example.org/declared-13m.pdf';
  const declared5mUrl = 'https://spec.example.org/declared-5m.pdf';
  const chunkedSmallUrl = 'https://spec.example.org/chunked-small.pdf';
  const partialPdfUrl = 'https://spec.example.org/partial.pdf';
  const readLocalPdf = async () => ({ pages: [], totalPages: 0 });
  const trackers = [];

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href === chunked13mUrl) {
      return chunkedBytesResponse(DIRECT_MAX_BYTES + 1024 * 1024, { 'content-type': 'application/pdf' });
    }
    if (href === gzip13mUrl) {
      return chunkedBytesResponse(DIRECT_MAX_BYTES + 1024 * 1024, {
        'content-type': 'application/pdf', 'content-encoding': 'gzip', 'content-length': '500000',
      });
    }
    if (href === declared13mUrl) {
      const s = stalledResponse({ 'content-type': 'application/pdf', 'content-length': String(DIRECT_MAX_BYTES + 1) });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === declared5mUrl) {
      const s = stalledResponse({ 'content-type': 'application/pdf', 'content-length': String(5 * 1024 * 1024) });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === chunkedSmallUrl) {
      return new Response('%PDF-1.4\n%%EOF\n', { headers: { 'content-type': 'application/pdf' } });
    }
    if (href === partialPdfUrl) {
      const s = stalledResponse({
        'content-type': 'application/pdf', 'content-length': '64', 'content-range': 'bytes 0-63/2048',
      }, 206);
      trackers.push(s.stats);
      return s.response;
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  // Unknown-length or compressed >12 MiB PDFs must report TOO_LARGE, never a dead-end pdfPages: 1 hint.
  for (const target of [chunked13mUrl, gzip13mUrl, declared13mUrl]) {
    const reply = await callTool(inspectTool, { url: target, engine: 'local' }, { readLocalPdf });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /^TOO_LARGE: Direct response exceeds 12582912 bytes/u);
    assert.doesNotMatch(reply.content[0].text, /pdfPages/u);
  }
  assert.deepEqual(trackers[0](), { pulled: 0, cancelled: true });

  // Uncompressed PDF proven <= 12 MiB cancels at headers and emits localPdfHint.
  const proven = await callTool(inspectTool, { url: declared5mUrl, engine: 'local' }, { readLocalPdf });
  assert.equal(proven.isError, true);
  assert.match(proven.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try local inspection with pdfPages: 1/u);
  assert.deepEqual(trackers[1](), { pulled: 0, cancelled: true });

  // Small chunked PDF still passes the cap check and emits localPdfHint.
  const small = await callTool(inspectTool, { url: chunkedSmallUrl, engine: 'local' }, { readLocalPdf });
  assert.equal(small.isError, true);
  assert.match(small.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try local inspection with pdfPages: 1/u);

  // HTTP 206 PDF within cap cancels at headers and keeps its partial-response diagnostic.
  const partial = await callTool(inspectTool, { url: partialPdfUrl, engine: 'local' }, { readLocalPdf });
  assert.equal(partial.isError, true);
  assert.match(partial.content[0].text, /^UNSUPPORTED: direct fetch got a PDF, but received HTTP 206/u);
  assert.deepEqual(trackers[2](), { pulled: 0, cancelled: true });
});

test('ordinary fetch, read_pages, Worker inspect, and bounded explicit binaries cancel stalled bodies at headers', { timeout: 5_000 }, async t => {
  const gzipPdfUrl = 'https://rfc.example.org/rfc9110.pdf';
  const zipUrl = 'https://downloads.example.org/archive.zip';
  const exaUrl = 'https://mcp.exa.ai/mcp';
  const indexed = 'RFC 9110 HTTP Semantics abstract and normative requirements from hosted index. '.repeat(6).trim();
  const trackers = [];

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href === exaUrl) {
      return Response.json({ result: { content: [{ type: 'text', text: indexed }] } });
    }
    if (href === gzipPdfUrl) {
      const s = stalledResponse({ 'content-type': 'application/pdf', 'content-encoding': 'gzip' });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === zipUrl) {
      const s = stalledResponse({ 'content-type': 'application/zip', 'content-length': '2826319' });
      trackers.push(s.stats);
      return s.response;
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  // Ordinary fetch (auto) cancels gzipped/chunked PDF at headers and fails over immediately.
  const auto = await callTool(fetchTool, { url: gzipPdfUrl }, { fetch: { publicOnly: true } });
  assert.equal(auto.isError, undefined, auto.content[0]?.text);
  assert.equal(auto.structuredContent.text, indexed);
  assert.equal(auto.structuredContent.metadata.extractor, 'exa');
  assert.equal(auto.structuredContent.metadata.attempts[0].code, 'UNSUPPORTED');
  assert.deepEqual(trackers[0](), { pulled: 0, cancelled: true });

  // Read Pages direct cancels gzipped/chunked PDF at headers.
  const rp = await callTool(readPagesTool, { urls: [gzipPdfUrl], reader: 'direct' }, { fetch: { publicOnly: true } });
  assert.equal(rp.isError, undefined, rp.content[0]?.text);
  assert.match(rp.structuredContent.results[0].error, /direct fetch got a PDF/u);
  assert.deepEqual(trackers[1](), { pulled: 0, cancelled: true });

  // Worker inspect (no readLocalPdf) cancels gzipped/chunked PDF at headers.
  const workerInspect = await callTool(inspectTool, { url: gzipPdfUrl, engine: 'local' }, {});
  assert.equal(workerInspect.isError, true);
  assert.match(workerInspect.content[0].text, /^UNSUPPORTED: direct fetch got a PDF; a hosted reader is needed/u);
  assert.deepEqual(trackers[2](), { pulled: 0, cancelled: true });

  // Bounded uncompressed ZIP cancels at headers with BINARY (failover: false).
  const zip = await callTool(fetchTool, { url: zipUrl }, { fetch: { publicOnly: true } });
  assert.equal(zip.isError, true);
  assert.match(zip.content[0].text, /^BINARY: URL serves application\/zip/u);
  assert.deepEqual(trackers[3](), { pulled: 0, cancelled: true });
});

test('image cap, compressed exact-limit image, gzip sitemap, and caller abort keep exact contracts', { timeout: 5_000 }, async t => {
  const oversizeImgUrl = 'https://img.example.org/huge.png';
  const gzipImgUrl = 'https://img.example.org/exact-gzip.png';
  const smallCapImgUrl = 'https://img.example.org/small-cap.png';
  const sitemapUrl = 'https://site.example.org/sitemap.xml.gz';
  const abortedPdfUrl = 'https://site.example.org/aborted.pdf';
  const gz = gzipSync('<urlset><url><loc>https://site.example.org/a</loc></url></urlset>');
  const controller = new AbortController();
  const trackers = [];

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href === oversizeImgUrl) {
      const s = stalledResponse({ 'content-type': 'image/png', 'content-length': String(MAX_IMAGE_BYTES + 1) });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === gzipImgUrl) {
      const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      return new Response(payload, {
        headers: {
          'content-type': 'image/png',
          'content-encoding': 'gzip',
          'content-length': String(MAX_IMAGE_BYTES + 23),
        },
      });
    }
    if (href === smallCapImgUrl) {
      const s = stalledResponse({ 'content-type': 'image/png', 'content-length': String(1024 * 1024) });
      trackers.push(s.stats);
      return s.response;
    }
    if (href === sitemapUrl) {
      return new Response(gz, { headers: { 'content-type': 'application/gzip' } });
    }
    if (href === abortedPdfUrl) {
      const s = stalledResponse({ 'content-type': 'application/pdf' });
      trackers.push(s.stats);
      controller.abort(new Error('caller cancelled'));
      return s.response;
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  await assert.rejects(
    () => fetchDirect(oversizeImgUrl, undefined, true),
    error => error.code === 'TOO_LARGE' && error.vendor === 'direct' &&
      /Direct image exceeds the 10485760-byte inline limit/u.test(error.message),
  );
  assert.deepEqual(trackers[0](), { pulled: 0, cancelled: true });

  const compressed = await fetchDirect(gzipImgUrl, undefined, true);
  assert.equal(compressed.image.mimeType, 'image/png');
  assert.equal(compressed.image.byteLength, 8);

  await assert.rejects(
    () => fetchDirect(smallCapImgUrl, undefined, true, false, undefined, { maxBytes: 512 * 1024 }),
    error => error.code === 'TOO_LARGE' && /Direct response exceeds 524288 bytes/u.test(error.message),
  );
  assert.deepEqual(trackers[1](), { pulled: 0, cancelled: true });

  let parsedLen = 0;
  const sitemap = await fetchDirect(sitemapUrl, undefined, true, true, undefined, {
    parseSitemap: async bytes => {
      parsedLen = bytes.byteLength;
      return { index: false, locations: ['https://site.example.org/a'], truncated: false, format: 'xml' };
    },
  });
  assert.equal(parsedLen, gz.byteLength);

  await assert.rejects(
    () => fetchDirect(abortedPdfUrl, controller.signal, true),
    error => error.code === 'ABORTED',
  );
  assert.deepEqual(trackers[2](), { pulled: 0, cancelled: true });
});
