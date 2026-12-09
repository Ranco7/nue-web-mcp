import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const inspect = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://sqlite.org/releaselog/3_55_0.html';
const properties = { version: { type: 'string' }, release_date: { type: 'string', format: 'date' } };
const schema = { type: 'object', properties, required: Object.keys(properties) };
const invoke = async args => {
  const result = await callTool(inspect, { url, engine: 'local', schema, ...args });
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
};
const withFetch = (t, implementation) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = implementation;
};
const mock = (t, getBody, type = 'text/markdown') =>
  withFetch(t, async () => new Response(getBody(), { headers: { 'content-type': type } }));
// Frozen, verbatim visible h2 from the public release document at the URL above;
// the original user's URL, prompt and schema were not supplied.
const heading = 'SQLite Release 3.55.0 On 2026-12-07';

test('a dedicated release heading supplies one co-located date and version with actual heading offsets', async t => {
  mock(t, () => '<title>' + heading + '</title><main><h2>' + heading + '</h2><p>Technical notes.</p></main>', 'text/html');
  const page = await invoke({ prompt: '请提取这一页发布的版本号和发布日期。' });
  assert.deepEqual(page.fields, { version: '3.55.0', release_date: '2026-12-07' });
  assert.equal(page.extraction.status, 'complete');
  assert.equal(page.extraction.verification.matchesRequestedSchema, true);
  for (const path of ['/version', '/release_date']) {
    const proof = page.evidence.find(row => row.path === path);
    assert.equal(proof.quote, '## ' + heading);
    assert.equal(page.text.slice(proof.start, proof.end), proof.quote);
  }
});

test('reported field coverage does not silently redefine required, even when an optional field is missing', async t => {
  mock(t, () => '# Guide\n\nVersion: 2.3.4');
  for (const [required, conforming] of [[undefined, true], [['version'], true], [['release_date'], false]]) {
    const page = await invoke({ schema: { type: 'object', properties, ...(required && { required }) } });
    assert.deepEqual(page.fields, { version: '2.3.4' });
    assert.equal(page.extraction.status, 'partial');
    assert.equal(page.extraction.verification.matchesRequestedSchema, conforming);
    assert.deepEqual(page.extraction.verification.missing, ['release_date']);
  }
});

test('a release heading does not answer an unrelated scope or attribute, and missing text is never filled', async t => {
  let body = '';
  mock(t, () => body);
  const row = '## ' + heading;
  const other = '## SQLite Release 3.46.0 On 2024-05-23';
  for (const [doc, extra] of [
    ['# Guide\n\n' + row, {}],
    [row + '\n\n' + other, {}],
    ['~~~markdown\n' + row + '\n~~~\n\n# Guide', {}],
    ['~~~markdown\n' + row, {}],
    ['<!-- not rendered\n' + row + '\n-->\nGuide', {}],
    ['<pre>\n' + row + '\n</pre>', {}],
    ['- Example:\n  ' + row, {}],
    ['## SQLite Release 3.55.0 On 2026-02-30', {}],
    [row, { prompt: 'Return the minimum supported version and date' }],
    [row, { prompt: '请提取旧版本和最后更新日期' }],
    [row, { prompt: 'Extract the release version of Python' }],
    [row, { schema: { type: 'object', properties: { minimum_version: { type: 'string' }, updated_at: { type: 'string' } } } }],
    [row, { schema: { type: 'object', properties: { version: { type: 'string', title: 'Minimum supported version' } } } }],
  ]) {
    body = doc;
    const page = await invoke(extra);
    assert.deepEqual(page.fields, {}, JSON.stringify([doc, extra]));
    assert.equal(page.extraction.status, 'partial');
    assert.deepEqual(page.evidence, []);
  }
});

test('a real version can survive a missing release date without borrowing an update date', async t => {
  mock(t, () => '## SQLite Release 3.55.0\n\nLast updated on 2026-12-07');
  const page = await invoke({});
  assert.deepEqual(page.fields, { version: '3.55.0' });
  assert.deepEqual(page.extraction.verification.missing, ['release_date']);
  assert.equal(page.extraction.verification.matchesRequestedSchema, false);
  assert.equal(page.extraction.status, 'partial');
});

test('literal heading offsets ignore quoted code and disagreement with an explicit label is retained', async t => {
  const row = '# ' + heading;
  let body = '~~~markdown\n' + row + '\n~~~\n\n' + row;
  mock(t, () => body);
  const same = await invoke({});
  assert.deepEqual(same.fields, { version: '3.55.0', release_date: '2026-12-07' });
  for (const proof of same.evidence) assert.equal(proof.start, same.text.lastIndexOf(row));
  body += '\n\nVersion: 3.46.0';
  const conflict = await invoke({});
  assert.deepEqual(conflict.fields, { release_date: '2026-12-07' });
  assert.deepEqual(conflict.extraction.verification.conflicting, ['/version']);
  assert.equal(conflict.extraction.status, 'partial');
});

test('flattened HTML cannot promote prose, quotes, lists, or inert examples into release evidence', async t => {
  const believable = 'SQLite Release 9.9.9 On 2099-01-01';
  const label = '<h2>' + believable + '</h2>';
  let body = '';
  mock(t, () => body, 'text/html');
  for (const shape of [
    '<p>An illustration of a mock announcement, not the real release.</p><p>## ' + believable + '</p>',
    '<p>&#35;&#35; ' + believable + '</p>',
    '<blockquote>' + label + '</blockquote>',
    '<ul><li>' + label + '</li></ul>',
    '<ul><li><div>' + label + '</div></li></ul>',
    '<blockquote><article><header>' + label + '</header></article></blockquote>',
    '<ul><li><section>' + label,
    '<figure>' + label + '</figure>',
    '<template>' + label + '</template>',
    '<textarea>' + label + '</textarea>',
    '<iframe><main>' + label + '</main></iframe>',
    '<template/>' + label,
    '<h2>' + believable,
    '<template><article><header>' + label + '</header></article></template>',
    '<div inert>' + label + '</div>',
    '<div role="note">' + label + '</div>',
    '<aside class="example">' + label + '<pre>Example source</pre></aside>',
    '<pre>' + label + '</pre>',
    '<!-- ' + label + ' -->',
    '<div hidden>' + label + '</div>',
    '<div style="visibility: hidden">' + label + '</div>',
    '<table><tbody><tr><td>' + label + '</td></tr></tbody></table>',
    '<table>' + label + '<tr><td>Example</td></tr></table>',
  ]) {
    body = '<main>' + shape + '<p>Publisher documentation.</p></main>';
    const page = await invoke({});
    assert.deepEqual(page.fields, {}, shape);
    assert.deepEqual(page.evidence, [], shape);
    assert.equal(page.extraction.status, 'partial', shape);
  }
});

test('HTML heading evidence uses the actual retained heading even when prose repeats the exact rendered line', async t => {
  const line = '## ' + heading;
  const anchor = '<h2>' + heading + '</h2>';
  let body = '<main><p>' + line + '</p><p>Real document:</p>' + anchor + '<p>More details.</p></main>';
  mock(t, () => body, 'text/html');
  const correct = await invoke({});
  assert.deepEqual(correct.fields, { version: '3.55.0', release_date: '2026-12-07' });
  assert.ok(correct.text.indexOf(line) < correct.text.lastIndexOf(line));
  for (const proof of correct.evidence) {
    assert.equal(proof.start, correct.text.lastIndexOf(line));
    assert.equal(correct.text.slice(proof.start, proof.end), proof.quote);
  }

  // HTML rendering selects this long main and discards the real heading.
  body = '<title>' + heading + '</title>' + anchor + '<main><p>' + line + '</p>' +
    '<p>' + 'Ordinary documentation. '.repeat(18) + '</p></main>';
  const dropped = await invoke({});
  assert.match(dropped.text, /## SQLite Release 3.55.0 On 2026-12-07/u);
  assert.deepEqual(dropped.fields, {});
  assert.deepEqual(dropped.evidence, []);
});

test('transport does not interpret literal ATX markers in plain or JSON source as Markdown', async t => {
  let mime = '';
  withFetch(t, async () => new Response('# ' + heading + '\n\nA sample string.', {
    headers: { 'content-type': mime },
  }));
  for (const media of ['text/plain', 'application/json', 'text/csv', 'application/octet-stream']) {
    mime = media;
    const r = await callTool(inspect, { url, engine: 'local', schema });
    if (mime === 'application/octet-stream') {
      assert.equal(r.isError, true);
      continue;
    }
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.deepEqual(r.structuredContent.fields, {}, mime);
    assert.equal(r.structuredContent.extraction.status, 'partial', mime);
    assert.deepEqual(r.structuredContent.evidence, [], mime);
  }
});

test('native Markdown offsets and low output budgets keep ordinary inspection semantics', async t => {
  const doc = '# Guide\n\n' + 'Ordinary documentation with no releases. '.repeat(39);
  mock(t, () => doc);
  const first = await invoke({maxChars: 1000, maxOutputChars: 3400});
  assert.equal(first.text, doc.slice(0, 1000));
  assert.equal(first.nextOffset, 1000);
  const next = await invoke({offset: first.nextOffset, maxChars: 1000, maxOutputChars: 3400});
  assert.equal(next.text, doc.slice(1000));
  assert.equal(next.nextOffset, undefined);
  assert.deepEqual(first.fields, {});
  assert.deepEqual(first.extraction.verification, {
    matchesRequestedSchema: false, missing: ['version', 'release_date'],
  });
});

test('ordinary labeled Markdown still fits its existing output budget without an extra archive', async t => {
  const doc = '# Source notes\n\nVersion: 3.55.0\n\n ' +
    'The journal describes ordinary published evidence and supporting information. '.repeat(20);
  mock(t, () => doc);
  const page = await invoke({
    url:'https://sqlite.org/ordinary-page', maxChars:5000, maxOutputChars:2377,
    schema:{type:'object',properties:{version:{type:'string'}},required:['version']},
  });
  assert.equal(page.text,doc);
  assert.equal(page.nextOffset,undefined);
  assert.equal(page.continuation,undefined);
  assert.deepEqual(page.fields,{version:'3.55.0'});
});

test('HTML evidence and inspected reading share the canonical UTF-16 coordinates', async t => {
  const article = '<article><p>🧪 A UTF-16 pair.</p><header><h2>' + heading + '</h2></header>' +
    '<p>' + 'More details. '.repeat(85) + '</p></article>';
  const before = '<p>' + '⭐ Publisher. '.repeat(50) + '</p>';
  const after = '<p>' + 'End of independent document. '.repeat(21) + '</p>';
  mock(t, () => before + article + after, 'text/html');
  const wholeDoc = await invoke({schema: undefined});
  const inspected = await invoke({maxChars: 1000});
  assert.deepEqual(inspected.fields, {version: '3.55.0', release_date: '2026-12-07'});
  assert.equal(inspected.text, wholeDoc.text.slice(0,1000));
  for (const proof of inspected.evidence) {
    assert.equal(proof.start, wholeDoc.text.indexOf('## ' + heading));
    assert.equal(wholeDoc.text.slice(proof.start, proof.end), '## ' + heading);
  }
  const reader = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
  const source = await callTool(reader, {id:inspected.extraction.source.id});
  assert.equal(source.isError, undefined, source.content[0].text);
  assert.equal(source.structuredContent.text, wholeDoc.text);
  assert.equal(inspected.extraction.totalChars, wholeDoc.text.length);
  assert.equal(inspected.nextOffset, 1000);
  const next = await invoke({offset: inspected.nextOffset, maxChars: 1000});
  assert.equal(inspected.text + next.text, wholeDoc.text);
  assert.deepEqual(next.evidence, inspected.evidence);
});

test('an HTML redirect binds the release to the response URL, not a caller-selected host label', async t => {
  const other = 'https://example.com/unrelated-copy';
  withFetch(t, async target => {
    if (target === url) return new Response(null, {status: 302, headers: {location: other}});
    assert.equal(target, other);
    return new Response('<main><h2>' + heading + '</h2></main>', {
      headers: {'content-type':'text/html'},
    });
  });
  const page = await invoke({});
  assert.equal(page.finalUrl, other);
  assert.deepEqual(page.fields, {});
  assert.deepEqual(page.evidence, []);
});

test('release heading evidence agrees with field description roles, including articles, mixed roles and Chinese', async t => {
  const doc = '<meta charset="utf-8"><html><head><title>The SQLite publication record</title></head>' +
    '<body><main><h2>' + heading + '</h2><p>Actual publisher contents.</p></main></body></html>';
  mock(t, () => doc, 'text/html');
  const records = [
    ['the release date', 'the release version', {}],
    ['the release version', 'the release version', {version:'3.55.0'}],
    ['the release version and date', 'the release date', {release_date:'2026-12-07'}],
    ['the release version', 'the date and version from this page', {version:'3.55.0'}],
    ['not the release version', 'the release date', {release_date:'2026-12-07'}],
    ['发布日期', '版本号', {}],
    ['版本及发布日期', '发布日期', {release_date:'2026-12-07'}],
    ['the release version', 'the release date', {version:'3.55.0',release_date:'2026-12-07'}],
    ['该页版本号', '该页发布日期', {version:'3.55.0',release_date:'2026-12-07'}],
    ['from the heading', '', {version:'3.55.0',release_date:'2026-12-07'}],
  ];
  for (const [version, date, expected] of records) {
    const page = await invoke({
      url:'https://sqlite.org/ordinary-page', prompt:'Extract the release version and date from this page',
      schema:{ ...schema, properties:{version:{...properties.version,description:version},
        release_date:{...properties.release_date,description:date}} },
    });
    assert.deepEqual(page.fields, expected, JSON.stringify([version,date]));
    const complete = Object.keys(expected).length===2;
    assert.equal(page.extraction.status, complete ? 'complete' : 'partial');
    assert.equal(page.extraction.verification.matchesRequestedSchema, complete);
    assert.equal(page.evidence.length,Object.keys(expected).length);
    for (const proof of page.evidence) assert.equal(page.text.slice(proof.start,proof.end),proof.quote);
  }
});

test('hidden inline declarations with CSS comments cannot certify release-heading evidence', async t => {
  let markup;
  mock(t, () => markup, 'text/html');
  const article = 'An illustration of a mock announcement, not the real release.';
  for (const [tag, style] of [
    ['h2','display: /*publisher*/ none'],
    ['h2','display /*publisher*/ :none'],
    ['h2','display: none ! /*publisher*/ important'],
    ['div','color:red;visibility: /*publisher*/ hidden'],
    ['section','content-visibility: /*publisher*/ hidden'],
    ['h2','display: none /* publisher comment ends at input boundary'],
  ]) {
    markup = tag === 'h2' ? '<main><h2 style="' + style + '">' + heading + '</h2><p>' + article + '</p></main>' :
      '<main><' + tag + ' style="' + style + '"><h2>' + heading + '</h2></' + tag + '><p>' + article + '</p></main>';
    const args = {url:'https://sqlite.org/ordinary-page',prompt:'Extract the release version and date from this page'};
    const page = await invoke(args);
    const normalRead = await invoke({ ...args, schema:undefined });
    assert.deepEqual(page.fields,{},style);
    assert.deepEqual(page.evidence,[],style);
    assert.equal(page.extraction.status,'partial',style);
    assert.equal(page.text,normalRead.text,style);
  }
});

test('only literal CSS declarations count, never quoted or grouped sample text', async t => {
  let doc;
  mock(t, () => doc, 'text/html');
  for (const style of [
    'color: /* editorial note */ red; display:block',
    "/* example uses 'display:none' */ color:red",
    "font-family: ';display: /* literal */ none;'; color:red",
    '--example: (x;display: /* sample */ none;); color:red',
    'dis/**/play: none; color:red',
    'display: n/**/one; color:red',
  ]) {
    doc = '<main><p>🧪 Source record</p><h2 style="' + style + '">' + heading + '</h2></main>';
    const page = await invoke({});
    const normalRead = await invoke({schema:undefined});
    assert.deepEqual(page.fields,{version:'3.55.0',release_date:'2026-12-07'},style);
    assert.equal(page.text,normalRead.text,style);
    for (const proof of page.evidence) assert.equal(normalRead.text.slice(proof.start,proof.end), '## ' + heading);
  }
});

test('ordinary labeled and JSON values use their existing independent evidence paths', async t => {
  let mime, doc;
  withFetch(t, async () => new Response(doc,{headers:{'content-type':mime}}));
  const input = { ...schema, properties:{
    version:{ ...properties.version, description:'Version label in the tabular publisher record' },
    release_date:{ ...properties.release_date, description:'Release date field in the publisher record' },
  }};
  for (const [source, value] of [
    ['text/html','<main><p>Version: 3.55.0</p><table><tr><th>Release date</th><td>2026-12-07</td></tr></table></main>'],
    ['application/json','{"version":"3.55.0","release_date":"2026-12-07"}'],
  ]) {
    mime=source;
    doc=value;
    const page=await invoke({schema:input});
    assert.deepEqual(page.fields,{version:'3.55.0',release_date:'2026-12-07'});
    assert.equal(page.extraction.status,'complete');
    for (const proof of page.evidence) assert.equal(page.text.slice(proof.start,proof.end),proof.quote);
  }
});

test('release proof tolerates only the renderer-generated fragment from the actual heading id', async t => {
  const pageUrl = 'https://sqlite.org/ordinary-page';
  const line = '## ' + heading;
  let html;
  mock(t, () => html, 'text/html');
  for (const [attribute, anchor] of [
    ['release', 'release'],
    ['版本-雪', encodeURIComponent('版本-雪')],
    ['v3.55:_release', encodeURIComponent('v3.55:_release')],
    ['&#x7248;本', encodeURIComponent('版本')],
    ['release notes', ''],
    ['release?notes', ''],
    ['', ''],
  ]) {
    html = '<meta charset="utf-8"><html><head><title>SQLite publication record</title>' +
      '<base href="https://static.example.org/assets/"></head><body><main><p>🧪 Publisher note</p>' +
      '<h2 id="' + attribute + '">' + heading + '</h2><p>Actual publisher contents.</p></main></body></html>';
    const args = {url:pageUrl,prompt:'Extract the release version and date from this page'};
    const read = await invoke({ ...args, schema:undefined });
    const fragment = anchor ? '[](' + pageUrl + '#' + anchor + ')' : '';
    assert.ok(read.text.split('\n').includes(line + fragment), attribute);
    const page = await invoke(args);
    assert.deepEqual(page.fields, {version:'3.55.0',release_date:'2026-12-07'}, attribute);
    assert.equal(page.extraction.status, 'complete', attribute);
    assert.equal(page.text, read.text, attribute);
    for (const proof of page.evidence) {
      assert.equal(proof.quote, line, attribute);
      assert.equal(proof.start, read.text.indexOf(line + fragment), attribute);
      assert.equal(read.text.slice(proof.start,proof.end), line, attribute);
    }
  }
});

test('a fragment-shaped line cannot replace the actual title or resolve competing real headings', async t => {
  const pageUrl = 'https://sqlite.org/ordinary-page';
  const line = '## ' + heading;
  const manual = '[](' + pageUrl + '#wrong-slug)';
  let html;
  mock(t, () => html, 'text/html');
  for (const markup of [
    '<p>' + line + manual + '</p>',
    '<p>' + line + '</p><a href="#release"></a>',
    '<h2 id="release">' + heading + manual + '</h2>',
    '<h2 id="release"><a href="#wrong-slug">' + heading + '</a></h2>',
    '<h2 data-example="sample id=\'wrong-slug\'" id="release">' + heading + '</h2>',
    '<h2 id="other">' + heading + '</h2><h2 id="release">' + heading + '</h2>',
    '<h2 id="release">Unrelated heading</h2><h2 id="release">' + heading + '</h2>',
  ]) {
    html = '<main>' + markup + '<p>Publisher documentation.</p></main>';
    const page = await invoke({url:pageUrl});
    assert.deepEqual(page.fields,{},markup);
    assert.deepEqual(page.evidence,[],markup);
    assert.equal(page.extraction.status,'partial',markup);
    if (markup.includes('data-example=')) assert.ok(page.text.includes(line + manual));
  }

  // Only the later line comes from an actual heading; the first displays
  // precisely the same text and anchor, authored as an ordinary paragraph.
  const same = '[](' + pageUrl + '#release)';
  html = '<main><p>' + line + same + '</p><p>🧪 The real release follows</p>' +
    '<h2 id="release">' + heading + '</h2></main>';
  const page = await invoke({url:pageUrl});
  assert.deepEqual(page.fields,{version:'3.55.0',release_date:'2026-12-07'});
  assert.ok(page.text.indexOf(line + same)<page.text.lastIndexOf(line + same));
  for (const proof of page.evidence) {
    assert.equal(proof.start,page.text.lastIndexOf(line + same));
    assert.equal(proof.quote,line);
  }
});
