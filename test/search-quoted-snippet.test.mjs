import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandSnippets, retainExcerpt, searchPreview, upstreamExcerpt } from '../lib/search-excerpts.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const url = 'https://docs.example.org/manual/reference';
const body = intro => intro + '\n\n' +
  'The documentation index lists the river, the ledger and the meter separately. '.repeat(42) +
  '\n\nOn this edition the ledger bears the words River 🌙 Ledger in its heading.\n\n' +
  'The edition can be requested from an archive. '.repeat(24);
function preview(text, query, automatic = true) {
  const row = {url, id:url, title:'Manual reference', snippet:text.slice(0,800), [upstreamExcerpt]:retainExcerpt(text,url)};
  expandSnippets([row],query,automatic);
  return searchPreview([row]);
}

test('a wholly quoted search exposes the actual, case-sensitive source phrase with local context', () => {
  const full = body('The River 🌙 ledger is a related title.');
  for (const query of ['"River 🌙 Ledger"', '“River 🌙 Ledger”', '「River 🌙 Ledger」']) {
    const { results: [row], expanded: [original] } = preview(full, query);
    const phrase = 'the words River 🌙 Ledger in its heading.';
    assert.ok(row.snippet.slice(0,320).includes(phrase), query);
    assert.ok(full.includes(row.snippet), 'quote with context must be one unmodified source slice');
    assert.ok(row.snippet.isWellFormed());
    assert.equal(original.snippet, full);
  }
});

test('absent, mixed, unfinished, and unrequested literals do not change ordinary excerpt selection', () => {
  const text = body('Manual index.');
  const observe = query => preview(text,query).results[0].snippet;
  const ordinary = observe('River 🌙 Ledger');
  for(const q of ['"River 🌙 ledger"', '“River 🌙 Ledger', '"River" "Ledger"', 'Compare "River 🌙 Ledger" with another volume'])
    assert.ok(!observe(q).slice(0,320).includes('the words River 🌙 Ledger in its heading.'),q);
  assert.ok(!ordinary.slice(0,320).includes('the words River 🌙 Ledger in its heading.'));
  assert.equal(preview(text,'"River 🌙 Ledger"', false).results[0].snippet,
    preview(text,'River 🌙 Ledger', false).results[0].snippet);
});

test('only visible words qualify, never a hidden Markdown destination or broken fenced example', () => {
  const fillers = 'Department index and historical publications. '.repeat(95);
  const text = fillers + '\n\n[View the archive](https://catalog.example.org/serial-ref)\n\n' +
    'Another edition of the publication. '.repeat(55) + '\n\nThe index entry serial-ref was printed in 1960.';
  const row = preview(text,'"serial-ref"').results[0];
  assert.ok(row.snippet.slice(0,320).includes('serial-ref was printed'));
  const onlyLink = text.replace('serial-ref was printed','was printed');
  assert.equal(preview(onlyLink,'"serial-ref"').results[0].snippet, preview(onlyLink,'serial-ref').results[0].snippet);
  const block = '\n\n```text\nRiver 🌙 Ledger\n```\n';
  const fenced = fillers + block + fillers;
  assert.equal(preview(fenced,'"River 🌙 Ledger"').results[0].snippet,preview(fenced,'River 🌙 Ledger').results[0].snippet);
  assert.ok(preview(fenced,'"River 🌙 Ledger"').results[0].snippet.includes(block.trim()));
});

test('a compact Full MCP search and read_output retain their separate excerpt and complete source', async t => {
  const target = body('Manual reference.');
  const docs = Array.from({length:5},(_,i)=>({ url:i?url+'-'+i:url, title:'Recognized archival manual edition '+i,
    text:i?'This neighboring volume describes cataloguing conventions. '.repeat(60):target}));
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({result:{structuredContent:{results:docs}}})});
  const tool = key=>getTools('full').find(x=>x.name==='nue_mcp_'+key);
  const res=await callTool(tool('search_web'),{query:'「River 🌙 Ledger」',mode:'auto',providers:['exa'],maxProviders:1,limit:5,maxOutputChars:2350},{});
  assert.equal(res.isError,undefined);
  const r=res.structuredContent;
  const row=r.results.find(x=>x.url===url);
  assert.ok(row?.snippet.includes('River 🌙 Ledger'), 'the user-visible target row must actually show the literal');
  assert.ok(res.content[0].text.length<=2350);
  assert.ok(r.continuation);
  let data='',offset=0;
  do {
    const next=await callTool(tool('read_output'),{id:r.continuation.id,offset,maxUtf8Bytes:1800});
    assert.equal(next.isError,undefined); data+=next.structuredContent.text;offset=next.structuredContent.nextOffset;
  }while(offset!==undefined);
  assert.equal(JSON.parse(data).results.find(x=>x.url===url).snippet,target);
  assert.equal(calls,1);
});
