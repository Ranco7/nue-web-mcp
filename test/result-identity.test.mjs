import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeGroups, groupResults } from '../lib/result-identity.mjs';

test('Git manpage aliases share a search result and preserve editions and anchors', () => {
  const url = 'https://git-scm.com/docs/git-reset';
  const result = suffix => ({ url: url + suffix, title: 'Git reset documentation' });
  const groups = groupResults([
    { key: 'first', results: ['', '.html', '/2.53.0', '/fr', '#soft'].map(result) },
    { key: 'second', results: ['.html', '.html#soft', '#hard'].map(result) },
  ]);
  const rows = describeGroups(groups);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].url, url);
  assert.deepEqual(rows[0].alternateUrls, [url + '.html']);
  assert.deepEqual(rows[0].sourceRanks, { first: 1, second: 1 });
  assert.deepEqual(rows.slice(1).map(row => row.url), [
    url + '/2.53.0', url + '/fr', url + '#soft', url + '#hard',
  ]);
});
