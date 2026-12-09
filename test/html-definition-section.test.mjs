import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';

const document = 'https://manual.example.org/reference/cli/';
const term = '#definition-key', sibling = '#another-option', heading = '#parent-section';
const exact = 'Only the selected definition establishes this note.';
const second = 'The selected term has another description.';
const outside = 'This belongs only to the next term.';
const prelude = '<h2 id="parent-section">Parent section</h2><p>' + 'Opening notes that are local to the command. '.repeat(80) + '</p>';
const after = '<h2 id="separate-heading">Separate heading</h2><p>' + exact + '</p>';
const left = '<dt id="definition-key"><code>--selected</code></dt>';
const dd = '<dd><p>' + exact + '</p></dd><dd><p>' + second + '</p></dd>';
const right = '<dt id="another-option"><code>--other</code></dt><dd><p>' + outside + '</p></dd>';
const group = '<dl class="reference">' + left + dd + right + '</dl>';
const html = body => '<!DOCTYPE html><html><body><main>' + prelude + body + after + '</main></body></html>';
const core = html(group);
const quote = s => '"' + s + '"';
const caps = n => ({ maxOutputChars: n, maxUtf8Bytes: n, maxTokens: n });
async function read(args) {
  const def = getTools('full').find(tool => tool.name === 'nue_mcp_read_pages');
  const r = await callTool(def, def.input.parse({ reader: 'direct', ...args }), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content[0]?.text);
  if (args.maxUtf8Bytes) assert.ok(Buffer.byteLength(r.content[0].text) <= args.maxUtf8Bytes);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent.results;
}
function fake(t, body, options = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    assert.equal(url.split('#', 1)[0], document);
    calls.push(url);
    return new Response(body, {
      status: options.status ?? 200,
      headers: { 'content-type': options.type ?? 'text/html; charset=utf-8', 'cache-control': 'public,max-age=600' },
    });
  });
  return calls;
}
const rendered = (body, url = document) => htmlToText(body, url).text.replace(/\r\n?/gu, '\n').replace(/\n{4,}/gu, '\n\n\n').trim();

test('binds a real term to its two descriptions, not the neighboring terms or same words under another heading', async t => {
  const calls = fake(t, core);
  const encoded = document + '#definition%2Dkey', own = document + term, outer = document + heading;
  const source = rendered(core);
  const start = source.indexOf('--selected'), end = source.indexOf('--other');
  assert.ok(start > 2000 && end > start);
  for (const cap of [1000, 1850, 15000]) {
    const previousCalls = calls.length;
    const [target] = await read({ urls: [own], query: quote(exact), ...caps(cap) });
    const [p] = target.passages;
    assert.equal(target.url, own); assert.deepEqual(target.passageScope, { kind: 'fragment', start, end });
    assert.deepEqual(target.passages.map(p => p.text), [exact]);
    assert.equal(p.queryMatch, 'exact');
    assert.equal(source.slice(p.start, p.end), exact);
    assert.ok(p.start - (p.before?.length ?? 0) >= start);
    assert.ok(p.end + (p.after?.length ?? 0) <= end);
    assert.equal(calls.length, previousCalls + 1);
  }
  const [secondHit, negative, title] = await read({
    urls: [encoded, own, outer],
    sourceQueries: [{ url: encoded, query: quote(second) }, { url: own, query: quote(outside) }, { url: outer, query: quote(outside) }],
    ...caps(15000),
  });
  assert.equal(secondHit.url, encoded); assert.deepEqual(secondHit.passages.map(p => p.text), [second]);
  assert.deepEqual(secondHit.passageScope, negative.passageScope);
  assert.deepEqual(negative.passages, []);
  assert.equal(title.passageScope.kind, 'fragment'); assert.deepEqual(title.passages.map(p => p.text), [outside]);
  assert.equal(calls.length, 4); // The three anchored reads use the same physical response.
  const [unanchored] = await read({ urls: [document], query: quote(exact), ...caps(6000) });
  assert.equal(unanchored.url, document); assert.equal(unanchored.passageScope, undefined);
  assert.equal(unanchored.passages.length, 2);
  const [preview] = await read({ urls: [own], maxChars: 1000, ...caps(2200) });
  assert.equal(preview.passageScope, undefined); assert.equal(preview.url, own);
  assert.equal(preview.text, source.slice(0, 1000));
});

test('duplicate, synthetic, hidden, shared or incomplete term boundaries never mint a Direct definition scope', async t => {
  const variants = [
    ['duplicate ID outside retained content', core.replace('</body>', '<footer><span id="definition-key"></span></footer></body>')],
    ['legacy named collision', core.replace('</body>', '<footer><a name="definition-key"></a></footer></body>')],
    ['duplicate ID attribute on the term', core.replace('id="definition-key"', 'id="definition-key" id="shadow"')],
    ['only a comment pretending to be a term', html(group.replace(left, '<!--' + left + '-->'))],
    ['attribute example', html(group.replace(left, '<span title=\'' + left + '\'>Sample</span>'))],
    ['code example', html('<pre>' + group + '</pre>')],
    ['hidden list', html(group.replace('class="reference"', 'hidden'))],
    ['ambiguous layout role', html(group.replace('class="reference"', 'role="navigation"'))],
    ['not a direct definition child', html(group.replace(left + dd, '<div>' + left + dd + '</div>'))],
    ['two terms sharing a definition', html(group.replace(left, '<dt>Other name</dt>' + left))],
    ['other pending term between target and description', html(group.replace(left, left + '<dt>Another name</dt>'))],
    ['intervening comment rather than plain adjacency', html(group.replace(left, left + '<!-- editorial partition -->'))],
    ['no description', html(group.replace(dd, ''))],
    ['no same-list right sibling', html(group.replace(right, '') + '<dl>' + right + '</dl>')],
    ['missing explicit term end', html(group.replace('</dt>', ''))],
    ['missing explicit description end', html(group.replace('</dd>', ''))],
    ['missing explicit list end', html(group.replace('</dl>', ''))],
    ['unexpected flow between descriptions', html(group.replace('<dd><p>' + second, '<p>Intervening note</p><dd><p>' + second))],
    ['source already uses the internal marker character', html(group + '<p>\uE088</p>')],
    ['plain lookalike rather than HTML acquisition', core, { type: 'text/markdown' }],
    ['HTTP 206 body', core, { status: 206 }],
  ];
  for (const [label, body, options] of variants) await t.test(label, async t => {
    const calls = fake(t, body, options);
    const url = document + term;
    const [row] = await read({ urls: [url], query: quote(exact), ...caps(6000) });
    assert.deepEqual(calls, [url]);
    if (options?.status === 206) {
      assert.ok(row.partialSource); assert.equal(row.passageScope, undefined); assert.equal(row.passages, undefined);
    } else {
      assert.equal(row.passageScope.kind, 'first_window');
      assert.equal(row.url, document); assert.equal(row.requestedUrl, url); assert.equal(row.fragmentStatus, 'unresolved');
    }
  });
});

test('a parser-decoded unique term ID can scope one literal without changing headings or source offsets', async t => {
  const body = core.replace('id="definition-key"', 'id="definition&#x2D;key"');
  const source = rendered(body);
  const [termRow, headingRow] = await (async () => {
    fake(t, body);
    return read({ urls: [document + term, document + heading], query: quote(exact), ...caps(9000) });
  })();
  assert.equal(termRow.passageScope.kind, 'fragment');
  assert.equal(headingRow.passageScope.kind, 'fragment');
  assert.equal(termRow.passages[0].start, headingRow.passages[0].start);
  assert.equal(source.slice(termRow.passages[0].start, termRow.passages[0].end), exact);
});
