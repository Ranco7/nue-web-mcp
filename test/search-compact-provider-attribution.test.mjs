import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const def = name => getTools(name === 'search' ? 'lite' : 'full').find(x => x.name === 'nue_mcp_' + name);
const envelope = rows => ({ result:{ structuredContent:{ results:rows } } });
const urls = { exa:'https://mcp.exa.ai/mcp', parallel:'https://search.parallel.ai/mcp',
  keenable:'https://api.keenable.ai/v1/search/public' };
const mixedQuery = 'river gauge calibration threshold and uncertainty';
const hit = 'https://standards.example.org/release/gauge-register';
const title = 'River gauge calibration: threshold and uncertainty';
const citation = 'The uncertainty of the river gauge calibration is 1.25 millimeters. The formal standard describes the uncertainty methodology separately.';

function stub(t, packets, clocks={}) {
  let calls=[], tick=0;
  t.mock.method(performance, 'now', () => tick);
  t.mock.method(globalThis,'fetch',async url=>{
    const key=Object.keys(urls).find(label=>urls[label]===String(url));
    assert.ok(Object.hasOwn(packets,key),'unavailable fixture '+url);
    calls.push(key);
    if(clocks[key]!==undefined)tick=clocks[key];
    return Response.json(packets[key]);
  });
  async function tool(name,args) {
    const r=await callTool(def(name),args,{apiKey:''});
    assert.equal(r.isError,undefined,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  }
  return {
    async search(args,cap,expected,name='search_web') {
      calls=[];tick=0;
      const o=await tool(name,{...args,maxOutputChars:cap,maxUtf8Bytes:cap,maxTokens:cap});
      assert.ok(Buffer.byteLength(JSON.stringify(o))<=cap);
      assert.deepEqual(calls,expected);
      return o;
    },
    async saved(preview) {
      const before=calls.length;
      const {id,totalChars}=preview.continuation;
      let raw='';
      for(let offset=0;offset!==undefined;){
        const slice=await tool('read_output',{id,offset,maxUtf8Bytes:1000});
        assert.equal(slice.offset,raw.length);
        assert.ok(slice.text.length>0);
        raw+=slice.text;
        offset=slice.nextOffset;
      }
      assert.equal(raw.length,totalChars);
      assert.equal(calls.length,before);
      return JSON.parse(raw);
    },
  };
}

test('a compact Full search can restore all and only this row’s contributing providers when they fit',async t=>{
  const fixture=stub(t,{
    exa:envelope([{url:'https://archive.example.org/index/registration',title:'Registration of archive inventory',
      text:'Inventory archive conference notes discuss shipping routes.'}]),
    parallel:envelope([{url:hit,title,excerpts:[
      'River gauge calibration threshold is 49 millimeters, based on the published measuring guide. '+'保留水尺的正式数据和测量口径。'.repeat(41),
    ]}]),
    keenable:{results:[{url:hit,title,snippet:citation}]},
  });
  const providers=['exa','parallel','keenable'];
  const args={query:mixedQuery,mode:'merge',providers,maxProviders:3,limit:1};
  const archiveProviders=['parallel','keenable'];
  for(const [cap,fit,outcomes] of [[1000,false,false],[1024,true,false],[1050,false,true],[1080,true,true]]) {
    const preview=await fixture.search(args,cap,providers);
    const [row]=preview.results;
    assert.equal(row.url,hit);
    assert.equal(row.snippet.length,160);
    assert.equal(preview.vendor,undefined);
    assert.equal(row.evidence,undefined);
    assert.deepEqual(row.providers,fit ? archiveProviders : undefined);
    assert.deepEqual(preview.providerOutcomes,outcomes ? {withCandidates:3,empty:0,failed:0} : undefined);
    const full=await fixture.saved(preview);
    assert.equal(full.vendor,'Exa');
    assert.deepEqual(full.results[0].providers,archiveProviders);
    assert.deepEqual(full.results[0].evidence,[{provider:'keenable',url:hit,text:citation}]);
  }
});

test('already visible official status stays ahead of the new row annotation',async t=>{
  const query='Git rebase official documentation interactive';
  const prefix='An explanation of interactive Git rebase in the official documentation. ';
  const fixture=stub(t,{
    exa:envelope([{url:'https://a.example.org/rebase',title:query,text:prefix+'Interactive steps with commits and options. '.repeat(27)}]),
    keenable:{results:[{url:'https://b.example.net/git',title:query,snippet:prefix+'Interactive local documentation. '.repeat(8)}]},
  },{exa:35,keenable:820});
  const args={query,timeoutMs:1000,limit:2};
  const compact=await fixture.search(args,1000,['exa','keenable']);
  assert.deepEqual(compact.results[0].providers,['exa']);
  const tight=await fixture.search(args,1490,['exa','keenable']);
  assert.equal(tight.officialReferenceSkipped,'insufficient_remaining_budget');
  assert.deepEqual(tight.results.map(row=>row.providers),[undefined,['keenable']]);
  const full=await fixture.saved(tight);
  assert.equal(full.officialReferenceSkipped,'insufficient_remaining_budget');
  assert.deepEqual(full.results.map(row=>row.providers),[['exa'],['keenable']]);
});

test('a compact row’s recent publication report is never displaced, and still has its exact origin',async t=>{
  const url='https://sqlite.org/releaselog/3_55_0.html', title='SQLite Release 3.55.0';
  const a='2026-12-07T01:30:00Z', b='2026-12-06 23:30:00-0200';
  const fixture=stub(t,{
    exa:envelope([{url,title,text:'SQLite release notes. '+'來源日期與版本更新資料、完整原文。'.repeat(70),publishedDate:a}]),
    parallel:envelope([{url,title,excerpts:['SQLite 3.55.0 release date quoted in the explanatory material, alongside the reproducibility checklist and published examples.'],publish_date:b}]),
  });
  const providers=['exa','parallel'];
  const args={query:'SQLite 3.55.0 release date',mode:'merge',providers,maxProviders:2,limit:1};
  for(const [cap,attributed] of [[1920,false],[1960,true]]) {
    const p=await fixture.search(args,cap,providers),[row]=p.results;
    const reports=[{date:a,provider:'exa',kind:'provider_reported'},{date:b,provider:'parallel',kind:'provider_reported'}];
    assert.equal(row.snippet.length,320);
    assert.equal(row.dateConflict,undefined);
    assert.deepEqual(row.publicationDates,reports);
    assert.deepEqual(row.providers,attributed ? providers : undefined);
    const full=await fixture.saved(p);
    assert.deepEqual(full.results[0].publicationDates,reports);
    assert.deepEqual(full.results[0].providers,providers);
  }
});
