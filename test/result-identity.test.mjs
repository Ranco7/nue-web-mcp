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

test('documentation aliases merge without collapsing languages or anchors', () => {
  const mdn = 'https://developer.mozilla.org';
  const old = mdn + '/en-US/docs/Web/HTTP/Status/503';
  const current = mdn + '/en-US/docs/Web/HTTP/Reference/Status/503';
  const translated = current.replace('/en-US/', '/ja/');
  const wai = 'https://www.w3.org/WAI/tutorials/images/decision-tree/';
  const apex = wai.replace('www.', '').slice(0, -1);
  const urls = [current, old, translated, old + '#examples', wai, apex,
    apex + '#decorative'];
  const groups = groupResults([{ key: 'fixture', results: urls.map(url => ({ url, title: url })) }]);
  assert.deepEqual(describeGroups(groups).map(({ url, alternateUrls }) => [url, alternateUrls]), [
    [current, [old]], [translated, undefined], [old + '#examples', undefined],
    [wai, [apex]], [apex + '#decorative', undefined],
  ]);
});

test('localized MDN redirects and RFC representation links retain one identity per document', () => {
  const mdn = 'https://developer.mozilla.org';
  const css = mdn + '/zh-CN/docs/Web/CSS/Reference/Properties/display';
  const french = mdn + '/fr/docs/Web/API/Fetch_API';
  const rfc = 'https://www.rfc-editor.org/info/rfc20/';
  const aliases = [
    [css, mdn + '/zh-CN/docs/web/css/display'],
    [french, mdn + '/fr-FR/docs/Web/API/Fetch_API'],
    [rfc, 'https://rfc-editor.org/rfc/rfc20.html?format=pdf', 'https://www.ietf.org/rfc/rfc0020'],
  ];
  const unique = [css.replace('zh-CN', 'en-US'), french + '/Using_Fetch', rfc + '#citations'];
  const groups = groupResults([{ key: 'fixture', results: [...aliases.flat(), ...unique]
    .map(url => ({ url, title: url })) }]);
  assert.deepEqual(describeGroups(groups).map(row => row.url), [...aliases.map(pair => pair[0]), ...unique]);
});
