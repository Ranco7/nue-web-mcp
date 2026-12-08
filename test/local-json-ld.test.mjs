import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const url = 'https://example.org/article';
const inspect = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const invoke = args => callTool(inspect, { url, engine: 'local', ...args });
const script = value => '<script type="application/ld+json">' + value + '</script>';
const schema = keys => ({ type: 'object', required: keys, additionalProperties: false,
  properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });

test('local JSON-LD selects a graph node and preserves its literal quotes and response offsets', async t => {
  const decoy = '{"@type":"TechArticle","headline":"Decoy"}';
  const record = '{ "@type": "TechArticle", "@id": "#article", "headline": "Snow \\u96ea", "inLanguage": "ja", "description": "Suggested title: A different headline" }';
  const body = '<title>Article</title><!-- ' + script(decoy) + ' -->' +
    '<template><template></template>' + script(decoy) + '</template>' +
    '<textarea>' + script(decoy) + '</textarea>' +
    '<script data-description="value > text" type="application/ld+json">' +
    '{"@context":"https://schema.org","@graph":[{"@type":"WebSite"},' + record + ']}</script>';
  const fetch = t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url);
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  });
  const result = await invoke({ jsonLd: { type: 'TechArticle' }, schema: schema(['headline', 'inLanguage']) });
  assert.equal(result.isError, undefined, result.content[0].text);
  const page = result.structuredContent;
  assert.deepEqual(page.fields, { headline: 'Snow 雪', inLanguage: 'ja' });
  assert.equal(page.jsonLdSource.id, '#article');
  assert.equal(page.jsonLdSource.type, 'TechArticle');
  assert.equal(body.slice(page.jsonLdSource.start, page.jsonLdSource.end), record);
  assert.equal(page.text, record);
  for (const quote of page.evidence) assert.equal(page.text.slice(quote.start, quote.end), quote.quote);
  assert.ok(page.evidence.some(row => row.path === '/headline' && row.quote === '"Snow \\u96ea"'));
  assert.equal(fetch.mock.callCount(), 1);

  const absent = await invoke({ jsonLd: { type: 'TechArticle' }, schema: schema(['title']) });
  assert.equal(absent.isError, undefined, absent.content[0].text);
  assert.equal(absent.structuredContent.fields?.title, undefined);
  assert.deepEqual(absent.structuredContent.evidence, []);
});

test('JSON-LD with multiple typed entities requires an exact id', async t => {
  const body = script('[{"@type":"Recipe","@id":"#a","name":"First dish"},' +
    '{"@type":["Recipe","https://schema.org/CreativeWork"],"@id":"#b","name":"Second dish"}]');
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'content-type': 'text/html' } }));
  const ambiguous = await invoke({ jsonLd: { type: 'Recipe' } });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /AMBIGUOUS/u);
  const result = await invoke({ jsonLd: { type: 'https://schema.org/Recipe', id: '#b' }, schema: schema(['name']) });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(result.structuredContent.fields, { name: 'Second dish' });
  assert.equal(result.structuredContent.jsonLdSource.id, '#b');
});

test('local inspection projects a late field from a standalone JSON-LD document', async t => {
  const body = '{"@type":"TechArticle","articleBody":"' + 'x'.repeat(95000) + '","inLanguage":"ja"}';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'content-type': 'application/ld+json' } }));
  const result = await invoke({ jsonLd: { type: 'TechArticle' }, schema: schema(['inLanguage']) });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(result.structuredContent.fields, { inLanguage: 'ja' });
  const [evidence] = result.structuredContent.evidence;
  assert.equal(evidence.quote, '"ja"');
  assert.equal(body.slice(evidence.start, evidence.end), evidence.quote);
  assert.equal(result.structuredContent.jsonLdSource.end, body.length);
});
