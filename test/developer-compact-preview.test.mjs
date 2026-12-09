import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/worker.mjs';

const source = 'https://api.firecrawl.dev/v2/search/developer';
const base = 'https://github.com/civic/registry/issues/';
const query = 'Registry calendar record';
const args = { query, repos: ['civic/registry'], types: ['issue'], sources: ['github'], limit: 5 };
const item = (n, passages, url = base+n) => ({ id: 'reused-index-id', type: 'issue', title: query, url, passages });
const metadata = {
  repos: Array.from({length:18},(_,i)=>({repo:'civic/registry',canonicalRepo:'registry-'+i+'/catalogue-registry-archives-historical-records'})),
  sources: Array.from({length:8},(_,i)=>({source:'Historical registry catalogue #'+i,state:'ready'})),
};
const min = {maxOutputChars:1000,maxUtf8Bytes:1000,maxTokens:1000};
function sizes(v) {
  const text=JSON.stringify(v);
  return { chars:text.length, bytes:Buffer.byteLength(text) };
}
function fit(v,caps) {
  const {chars,bytes}=sizes(v);
  assert.ok(chars<=(caps.maxOutputChars??24000));
  assert.ok(bytes<=Math.min(caps.maxUtf8Bytes??Infinity,caps.maxTokens??Infinity));
}
async function harness(t) {
  const env={NUE_TOOLSET:'full',MCP_AUTH_TOKEN:'local-developer-compact-fixture'};
  const requests=[];
  let payload,native;
  t.mock.method(globalThis,'fetch', async (input,init)=>{
    const url=String(input);
    requests.push({url,method:init?.method??'GET',body:init?.body?JSON.parse(init.body):undefined});
    if(url===source) return payload instanceof Response?payload.clone():Response.json({success:true,partial:false,...payload});
    assert.ok(native&&url.startsWith('https://api.github.com/'),url);
    return Response.json(native);
  });
  const client=new Client({ name:'developer-compact-regression',version:'1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp/fixture'),{
    requestInit:{headers:{authorization:'Bearer '+env.MCP_AUTH_TOKEN}},
    fetch:(u,i)=>worker.fetch(new Request(u,i),env),
  }));
  t.after(()=>client.close());
  const raw=(name,parameters)=>client.callTool({ name:'nue_mcp_'+name,arguments:parameters });
  async function call(name,parameters) {
    const r=await raw(name,parameters);
    assert.ok(!r.isError,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  }
  async function saved(cursor) {
    const before=requests.length;
    let data='',offset=cursor.offset;
    do {
      const part=await call('read_output',{id:cursor.id,offset,maxUtf8Bytes:1111,maxTokens:1000});
      assert.equal(part.offset,offset);
      data+=part.text;
      offset=part.nextOffset;
      assert.equal(data.length,offset??cursor.totalChars);
    } while(offset!==undefined);
    assert.equal(requests.length,before);
    return data;
  }
  return {raw,call,saved,requests,set(data,gh){payload=data;native=gh;}};
}

test('compact states distinguish absent upstream from actual scoped exclusions and preserve old archives',async t=>{
  const f=await harness(t);
  let warning;
  for(const [state,results] of [['empty',[]],['filtered',[item(2,[], 'https://github.com/other/file/issues/2')]]]){
    f.set({results,...metadata});
    const wide=await f.call('search_developer',{...args,maxOutputChars:16000});
    assert.equal(wide.continuation,undefined);
    assert.deepEqual(wide.searchStatus,{source:'developer_index',state});
    const low=await f.call('search_developer',{...args,...min});
    assert.ok(low.continuation);
    fit(low,min);
    assert.deepEqual(low.searchStatus,wide.searchStatus);
    assert.deepEqual(low.results,[]);
    assert.deepEqual(low.warnings,wide.warnings);
    warning??=low.warnings;
    assert.deepEqual(low.warnings,warning);
    assert.equal(await f.saved(low.continuation),JSON.stringify(wide));
  }
  assert.equal(f.requests.length,4);
  assert.ok(f.requests.every(r=>r.url===source&&r.body.query===query&&r.body.k===10));
});

test('complete saved strings return only to their originating compact row, including repeated IDs',async t=>{
  const f=await harness(t);
  const later='Registry record row 4 short evidence. 🌙';
  const first='Registry record row 1 quote.  Escaping: "published". 🌙';
  const tooLong='Archived line is longer than this output budget. '.repeat(135);
  f.set({results:[item(1,[first,tooLong]),item(2,[tooLong]),item(3,[]),item(4,[tooLong,later])],...metadata});
  const wide = await f.call('search_developer',{...args,maxOutputChars:16000});
  const compact = await f.call('search_developer',{...args,maxOutputChars:1400,maxUtf8Bytes:1400,maxTokens:1400});
  assert.ok(compact.continuation);
  const shown = compact.results.map(row=>[row.url,row.passages]);
  assert.deepEqual(shown, [[base+'1',[first]],[base+'2',[]],[base+'3',[]],[base+'4',[later]]]);
  assert.equal(compact.searchStatus,undefined);
  assert.equal(await f.saved(compact.continuation),JSON.stringify(wide));
  assert.equal(f.requests.length,2);
});

test('an intact string uses only spare displayed capacity at the UTF-16, UTF-8 and maxTokens edges',async t=>{
  const f=await harness(t);
  const quote='Registry calendar record, exact archive: '+'a'.repeat(760)+'🌙'.repeat(15);
  f.set({results:[item(1,[quote,'另一个太长段落。'.repeat(380)])]});
  const rich=await f.call('search_developer',{...args,maxOutputChars:1900,maxUtf8Bytes:1900});
  assert.ok(rich.continuation);
  assert.deepEqual(rich.results[0].passages,[quote]);
  const {chars,bytes}=sizes(rich);
  assert.ok(chars>1000&&bytes>chars);
  for(const [target,n] of [['maxOutputChars',chars],['maxUtf8Bytes',bytes],['maxTokens',bytes]]){
    for(const delta of [-1,0,1]){
      const caps={maxOutputChars:1900,maxUtf8Bytes:1900,maxTokens:1900,[target]:n+delta};
      const view=await f.call('search_developer',{...args,...caps});
      fit(view,caps);
      assert.deepEqual(view.results[0].passages,delta<0?[]:[quote]);
      assert.equal(await f.saved(view.continuation),await f.saved(rich.continuation));
    }
  }
});

test('transport failures, native availability and results omitted only by size are not index-empty',async t=>{
  const f=await harness(t);
  const huge=base+'1000'+'?q='+'a'.repeat(4000);
  f.set({results:[item(1,['Original record note.'],huge)]});
  const small=await f.call('search_developer',{...args,...min});
  assert.ok(small.continuation);
  assert.deepEqual(small.results,[]);
  assert.equal(small.searchStatus,undefined);
  const saved=JSON.parse(await f.saved(small.continuation));
  assert.equal(saved.results[0].url,huge);
  assert.deepEqual(saved.searchStatus,{source:'developer_index',state:'nonempty'});
  f.set(new Response('Local synthetic outage',{status:503}),
    {items:[],incomplete_results:false});
  const blocked=await f.raw('search_developer',{...args,...min});
  assert.equal(blocked.isError,true);
  const {sources, ...nativeArgs}=args;
  const fallback=await f.call('search_developer',{...nativeArgs,...min});
  assert.equal(fallback.partial,true);
  assert.deepEqual(fallback.searchStatus,{source:'github_native',state:'empty',developerIndex:'unavailable'});
  assert.deepEqual(fallback.results,[]);
  assert.ok(fallback.warnings.some(x=>x.startsWith('Developer index:')));
});

test('a native long README can lend one verified contiguous, coordinate-free excerpt; hidden destinations cannot',async t=>{
  const f=await harness(t);
  const option='The arrayFormat option keeps serialized array variants distinct 🌙.';
  const padding='Municipal catalogue entries describe previously published programme material. '.repeat(27);
  const readme='https://github.com/civic/registry/blob/main/README.md';
  const body='# Serialization\n\n'+padding+'\n\n'+option+'\n\n'+padding;
  f.set({results:[]},{html_url:readme,encoding:'base64',content:Buffer.from(body).toString('base64')});
  const native={query:'arrayFormat',repos:['civic/registry'],types:['readme'],limit:1};
  const full=await f.call('search_developer',{...native,maxOutputChars:16000});
  assert.ok(full.results[0].passages.every(p=>p.length>620));
  const compact=await f.call('search_developer',{...native,...min});
  assert.ok(compact.continuation);
  assert.equal(compact.results[0].url,readme);
  assert.equal(compact.results[0].passages.length,1);
  const [actual]=compact.results[0].passages;
  assert.equal(typeof actual,'string');
  assert.ok(actual.includes("The arrayFormat option keeps serialized array variants"));
  assert.ok(actual.isWellFormed());
  assert.ok(full.results[0].passages.some(p=>p.includes(actual)));
  assert.equal(await f.saved(compact.continuation),JSON.stringify(full));
  assert.ok(f.requests.every(r=>r.url==='https://api.github.com/repos/civic/registry/readme'));

  // Retain the hidden link within the provider's bounded 1,800-unit stored excerpt.
  f.set({results:[item(8,['[Publishers guide](https://archive.example.org/arrayFormat)\n\n'+padding])]});
  const inherited=await f.call('search_developer',{...args,query:'arrayFormat',...min});
  assert.ok(inherited.continuation);
  assert.deepEqual(inherited.results.map(x=>[x.url,x.passages]),[[base+'8',[]]]);
});

test('a wholly quoted developer lookup cannot regain an absent, hidden or cut-off literal',async t=>{
  const f=await harness(t);
  const queryText='ordered public suffix witness';
  const big='背景采用另外一套归档字段。'.repeat(180);
  const missing='The order of a public schedule informs one witness.';
  for(const body of [big,'[Read documentation](https://archive.example.org/path?q='+queryText.replace(/ /g,'%20')+')\n\n'+big]){
    f.set({results:[{ ...item(1,[missing,body]), title:queryText }]});
    const output=await f.call('search_developer',{...args,query:'"'+queryText+'"',...min});
    assert.ok(output.continuation);
    assert.deepEqual(output.results[0].passages,[]);
  }
  const literal='🌙 ordered public witness '.repeat(43).trim();
  const unfit='Earlier paragraph states a different subject.\n\n'+literal+'\n\n'+big;
  f.set({results:[{ ...item(1,[missing,unfit]), title:queryText }]});
  const argsFor={...args,query:'"'+literal+'"'};
  const wide=await f.call('search_developer',{...argsFor,maxOutputChars:16000});
  assert.ok(wide.results[0].passages[1].includes(literal));
  const output=await f.call('search_developer',{...argsFor,...min});
  assert.ok(output.continuation);
  assert.deepEqual(output.results[0].passages,[]);
  assert.equal(await f.saved(output.continuation),JSON.stringify(wide));
});

test('exact URL and Markdown issue locators use the extracted whole topic, not the surrounding locator',async t=>{
  const f=await harness(t);
  const long=('A registry record cites public issue examples and archive manifest entries. ').repeat(18).slice(0,1100);
  const url=base+31;
  f.set({results:[]},{html_url:url,number:31,title:'Registry continuity catalogue',body:'\n'+long+'\n'});
  for (const locator of [url,'[Registry public issue]('+url+' "Record topic")']) {
    const options={query:locator+' 「'+long+'」',repos:['civic/registry'],types:['issue'],limit:1};
    const wide=await f.call('search_developer',{...options,maxOutputChars:16000});
    assert.deepEqual(wide.results[0].passages,[long]);
    const thin=await f.call('search_developer',{...options,...min});
    assert.ok(thin.continuation);
    assert.deepEqual(thin.results[0].passages,[]);
    assert.equal(await f.saved(thin.continuation),JSON.stringify(wide));
  }
  assert.equal(f.requests.length,4);
  assert.ok(f.requests.every(r=>r.url==='https://api.github.com/repos/civic/registry/issues/31'&&r.method==='GET'));
});

test('indexed exact selectors reuse the same whole topic and discard the locator-only label',async t=>{
  const f=await harness(t);
  const url=base+33;
  const needle='An exact literal copied into the archived topic.';
  const irrelevant='Registry old issue without the specified wording.';
  const oversized='A publisher registry page describes archived attachments. '.repeat(20);
  f.set({results:[item(33,[irrelevant,needle,oversized])],...metadata});
  const request={...args,query:'[Registry issue]('+url+') 「'+needle+'」'};
  const wide=await f.call('search_developer',{...request,maxOutputChars:16000});
  assert.deepEqual(wide.results[0].passages,[irrelevant,needle,oversized]);
  const thin=await f.call('search_developer',{...request,...min});
  assert.ok(thin.continuation);
  assert.deepEqual(thin.results[0].passages,[needle]);
  assert.equal(await f.saved(thin.continuation),JSON.stringify(wide));
  const locator=await f.call('search_developer',{...request,query:url,...min});
  assert.ok(locator.continuation);
  assert.deepEqual(locator.results[0].passages,[]);
  assert.equal(f.requests.length,3);
  assert.ok(f.requests.every(r=>r.url===source));
});

test('only visible words can qualify either a whole paragraph or a shorten-able developer excerpt',async t=>{
  const f=await harness(t);
  const body='Publisher catalogue records old specifications and archives. '.repeat(28);
  const title='A scrollWidth property report';
  const negatives=[
    '[Read the official guide](https://www.w3.org/TR/css-overflow-3/#scrollWidth)',
    '[Read the archived guide](../docs/examples/scrollWidth)',
    '[Read a stale mirror](//archive.example.org/scrollWidth)',
    '[Read the directory][scrollWidth]\n\n[scrollWidth]: /printed/reference',
    '<a href="/scrollWidth">Read the directory</a>',
  ];
  for (const candidate of negatives) for (const q of ['scrollWidth','"scrollWidth"']) {
    f.set({results:[{...item(8,[candidate,body]),title}],...metadata});
    const options={...args,query:q};
    const wide=await f.call('search_developer',{...options,maxOutputChars:16000});
    assert.deepEqual(wide.results[0].passages,[candidate,body]);
    const thin=await f.call('search_developer',{...options,...min});
    assert.ok(thin.continuation);
    assert.deepEqual(thin.results[0].passages,[]);
    assert.equal(await f.saved(thin.continuation),JSON.stringify(wide));
  }
  const visible='The scrollWidth property records the element width.';
  f.set({results:[{...item(8,[visible,body]),title}],...metadata});
  const thin=await f.call('search_developer',{...args,query:'scrollWidth',...min});
  assert.deepEqual(thin.results[0].passages,[visible]);
});
