import assert from 'node:assert/strict';
import { test } from 'node:test';
import { developerSearch } from '../lib/developer-search.mjs';

const repo = 'example/project';
const api = 'https://api.github.com/repos/' + repo;
const readme = 'https://github.com/' + repo + '/blob/main/README.md';

test('repository-scoped README retrieval returns late passages without calling the hosted index', async t => {
  const body = '# Project\n\n' + 'General introduction.\n\n'.repeat(150) +
    'The cobalt export format preserves Unicode names and exact field widths.';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    assert.equal(url, api + '/readme');
    return Response.json({ html_url: readme, encoding: 'base64', content: Buffer.from(body).toString('base64') });
  });
  const result = await developerSearch({
    query: 'cobalt export Unicode field widths', repos: [repo], types: ['readme'],
  }, {});
  assert.deepEqual(requests, [api + '/readme']);
  assert.equal(result.searchStatus.source, 'github_readme');
  assert.equal(result.results[0].url, readme);
  assert.ok(result.results[0].passages.some(quote => quote.includes('preserves Unicode names')));
  assert.ok(result.results[0].passages.every(quote => body.includes(quote)));
});

test('exact pull requests retain later source evidence and filter unmerged items', async t => {
  const body = 'General introduction.\n\n'.repeat(150) + 'The cobalt export format preserves Unicode names.';
  const url = 'https://github.com/' + repo + '/pull/42';
  let merged = true;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(input, api + '/issues/42');
    return Response.json({ html_url: url, number: 42, title: 'Cobalt format', body,
      pull_request: { merged_at: merged ? '2026-01-01T00:00:00Z' : null } });
  });
  const query = repo + '#42 cobalt export preserves Unicode';
  const result = await developerSearch({ query, repos: [repo], types: ['pull_request'] }, {});
  assert.equal(result.results[0].url, url);
  assert.ok(result.results[0].passages.some(quote => quote.includes('preserves Unicode')));
  assert.ok(result.results[0].passages.every(quote => body.includes(quote)));
  merged = false;
  const filtered = await developerSearch({ query, repos: [repo], types: ['pull_request'] }, {});
  assert.deepEqual(filtered.results, []);
  assert.equal(filtered.searchStatus.state, 'filtered');
});

test('a completed README lookup stays distinguishable from an unavailable hosted index', async t => {
  t.mock.method(globalThis, 'fetch', async url => url === api + '/readme'
    ? Response.json({ html_url: readme, encoding: 'base64', content: Buffer.from('An introduction.').toString('base64') })
    : new Response('unavailable', { status: 503 }));
  const result = await developerSearch({
    query: 'cobalt export field widths', repos: [repo], types: ['readme'],
  }, {});
  assert.deepEqual(result.results, []);
  assert.equal(result.partial, true);
  assert.deepEqual(result.searchStatus, { source: 'github_readme', state: 'filtered', developerIndex: 'unavailable' });
});
