import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { jsonSnapshot, readOutput } from '../lib/output-budget.mjs';

const query='Explain RFC 8470 TLS early data replay and the HTTP 425 status';
const url='https://www.rfc-editor.org/info/rfc8470/';
const donor='https://httpwg.org/specs/rfc8470.html';
const exa='https://mcp.exa.ai/mcp', parallel='https://search.parallel.ai/mcp';
const seed='RFC 8470 early data handling and the meaning of HTTP status 425.';
const record='The live test fixture points to the exact earlier TLS replay guidance. ';
const row=(url,title,text)=>({url,title,text});
const en=results=>Response.json({result:{structuredContent:{results}}});
const localDef=name=>getTools('full').find(t=>t.name==='nue_mcp_'+name);
const sizes=x=>({maxOutputChars:x,maxUtf8Bytes:x,maxTokens:x});
function harness(t){
  let packets, calls;
  t.mock.method(performance,'now',()=>42);
  t.mock.method(globalThis,'fetch',async input=>{
    calls.push(String(input));
    assert.ok(Object.hasOwn(packets,input));
    return en(packets[input]);
  });
  return async (next, args={}, cap=15000)=>{
    packets=next;calls=[];
    const r=await callTool(localDef('search_web'),{query,mode:'merge',providers:['exa'],maxProviders:1,limit:2,...args,...sizes(cap)});
    assert.equal(r.isError,undefined,r.content[0]?.text);
    assert.ok(Buffer.byteLength(r.content[0].text)<=cap);
    assert.deepEqual(calls,Object.keys(packets));
    return r.structuredContent;
  };
}
async function contents(cursor){
  let raw='';
  for(let offset=cursor.offset;offset!==undefined;){
    const page=await readOutput({id:cursor.id,offset,...sizes(1000)});
    assert.equal(page.offset,raw.length);
    assert.equal(page.totalChars,cursor.totalChars);
    assert.ok(page.text.isWellFormed()&&page.text.length>0);
    raw+=page.text;
    offset=page.nextOffset;
  }
  assert.equal(raw.length,cursor.totalChars);
  return raw;
}

test('the same retriever can supply the main excerpt from another real document, with honest tight snapshots',async t=>{
  const run=harness(t);
  for(const body of [seed,seed+' '+record.repeat(19)]){
    const packets={[exa]:[row(url,'RFC 8470: editor record'),row(donor,'RFC 8470: HTTP working group',body)]};
    const wide=await run(packets), chosen=wide.results[0];
    assert.equal(chosen.url,url);
    assert.deepEqual(chosen.snippetSource,{provider:'exa',url:donor});
    assert.ok(chosen.snippet.startsWith(seed));
    assert.deepEqual(chosen.providers,['exa']);
    const tight=await run(packets,{},1000);
    const archive=JSON.parse(await contents(tight.continuation));
    assert.equal(archive.results[0].url,url);
    assert.deepEqual(archive.results[0].snippetSource,{provider:'exa',url:donor});
    assert.ok(archive.results[0].snippet.startsWith(tight.results[0].snippet));
  }
});

test('the actual excerpt must still be borrowed: preferred evidence, whitespace, or vanity aliases cannot be attributed to a donor',async t=>{
  const run=harness(t);
  for(const input of ['The publisher has its own notes.','\n \n']){
    const data={[exa]:[row(url,'RFC 8470: editor',input), row(donor,'RFC 8470: alternate',seed)]};
    const resp=await run(data);
    assert.equal(resp.results[0].snippet,input);
    assert.equal(resp.results[0].snippetSource,undefined);
  }
  const home='https://peps.python.org/pep-0680/';
  const first=row(home+'?utm_source=offline','PEP 680 editorial index');
  const alias={url:home.slice(0,-1),canonicalUrl:home,title:'PEP 680 alternate display title',excerpts:[seed]};
  const resp=await run({[exa]:[first],[parallel]:[alias]},
    {mode:'auto',query:'PEP 680 Python tomllib load and loads TOML official specification',providers:['exa','parallel'],maxProviders:2});
  assert.equal(resp.results.length,1);
  assert.equal(resp.results[0].url,home);
  assert.equal(resp.results[0].snippet,seed);
  assert.equal(resp.results[0].snippetSource,undefined);
});

test('an added archive annotation cannot grow an old cursor’s decimal width or annotate blank text',async()=>{
  // Discover the marker from an actual rendered candidate rather than
  // supplying a guessed provider/URL to the aggregation path.
  const { describeGroups, groupResults }=await import('../lib/result-identity.mjs');
  for(const length of [9900,9999,10000]){
    const rows=describeGroups(groupResults([{key:'exa',results:[row(url,'RFC 8470 editor'),
      {url:donor,title:'RFC 8470 copy',snippet:'Borrowed glyphs 🌙 版本.'}]}]),false);
    const v={results:rows,tail:''};
    v.tail='a'.repeat(length-JSON.stringify(v).length);
    assert.equal(JSON.stringify(v).length,length);
    const cursor=await jsonSnapshot(v,'search_web');
    const archive=JSON.parse(await contents(cursor));
    if(length===9999){
      assert.equal(cursor.totalChars,length);
      assert.equal(archive.results[0].snippetSource,undefined);
    }else{
      assert.ok(cursor.totalChars>length);
      assert.deepEqual(archive.results[0].snippetSource,{provider:'exa',url:donor});
    }
    delete archive.results[0].snippetSource;
    assert.equal(JSON.stringify(archive),JSON.stringify(v));
    rows[0].snippet=' \n ';
    const blank=JSON.parse(await contents(await jsonSnapshot(v,'search_web')));
    assert.equal(blank.results[0].snippetSource,undefined);
  }
});

test('an optional annotation will not evict an older readable in-memory snapshot',async()=>{
  const {sourceSnapshot,jsonSnapshot,readOutput}=await import('../lib/output-budget.mjs?capacity-probe');
  const {describeGroups,groupResults}=await import('../lib/result-identity.mjs');
  const value={results:describeGroups(groupResults([{key:'exa',results:[row(url,'RFC 8470 editor'),
    {url:donor,title:'RFC 8470 copy',snippet:'Borrowed exact origin from another supplied document.'}]}]),false)};
  const original=JSON.stringify(value);
  const cap=8*1024*1024;
  const old=await sourceSnapshot('星'.repeat(cap-original.length-5));
  const next=await jsonSnapshot(value,'search_web');
  assert.equal((await readOutput({id:next.id,...sizes(1000)})).text,original);
  const prior=await readOutput({id:old.id,offset:26,...sizes(1000)});
  assert.ok(prior.text.startsWith('星')&&prior.nextOffset>26);
  assert.equal(prior.totalChars,old.totalChars);
});

test('a new citation appends no known trackers or signed/oversized URLs, while meaningful selectors and the legacy URL are kept',async t=>{
  const run=harness(t);
  const source='https://mirror.example.org/copy/release?edition=archived&page=2&review=manual';
  const actual=source+'&utm_source=provider-campaign';
  for(const [reported, expected] of [
    [actual,{provider:'parallel',url:source}],
    [actual+'&signature=controlled-only',undefined],
    [source+'&section='+'目录'.repeat(8500),undefined],
  ]) {
    const packets={[exa]:[row(url,'RFC 8470 official record')],[parallel]:[
      {url:reported,title:'RFC 8470 follow-up release',canonicalUrl:url,excerpts:[seed]},
    ]};
    const options={providers:['exa','parallel'],maxProviders:2,limit:1};
    const r=await run(packets,options,80000);
    assert.equal(r.results[0].url,url);
    assert.equal(r.results[0].snippet,seed);
    assert.deepEqual(r.results[0].alternateUrls,[reported]);
    assert.deepEqual(r.results[0].snippetSource,expected);
    const tight=await run(packets,options,1000);
    const archive=JSON.parse(await contents(tight.continuation));
    assert.deepEqual(archive.results[0].snippetSource,expected);
    assert.deepEqual(archive.results[0].alternateUrls,[reported]);
  }
});

test('new archival metadata has a total one-KiB UTF8 allowance, not a character limit or a per-row allowance',async()=>{
  const {describeGroups,groupResults}=await import('../lib/result-identity.mjs');
  function build(location, amount) {
    const start=location+'?edition=archived&locator=';
    const empty=Buffer.byteLength(JSON.stringify({snippetSource:{provider:'exa',url:start}}))-1;
    const need=amount-empty;
    const url=start+'文'.repeat(Math.floor(need/3))+'a'.repeat(need%3);
    assert.equal(Buffer.byteLength(JSON.stringify({snippetSource:{provider:'exa',url}}))-1,amount);
    return url;
  }
  function payload(increments) {
    const entries=increments.flatMap((amount,i)=>{
      const primary='https://example.org/document'+i;
      const location=build('https://mirror.example.org/page'+i,amount);
      return [{url:primary,title:'Visible retained result '+i},
        {url:location,title:'Candidate supplied from a different site '+i,canonicalUrl:primary,
          snippet:'Relevant archive quotation with the full source visible.'}];
    });
    const results=describeGroups(groupResults([{key:'exa',results:entries}]),false);
    // Keep the existing cursor width invariant independently of this case.
    return {results,padding:'x'.repeat(2200)};
  }
  for(const [amounts,want] of [[[1024],1024],[[1025],0],[[600,400],1000],[[600,425],0]]){
    const value=payload(amounts);
    const before=JSON.stringify(value);
    const snapshot=await jsonSnapshot(value,'search_web');
    const raw=await contents(snapshot);
    const parsed=JSON.parse(raw);
    assert.equal(Buffer.byteLength(raw)-Buffer.byteLength(before),want);
    assert.equal(parsed.results.filter(r=>r.snippetSource).length,want?amounts.length:0);
    for (const row of parsed.results) delete row.snippetSource;
    assert.equal(JSON.stringify(parsed),before);
  }
});
