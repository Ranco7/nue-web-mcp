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

test('a lookup naming a publisher and exact page title can offset an extra provider vote', () => {
  const target = { url: 'https://oceanservice.noaa.gov/facts/oceanwater.html',
    title: 'How much water is in the ocean? - NOAA Ocean Service' };
  const related = { url: 'https://oceanservice.noaa.gov/facts/oceanwatercycle.html',
    title: 'Water cycle - NOAA Ocean Service' };
  const otherSite = { url: 'https://example.org/oceanwater.html', title: target.title };
  const groups = groupResults([
    { key: 'a', results: [target, related, otherSite] },
    { key: 'b', results: [related] },
  ]);
  const query = 'NOAA How much water is in the ocean public reference';
  assert.equal(rankGroups(groups, 3, { profile: retrievalProfile(query) }).results[0].url, target.url);
  const comparison = 'NOAA How much water is in the ocean versus water on land';
  assert.equal(rankGroups(groups, 3, { profile: retrievalProfile(comparison) }).results[0].url, related.url);
  const withoutPublisher = 'How much water is in the ocean';
  assert.equal(rankGroups(groups, 3, { profile: retrievalProfile(withoutPublisher) }).results[0].url, related.url);
});

test('a published documentation title can beat a source file inside a repository documentation path', () => {
  const source = { url: 'https://sqlite.org/src/doc/tip/src/json.c', title: 'SQLite: Documentation' };
  const reference = { url: 'https://www.sqlite.org/json1.html', title: 'JSON Functions And Operators' };
  const notes = { url: 'https://www.sqlite.org/draft/jsonb.html', title: 'The SQLite JSONB Format' };
  const groups = groupResults([
    { key: 'a', results: [reference, notes, source] },
    { key: 'b', results: [notes, reference, source] },
  ]);
  const profile = retrievalProfile('SQLite official JSON functions documentation on the binary JSONB storage format');
  assert.equal(rankGroups(groups, 3, { profile }).results[0].url, reference.url);
});

test('an MDN reference query can prefer a named property over an API overview', () => {
  const root = 'https://developer.mozilla.org/en-US/docs/Web/API/';
  const overview = { url: root + 'Intersection_Observer_API', title: 'Intersection Observer API - Web APIs | MDN' };
  const property = { url: root + 'IntersectionObserver/rootMargin', title: 'IntersectionObserver: rootMargin property - Web APIs | MDN' };
  const alternate = { url: 'https://example.org/intersection-observer/rootMargin', title: property.title };
  const groups = groupResults([
    { key: 'a', results: [property, overview, alternate] },
    { key: 'b', results: [alternate, overview] },
  ]);
  const profile = retrievalProfile('MDN reference for the IntersectionObserver rootMargin property and its four CSS-like margin values');
  assert.equal(rankGroups(groups, 3, { profile }).results[0].url, property.url);
  const general = retrievalProfile('Compare MDN documentation and another overview of IntersectionObserver rootMargin property');
  assert.equal(rankGroups(groups, 3, { profile: general }).results[0].url, alternate.url);
});

test('named file references and rendered source listings respect a documentation lookup', () => {
  const go = ['https://go.dev/ref/mod', 'https://go.dev/doc/modules/gomod-ref'];
  const groups = groupResults([{ key: 'a', results: go.map((url, i) => ({
    url, title: ['Go Modules Reference', 'go.mod file reference'][i],
  })) }]);
  assert.equal(rankGroups(groups, 2, { profile: retrievalProfile('Go official go.mod file reference') }).results[0].url, go[1]);
  const rust = ['https://doc.rust-lang.org/src/alloc/vec.rs.html', 'https://doc.rust-lang.org/alloc/vec/struct.Vec.html'];
  assert.equal(rank('Rust Vec documentation', rust)[0], rust[1]);
  assert.equal(rank('Rust Vec source code', rust)[0], rust[0]);
});
