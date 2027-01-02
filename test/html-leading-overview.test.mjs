import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';

const url = 'https://docs.example.org/placement/';
const title = '<header><h1>Lease settings</h1></header>';
const body = '<div><p>Lease settings determine when a client needs to renew its address. Choose a lease duration appropriate to the available address space.</p></div>';
const aside = '<aside><header><h2>Overview</h2></header>' + body + '</aside>';
const rest = '<h2 id="renewal">Renewal</h2><p>' + 'A client renews an address before the end of its lease. '.repeat(9) + '</p>';
const render = (lead = title, box = '') => htmlToText('<html><body><main>' + lead + '\n' + box + '\n' + rest + '</main></body></html>', url).text;

test('a document lead corroborated by a visible page title adds its prose without changing subsequent text', () => {
  assert.match(render(title, aside), /Overview\nLease settings determine/);
  assert.ok(render(title, aside).endsWith(render()));
});

test('complementary navigation, sponsored bodies and invisible page titles cannot corroborate the lead', () => {
  for (const [heading, box] of [
    [title, aside.replace('<aside>', '<aside id="related">')],
    [title, aside.replace('<div>', '<div class="box sponsored">')],
    [title, aside.replace('<p>', '<p role="navigation">')],
    [title.replace('<header>', '<header hidden>'), aside],
    [title.replace('<h1>', '<h1 role="navigation">'), aside],
  ]) assert.equal(render(heading, box), render(heading));
});
