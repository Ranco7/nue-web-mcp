import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const documentUrl = 'https://manual.example.org/sections';
const tools = getTools('full');
const needle = 'Cobalt 🌙 seal';
const outside = 'Only the adjacent record has this note.';
const earlier = '<p>The preceding record repeats ' + needle + ' without applying to the selected section.</p>';
const adjacent = '<p>The adjacent record repeats ' + needle + '. ' + outside + '</p>';
const page = (body, tail = '') => '<main>' + earlier + body + '</main>' + tail;
const limits = { maxOutputChars: 30000, maxUtf8Bytes: 30000 };

function publish(t, html) {
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input).split('#', 1)[0], documentUrl);
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });
}

async function direct(name, args) {
  const tool = tools.find(({ name: label }) => label === 'nue_mcp_' + name);
  const input = tool.input.parse({ reader: 'direct', ...limits, ...args });
  const result = await callTool(tool, input, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}

async function canonical() {
  const body = await direct('fetch', { url: documentUrl, offset: 0, maxChars: 200000, maxUtf8Bytes: 65000 });
  assert.equal(body.metadata.truncated, false);
  assert.equal(body.continuation, undefined);
  return body.text;
}

async function quote(url, text = needle) {
  const { results: [row] } = await direct('read_pages', { urls: [url], query: '「' + text + '」' });
  assert.equal(row.error, undefined);
  return row;
}

function locate(text, marker) {
  const at = text.indexOf(marker);
  assert.ok(at >= 0, 'missing fixture landmark: ' + marker);
  assert.equal(text.lastIndexOf(marker), at, 'nonunique fixture landmark: ' + marker);
  return at;
}

function assertBoundQuote(text, row, { start, end, at }) {
  assert.deepEqual(row.passageScope, { kind: 'fragment', start, end });
  assert.equal(row.passages.length, 1);
  const [p] = row.passages;
  assert.deepEqual([p.start, p.end, p.text, p.queryMatch], [at, at + needle.length, needle, 'exact']);
  assert.equal(text.slice(p.start, p.end), p.text);
  const { before, after } = p;
  assert.ok(before && after, 'both source neighbors fit this fixture');
  assert.ok(before.length <= 96 && after.length <= 96);
  const left = p.start - before.length, right = p.end + after.length;
  assert.ok(start <= left && right <= end, 'quote context crosses the section boundary');
  assert.equal(before, text.slice(left, p.start));
  assert.equal(after, text.slice(p.end, right));
  assert.ok(before.isWellFormed() && after.isWellFormed());
}

const headingEnd = '<h2>Adjacent heading</h2>' + adjacent;
const shapes = [
  ['heading ID', (attr, body) => '<h2 id=' + attr + '>Selected heading</h2>' + body +
    '<h3>Child heading</h3><p>The child stays with the selected heading.</p>' + headingEnd,
    '## Selected heading', '## Adjacent heading'],
  ['leading name', (attr, body) => '<h2><a name=' + attr + '></a>Selected heading</h2>' + body + headingEnd,
    '## Selected heading', '## Adjacent heading'],
  ['definition term', (attr, body) => '<dl><dt id=' + attr + '>Selected term</dt><dd>' + body +
    '</dd><dt>Adjacent term</dt><dd>' + adjacent + '</dd></dl>', 'Selected term', 'Adjacent term'],
];
const variants = [
  { attr: '"section-a"', hash: 'section-a', left: 'Local context: ', right: ' ends here.' },
  { attr: "'section-a'", hash: 'section%2da', left: '🌙' + '前'.repeat(95), right: '后'.repeat(95) + '🌙' },
];

test('supported HTML shapes keep exact offsets, exclude sibling hits and bound both neighbors', async t => {
  for (const [label, render, leftMarker, rightMarker] of shapes) {
    for (const { attr, hash, left, right } of variants) await t.test(`${label} / ${hash}`, async t => {
      const url = documentUrl + '#' + hash;
      publish(t, page(render(attr, '<p>' + left + needle + right + '</p>')));
      const text = await canonical();
      const expected = { start: locate(text, leftMarker), end: locate(text, rightMarker), at: locate(text, left + needle) + left.length };
      assert.equal(text.split(needle).length, 4, 'same literal appears in three different regions');

      const selected = await quote(url);
      assert.equal(selected.url, url);
      assertBoundQuote(text, selected, expected);
      assert.deepEqual((await quote(url, outside)).passages, []);
    });
  }
});

test('the section ceiling excludes a late literal and rounds down only at a split scalar', async t => {
  const url = documentUrl + '#section-a';
  for (const shift of ['', 'x']) await t.test(`UTF-16 shift ${shift.length}`, async t => {
    publish(t, page('<h2 id="section-a">Selected heading</h2><p>' + shift + '🐾'.repeat(8100) +
      needle + '</p>' + headingEnd));
    const text = await canonical();
    const start = locate(text, '## Selected heading');
    const cap = start + 16000;
    assert.ok(text.indexOf(needle, start) > cap);
    const end = cap - (text.slice(start, cap).isWellFormed() ? 0 : 1);

    const row = await quote(url);
    assert.deepEqual(row.passageScope, { kind: 'fragment', start, end });
    assert.deepEqual(row.passages, []);
  });
});

test('no recognized owner or duplicate structural owners yield document evidence only', async t => {
  for (const [label, hash, markup, tail] of [
    ['missing ID', 'missing', '<h2 id="section-a">Selected heading</h2>', ''],
    ['duplicate leading name', 'section-a', '<h2><a name="section-a"></a>Selected heading</h2>',
      '<footer><span hidden id="section-a">Duplicate owner</span></footer>'],
  ]) await t.test(label, async t => {
    const url = documentUrl + '#' + hash;
    publish(t, page(markup + '<p>Selected record.</p>' + headingEnd, tail));
    const text = await canonical();
    const row = await quote(url, outside);
    const at = locate(text, outside);
    assert.deepEqual(row.passageScope, { kind: 'first_window', start: 0, end: text.length });
    assert.equal(row.url, documentUrl);
    assert.equal(row.requestedUrl, url);
    assert.equal(row.fragmentStatus, 'unresolved');
    assert.deepEqual(row.passages.map(p => [p.start, p.end, p.text, p.queryMatch]),
      [[at, at + outside.length, outside, 'exact']]);
  });
});

// Frozen Texinfo form from the paired Format Options regression: a compatibility
// id, the numbered name and its hidden heading permalink are distinct markers.
const section = 'Format-Options', rightId = 'Format-stream-specifiers', rightName = rightId + '-1';
const formatAnchor = id => '<a name="' + id + '"></a>';
const formatTitle = (level, id, title) => `<h${level}>${title}<span class="pull-right">` +
  `<a href="#${id}" aria-hidden="true">#</a></span></h${level}>`;
const marker = id => '[](' + documentUrl + '#' + id + ')';

test('a Texinfo pair stops at its first right marker and never borrows prose without the raw witness', async t => {
  const url = documentUrl + '#' + section;
  const selected = '<p>Here: ' + needle + ' stays inside.</p>';
  const html = gap => page(formatAnchor(section) + '\n' + formatTitle(2, section, 'Format Options') + selected +
    '<a class="anchor" id="' + rightId + '"></a>' + gap + formatAnchor(rightName) + '\n' +
    formatTitle(3, rightName, 'Format stream specifiers') + adjacent);
  let rendered;
  for (const [label, gap, proven] of [
    ['proven pair', '\r\n\t', true],
    ['invisible interruption', '\r\n\t<!-- separate position -->', false],
  ]) {
    await t.test(label, async t => {
      publish(t, html(gap));
      const text = await canonical();
      rendered ??= text;
      assert.equal(text, rendered, 'the rendered text alone cannot distinguish the two sources');
      const row = await quote(url);
      assert.equal(row.url, url);
      const start = locate(text, marker(section));
      if (proven) {
        const end = locate(text, marker(rightId));
        assertBoundQuote(text, row, { start, end, at: locate(text, 'Here: ' + needle) + 'Here: '.length });
      } else {
        assert.deepEqual(row.passageScope, { kind: 'fragment', start, end: locate(text, '## Format Options') });
        assert.deepEqual(row.passages, []);
      }
    });
  }
});
