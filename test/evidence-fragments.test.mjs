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

test('dashed RFC sections need two consecutive, uniquely owned headings across the printed pages', async t => {
  const doc = 'https://www.rfc-editor.org/rfc/rfc1234.html';
  const section = (n, title) => '<span class="h' + (n.split('.').length + 1) +
    '"><a class="selflink" id="section-' + n + '" href="#section-' + n + '">' + n + '</a> ' + title + '</span>';
  const first = section('5', '- A section'), second = section('6', 'Following section');
  const before = '<pre>Request for Comments: 1234\n' + 'Introductory text. '.repeat(25) + '\n5 - A section . . . . . 7\n';
  const inside = '\nInside the requested section.\n6 - An ordinary list entry\n' + section('5.1', '- A child') +
    '\n[Page 7]</pre>\n<hr/><!--NewPage--><pre class="newpage">RFC 1234\nAn important continuation.\n';
  const good = before + first + inside + second + '\nBeyond the requested section.\n</pre>';
  let body = good;
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {headers: {'content-type':'text/html'}}));
  const read = async () => (await readPages({urls:[doc + '#section-5'], reader:'direct', query:'"An important continuation."'}, {fetch:{publicOnly:true}})).results[0];
  const row = await read(), canonical = htmlToText(good, doc).text;
  assert.deepEqual(row.passageScope, {kind:'fragment', start:canonical.indexOf('\n5 - A section\n') + 1,
    end:canonical.indexOf('\n6 Following section\n') + 1});
  assert.equal(row.passages[0].text,'An important continuation.');
  // An unowned dotted lookalike must not outrank the publisher's actual ID.
  body = good.replace(first, '5.  An ordinary example\n'+first);
  assert.equal((await read()).passageScope.start, htmlToText(body, doc).text.indexOf('\n5 - A section\n') + 1);
  const appendix = '<span class="h2 appendix"><a class="selflink" id="appendix-A" href="#appendix-A">A</a> - Independent notes</span>\n';
  for (const [why, altered] of [
    ['links in the table of contents do not own a section', good.replace(' id="section-5"', '')],
    ['a second ID owner makes the browser destination ambiguous', good.replace(first, first + '<a id="section-5"></a>')],
    ['an identical visible line cannot give a unique offset', good.replace(first, '5 - A section\n'+first)],
    ['an inline label cannot borrow an unrelated offset', good.replace(first, '5 - A section\nPrefix '+first)],
    ['the next heading must be verifiable', good.replace(second, '6 Following section')],
    ['do not cross an intervening heading', good.replace(second, '<span class="h2">Separate topic</span>\n'+second)],
    ['a heading with an additional class is still a peer', good.replace(second, appendix+second)],
    ['a heading in an ARIA role list is still a peer', good.replace(second, '<span role="heading group" aria-level="2">Appendix</span>\n'+second)],
    ['a wrapped heading is still a peer', good.replace(second, '<span>'+appendix.replace('h2 appendix','h2')+'</span>\n'+second)],
    ['a conflicting extent vetoes the dotted text fallback', good.replace(first, '5.  A running example\n'+first).replace(second, appendix+second)],
    ['hidden content cannot establish a section', good.replace(first, first.replace('class="h2"', 'hidden class="h2"'))],
  ]) {
    body = altered;
    assert.equal((await read()).passageScope.kind, 'first_window', why);
  }
});
