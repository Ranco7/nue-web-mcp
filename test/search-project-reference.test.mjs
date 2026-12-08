import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupResults } from '../lib/result-identity.mjs';
import { rankGroups } from '../lib/routing.mjs';
import { retrievalProfile } from '../lib/search-relevance.mjs';

const issue = (project, n) => 'https://gitlab.com/' + project + '/-/issues/' + n;
const merge = (project, n) => 'https://gitlab.com/' + project + '/-/merge_requests/' + n;
const first = (query, urls) => {
  const rows = urls.map(url => ({ url, title: 'Storage reliability report' }));
  // The first row has two source votes; the second has one.
  const groups = groupResults([{ key: 'a', results: rows }, { key: 'b', results: rows.slice(0, 1) }]);
  return rankGroups(groups, urls.length, { profile: retrievalProfile(query) }).results[0].url;
};

test('GitLab issue and merge-request shorthands with the same project number are distinct', () => {
  const repo = 'studio/atlas', i = issue(repo, 23), m = merge(repo, 23);
  assert.equal(first('GitLab studio/atlas#23', [m, i]), i);
  assert.equal(first('studio/atlas!23', [i, m]), m);
  assert.equal(first('studio/atlas MR !23', [i, m]), m);
  assert.equal(first('studio/atlas!23', ['https://github.com/studio/atlas/pull/23', m]), m);
});

test('a qualified project reference matches the whole namespace and respects forge semantics', () => {
  const nested = 'observatory/ui/journal';
  const right = issue(nested, 708), suffix = issue('ui/journal', 708);
  assert.equal(first('Look up observatory/ui/journal#708', [suffix, right]), right);
  const gh = 'https://github.com/studio/atlas/pull/23';
  // On GitHub a bare # can refer to either an issue or a PR.
  assert.equal(first('GitHub studio/atlas#23', [issue('studio/atlas', 23), gh]), gh);
  assert.equal(first('GitHub studio/atlas!23', [right, gh]), right);
});

test('two distinct qualified references do not privilege whichever is mentioned first', () => {
  const i = issue('canopy/storage', 13), m = merge('wren/storage', 31);
  assert.equal(first('Compare canopy/storage#13 and wren/storage!31', [m, i]), m);
  assert.equal(first('Compare wren/storage!31 and canopy/storage#13', [m, i]), m);
});
