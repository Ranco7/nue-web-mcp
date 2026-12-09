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
