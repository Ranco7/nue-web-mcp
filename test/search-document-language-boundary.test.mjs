import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const tool = getTools('full').find(x => x.name === 'nue_mcp_search_web');
const path = '/docs/Web/API/Fetch_API';
const inventory = [
  ['en-US','Fetch API - Web APIs | MDN'],
  ['zh-CN','Fetch API - Web APIs | MDN 中文版'],
  ['ja','Fetch API - Web APIs | MDN 日本語'],
];
const cases = [
  ['MDN Fetch API 文档，想看英文原版，不要给我中文版。','en-US'],
  ['MDN Fetch API 文档；请給我英文原文；請別給我中文版。','en-US'],
  ['MDN Fetch API 中文文档','zh-CN'],
  ['MDN Fetch API 中文文档，用英文解释。','zh-CN'],
  ['给我用中文讲解 Fetch API 的 MDN 文档。','zh-CN'],
  ['找一份用中文解释请求流程的 MDN Fetch API 文档。','zh-CN'],
  ['MDN Fetch API 文档，请分别给我中文版里的语法说明和浏览器兼容性。','zh-CN'],
  ['MDN Fetch API 文档，给我中文版，不要英文原版。','zh-CN'],
  ['MDN Fetch API 文档，想看英文原版，「不要给我中文版」是什么意思？','zh-CN'],
  ['请找 MDN Fetch API 中文文档。我之前说「先读文档，想看英文原版，不要给我中文版，谢谢」，那是旧要求。现在给我中文版。','zh-CN'],
  ['MDN Fetch API 文档，想看英文原版，不要给我中文版；我改主意了，还是给我中文版。','zh-CN'],
  ['MDN Fetch API documentation in Japanese','ja'],
  ['请找关于 Fetch API 的英文论坛原帖及原文引句，用中文解释。','en-US'],
];

test('an explicit English original request with a rejected Chinese edition does not gain the legacy Chinese boost', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const {hostname}=new URL(input);
    const exa=hostname==='mcp.exa.ai';
    assert.ok(exa||hostname==='search.parallel.ai');
    const outgoing=JSON.parse(init.body).params.arguments;
    calls.push({hostname,query:outgoing.query??outgoing.search_queries[0],objective:outgoing.objective});
    const results=inventory.map(([language,title])=>({
      url:'https://developer.mozilla.org/'+language+path,title,
      ...(exa?{highlights:[title]}:{excerpts:[title]}),
    }));
    return Response.json({result:{structuredContent:{results}}});
  });
  for(const [query,wanted] of cases) {
    const before=calls.length;
    const out=await callTool(tool,{query,mode:'auto',providers:['exa','parallel'],maxProviders:2,limit:3});
    assert.equal(out.isError,undefined,out.content[0]?.text);
    const attempts=calls.slice(before);
    assert.deepEqual(attempts.map(x=>[x.hostname,x.query]),[['mcp.exa.ai',query],['search.parallel.ai',query]]);
    const rows=out.structuredContent.results;
    assert.equal(rows[0].url,'https://developer.mozilla.org/'+wanted+path,query);
    assert.deepEqual(rows.map(r=>r.url).sort(),inventory.map(([locale])=>'https://developer.mozilla.org/'+locale+path).sort());
    if (query==='MDN Fetch API 中文文档')
      assert.ok(attempts.every(x=>x.objective.includes('Prefer the requested language')));
  }
});

test('observation of source-language intent does not change official-reference requests or short-budget diagnostics', async t => {
  const calls=[];
  let tick=0, activeQuery;
  t.mock.method(performance,'now',()=>tick);
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=new URL(input);
    calls.push(url.href);
    if (url.hostname==='git-scm.com') {
      tick += 20;
      return new Response('<title>Git - git-rebase Documentation</title><article><p>Interactive rebase lets you edit, move, or squash commits.</p></article>',{headers:{'content-type':'text/html'}});
    }
    if (url.hostname==='mcp.exa.ai') {
      tick=Math.max(tick,35);
      return Response.json({result:{structuredContent:{results:[
        {url:'https://a.example.org/rebase',title:activeQuery,highlights:['Git rebase 使用说明']},
      ]}}});
    }
    assert.ok(url.hostname==='api.keenable.ai'||url.hostname==='search.parallel.ai');
    tick=820;
    const row={url:'https://b.example.org/rebase',title:activeQuery,description:'Git rebase 示例说明',excerpts:['Git rebase 示例说明']};
    return Response.json(url.hostname==='api.keenable.ai'?{results:[row]}:{result:{structuredContent:{results:[row]}}});
  });
  const official='https://git-scm.com/docs/git-rebase';
  const explicit='Git rebase 文档，给我英文原文，用中文解释。';
  const implicit='Git rebase 文档，给我原文，用中文解释。';
  const run=async(query,options={})=>{
    tick=0;calls.length=0;activeQuery=query;
    const out=await callTool(tool,{query,limit:2,...options});
    assert.equal(out.isError,undefined,out.content[0]?.text);
    return out.structuredContent;
  };
  const qualified=await run(explicit);
  assert.equal(calls.length,3);
  assert.equal(calls.at(-1),official);
  assert.equal(qualified.results[0].url,official);
  const excluded=await run(implicit);
  assert.equal(calls.length,2);
  assert.ok(!excluded.results.some(row=>row.url===official));
  const budgetLimited=await run(explicit,{timeoutMs:1000});
  assert.equal(calls.length,2);
  assert.equal(budgetLimited.officialReferenceSkipped,'insufficient_remaining_budget');
  const budgetNotEligible=await run(implicit,{timeoutMs:1000});
  assert.equal(calls.length,2);
  assert.equal(budgetNotEligible.officialReferenceSkipped,undefined);
});
