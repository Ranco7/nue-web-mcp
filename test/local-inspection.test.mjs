import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const def = getTools('full').find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://example.org/record';
const field = (type, title) => ({ type, ...(title && { title }) });
const schema = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const invoke = (properties, extra = {}) => callTool(def, {
  url, engine: 'local', schema: schema(properties), ...extra,
}, { fetch: { publicOnly: true } });
const proof = (result, path) => {
  const row = result.evidence.find(item => item.path === path);
  assert.ok(row, path);
  assert.equal(result.text.slice(row.start, row.end), row.quote);
  return row;
};

test('local inspection projects requested JSON fields with field-level source offsets', async t => {
  const body = '{"nested":{"version":"wrong","first":1},"other":"雪","name":"\\u96ea","version":"1.2","enabled":true}';
  t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url);
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  });
  const response = await invoke({ name: field('string'), version: field('string'), enabled: field('boolean') });
  assert.equal(response.isError, undefined, response.content[0].text);
  const result = response.structuredContent;
  assert.deepEqual(result.fields, { name: '雪', version: '1.2', enabled: true });
  assert.equal(result.extraction.status, 'complete');
  assert.equal(result.extraction.method, 'local');
  assert.equal(proof(result, '/name').quote, '"\\u96ea"');
  assert.equal(proof(result, '/version').quote, '"1.2"');
  assert.equal(proof(result, '/enabled').quote, 'true');
});

test('local inspection reads labeled tables and withholds a conflicting scalar', async t => {
  t.mock.method(globalThis, 'fetch', async target => {
    assert.equal(target, url);
    return new Response('<main><table><tr><th>Project name</th><td>Orchid</td></tr>' +
      '<tr><th>Item count</th><td>3</td></tr></table><p>Item count: 4</p></main>', {
      headers: { 'content-type': 'text/html' },
    });
  });
  const response = await invoke({ name: field('string', 'Project name'), items: field('integer', 'Item count') });
  assert.equal(response.isError, undefined, response.content[0].text);
  const result = response.structuredContent;
  assert.deepEqual(result.fields, { name: 'Orchid' });
  assert.equal(result.extraction.status, 'partial');
  assert.deepEqual(result.extraction.verification.conflicting, ['/items']);
  assert.match(proof(result, '/name').quote, /Project name.*Orchid/u);
  const [conflict] = result.fieldConflicts;
  assert.equal(conflict.previous.value, 3);
  assert.equal(conflict.value, 4);
  for (const quote of [...conflict.previous.evidence, ...conflict.evidence])
    assert.equal(result.text.slice(quote.start, quote.end), quote.quote);
});

test('local inspection preserves publisher Markdown and its pagination offsets', async t => {
  const opening = '# Example\n\n' + 'Source text. '.repeat(80) + '\n\n[Guide](../guide)\n\n';
  const example = '```html\n<details>\n  <summary>Snow 雪</summary>\n</details>\n```\n';
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target, url);
    assert.match(options.headers.accept, /^text\/markdown,/u);
    return new Response(opening + example, { headers: { 'content-type': 'text/markdown; charset=UTF-8' } });
  });
  const args = { url, engine: 'local', preferMarkdown: true };
  const first = await callTool(def, { ...args, maxChars: opening.length }, {});
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.equal(first.structuredContent.sourceMediaType, 'text/markdown');
  assert.equal(first.structuredContent.text, opening);
  assert.equal(first.structuredContent.nextOffset, opening.length);
  const next = await callTool(def, { ...args, offset: first.structuredContent.nextOffset }, {});
  assert.equal(next.isError, undefined, next.content[0].text);
  assert.equal(next.structuredContent.text, example);
  assert.equal(next.structuredContent.nextOffset, undefined);
});

test('local inspection retries a rejected Markdown preference once and accepts HTML', async t => {
  const accepts = [];
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target, url);
    accepts.push(options.headers.accept);
    if (accepts.length === 1) return new Response('Unsupported representation', { status: 406 });
    return new Response('<main><h1>HTML article</h1><p>Public text.</p></main>', {
      headers: { 'content-type': 'text/html; charset=UTF-8' },
    });
  });
  const result = await callTool(def, { url, engine: 'local', preferMarkdown: true }, {});
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.sourceMediaType, 'text/html');
  assert.match(result.structuredContent.text, /# HTML article\nPublic text\./u);
  assert.equal(accepts.length, 2);
  assert.match(accepts[0], /^text\/markdown,/u);
  assert.match(accepts[1], /^text\/html,/u);
});

test('local inspection uses the HTTP charset before conflicting HTML metadata', async t => {
  const bytes = Buffer.concat([
    Buffer.from('<meta charset="utf-8"><main><p>'),
    Buffer.from('93fa967b8cea', 'hex'), // 日本語 in Shift_JIS
    Buffer.from('</p></main>'),
  ]);
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, {
    headers: { 'content-type': 'text/html; profile="example; charset=gbk"; charset="Shift_JIS"' },
  }));
  const result = await callTool(def, { url, engine: 'local' });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.sourceEncoding, 'shift_jis');
  assert.equal(result.structuredContent.text, '日本語');
});

test('local inspection skips fake meta tags and verifies decoded field offsets', async t => {
  const bytes = Buffer.concat([
    Buffer.from('<head><!-- <meta charset="windows-1252"> -->' +
      '<script>const example = \'<meta charset="utf-8">\';</script>' +
      '<meta content="text/html; charset=gb2312" http-equiv="Content-Type"></head>' +
      '<main><p>Project name: '),
    Buffer.from('d6d0cec4', 'hex'), // 中文 in GB2312
    Buffer.from('</p></main>'),
  ]);
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, {
    headers: { 'content-type': 'text/html; charset=unknown-encoding' },
  }));
  const result = await invoke({ name: field('string', 'Project name') });
  assert.equal(result.isError, undefined, result.content[0].text);
  const page = result.structuredContent;
  assert.equal(page.sourceEncoding, 'gbk');
  assert.deepEqual(page.fields, { name: '中文' });
  assert.match(proof(page, '/name').quote, /中文/u);
});

test('a document byte-order mark takes precedence over a legacy HTTP charset', async t => {
  const bytes = Buffer.from('\ufeff<main><p>雪が降る</p></main>', 'utf16le');
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, {
    headers: { 'content-type': 'text/html; charset=windows-1252' },
  }));
  const result = await callTool(def, { url, engine: 'local' });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(result.structuredContent.sourceEncoding, 'utf-16le');
  assert.equal(result.structuredContent.text, '雪が降る');
});

test('local inspection binds JSON field evidence to the requested section independent of order', async t => {
  const config = (name, replicas) => '## ' + name + '\n\n```json\n' + JSON.stringify({replicas}) + '\n```';
  let doc;
  t.mock.method(globalThis, 'fetch', async () => new Response(doc, {headers:{'content-type':'text/markdown'}}));
  for (const rows of [[['Staging',2],['Production',5]], [['Production',5],['Staging',2]]]) {
    doc = rows.map(row => config(...row)).join('\n\n');
    const read = async prompt => (await invoke({replicas:field('integer')}, {prompt})).structuredContent;
    const selected = await read('Production replicas');
    assert.equal(selected.fields.replicas, 5);
    assert.equal(selected.extraction.status, 'complete');
    assert.ok(proof(selected, '/replicas').start > selected.text.indexOf('Production'));
    for (const prompt of ['replicas', 'Compare Staging and Production replicas', 'Canary replicas']) {
      const ambiguous = await read(prompt);
      assert.equal(ambiguous.extraction.status, 'partial');
      assert.equal(ambiguous.fields?.replicas, undefined);
    }
  }
});

test('an unrelated JSON example is harmless, but a named section cannot borrow a field', async t=>{
  const doc='## Blue replicas\n\n```json\n{"replicas":5}\n```\n\n## Red\n\n```json\n{"logLevel":"warn"}\n```';
  t.mock.method(globalThis,'fetch',async()=>new Response(doc,{headers:{'content-type':'text/markdown'}}));
  for(const prompt of [undefined,'replicas','Blue replicas','extract replicas']) {
    const r=(await invoke({replicas:field('integer')},{prompt})).structuredContent;
    assert.equal(r.fields.replicas,5);
    assert.equal(r.extraction.status,'complete');
  }
  for (const prompt of ['Red replicas','Green replicas']) {
    const r=(await invoke({replicas:field('integer')},{prompt})).structuredContent;
    assert.equal(r.fields?.replicas,undefined);
    assert.equal(r.extraction.status,'partial');
  }
});

test('legal JSON fence variations preserve the source and the owning field offset', async t => {
  let doc;
  t.mock.method(globalThis, 'fetch', async () => new Response(doc, {headers:{'content-type':'text/markdown'}}));
  for (const mark of ['`', '~']) {
    const delim = mark.repeat(3);
    const example = '   ' + delim + 'JSON\r\n  {"replicas":5}\r\n  ' + delim + mark + '\t';
    for (const neighbor of ['', '## Staging\r\n```json\r\n{"replicas":2}\r\n```\r\n\r\n']) {
      doc = '# Deploy 🌙\r\n' + neighbor + '## Production\r\nExample value 5:\r\n' + example;
      const page = (await invoke({replicas:field('integer')}, {prompt:'Production replicas'})).structuredContent;
      assert.equal(page.extraction.status, 'complete');
      assert.equal(page.fields.replicas, 5);
      assert.equal(page.text, doc);
      assert.equal(proof(page, '/replicas').start, doc.indexOf('5}'));
    }
  }
});

test('unclosed or non-JSON neighbors cannot lend a requested section their fields', async t => {
  let doc;
  t.mock.method(globalThis, 'fetch', async () => new Response(doc, {headers:{'content-type':'text/markdown'}}));
  const staging = '## Staging\n```json\n{"replicas":2}\n```\n';
  const read = async prompt => (await invoke({replicas:field('integer')}, {prompt})).structuredContent;
  for (const close of ['~~~', '```', '~~~~ trailing text', '    ~~~~']) {
    doc = staging + '## Production\n~~~~json\n{"replicas":5}\n' + close;
    const absent = await read('Production replicas');
    assert.equal(absent.extraction.status, 'partial');
    assert.deepEqual(absent.evidence, []);
    assert.equal(absent.fields?.replicas, undefined);
    assert.equal((await read('Staging replicas')).fields.replicas, 2);
  }
  // An example that *shows* Markdown cannot rename the real source section.
  doc = staging + '## Production\n~~~~markdown\n## Canary\n```json\n{"replicas":7}\n```\n~~~~\n' +
    '~~~json\n{"replicas":5}\n~~~~';
  assert.equal((await read('Production replicas')).fields.replicas, 5);
  assert.equal((await read('Canary replicas')).fields?.replicas, undefined);
});

test('root JSON shapes obey the same section ownership as named fields', async t => {
  let doc;
  t.mock.method(globalThis, 'fetch', async () => new Response(doc, {headers:{'content-type':'text/markdown'}}));
  for (const [schema, value] of [
    [{type:'array', items:{type:'integer'}}, n => [n]],
    [{type:'object'}, n => ({replicas:n})],
    [{type:'object', properties:{replicas:{type:'integer'}}, required:['replicas']}, n => ({replicas:n})],
  ]) {
    const read = async prompt => (await callTool(def, {url, engine:'local', schema, prompt}, {})).structuredContent;
    const section = (title, n) => '## ' + title + '\n ~~~json\n' + JSON.stringify(value(n)) + '\n  ~~~~';
    doc = section('Settings',5);
    for (const question of ['How many replicas are there?', 'What is the number of replicas?'])
      assert.deepEqual((await read(question)).fields, value(5));
    doc = section('Staging',2);
    for (const absent of ['Production replicas', 'How many production replicas are there?'])
      assert.equal((await read(absent)).extraction.status, 'partial');
    assert.deepEqual((await read('Staging replicas')).fields, value(2));
    doc += '\n\n' + section('Production',5);
    const chosen = await read('Production replicas');
    assert.deepEqual(chosen.fields, value(5));
    assert.ok(proof(chosen, schema.properties ? '/replicas' : '').start > doc.indexOf('## Production'));
    const unscoped = await read(undefined);
    assert.equal(unscoped.extraction.status, 'partial');
    assert.deepEqual(unscoped.evidence, []);
  }
});
