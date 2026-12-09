import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const url = 'https://docs.example.org/placement/';
const lead = '<p>' + 'Ordinary documentation before the placement sections. '.repeat(25) + '</p>';
const chosen = 'A cold endpoint may be probed before the lease is available.';
const missing = 'This unrelated panel is outside the authored discussion.';
const sibling = 'The next setting has distinct behavior.';
const note = (text = chosen, props = 'role="note" aria-label="Caution"') =>
  '<aside ' + props + '><p>Caution</p><div><p>' + text + '</p></div></aside>';
const doc = (body, unrelated = '') => '<html><head><title>Placement guide</title></head><body>' +
  unrelated + '<main><article><h1>Reference</h1>' + lead + body + '</article></main></body></html>';
const excerpt = '<h2 id="lease">Lease settings</h2>' +
  note() + '<h2 id="other">Other settings</h2><p>' + sibling + '</p>';
const render = html => htmlToText(html, url).text;
const tool = name => getTools('full').find(t => t.name === 'nue_mcp_' + name);

test('an explicitly marked prose note in the selected article stays in lexical order with visible links', () => {
  const body = '<p>Before the note.</p>' +
    '<aside data-tool="size &gt; 0" role="NOTE" aria-label="Caution" style="--color: var(--note)">' +
    '<span aria-hidden="true"><svg><path d="M2 0z"/></svg></span><div><p>Caution</p><div><p>' +
    'Choose a <a href="/regions">region</a> before committing. ' +
    '<span hidden>Invisible prompt.</span></p></div></div></aside><p>After the note.</p>';
  const shown = render(doc(body));
  const kept = 'Caution\nChoose a [region](https://docs.example.org/regions) before committing.\n';
  assert.ok(shown.includes(kept));
  assert.doesNotMatch(shown, /Invisible prompt|M2 0z/u);
  assert.equal(shown.replace('\n' + kept + '\n', ''), render(doc('<p>Before the note.</p> <p>After the note.</p>')));
  assert.ok(render('<main><h1>Alternate layout</h1>' + lead + note() + '</main>').includes(chosen));
});

test('callouts cannot promote a competing main, sidebars, inert material or manufactured section headings', () => {
  const decoys = [
    '<div role="navigation"><article>' + note(missing) + '</article></div>',
    '<nav><article>' + note(missing) + '</article></nav>',
    '<div class="right-sidebar"><article>' + note(missing) + '</article></div>',
    '<section role="complementary"><article>' + note(missing) + '</article></section>',
    '<div hidden><article>' + note(missing) + '</article></div>',
    '<div style=display:none><article>' + note(missing) + '</article></div>',
    '<div style="display: /* commented declaration */ none"><article>' + note(missing) + '</article></div>',
    '<div inert><article>' + note(missing) + '</article></div>',
    '<div aria-hidden="tr&#117;e"><article>' + note(missing) + '</article></div>',
    '<template><template></template><article>' + note(missing) + '</article></template>',
    '<details><article>' + note(missing) + '</article></details>',
    note(missing, 'role="note" aria-label="Caution" style=display:none'),
    note(missing, 'role="note" aria-label="Caution" class="hidden"'),
    note(missing, 'role="complementary" aria-label="Note"'),
    note(missing, 'role="note" aria-label="Table of contents"'),
    note(missing, 'data-role="note" title="role=note" aria-label="Note"'),
    note(missing, 'role="note"'),
    note('<h2 id="forged">' + missing + '</h2>'),
    note('<span style=display:none>' + missing + '</span>'),
    note('<p title="Tips &lt; 0 > ' + missing + '">Visible note body.</p>'),
    note('<p style="display: /* commented declaration */ none">' + missing + '</p><p>Visible note body.</p>'),
    note(missing, 'role="note" aria-label="Note" style="--theme:var(--note); visibility: /* explanation */ hidden"'),
    note('<span hidden />' + missing + '</span>'),
    note('<template><template></template>' + missing + '</template>'),
    note('<svg><svg></svg>' + missing + '</svg>'),
  ];
  for (const shape of decoys) {
    const text = render('<main><h1>Reference</h1>' + lead + shape + excerpt + '</main>');
    assert.ok(!text.includes(missing), shape);
    assert.ok(text.includes(chosen), shape);
  }
  const ordinary = render(doc(excerpt));
  assert.equal(render(doc(excerpt, '<main><h1>Other main</h1><p>Short.</p>' + note(missing.repeat(90)) + '</main>')), ordinary);
  assert.ok(!render('<p>Unscoped page.</p>' + note(missing)).includes(missing));
  assert.ok(render(doc('<aside class="examples"><pre>Existing example.</pre></aside>')).includes('Existing example.'));
});

test('note prose cannot manufacture a section or truncate the authored section around it', async t => {
  let html;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input).split('#')[0], url);
    return new Response(html, { headers:{ 'content-type':'text/html; charset=utf-8' } });
  });
  for (const construct of [
    '<p><code>## Deployment notes</code></p>',
    '<p>&#35;&#35; Ignored alternate title</p>',
    '<p>Plain sentence.&#13;## Boundary after carriage return</p>',
    '<p>Plain sentence.&#8232;<code>## Boundary after a line separator</code></p>',
    '<p>Plain sentence.&#8233;<code>## Boundary after a paragraph separator</code></p>',
    '<p><a href="#pseudo-title">2.4</a> Numbered title spelling</p>',
    '<p>lease() <a href="#replacement">¶</a></p>',
    '<p>[](' + url + '#pseudo-anchor)</p>',
    null,
  ]) {
    const placed = construct === null
      ? '<span>Inline lead: </span>' + note('In a normally harmless note.') + '<span>## Literal inline text.</span>'
      : note(construct);
    html = doc('<h2 id="capacity">Capacity</h2>' + placed +
      '<p>' + chosen + '</p><h2 id="different">Different section</h2><p>' + sibling + '</p>');
    const ret = await callTool(tool('read_pages'), {urls:[url+'#capacity'], query:'"' + chosen + '"',
      reader:'direct',maxUtf8Bytes:4000});
    assert.equal(ret.isError,undefined, ret.content[0].text);
    const [hit] = ret.structuredContent.results;
    assert.equal(hit.passageScope.kind,'fragment');
    assert.equal(hit.passages.length,1,construct);
    assert.equal(hit.passages[0].text,chosen);
  }
});

test('Direct fetch, exact quoted sections, saved coordinates and version checks keep their existing contracts', async t => {
  const original = doc(excerpt.replace(note(), ' '));
  let html = original;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input).split('#')[0], url);
    calls.push(String(input));
    return new Response(html, { headers:{ 'content-type':'text/html; charset=utf-8' } });
  });
  const invoke = async (name, args) => {
    const reply = await callTool(tool(name), args);
    assert.equal(reply.isError, undefined, reply.content[0].text);
    return reply.structuredContent;
  };
  const page = () => invoke('fetch', {url, reader:'direct', maxChars:12000,maxOutputChars:12000});
  const old = await invoke('fetch', {url, reader:'direct', maxChars:1000});
  const oldWhole = await page();
  html = doc(excerpt);
  const latest = await page();
  assert.equal(latest.text, render(html));
  assert.equal(latest.metadata.truncated, false);
  assert.equal(latest.text.replace('Caution\n' + chosen + '\n\n',''), oldWhole.text);
  const stale = await callTool(tool('fetch'), old.metadata.sourceContinuation.arguments);
  assert.equal(stale.isError,true);
  assert.match(stale.content[0].text,/^SOURCE_CHANGED:/u);
  const current = await invoke('fetch',{url,reader:'direct',maxChars:1000});
  const next = await invoke('fetch',{...current.metadata.sourceContinuation.arguments,maxChars:1000});
  assert.equal(current.text + next.text,latest.text.slice(0,2000));

  const urls = [url+'#lease', url+'#other', url+'#absent', url+'#another-absent'];
  const beforeCalls = calls.length;
  const response = await invoke('read_pages',{urls,query:'"' + chosen + '"',reader:'direct', maxUtf8Bytes:1000});
  assert.equal(calls.length,beforeCalls+1);
  const saved = await invoke('read_output',{id:response.continuation.id,maxOutputChars:12000});
  const [hit, miss] = JSON.parse(saved.text).results;
  assert.equal(hit.passageScope.kind,'fragment');
  assert.equal(miss.passageScope.kind,'fragment');
  assert.deepEqual(miss.passages, []);
  const [p] = hit.passages;
  assert.equal(latest.text.slice(p.start,p.end),chosen);
  assert.ok(p.start >= hit.passageScope.start && p.end <= hit.passageScope.end);
  const found = await invoke('read_output',{id:response.continuation.id,findArchive:chosen,maxUtf8Bytes:1000});
  assert.equal(saved.text.slice(found.archiveMatch.start,found.archiveMatch.end),chosen);
  assert.equal(calls.length,beforeCalls+1,'reading saved output performs no source reads');
});
