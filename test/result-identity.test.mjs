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

test('verified public reference aliases preserve editions and section anchors', () => {
  const transcript = 'https://www.archives.gov/founding-docs/constitution-transcript';
  const apex = transcript.replace('www.', '');
  const nist = 'https://physics.nist.gov';
  const c = nist + '/cuu/Constants/Value/c.html';
  const h = nist + '/cuu/Constants/Value/h.html';
  const rfc = 'https://www.rfc-editor.org/rfc/rfc9309.txt';
  const datatracker = 'https://datatracker.ietf.org/doc/html/rfc9309.txt';
  const postgres = 'https://www.postgresql.org/docs/current/sql-update.html';
  const kubectl = 'https://kubernetes.io/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_undo/';
  const aliases = [
    [transcript, apex],
    [c, nist + '/cgi-bin/cuu/Value?c'],
    [h, nist + '/cgi-bin/cuu/Value?h'],
    [rfc, datatracker],
    [postgres, postgres.replace('www.', '')],
    [kubectl, kubectl.slice(0, -1)],
  ];
  const distinct = [apex + '#article-2', nist + '/cgi-bin/cuu/Value?e', datatracker + '#section-2',
    postgres.replace('/current/', '/17/'), kubectl + '#examples'];
  const groups = groupResults([{ key: 'fixture', results: [...aliases.flat(), ...distinct]
    .map(url => ({ url, title: url })) }]);
  assert.deepEqual(describeGroups(groups).map(({ url, alternateUrls }) => [url, alternateUrls]), [
    ...aliases.map(([url, alternate]) => [url, [alternate]]),
    ...distinct.map(url => [url, undefined]),
  ]);
});
