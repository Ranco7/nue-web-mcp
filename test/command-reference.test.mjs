import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webSearch } from '../lib/search.mjs';
import { commandReference } from '../lib/command-reference.mjs';

test('official command pages recover from search-provider outages', async (t) => {
  const git = 'https://git-scm.com/docs/git-rebase';
  const npm = 'https://docs.npmjs.com/cli/v12/commands/npm-ci/';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    if (url === git || url === npm) {
      assert.equal(options.redirect, 'manual');
      const title = url === git ? 'Git - git-rebase Documentation' : 'npm-ci | npm Docs';
      return new Response('<title>' + title + '</title><article><p>Rebase branches or install from a lockfile.</p></article>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('temporarily unavailable', { status: 503 });
  });
  for (const [query, url] of [
    ['Git rebase official documentation interactive', git],
    ['npm ci lockfile documentation', npm],
  ]) {
    const result = await webSearch(query);
    assert.equal(result.results[0].url, url);
    assert.deepEqual(result.results[0].providers, ['official-reference']);
    assert.equal(result.attempts.at(-1).vendor, 'Official command reference');
    assert.equal(result.attempts.at(-1).outcome, 'results');
    assert.equal(requests.filter(request => request === url).length, 1);
  }
  requests.length = 0;
  await assert.rejects(webSearch('npm ci lockfile documentation', { providers: ['exa'] }));
  assert.ok(!requests.includes(npm));
});

test('command lookup skips comparisons and rejects a scope-changing redirect', async (t) => {
  const wanted = 'https://git-scm.com/docs/git-rebase';
  const outside = 'https://git-scm.com/docs/git-reset';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return url === wanted
      ? new Response(null, { status: 302, headers: { location: outside } })
      : new Response('temporarily unavailable', { status: 503 });
  });
  assert.equal(commandReference('git rebase and git merge documentation'), undefined);
  assert.equal(commandReference('git rebase documentation -site:git-scm.com'), undefined);
  assert.equal(commandReference('npm ci documentation v11'), undefined);
  await assert.rejects(webSearch('Compare git rebase with merge documentation'));
  assert.ok(!requests.includes(wanted));
  await assert.rejects(webSearch('Git rebase official documentation'), /OUT_OF_SCOPE/u);
  assert.ok(requests.includes(wanted));
  assert.ok(!requests.includes(outside));
});

test('recovery puts an official reference ahead of related upstream pages and avoids a redundant read', async (t) => {
  const exact = 'https://git-scm.com/docs/git-rebase';
  const related = 'https://docs.github.com/en/get-started/using-git/about-git-rebase';
  const query = 'Git rebase official documentation interactive';
  let vendorUrl = related;
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === exact) {
      reads++;
      return new Response('<title>Git - git-rebase Documentation</title><p>Rebase commits interactively.</p>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (new URL(url).hostname === 'mcp.exa.ai')
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: 'Title: Git rebase\nURL: ' + vendorUrl + '\nHighlights: Documentation for interactive rebase.' },
      ] } });
    return new Response('temporarily unavailable', { status: 503 });
  });
  const recovered = await webSearch(query);
  assert.deepEqual(recovered.results.map(row => row.url), [exact, related]);
  assert.equal(reads, 1);
  vendorUrl = exact + '.html';
  assert.equal((await webSearch(query)).results[0].url, vendorUrl);
  assert.equal(reads, 1);
});
