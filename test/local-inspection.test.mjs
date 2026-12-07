import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const def = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://example.org/record';
const field = (type, title) => ({ type, ...(title && { title }) });
const schema = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const invoke = (properties, extra = {}) => callTool(def, {
  url, engine: 'local', schema: schema(properties), ...extra,
}, { fetch: { publicOnly: true } });
const proof = (result, path) => {
  const row = result.evidence.find(item => item.path === path);
  assert.ok(row, path);
  assert.equal(result.text.slice(row.start, row.end), row.quote);
  return row;
};

test('local inspection projects requested JSON fields with field-level source offsets', async t => {
  const body = '{"nested":{"version":"wrong","first":1},"other":"雪","name":"\\u96ea","version":"1.2","enabled":true}';
  t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url);
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  });
  const response = await invoke({ name: field('string'), version: field('string'), enabled: field('boolean') });
  assert.equal(response.isError, undefined, response.content[0].text);
  const result = response.structuredContent;
  assert.deepEqual(result.fields, { name: '雪', version: '1.2', enabled: true });
  assert.equal(result.extraction.status, 'complete');
  assert.equal(result.extraction.method, 'local');
  assert.equal(proof(result, '/name').quote, '"\\u96ea"');
  assert.equal(proof(result, '/version').quote, '"1.2"');
  assert.equal(proof(result, '/enabled').quote, 'true');
});

test('local inspection reads labeled tables and withholds a conflicting scalar', async t => {
  t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url);
    return new Response('<main><table><tr><th>Project name</th><td>Orchid</td></tr>' +
      '<tr><th>Item count</th><td>3</td></tr></table><p>Item count: 4</p></main>', {
      headers: { 'content-type': 'text/html' },
    });
  });
  const response = await invoke({ name: field('string', 'Project name'), items: field('integer', 'Item count') });
  assert.equal(response.isError, undefined, response.content[0].text);
  const result = response.structuredContent;
  assert.deepEqual(result.fields, { name: 'Orchid' });
  assert.equal(result.extraction.status, 'partial');
  assert.deepEqual(result.extraction.verification.conflicting, ['/items']);
  assert.match(proof(result, '/name').quote, /Project name.*Orchid/u);
  const [conflict] = result.fieldConflicts;
  assert.equal(conflict.previous.value, 3);
  assert.equal(conflict.value, 4);
  for (const quote of [...conflict.previous.evidence, ...conflict.evidence])
    assert.equal(result.text.slice(quote.start, quote.end), quote.quote);
});
