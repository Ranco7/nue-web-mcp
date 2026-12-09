import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupResults, describeGroups } from '../lib/result-identity.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const doc = 'https://catalog.example.org/record';
const clean = '?review=4%32&check=%2f#section';
const visit = '?review=4%32&roistat_visit=12300&check=%2f#section';

test('numeric Roistat visit IDs leave the document citation, distinct selectors and URL spelling intact', () => {
  const suffixes = [visit,clean,visit.replace('12300','0023'),'?review=43&check=%2f#section',
    clean.replace('check=%2f','check=%2Fq'),clean.replace('#section','#next'),
    '?roistat_visit=','?ROISTAT_VISIT=32','?roistat_visit=revision',
    '?signed=1&token=AA%2F&roistat_visit=32','#book?roistat_visit=9'];
  const data = suffixes.map(suffix => ({ url: doc + suffix, title: 'Independent record' }));
  const grouped = describeGroups(groupResults([{key:'fixture',results:data}]), true, undefined, true);
  assert.deepEqual(grouped.map(r=>r.url),[clean,...suffixes.slice(3)].map(suffix=>doc+suffix));
  assert.equal(grouped[0].id,grouped[0].url);
  assert.equal(grouped[0].alternateUrls,undefined);
});

test('auto cleans the ordinary citation; the explicit document locator and saved upstream evidence preserve the incoming address', async t => {
  const tool = name => getTools('full').find(x=>x.name==='nue_mcp_'+name);
  // An intentionally synthetic long supplier excerpt forces the existing public continuation path.
  const body = ('A source record containing a distinct, traceable sentence.\n\n').repeat(80);
  t.mock.method(globalThis,'fetch',async input=>{
    assert.equal(String(input),'https://mcp.exa.ai/mcp');
    return Response.json({result:{structuredContent:{results:[
      {url:doc+visit,title:'Source record',text:body}
    ]}}});
  });
  const search = async query => {
    const r = await callTool(tool('search_web'),{query,providers:['exa'],maxProviders:1,mode:'auto',limit:1,maxOutputChars:16000});
    assert.equal(r.isError,undefined,r.content[0].text);
    return r.structuredContent;
  };
  const shown = await search('source record');
  assert.equal(shown.results[0].url,doc+clean);
  assert.equal(shown.results[0].id,doc+clean);
  const saved = await callTool(tool('read_output'),{id:shown.continuation.id,maxUtf8Bytes:50000});
  assert.equal(saved.isError,undefined,saved.content[0].text);
  const original = JSON.parse(saved.structuredContent.text).results[0];
  assert.equal(original.sourceUrl, doc+visit);
  assert.equal(original.snippet,body);
  const scoped = await search('source record site:'+doc.replace('https://','')+visit);
  assert.equal(scoped.results[0].url,doc+visit);
  assert.equal(scoped.coverage.urlScope.returnedMatches,1);
});

test('a budget-only snapshot records short source origins without adding a cursor or tracking URL to the full-width preview', async t => {
  const tool = name => getTools('full').find(x=>x.name==='nue_mcp_'+name);
  const snippets = Array.from({length:5},(_,i)=>('Distinct source '+i+': a carefully preserved paragraph. ').repeat(4).trim());
  const input = snippets.map((text,i)=>({url:doc+i+visit,title:'Published source '+i,text}));
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),'https://mcp.exa.ai/mcp');
    return Response.json({result:{structuredContent:{results:input}}});
  });
  const query = async (cap) => {
    const r = await callTool(tool('search_web'),{query:'published source',providers:['exa'],maxProviders:1,mode:'auto',limit:5,maxOutputChars:cap});
    assert.equal(r.isError,undefined,r.content[0].text);return r.structuredContent;
  };
  const wide=await query(16000);
  assert.equal(wide.continuation,undefined);
  assert.equal(JSON.stringify(wide.results).includes('roistat_visit'),false);
  const clipped=await query(1400);
  const emitted=await callTool(tool('read_output'),{id:clipped.continuation.id,maxUtf8Bytes:50000});
  assert.equal(emitted.isError,undefined,emitted.content[0].text);
  const saved=JSON.parse(emitted.structuredContent.text).results;
  assert.deepEqual(saved.map(r=>[r.sourceUrl,r.snippet]),input.map(r=>[r.url,r.text]));
});

test('date disagreements remain joined to identical incoming addresses even when two visit variants have one citation', async t => {
  const otherVisit=doc+visit.replace('12300','0033');
  const distinct=doc+'?review=99';
  const text='An ordinary publisher source record with accurate historical details.';
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(String(url));let results;
    if(String(url)==='https://mcp.exa.ai/mcp')results=[doc+visit,otherVisit].map(url=>({url,title:'Original record',text,publishedDate:'2026-11-03'}));
    else {assert.equal(String(url),'https://search.parallel.ai/mcp');results=[
      {url:otherVisit,title:'Original record',excerpts:[text],publish_date:'2026-07-03'},
      {url:distinct,title:'A different record',excerpts:[text],publish_date:'2026-06-03'},
    ];}
    return Response.json({result:{structuredContent:{results}}});
  });
  const r = await callTool(getTools('full').find(x=>x.name==='nue_mcp_search_web'),{query:'source record publication',
    providers:['exa','parallel'],maxProviders:2,limit:5,mode:'auto',since:'2026-11-01',maxOutputChars:16000});
  assert.equal(r.isError,undefined,r.content[0].text);assert.equal(calls.length,2);
  assert.deepEqual(r.structuredContent.results.map(x=>x.url),[doc+clean]);
  const row=r.structuredContent.results[0];
  assert.equal(row.dateConflict,true);
  assert.deepEqual(row.publicationDates.map(x=>x.date).sort(),['2026-07-03','2026-11-03']);
});

test('when a canonical source wins, untouched alternate citations stay in incoming order', () => {
  const mirror='https://archive.example.org/mirror', original='https://global.v2ex.com/t/421';
  const records=[{url:mirror,canonicalUrl:original,title:'Thread'},{url:original,title:'Thread'}];
  const [row]=describeGroups(groupResults([{key:'control',results:records}]),true,undefined,true);
  assert.deepEqual(row.alternateUrls,[mirror,original]);
});
