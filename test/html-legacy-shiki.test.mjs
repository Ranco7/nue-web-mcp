import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText, RENDERED_LEGACY_CODE } from '../lib/html-extraction.mjs';
import { evidenceRegion } from '../lib/passages.mjs';
import worker from '../src/worker.mjs';

const wrap = contents => '<pre class="shiki light-plus"><div class="language-id">tsx</div>' +
  '<div class="code-container" tabindex="0"><code>' + contents + '</code></div></pre>';
const fence = '`'.repeat(3);
const line = contents => '<div class="line">' + contents + '</div>';
const token = contents => '<span style="color: #008000">' + contents + '</span>';
const fenced = raw => fence + '\n' + raw + '\n' + fence;

test('legacy Shiki preserves authored line boundaries, spans, blank lines, spacing and entities, not the badge', () => {
  const code = wrap(line(token('// Hint &lt;type&gt;')) + line(token('\tconst') +
    token('  x = ') + token('&quot;&#x1F319;&quot;;  ')) + line('') + line(token('print(x);')) + line(''));
  const text = htmlToText('<main><p>Introduction.</p>' + code + '<p>Continuation.</p></main>').text;
  assert.equal(text, 'Introduction.\n\n' + fenced('// Hint <type>\n\tconst  x = "🌙";  \n\nprint(x);\n') + '\nContinuation.');
});

test('ordinary pre, modern Shiki, and unknown wrapper markup retain legacy output', () => {
  const cases = [
    ['<pre><code>  a&lt;b&gt;<span>c</span><br>  d\n</code></pre>', '  a<b>c\n  d'],
    ['<pre class="shiki"><code><span class="line"><span>a</span></span>\n<span class="line">b</span></code></pre>', 'a\nb'],
    [wrap(line('<span>one</span><br>two') + line('three')), 'tsxone\ntwothree'],
    [wrap(line(token('one') + '<data-lsp>annotated</data-lsp>') + line('two')), 'tsxoneannotatedtwo'],
    [wrap(line('one\n') + line('two')), 'tsxone\ntwo'],
    [wrap(line('one') + line('two')).replace('</code>', '</code><a>Try</a>'), 'tsxonetwoTry'],
    [wrap(line('one') + line('two')).replace('class="shiki light-plus"', 'data-highlight="shiki"'), 'tsxonetwo'],
  ];
  for (const [markup, legacy] of cases) assert.equal(htmlToText(markup).text, fenced(legacy), markup);
});

test('Direct read_pages reports the literal rendered code slice at UTF-16 offsets, not a flattened hit', async t => {
  const url = 'https://docs.example.org/control';
  const literal = '// Hint 🌙\nconst active = true;';
  const source = '<main><p>Before 🌙.</p>' + wrap(line(token('// Hint 🌙')) +
    line(token('const active = true;'))) + '<p>After.</p></main>';
  const rendered = htmlToText(source, url).text;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), url);
    calls++;
    return new Response(source, {headers:{'content-type':'text/html; charset=utf-8'}});
  });
  const read = async (k, query) => {
    const req = new Request('https://worker.example/mcp/shiki-test', {
      method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({jsonrpc:'2.0', id:k, method:'tools/call',
        params:{name:'nue_mcp_read_pages', arguments:{
          urls:[url], query:'"' + query + '"', reader:'direct', maxUtf8Bytes:1000,
        }}}),
    });
    const resp = await worker.fetch(req, {NUE_TOOLSET:'full', MCP_AUTH_TOKEN:'shiki-test'});
    const {result} = await resp.json();
    assert.ok(result && !result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const result = await read(1, literal);
  const [hit] = result.results[0].passages;
  assert.equal(hit.queryMatch, 'exact');
  assert.equal(hit.text, literal);
  assert.equal(rendered.slice(hit.start, hit.end), literal);
  assert.equal(hit.start, rendered.indexOf(literal));
  assert.equal(hit.end - hit.start, literal.length);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=1000);
  assert.deepEqual((await read(2, literal.replace('\n', ''))).results[0].passages, []);
  assert.equal(calls, 2);
});

function offline(t, pages) {
  let requests = [];
  t.mock.method(globalThis,'fetch',async input=>{
    const key=String(input).split('#')[0];
    assert.ok(pages[key],key);
    requests.push(key);
    const [value,type]=pages[key];
    return new Response(value,{headers:{'content-type':type}});
  });
  return { requests,
    async call(name,arguments_) {
      const req=new Request('https://worker.example/mcp/shiki-role-test',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
          params:{name:'nue_mcp_'+name,arguments:arguments_}}),
      });
      const response=await worker.fetch(req,{NUE_TOOLSET:'full',MCP_AUTH_TOKEN:'shiki-role-test'});
      const {result}=await response.json();
      assert.ok(result&&!result.isError,JSON.stringify(result));
      assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
      assert.doesNotMatch(result.content[0].text,/rendered legacy code ranges/u);
      return result.structuredContent;
    },
  };
}

test('renderer-confirmed code is quotable but does not own a section on either batch anchor',async t=>{
  const url='https://docs.example.org/topic';
  const block=wrap(line(token('# Configuration'))+line(token('echo ok'))+
    line(token('# Fake [](https://docs.example.org/topic#ghost)')));
  const markup='<main><h2 id="topic">Topic</h2><p>Text before 🌙.\r\n\r\n\r\n\r\nTrail.</p>'+block+
    '<p>Following actual topic prose.</p><h2 id="next">Next</h2><p>Actual sibling text.</p></main>';
  const f=offline(t,{[url]:[markup,'text/html; charset=utf-8']});
  const rendered=htmlToText(markup,url);
  const role=rendered[RENDERED_LEGACY_CODE];
  assert.deepEqual(role.map(([a,b])=>rendered.text.slice(a,b)),
    [fenced('# Configuration\necho ok\n# Fake [](https://docs.example.org/topic#ghost)')]);
  const expected=rendered.text.replace(/\r\n?/gu,'\n').replace(/\n{4,}/gu,'\n\n\n').trim();
  const direct=await f.call('fetch',{url,reader:'direct'});
  assert.equal(direct.text,expected);
  assert.doesNotMatch(direct.text,/\uE000|\uE001/u);
  const sourceQueries=[
    {url:url+'#topic',query:'"Following actual topic prose."'},
    {url:url+'#next',query:'"Actual sibling text."'},
  ];
  const response=await f.call('read_pages',{urls:sourceQueries.map(q=>q.url),sourceQueries,reader:'direct',
    maxUtf8Bytes:6000});
  assert.equal(f.requests.length,2,'one fetch and one shared physical batch acquisition');
  for (const [i,row] of response.results.entries()) {
    assert.equal(row.passageScope.kind,'fragment');
    const [hit]=row.passages;
    assert.equal(hit.text,sourceQueries[i].query.slice(1,-1));
    assert.equal(direct.text.slice(hit.start,hit.end),hit.text);
  }
  assert.equal(response.results[1].attempts[0].reusedDocument,true);
  const read=async (fragment,needle)=>(await f.call('read_pages',{
    urls:[url+fragment],reader:'direct',query:'"'+needle+'"',maxUtf8Bytes:1000,
  })).results[0];
  const quote=await read('#topic','# Configuration\necho ok');
  assert.equal(quote.passageScope.kind,'fragment');
  const [hit]=quote.passages;
  assert.equal(direct.text.slice(hit.start,hit.end),hit.text);
  assert.equal((await read('#topic','Actual sibling text.')).passages.length,0);
  const ghost=await read('#ghost','Following actual topic prose.');
  assert.equal(ghost.fragmentStatus,'unresolved');
  assert.equal(ghost.url,url);
  assert.equal((await f.call('fetch',{url,reader:'direct',format:'raw'})).text,markup);
});

test('authored fence spelling and unverifiable Markdown remain ordinary section input, even beside proven code',async t=>{
  const url='https://docs.example.org/suffix', md='https://docs.example.org/suffix.md';
  const markup='<main><p>~~~</p><h2 id="marker">Marker</h2><p>Inside actual topic.</p><p>~~~</p>'+
    wrap(line('# Not a real boundary'))+'<p>Still inside.</p><h2 id="next">Next</h2><p>Sibling outside.</p></main>';
  const markdown='~~~\n# Marker[]('+md+'#marker)\nInside markdown.\n~~~\n# Next[]('+md+'#next)\nMarkdown sibling.';
  const f=offline(t,{[url]:[markup,'text/html'],[md]:[markdown,'text/markdown']});
  for(const [page,prose,sibling] of [[url,'Still inside.','Sibling outside.'],[md,'Inside markdown.','Markdown sibling.']]){
    for(const [needle,count] of [[prose,1],[sibling,0]]){
      const {results:[row]}=await f.call('read_pages',{urls:[page+'#marker'],reader:'direct',
        query:'"'+needle+'"',maxUtf8Bytes:1000});
      assert.equal(row.passageScope.kind,'fragment');
      assert.equal(row.passages.length,count);
    }
  }
});

test('literal code controls fence size; authored imitation of private slots cannot provide a renderer role',()=>{
  const url='https://docs.example.org/fence-cleanup';
  const falseSlot='\uE0000:00000000-0000-0000-0000-000000000000\uE001';
  const code=wrap(line(String.fromCharCode(96).repeat(4))+line('# Code comment'));
  const got=htmlToText('<p>'+falseSlot+'</p><h2 id="topic">Topic</h2>'+code+
    '<p>Later text.</p><h2 id="next">Next</h2>',url);
  const roles=got[RENDERED_LEGACY_CODE];
  assert.ok(got.text.startsWith(falseSlot));
  const ticks=String.fromCharCode(96);
  assert.deepEqual(roles.map(([a,b])=>got.text.slice(a,b)),
    [ticks.repeat(5)+'\n'+ticks.repeat(4)+'\n# Code comment\n'+ticks.repeat(5)]);
  const region=evidenceRegion(got.text,url+'#topic',url,undefined,undefined,undefined,roles);
  assert.match(region.text,/Later text/u);
  assert.doesNotMatch(region.text,/Next/u);
});

test('similar markup inside a quoted HTML attribute is not a renderer-issued code role',()=>{
  const forged=wrap(line('# Not a code node')+line('echo mist'));
  const got=htmlToText("<main><div data-example='"+forged+"'>Ordinary prose.</div></main>");
  assert.equal(got[RENDERED_LEGACY_CODE],undefined);
});

test('four LF, indentation and escapes survive Direct fetch, exact quoting, and frozen fetch continuation',async t=>{
  const url='https://docs.example.org/multiline-template',md='https://docs.example.org/prose.md';
  const q='const fixture = ' + String.fromCharCode(96) + 'before\n\n\n\nafter' +
    String.fromCharCode(96) + ';\n\tcheck(\x22<ok>\x22);  ';
  const codes=wrap(line(token('const fixture = &#96;before'))+line('')+line('')+line('')+
    line(token('after&#96;;'))+line(token('\tcheck(&quot;&lt;ok&gt;&quot;);  ')));
  const markup='<main><h2 id="topic">Topic</h2>'+codes+'<p>Additional context. </p>'+
    '<p>'+'Late text explaining the original template. '.repeat(120)+'</p></main>';
  const prose='Prose before.\n\n\n\nAfter the prose.';
  const f=offline(t,{[url]:[markup,'text/html'],[md]:[prose,'text/markdown']});
  const all=await f.call('fetch',{url,reader:'direct',maxChars:10000,maxUtf8Bytes:12000});
  assert.ok(all.text.includes(q),'exact LF and spaces appear in direct Fetch');
  const qArgs={urls:[url+'#topic'],reader:'direct',maxUtf8Bytes:1500};
  // Use the supported typographic quote wrapper: the code has double quotes.
  const exact=await f.call('read_pages',{...qArgs,query:'「'+q+'」'});
  const [hit]=exact.results[0].passages;
  assert.equal(hit.queryMatch,'exact');
  assert.equal(hit.text,q);
  assert.equal(all.text.slice(hit.start,hit.end),q);
  const falseQ=q.replace('\n\n\n\n','\n\n\n');
  assert.deepEqual((await f.call('read_pages',{...qArgs,query:'「'+falseQ+'」'})).results[0].passages,[]);
  const clipped=await f.call('fetch',{url,reader:'direct',maxChars:10000,maxUtf8Bytes:1000});
  assert.ok(clipped.continuation?.id);
  const saved=await f.call('read_output',{id:clipped.continuation.id,maxUtf8Bytes:16000});
  assert.equal(JSON.parse(saved.text).text,all.text);
  assert.ok(JSON.parse(saved.text).text.includes(q));
  assert.equal((await f.call('fetch',{url:md,reader:'direct'})).text,
    prose.replace(/\n{4,}/gu,'\n\n\n'));
});

test('the exact-restoration path declines legacy blocks needing global visibility sanitization',async t=>{
  const url='https://docs.example.org/invisible';
  const markup='<main>'+wrap(line('before\u200b')+line('after'))+'</main>';
  const got=htmlToText(markup,url);
  assert.equal(got[RENDERED_LEGACY_CODE],undefined);
  assert.doesNotMatch(got.text,/\u200b/u);
  const f=offline(t,{[url]:[markup,'text/html']});
  const broken=await f.call('read_pages',{urls:[url],reader:'direct',query:'"before\nafter"'});
  assert.deepEqual(broken.results[0].passages,[]);
});

test('Node.js dual examples round-trip independently without owning document anchors', async t => {
  const url = 'https://docs.example.org/node-tabs';
  const tick = String.fromCharCode(96);
  const mjs = 'const message = ' + tick + 'before\n\n\n\nafter' + tick +
    ";\nconst fence = '" + tick.repeat(4) + "';\n\n";
  const cjs = 'const message = ' + tick + '\n# Example heading\n# Ghost [](' + url +
    '#ghost)\n' + tick + ';\nbuffer.copy(target);\n\n';
  const code = (flavor, payload) => '<code class="language-js ' + flavor + '">' +
    payload.replace(/^const/u, '<span class="hljs-keyword">const</span>') + '</code>';
  const block = '<pre class="with-40-chars"><input class="js-flavor-toggle" type="checkbox" checked' +
    ' aria-label="Show modern ES modules syntax">' + code('mjs', mjs) + code('cjs', cjs) +
    '<button class="copy-button">copy</button></pre>';
  const markup = '<main><h2 id="topic">Topic 🌙</h2>' + block +
    '<p>Continued actual topic prose.</p><h2 id="next">Next</h2><p>Neighbor prose.</p></main>';
  const f = offline(t, { [url]: [markup, 'text/html; charset=utf-8'] });
  const direct = await f.call('fetch', { url, reader: 'direct' });
  const expected = tick.repeat(5) + 'mjs\n' + mjs + '\n' + tick.repeat(5) +
    '\n\n' + tick.repeat(3) + 'cjs\n' + cjs + '\n' + tick.repeat(3);
  assert.ok(direct.text.includes(expected), 'each fence preserves the exact authored payload in source order');
  assert.equal(direct.text.match(/\bcopy\b/gu)?.length, 1, 'only authored buffer.copy remains');

  const read = async (id, needle) => (await f.call('read_pages', {
    urls: [url + '#' + id], reader: 'direct', query: '「' + needle + '」',
  })).results[0];
  for (const literal of [mjs, cjs, 'Continued actual topic prose.']) {
    const row = await read('topic', literal);
    assert.equal(row.passageScope.kind, 'fragment');
    assert.equal(row.passages.length, 1);
    const [hit] = row.passages;
    assert.equal(hit.queryMatch, 'exact');
    assert.equal(direct.text.slice(hit.start, hit.end), literal);
  }
  assert.deepEqual((await read('topic', 'Neighbor prose.')).passages, []);
  const ghost = await read('ghost', 'Continued actual topic prose.');
  assert.equal(ghost.fragmentStatus, 'unresolved');
  assert.equal(ghost.url, url);
});
