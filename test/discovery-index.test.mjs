import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const origin = 'https://example.org';
const mapTool = getTools('full').find(tool => tool.name === 'nue_mcp_map_site');
const text = body => new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });

test('publisher-index discovery ranks descriptions and keeps only same-origin file links', async t => {
  const body = [
    '# Documentation',
    '',
    '## Guides',
    '- [Landing](./index.md): General overview.',
    '- [Formatting](./formatting.md): Preserve line breaks in larger documents.',
    '- [External](https://elsewhere.example/formatting): Preserve line breaks.',
    '- [This index](#guides): Preserve line breaks.',
    '```md',
    '- [Example](./sample.md): Preserve line breaks.',
    '```',
    '- [Duplicate](./formatting.md#notes): Smaller documents.',
  ].join('\n');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    assert.equal(url, origin + '/docs/llms.txt');
    return text(body);
  });
  const result = await callTool(mapTool, {
    url: origin + '/docs/', engine: 'llms', query: 'preserve line breaks', limit: 3,
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.manifestUrl, origin + '/docs/llms.txt');
  assert.deepEqual(result.structuredContent.links, [{
    url: origin + '/docs/formatting.md', title: 'Formatting', description: 'Preserve line breaks in larger documents.', firstSource: 'llms.txt',
  }]);
  assert.equal(result.structuredContent.discovered, 2);
  assert.deepEqual(calls, [origin + '/docs/llms.txt']);
});

test('publisher index redirects stay in scope and an unavailable scoped index falls back to the root', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url === origin + '/docs/llms.txt') return new Response('', {
      status: 302, headers: { location: 'https://elsewhere.example/llms.txt' },
    });
    assert.equal(url, origin + '/llms.txt');
    return text('# Documentation\n\n## Pages\n- [Quick start](/quickstart.md): First steps.');
  });
  const result = await callTool(mapTool, { url: origin + '/docs/', engine: 'llms', limit: 1 });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.manifestUrl, origin + '/llms.txt');
  assert.equal(result.structuredContent.links[0].url, origin + '/quickstart.md');
  assert.match(result.structuredContent.warnings[0], /Redirect left requested scope/u);
  assert.deepEqual(calls, [origin + '/docs/llms.txt', origin + '/llms.txt']);
});
