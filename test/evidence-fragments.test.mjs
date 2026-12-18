import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { readPages } from '../lib/research.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const url = 'https://docs.example.org/reference';
const longIntroduction = '<p>' + 'An unrelated introductory paragraph. '.repeat(6400) + '</p>';
const actual = 'The indexed archive returns a blue envelope.';
const next = 'Outside this section, the index returns a red folder.';

test('late HTML heading IDs, qualified definitions and legacy anchors are scoped with literal offsets', async (t) => {
  const cases = [
    {
      fragment: 'archive-result',
      html: '<h2 id="archive-result">Archive result</h2><p>' + actual +
        '</p><h2 id="next">Next section</h2><p>' + next + '</p>',
    },
    {
      fragment: 'archive-inline',
      html: '<h2>Archive result<a name="old_archive"></a><a href="#archive-inline">#</a></h2><p>' +
        actual + '</p><h2>Next section</h2><p>' + next + '</p>',
    },
    {
      fragment: 'archive.lookup',
      html: '<dl><dt>lookup(key)<a href="#archive.lookup">¶</a></dt><dd><p>' + actual +
        '</p></dd><dt>record(key)<a href="#archive.record">¶</a></dt><dd>' + next + '</dd></dl>',
    },
    {
      fragment: 'legacy_archive',
      html: '<a name="legacy_archive"></a><p>' + actual +
        '</p><a name="next"></a><p>' + next + '</p>',
    },
  ];
  const sourceByFragment = new Map(cases.map(row => [row.fragment, '<main>' + longIntroduction + row.html + '</main>']));
  let nextFixture = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(sourceByFragment.get(cases[nextFixture].fragment), {
    headers: { 'content-type': 'text/html' },
  }));
  for (const row of cases) {
    const target = url + '#' + row.fragment;
    const { results: [result] } = await readPages(
      { urls: [target], query: 'Which blue envelope does the indexed archive return?', reader: 'direct' },
      { fetch: { publicOnly: true } },
    );
    const extracted = htmlToText(sourceByFragment.get(row.fragment), url).text;
    assert.equal(result.passageScope?.kind, 'fragment', row.fragment);
    assert.ok(result.passageScope.start > 200000);
    assert.ok(result.passageScope.end <= extracted.indexOf(next));
    assert.ok(result.passages.some(passage => passage.text.includes(actual)));
    for (const passage of result.passages)
      assert.equal(passage.text, extracted.slice(passage.start, passage.end));
    nextFixture++;
  }
});

test('bounded MCP output keeps the resolved scope alongside evidence', async (t) => {
  const fragment = 'archive-result';
  const source = '<main>' + longIntroduction +
    '<h2 id="archive-result">Archive result</h2><p>' +
    ('The indexed archive returns a blue envelope. '.repeat(140)) + '</p></main>';
  t.mock.method(globalThis, 'fetch', async () => new Response(source, {
    headers: { 'content-type': 'text/html' },
  }));
  const tool = getTools('full').find(definition => definition.name === 'nue_mcp_read_pages');
  const result = await callTool(tool, {
    urls: [url + '#' + fragment], query: 'Which blue envelope does the indexed archive return?',
    reader: 'direct', maxOutputChars: 1200,
  }, { fetch: { publicOnly: true } });
  assert.equal(result.isError, undefined);
  assert.ok(result.content[0].text.length <= 1200);
  assert.ok(result.structuredContent.continuation);
  const [row] = result.structuredContent.results;
  assert.equal(row.passageScope.kind, 'fragment');
  assert.ok(row.passages.some(passage => passage.text.includes(actual)));
});

test('fetch opens a section and keeps source paging and legacy toolset offsets absolute', async t => {
  const u = url + '#selected';
  const html = '<main><p>' + 'Intro text. '.repeat(2800) +
    '</p><h2 id="selected">Selected</h2><p>' + 'Check this 🌕. '.repeat(220) + '</p></main>';
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  const fetchTool = mode => getTools(mode).find(tool => tool.name === 'nue_mcp_fetch');
  const read = async (mode, args) => {
    const reply = await callTool(fetchTool(mode), { url: u, ...args });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    return reply.structuredContent;
  };
  const all = (await read('full', { maxChars: 100000, maxOutputChars: 100000, offset: 0 })).text;
  const first = await read('full', { maxChars: 1000 });
  const start = first.metadata.textStart;
  assert.ok(start > 24000);
  assert.equal(first.text, all.slice(start, start + 1000));
  const next = await read('full', { offset: first.metadata.nextOffset, maxChars: 1000 });
  assert.equal(next.text, all.slice(start + first.text.length, start + first.text.length + next.text.length));
  for (const args of [{ url: url + '#missing' }, { offset: 0 }]) {
    const part = await read('full', { ...args, maxChars: 1000 });
    assert.equal(part.text, all.slice(0, 1000));
  }
  const raw = await read('full', { format: 'raw', maxChars: 1000 });
  assert.equal(raw.text, html.slice(0, 1000));
  const legacy = await read('lite', { maxOutputChars: 1200 });
  assert.equal(legacy.metadata.textStart, start);
  assert.equal(legacy.text, all.slice(start, start + legacy.text.length));
  assert.ok(legacy.continuation?.id);
  const output = getTools().find(tool => tool.name === 'nue_mcp_read_output');
  const archive = await callTool(output, { id: legacy.continuation.id, maxOutputChars: 100000 });
  assert.equal(JSON.parse(archive.structuredContent.text).text, all.slice(start));
});

test('legacy RFC numbered headings require the matching publisher, RFC number and a unique section', async () => {
  const { evidenceRegion } = await import('../lib/passages.mjs');
  const u = 'https://www.rfc-editor.org/rfc/rfc1234.html#section-12.1';
  const doc = '```\nRequest for Comments: 1234\n12.1.  Cached information . . . . 13\n' +
    '12.1.  Cached information\nQuoted text.\n12.2.  Requests\nNext topic.\n```';
  assert.equal(evidenceRegion(doc, u).text, '12.1.  Cached information\nQuoted text.\n');
  for (const [text, link] of [[doc, u.replace('1234', '1256')], [doc, u.replace('www.rfc-editor.org', 'example.org')],
    [doc + '\n12.1.  Duplicate heading', u]]) assert.equal(evidenceRegion(text, link).kind, 'first_window');
});
