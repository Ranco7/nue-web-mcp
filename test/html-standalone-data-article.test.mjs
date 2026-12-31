import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';

const url = 'https://example.org/releases';
const doc = (content) => '<!doctype html><html><head><title>Release index</title></head><body>' + content + '</body></html>';
// Kernel website's public release template uses a document-level aside with
// a direct article, headed table and a second tabular version list. The
// fixture uses synthetic rows and links; no host, id or label gets special treatment.
const rows = Array.from({ length: 12 }, (_, i) => {
  const kind = i === 0 ? 'mainline' : i === 1 ? 'stable' : 'longterm';
  const version = i === 0 ? '7.4' : i === 1 ? '7.3.11' : '6.1.' + i;
  return '<tr><td>' + kind + ':</td><td><strong>' + version +
    '</strong></td><td>2026-12-23</td>' + ['download','signature','patch','changes','browse'].map(label =>
      '<td><a href="/pub/releases/version-' + version + '/artifacts/' + label + '.txt">' + label + '</a></td>').join('') + '</tr>';
}).join('');
const body = '<article><table><tr><th>Protocol</th><th>Location</th></tr><tr><td>HTTP</td><td>Repository</td></tr></table>' +
  '<table>' + rows + '</table></article>';
const dataAside = (inner = body, attrs = '') => '<aside ' + attrs + '>' + inner + '</aside>';
const chrome = '<header><a href="/">Index</a></header><section id="extras"><h2>Other resources</h2><ul><li><a href="/docs">Docs</a></li></ul></section><footer>Footer</footer>';
const page = doc(dataAside(body, 'class="feature-body" id="content-panel"') + chrome);
const canonical = htmlToText(doc(body.replace('<article>', '<section>').replace('</article>', '</section>') + chrome), url).text;
const render = source => htmlToText(source, url).text;
const catalogLinks = Array.from({length: 8}, (_, i) =>
  '<li><a href="/documentation/chapter-' + i + '">Documentation chapter ' + i + '</a></li>').join('');
const catalogContent = '<h1>Project documentation catalog</h1><ul>' + catalogLinks + '</ul>';
const widget = dataAside('<article><h2>Popular download statistics</h2><table>' + rows + '</table></article>', 'id="widget"');

test('recovers a lone data article miswrapped as a document-level aside', () => {
  assert.match(canonical, /mainline: \| 7\.4/);
  assert.match(canonical, /stable: \| 7\.3\.11/);
  assert.match(canonical, /longterm: \| 6\.1\.11/);
  assert.equal(render(page), canonical);
  assert.equal(render(dataAside(body)), render(body), 'body fragments need no publisher-specific wrapper');
});

test('ordinary complementary content cannot become the primary data article', () => {
  const marker = /mainline: \| 7\.4/;
  const primary = 'Actual primary content remains available.';
  const variants = [
    [dataAside() + '<main><p>' + primary.repeat(10) + '</p></main>', true],
    [dataAside() + '<article><p>' + primary.repeat(10) + '</p></article>', true],
    [dataAside() + '<div>' + primary + '</div>', true],
    [dataAside() + '<p>' + primary + '</p>', true],
    [dataAside() + '<div><table><tr><td>' + primary + '</td></tr></table></div>', true],
    ['<div>' + dataAside() + '</div>', false],
    [dataAside(body, 'class="right-sidebar"'), false],
    [dataAside(body, 'id="sponsored"'), false],
    [dataAside(body, 'class="related-posts"'), false],
    [dataAside(body, 'aria-label="Recommended resources"'), false],
    [dataAside(body, 'role="complementary"'), false],
    [dataAside(body, 'hidden'), false],
    [dataAside(body, 'inert'), false],
    [dataAside(body, 'popover'), false],
    [dataAside(body, 'style="visibility: hidden"'), false],
    [dataAside(body.replace('<article>', '<article aria-hidden="true">')), false],
    [dataAside(body.replaceAll('<table>', '<table hidden>')), false],
    [dataAside(body.replaceAll('<td>', '<td style="display:none">')), false],
    [dataAside(body.replaceAll('<td>', '<td><a href="/catalog">').replaceAll('</td>', '</a></td>')), false],
    [dataAside(body.replaceAll('<td>', '<th>').replaceAll('</td>', '</th>')), false],
    [dataAside('<article><table><tr><td>mainline: </td><td>7.4</td></tr></table><p>' + 'Unstructured promotional copy. '.repeat(30) + '</p></article>'), false],
    [dataAside(body) + dataAside(body), false],
    ['<pre>' + dataAside() + '</pre>', false],
    ['<template>' + dataAside() + '</template>', false],
    ['<!--' + dataAside() + '-->', false],
    ['<aside>' + body.replace('</article>', '') + '</aside>', false],
  ];
  for (const [shape, retainPrimary] of variants) {
    const result = render(doc(shape + chrome));
    assert.doesNotMatch(result, marker, shape.slice(0, 100));
    if (retainPrimary) assert.ok(result.includes(primary), result.slice(0, 100));
  }
  assert.doesNotMatch(render('<html hidden><body>' + dataAside() + '</body></html>'), marker);
});

test('real link catalogs compete with a data sidebar, with or without an explicit main landmark', () => {
  for (const [attrs, content] of [
    ['role="main" id="primary"', catalogContent],
    ['id="primary"', catalogContent],
    ['', catalogContent.replace('h1', 'h2').replace('/h1', '/h2')],
    ['class="extras" role="main"', catalogContent.replace('h1', 'h2').replace('/h1', '/h2')],
    ['class="extras"', '<section role="main">' + catalogContent + '</section>'],
    ['class="extras"', catalogContent],
  ]) {
    const catalog = '<div ' + attrs + '>' + content + '</div>';
    for (const shape of [catalog + widget, widget + catalog]) {
      const actual = render(doc(shape));
      assert.equal(actual, render(doc(catalog)), attrs + ' ' + shape.slice(0, 80));
      assert.match(actual, /Documentation chapter 7/);
      assert.doesNotMatch(actual, /Popular download statistics/);
    }
  }
  // Admitting the malformed wrapper may not cause a new article region to
  // erase legitimate linked evidence in an explicitly auxiliary sibling.
  for (const shape of [dataAside() + chrome, chrome + dataAside()]) {
    const actual = render(doc(shape));
    assert.match(actual, /mainline: \| 7\.4/);
    assert.match(actual, /Other resources/);
    assert.match(actual, /\[Docs\]\(https:\/\/example\.org\/docs\)/);
  }
});

test('the actual local Inspect tool has true offsets, observation and complete evidence at the same budget', async t => {
  let requests = 0, responsePage = page;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), url);
    requests++;
    return new Response(responsePage, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });
  const server = createServer({ toolset: 'full', apiKey: '' });
  const client = new Client({ name: 'data-article-fixture', version: '1' });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const inspect = async extra => {
    const r = await client.callTool({ name: 'nue_mcp_inspect_page', arguments: {
      url, engine:'local', maxChars:3500, ...extra,
    } });
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
    return r.structuredContent;
  };
  const first = await inspect({ captureObservation:true });
  assert.equal(requests, 1);
  assert.ok(first.observation?.id);
  assert.equal(first.text, canonical.slice(0,3500));
  assert.equal(first.nextOffset, 3500);
  assert.match(first.text, /mainline: \| 7\.4/);
  assert.match(first.text, /stable: \| 7\.3\.11/);
  assert.match(first.text, /longterm:/);
  let whole=first.text, offset=first.nextOffset;
  while (offset !== undefined) {
    const continued=await inspect({offset});
    assert.equal(whole.length, offset);
    whole+=continued.text;
    offset=continued.nextOffset;
  }
  assert.equal(whole,canonical);
  // The same real tool path must not convert a catalog into its sidebar,
  // even with token-budget/observation adapters enabled.
  const catalog = '<div role="main" id="primary">' + catalogContent + '</div>';
  responsePage = doc(widget + catalog);
  const before = requests;
  const directory = await inspect({captureObservation: true});
  assert.equal(requests, before + 1);
  assert.equal(directory.text, render(doc(catalog)));
  assert.equal(directory.nextOffset, undefined);
  assert.ok(directory.observation?.id);
});
