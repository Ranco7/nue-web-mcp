import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupResults } from '../lib/result-identity.mjs';
import { rankGroups } from '../lib/routing.mjs';
import { retrievalProfile } from '../lib/search-relevance.mjs';

const rank = (query, urls) => {
  const groups = groupResults([{ key: 'fixture', results: urls.map(url => ({ url, title: url })) }]);
  return rankGroups(groups, urls.length, { profile: retrievalProfile(query) }).results.map(row => row.url);
};

test('explicit documentation lookups softly prefer a matching reference', () => {
  const docs = 'https://docs.python.org/3/library/tomllib.html';
  const proposal = 'https://peps.python.org/pep-0680/';
  assert.deepEqual(rank('Python tomllib load binary file documentation', [proposal, docs]), [docs, proposal]);
  assert.deepEqual(rank('Compare Python tomllib documentation and the original proposal', [proposal, docs]), [proposal, docs]);
  assert.deepEqual(rank('Python tomllib documentation version 3.11', [proposal, docs]), [proposal, docs]);

  const status = 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429';
  const header = 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After';
  assert.deepEqual(rank('HTTP 429 Too Many Requests Retry-After MDN', [header, status]), [status, header]);
  assert.deepEqual(rank('HTTP 429 Retry-After excluding MDN', [header, status]), [header, status]);
  assert.deepEqual(rank('HTTP 429 Retry-After', [header, status]), [header, status]);
});

test('an exact reference can offset one extra provider vote', () => {
  const docs = 'https://docs.python.org/3/library/tomllib.html';
  const proposal = 'https://peps.python.org/pep-0680/';
  const alternate = 'https://docs.python.org/3.16/library/tomllib.html';
  const row = url => ({ url, title: url });
  const groups = groupResults([
    { key: 'a', results: [docs, proposal].map(row) },
    { key: 'b', results: [proposal, alternate].map(row) },
  ]);
  const profile = retrievalProfile('Python tomllib load documentation');
  const ranked = rankGroups(groups, 3, { profile }).results;
  assert.equal(ranked[0].url, docs);
  assert.deepEqual(ranked[0].sourceRanks, { a: 1 });
});

test('localized MDN lookups prefer the named reference page within the requested language', () => {
  const root = 'https://developer.mozilla.org/fr/docs/Web/API/Fetch_API';
  const guide = root + '/Using_Fetch';
  const english = root.replace('/fr/', '/en-US/');
  const result = rank('MDN Fetch API documentation en français', [guide, root, english]);
  assert.deepEqual(result, [root, guide, english]);
});
