import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLocalPdf } from '../lib/pdf-extraction.mjs';
import { getTools, callTool } from '../lib/tools.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';

const uri = 'https://example.org/handbook.pdf';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');

function textStream(line) {
  const stream = 'BT /F1 16 Tf 72 720 Td (' + line + ') Tj ET\n';
  return '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream';
}

function twoPagePdf(first = 'First page introduction.', revised) {
  const contents = [first, 'Second page instructions.'].map(textStream);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents,
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = body.length;
  body += 'xref\n0 8\n0000000000 65535 f \n' +
    offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  if (!revised) return body;
  const prefix = body;
  body += '6 0 obj\n' + textStream(revised) + '\nendobj\n';
  const next = body.length;
  body += 'xref\n6 1\n' + String(prefix.length).padStart(10, '0') + ' 00000 n \n' +
    'trailer\n<< /Size 8 /Root 1 0 R /Prev ' + xref + ' >>\nstartxref\n' + next + '\n%%EOF\n';
  return { prefix, body };
}

test('local inspection reads requested PDF pages with stable page numbers', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, uri);
    requests++;
    return new Response(twoPagePdf(), { headers: { 'content-type': 'application/octet-stream' } });
  });
  const result = await callTool(def, { url: uri, engine: 'local', pdfPages: 1 }, { readLocalPdf });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.pdfTotalPages, 2);
  assert.match(result.structuredContent.text, /First page introduction/);
  assert.doesNotMatch(result.structuredContent.text, /Second page/);
  assert.deepEqual(result.structuredContent.pages, [
    { pageNumber: 1, preview: 'First page introduction.', truncated: false },
  ]);
  assert.equal(requests, 1);

  const both = await callTool(def, { url: uri, engine: 'local', pdfPages: 2 }, { readLocalPdf });
  assert.equal(both.isError, undefined, both.content[0].text);
  assert.match(both.structuredContent.text, /# Page 2\n\nSecond page instructions/);
  assert.deepEqual(both.structuredContent.pages.map(page => page.pageNumber), [1, 2]);
  assert.equal(requests, 2);
});

test('local inspection does not substitute HTML for a requested PDF', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<main>Wrong format</main>', {
    headers: { 'content-type': 'text/html' },
  }));
  const result = await callTool(def, { url: uri, engine: 'local', pdfPages: 1 }, { readLocalPdf });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /requires a PDF response/);
});

test('a parseable HTTP 206 PDF prefix cannot assert changes to a later revision', async t => {
  const { prefix, body } = twoPagePdf('Prior report headline.', 'Final report headline.');
  assert.deepEqual([prefix.length, body.length], [875, 1071]);
  const address = 'https://publisher.example.org/reports/financial-results.pdf';
  const etag = '"one-immutable-representation"';
  const calls = [];
  let status = 200, malformed = false;
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(target, address);
    const headers = new Headers(init.headers);
    assert.ok(!headers.has('range') && !headers.has('if-range'));
    calls.push(headers.get('if-none-match'));
    if (status === 304) return new Response(null, { status, headers: { etag } });
    return new Response(malformed ? '%PDF-1.4\n' : status === 206 ? prefix : body, { status, headers: {
      'content-type': 'application/pdf', etag,
      ...(status === 206 && { 'content-range': malformed ? 'bytes 0-8/1071' : 'bytes 0-874/1071' }),
    } });
  });
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'incremental-pdf-fixture', version: '1' });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const args = { url: address, engine: 'local', pdfPages: 2, maxChars: 5000, maxOutputChars: 12000, maxUtf8Bytes: 12000 };
  const inspect = extra => client.callTool({ name: 'nue_mcp_inspect_page', arguments: { ...args, ...extra } });
  function ok(reply) {
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
    return reply.structuredContent;
  }
  const full = ok(await inspect());
  assert.match(full.text, /Final report headline/u);
  assert.doesNotMatch(full.text, /Prior report headline/u);
  assert.equal(full.pdfTotalPages, 2);
  assert.deepEqual(full.pages.map(p => p.pageNumber), [1,2]);
  const compare = { previousText: full.text, previousValidator: full.validator, changes: true };
  assert.equal(ok(await inspect(compare)).changes.status, 'same');
  status = 206;
  const observed = ok(await inspect(compare));
  assert.match(observed.partialSource, /^HTTP 206/u);
  assert.match(observed.text, /Prior report headline/u);
  assert.deepEqual(observed.changes, { status: 'unavailable', reason: 'partial_response', httpStatus: 206 });
  for (const key of ['validator','nextOffset','sourceContinuation','pages','pdfTotalPages','evidence'])
    assert.ok(!Object.hasOwn(observed,key),key);
  const offset = await inspect({ offset: 8 });
  assert.ok(offset.isError);
  assert.match(offset.content[0].text, /PARTIAL_RESPONSE:.*HTTP 206.*offset/u);
  status = 304;
  assert.deepEqual(ok(await inspect(compare)).changes, { status: 'same', basis: 'http_etag', httpStatus: 304, textCompared: false });
  malformed = true; status = 200;
  const unreadable = await inspect();
  status = 206;
  const partialUnreadable = await inspect();
  assert.ok(unreadable.isError && partialUnreadable.isError);
  assert.equal(partialUnreadable.content[0].text, unreadable.content[0].text);
  assert.deepEqual(calls, [null,etag,etag,null,etag,null,null]);
});

test('the Node MCP local PDF reader refuses a later-page link before fetching or revalidation', async t => {
  const etag = '"fixture"';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const conditional = new Headers(init.headers).get('if-none-match');
    assert.equal(String(url).split('#',1)[0], uri);
    calls.push({url, conditional});
    if (conditional) return new Response(null, { status: 304, headers: {etag} });
    return new Response(twoPagePdf(), { headers: { 'content-type': 'application/pdf', etag } });
  });
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'local-pdf-selector-contract', version: '1' });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const inspect = (url, extra) => client.callTool({
    name: def.name, arguments: {url, engine: 'local', pdfPages: 1, maxChars: 1000, maxUtf8Bytes: 12000, ...extra},
  });
  const ok = reply => {
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
    return reply.structuredContent;
  };
  const bare = ok(await inspect(uri));
  assert.equal(bare.url,uri);
  assert.match(bare.text,/^# Page 1\n\nFirst page introduction/u);
  for (const fragment of ['#page=1','#nameddest=Index','#page=2&zoom=100','#zoom=100&page=2','#doc#page=2','#page=%32']) {
    const result = ok(await inspect(uri + fragment));
    assert.equal(result.url,uri+fragment);
    assert.equal(result.text,bare.text);
    assert.deepEqual(result.pages,bare.pages);
  }
  const compared = {previousValidator:bare.validator,previousText:bare.text,changes:true};
  assert.deepEqual(ok(await inspect(uri+'#page=1',compared)).changes,
    {status:'same',basis:'http_etag',httpStatus:304,textCompared:false});
  const callsBeforeRefusals = calls.length;
  const withoutExtension = 'https://example.org/file/download?document=report';
  for (const [address, extra] of [
    [uri+'#page=2',{}],
    [uri+'#page=35',{}],
    [uri+'#page=0002',{}],
    [uri+'#page=9007199254740992',{}],
    [uri+'#page=2',{pdfPages:2}],
    [uri+'#page=35',compared],
    [withoutExtension+'#page=2',{}],
  ]) {
    const result = await inspect(address, extra);
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent,undefined);
    assert.equal(result.content.length,1);
    assert.match(result.content[0].text,/^UNSUPPORTED: .*starts at page 1.*Remove the fragment and keep pdfPages/u);
  }
  assert.equal(calls.length,callsBeforeRefusals,'an unsupported page must not be fetched, parsed, or revalidated');
  assert.equal(calls.at(-1).conditional,etag);
});

test('the later-page refusal only applies to the local PDF parsing mode', async t => {
  const html = 'https://example.org/html-served-at-this.pdf';
  const calls = [];
  t.mock.method(globalThis,'fetch',async url => {
    calls.push(url);
    if (String(url).split('#',1)[0] === uri)
      return new Response(twoPagePdf(),{headers:{'content-type':'application/pdf'}});
    assert.equal(url,html+'#page=2');
    return new Response('<main><h1>A regular guide</h1><p>HTML with a legitimate fragment.</p></main>',
      {headers:{'content-type':'text/html'}});
  });
  const htmlResult = await callTool(def,{url:html+'#page=2',engine:'local'},{readLocalPdf});
  assert.equal(htmlResult.isError,undefined,htmlResult.content[0].text);
  assert.equal(htmlResult.structuredContent.url,html+'#page=2');
  assert.match(htmlResult.structuredContent.text,/HTML with a legitimate fragment/u);
  const noLocalPdf = await callTool(def,{url:uri+'#page=2',pdfPages:1,engine:'local'},{});
  assert.equal(noLocalPdf.isError,true);
  assert.match(noLocalPdf.content[0].text,/^UNSUPPORTED: Local PDF inspection is unavailable on this deployment/u);
  const noPdfPages = await callTool(def,{url:uri+'#page=2',engine:'local'},{readLocalPdf});
  assert.equal(noPdfPages.isError,true);
  assert.match(noPdfPages.content[0].text,/^UNSUPPORTED: direct fetch got a PDF/u);
  assert.equal(calls.length,2);
});

test('local PDF hint gives minimal actionable retry and respects partial, redirect, receipt, and Worker boundaries', async t => {
  const noExtension = 'https://example.org/file/download?document=rfc9457';
  const negotiated = 'https://example.org/entry';
  const signedEntry = 'https://example.org/signed-entry';
  const signedPdf = 'https://example.org/private.pdf?token=secret-cred';
  const changedSpec = 'https://example.org/spec';
  const partialPdf = 'https://example.org/partial.pdf';
  const binaryPdf = 'https://example.org/opaque.pdf';
  let specIsPdf = false;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const bare = String(url).split('#', 1)[0];
    const accept = new Headers(init?.headers).get('accept') ?? '';
    calls.push(bare);
    if (bare === negotiated)
      return accept.includes('text/markdown')
        ? new Response(null, { status: 302, headers: { location: uri + '#page=3' } })
        : new Response('<main><h1>HTML</h1><p>Not the PDF.</p></main>', { headers: { 'content-type': 'text/html' } });
    if (bare === signedEntry)
      return accept.includes('text/markdown')
        ? new Response(null, { status: 302, headers: { location: signedPdf + '#page=3' } })
        : new Response('<main><h1>HTML</h1><p>Not the PDF.</p></main>', { headers: { 'content-type': 'text/html' } });
    if (bare === changedSpec)
      return specIsPdf
        ? new Response(twoPagePdf(), { headers: { 'content-type': 'application/pdf' } })
        : new Response('<main><h1>Spec</h1><p>Initial HTML version.</p></main>', { headers: { 'content-type': 'text/html' } });
    if (bare === partialPdf)
      return new Response(twoPagePdf().slice(0, 64), {
        status: 206, headers: { 'content-type': 'application/pdf', 'content-range': 'bytes 0-63/2048' },
      });
    if (bare === binaryPdf)
      return new Response('opaque', { headers: { 'content-type': 'application/octet-stream' } });
    if (bare === uri || bare === noExtension || bare === signedPdf)
      return new Response(twoPagePdf(), { headers: { 'content-type': 'application/pdf' } });
    throw new Error(`unexpected fetch: ${url}`);
  });

  const barePdf = await callTool(def, { url: noExtension, engine: 'local' }, { readLocalPdf });
  assert.equal(barePdf.isError, true);
  assert.equal(barePdf.structuredContent, undefined);
  assert.match(barePdf.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try local inspection with pdfPages: 1 \(starts at page 1\)\./u);
  assert.doesNotMatch(barePdf.content[0].text, /hosted reader/iu);
  assert.equal(calls.length, 1);
  const retryBare = await callTool(def, { url: noExtension, engine: 'local', pdfPages: 1 }, { readLocalPdf });
  assert.equal(retryBare.isError, undefined, retryBare.content[0].text);
  assert.match(retryBare.structuredContent.text, /First page introduction\./u);

  const laterInput = await callTool(def, { url: uri + '#page=2', engine: 'local' }, { readLocalPdf });
  assert.equal(laterInput.isError, true);
  assert.match(laterInput.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try a fresh call with only url: "https:\/\/example\.org\/handbook\.pdf", engine: "local", pdfPages: 1 \(starts at page 1; #page=N is not honored\)\./u);

  const negRes = await callTool(def, { url: negotiated, engine: 'local', preferMarkdown: true }, { readLocalPdf });
  assert.equal(negRes.isError, true);
  assert.match(negRes.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try a fresh call with only url: "https:\/\/example\.org\/handbook\.pdf", engine: "local", pdfPages: 1 \(starts at page 1; #page=N is not honored\)\./u);
  assert.doesNotMatch(negRes.content[0].text, /hosted reader/iu);
  const retryNeg = await callTool(def, { url: uri, engine: 'local', pdfPages: 1 }, { readLocalPdf });
  assert.equal(retryNeg.isError, undefined, retryNeg.content[0].text);
  assert.match(retryNeg.structuredContent.text, /First page introduction\./u);

  const signedRes = await callTool(def, { url: signedEntry, engine: 'local', preferMarkdown: true }, { readLocalPdf });
  assert.equal(signedRes.isError, true);
  assert.match(signedRes.content[0].text, /^UNSUPPORTED: direct fetch got a PDF after redirect, but the final URL cannot be safely echoed and preferMarkdown cannot be combined with pdfPages \(starts at page 1; #page=N is not honored\)\./u);
  assert.doesNotMatch(signedRes.content[0].text, /token|secret-cred|private\.pdf/u);

  const captured = await callTool(def, { url: changedSpec, engine: 'local', captureObservation: true }, { readLocalPdf });
  assert.equal(captured.isError, undefined, captured.content[0].text);
  const obs = captured.structuredContent;
  const receiptId = obs?.observationId ?? obs?.receiptId ?? (typeof obs?.observation === 'string' ? obs.observation : obs?.observation?.id ?? obs?.observation?.observationId ?? obs?.observation?.receiptId);
  assert.ok(receiptId);
  specIsPdf = true;
  const changedRes = await callTool(def, { url: changedSpec, engine: 'local', previousObservationId: receiptId, changes: true }, { readLocalPdf });
  assert.equal(changedRes.isError, true);
  assert.match(changedRes.content[0].text, /^UNSUPPORTED: direct fetch got a PDF\. Try a fresh call with only url: "https:\/\/example\.org\/spec", engine: "local", pdfPages: 1 \(starts at page 1\)\./u);
  const retryChanged = await callTool(def, { url: changedSpec, engine: 'local', pdfPages: 1 }, { readLocalPdf });
  assert.equal(retryChanged.isError, undefined, retryChanged.content[0].text);
  assert.match(retryChanged.structuredContent.text, /First page introduction\./u);

  const partialRes = await callTool(def, { url: partialPdf, engine: 'local' }, { readLocalPdf });
  assert.equal(partialRes.isError, true);
  assert.match(partialRes.content[0].text, /^UNSUPPORTED: direct fetch got a PDF, but received .+ instead of a complete PDF response/u);
  assert.doesNotMatch(partialRes.content[0].text, /pdfPages|hosted reader/iu);

  const workerRes = await callTool(def, { url: uri, engine: 'local' }, {});
  assert.equal(workerRes.isError, true);
  assert.match(workerRes.content[0].text, /^UNSUPPORTED: direct fetch got a PDF; a hosted reader is needed/u);
  assert.doesNotMatch(workerRes.content[0].text, /pdfPages/u);
  const binRes = await callTool(def, { url: binaryPdf, engine: 'local' }, { readLocalPdf });
  assert.equal(binRes.isError, true);
  assert.match(binRes.content[0].text, /^BINARY: /u);
});
