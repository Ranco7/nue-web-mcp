import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { jsonSnapshot, readOutput } from '../lib/output-budget.mjs';

const reference = 'https://git-scm.com/docs/git-rebase';
const query = 'Git rebase official documentation interactive';
const root = 'https://mcp.exa.ai/mcp';
const other = 'https://api.keenable.ai/v1/search/public';
const page = '<title>Git - git-rebase Documentation</title><article><p>Interactive rebase lets you edit, move, or squash commits.</p></article>';
const value = 'insufficient_remaining_budget';
const tool = getTools('full').find(x => x.name === 'nue_mcp_search_web');
const envelope = (url, text) => ({ result:{ structuredContent:{ results:[{ url, title: query, text }] } } });
const snippet='An explanation of interactive Git rebase in the official documentation.';
async function search(options, config){
  const result = await callTool(tool, { query, limit:2, ...options }, config);
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}
async function snapshot(cursor) {
  let raw='';
  for (let offset=0; offset!==undefined;) {
    const slice=await readOutput({id:cursor.id,offset,maxUtf8Bytes:1200,maxOutputChars:1200});
    raw+=slice.text;
    offset=slice.nextOffset;
  }
  assert.equal(raw.length,cursor.totalChars);
  return raw;
}

test('only a still-needed official reference omitted under an explicit short budget is annotated', async t=>{
  let tick=0, slow=820, existingUrl, terminal=false, calls=[];
  t.mock.method(performance, 'now', () => tick);
  t.mock.method(globalThis, 'fetch', async (u, options)=>{
    const url=String(u);
    calls.push(url);
    if (url===reference) {
      assert.equal(options.redirect, 'manual');
      return new Response(page,{headers:{'content-type':'text/html'}});
    }
    if (url===root) {
      tick=35;
      return Response.json(envelope(existingUrl ?? 'https://a.example.org/rebase',snippet));
    }
    assert.equal(url,other);
    tick=slow;
    if (terminal) return new Response('Invalid request',{status:400});
    return Response.json({results:[{url:'https://b.example.net/git',title:query,snippet}]});
  });
  const run=async (args, config)=>{tick=0;calls=[];return search(args, config);};
  const limited=await run({timeoutMs:1000});
  assert.equal(limited.officialReferenceSkipped,value);
  assert.equal(limited.coverage.stopReason,'candidate_sufficient');
  assert.deepEqual(limited.providerOutcomes,{withCandidates:2,empty:0,failed:0});
  assert.deepEqual(limited.attempts.map(row=>row.outcome),['results','results']);
  assert.deepEqual(calls,[root,other]);

  // An environment default can make the same reference ineligible, but
  // only an explicit connector argument opts into this output annotation.
  const configured=await run({}, { search:{timeoutMs:1000} });
  assert.equal(configured.officialReferenceSkipped,undefined);
  assert.deepEqual(calls,[root,other]);

  const roomy=await run({timeoutMs:1150});
  assert.equal(roomy.officialReferenceSkipped,undefined);
  assert.equal(roomy.results[0].url,reference);
  assert.deepEqual(calls,[root,other,reference]);

  slow=800;
  assert.equal((await run({timeoutMs:1000})).officialReferenceSkipped,undefined);
  assert.deepEqual(calls,[root,other,reference]);

  slow=820;
  for (existingUrl of [reference+'.html', reference+'?utm_source=feed']) {
    const result=await run({timeoutMs:1000});
    assert.equal(result.officialReferenceSkipped,undefined);
    assert.ok(result.results.some(row=>row.url===existingUrl.replace('?utm_source=feed','')));
    assert.deepEqual(calls,[root,other]);
  }
  existingUrl=reference+'?review=archive';
  assert.equal((await run({timeoutMs:1000})).officialReferenceSkipped,value);
  assert.deepEqual(calls,[root,other]);

  existingUrl=undefined;
  for(const args of [{maxProviders:2},{providers:['exa','keenable']},{preset:'normal'}]){
    assert.equal((await run({timeoutMs:1000,...args})).officialReferenceSkipped,undefined);
    assert.deepEqual(calls,[root,other]);
  }
  terminal=true;
  const stopped=await run({timeoutMs:1000});
  assert.equal(stopped.attempts[1].code,'BAD_REQUEST');
  assert.equal(stopped.coverage.stopReason,'terminal_provider_error');
  assert.equal(stopped.officialReferenceSkipped,undefined);
  assert.deepEqual(calls,[root,other]);
});

test('only an existing archive with an unchanged cursor width can retain the optional note', async()=>{
  const note={officialReferenceSkipped:value};
  const baseChars=JSON.stringify({ evidence:'' }).length;
  for(const [n,expected] of [[970,false],[989,false],[1100,true]]){
    const primary={ evidence:'x'.repeat(n-baseChars) };
    const original=await jsonSnapshot(primary);
    const optional=await jsonSnapshot(primary,undefined,note);
    assert.equal(String(optional.totalChars).length,String(original.totalChars).length);
    assert.equal(await snapshot(original),JSON.stringify(primary));
    assert.equal(await snapshot(optional),JSON.stringify(expected ? {...primary,...note} : primary));
  }
});
