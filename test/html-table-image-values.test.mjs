import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { findEvidencePassages } from '../lib/passages.mjs';

const table = rows => '<table><tr><th>Item</th><th>Status</th></tr>' + rows + '</table>';
const row = (name, cell) => '<tr><td>' + name + '</td><td>' + cell + '</td></tr>';

test('a data table retains the publisher name of a standalone cell image', () => {
  const source = table(
    row('Transfer', '<img src="/hold.svg" alt="暂停 &lt;3 &amp; ready | next">') +
    row('Build', '<img src="/go.svg" aria-label="Public label" alt="lower priority">') +
    row('Archive', '<img src="/off.svg" title="No more items">') +
    row('Report', '<IMG ALT=Published SRC=/published.svg />')
  );
  const text = htmlToText(source, 'https://example.com/status').text;
  assert.ok(text.includes('Transfer | 暂停 <3 & ready \\| next |'));
  assert.match(text, /Build \| Public label \|/u);
  assert.match(text, /Archive \| No more items \|/u);
  assert.match(text, /Report \| Published \|/u);
  assert.doesNotMatch(text, /lower priority|hold\.svg|go\.svg/u);
  const [hit] = findEvidencePassages(text, '「暂停」');
  assert.equal(hit.queryMatch, 'exact');
  assert.equal(hit.text, text.slice(hit.start, hit.end));
  assert.equal(hit.text, '暂停');
});

test('layout, hidden and decorative images stay out of text; names cannot be guessed from src', () => {
  const text = htmlToText('<img alt="Outside logo"><table role="presentation"><tr><th>Menu</th></tr>' +
    row('Layout', '<img alt="Menu badge">') + '</table>' +
    '<table>' + row('Headerless', '<img alt="Injected label" title="<th>Not a heading</th>">') + '</table>' +
    table(
      row('A', '<img hidden alt="Hidden name">') +
      row('B', '<img aria-hidden="true" alt="Aria hidden name">') +
      row('C', '<img style="display: none !important" alt="Styled away">') +
      row('D', '<img role="presentation" alt="Presentation name">') +
      row('E', '<img alt="" title="Decorative tooltip" src="/finished.png">') +
      row('F', '<img alt="Inline icon">Already stated') +
      row('G', '<img src="/finished.png">') +
      row('H', '<img alt="First icon"><img alt="Second icon">') +
      '<tr><td>I</td><td role="none"><img alt="Presentational cell"></td></tr>'
    )).text;
  assert.match(text, /F \| Already stated \|/u);
  assert.match(text, /G \| \|/u);
  assert.doesNotMatch(text, /Outside logo|Menu badge|Injected label|Hidden name|Aria hidden name|Styled away|Presentation name|Decorative tooltip|Inline icon|First icon|Second icon|Presentational cell|finished\.png/u);
});

test('Factorio’s three published progress icons are transcribed only inside the confirmed matrix', () => {
  const base = 'https://cdn.factorio.com/assets/img/blog/';
  const image = (className, src, extra = '') =>
    '<td class="' + className + '"><img src="' + src + '" ' + extra + '></td>';
  const consistent = image('finished', base + 'fff-277-finished-2.png') +
    image('finished', base + 'fff-282-newly-finished.png') +
    image('not_finished', base + 'fff-277-not-finished-2.png');
  const uncertain = image('not_finished', base + 'fff-277-finished-2.png') +
    image('finished', base + 'unverified-finished.png') +
    image('finished', base + 'fff-282-newly-finished.png', 'hidden') +
    image('finished', base + 'fff-282-newly-finished.png', 'alt=""') +
    image('finished not_finished', base + 'fff-282-newly-finished.png');
  const matrix = '<table class="finished_gui_table"><tr><td>Library</td>' + consistent + uncertain + '</tr></table>';
  const url = 'https://www.factorio.com/blog/post/fff-282';
  const text = htmlToText(matrix + '<table><tr><td>Unrelated</td>' + consistent + '</tr></table>', url + '#gui').text;
  assert.match(text, /^Library \| finished \| newly finished \| not finished \| \| \| \| \| \|/u);
  assert.match(text, /Unrelated \| \| \| \|/u);
  for (const other of ['https://example.com/blog/post/fff-282', url + '0', url.replace('fff-282', 'fff-277')])
    assert.doesNotMatch(htmlToText(matrix, other).text, /finished/u);
});

test('an image label participates in the existing explicit table-header evidence', () => {
  const markup = '<table><tr><th id="feature">Lab</th><th id="work">Review</th></tr>' +
    '<tr><td headers="feature work"><img alt="ready &amp; checked"></td></tr></table>';
  const { text } = htmlToText(markup);
  assert.match(text, /Lab \/ Review: ready & checked/u);
});
