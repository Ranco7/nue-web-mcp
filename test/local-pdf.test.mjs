import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLocalPdf } from '../lib/pdf-extraction.mjs';
import { getTools, callTool } from '../lib/tools.mjs';

const uri = 'https://example.org/handbook.pdf';
const def = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');

function twoPagePdf() {
  const contents = ['First page introduction.', 'Second page instructions.'].map(line => {
    const stream = 'BT /F1 16 Tf 72 720 Td (' + line + ') Tj ET\n';
    return '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream';
  });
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
  return body;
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
