import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createServer} from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const name='nue_mcp_research_job';
test('only Node Full publishes charged-attempt accounting and the unused-allowance formula',async t=>{
  const client=new Client({name:'research-budget-help',version:'1'});
  const server=createServer({toolset:'full',apiKey:'',defaultPreset:'none'});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async()=>{await client.close();await server.close();});
  const {tools}=await client.listTools();
  const research=tools.find(tool=>tool.name===name);
  assert.ok(research);
  assert.match(research.description,/pageProgress\.remainingAttempts or budget\.maxPages - used\.pages/u);
  assert.match(research.description,/remainingPages is a candidate backlog, not a budget/u);
  assert.match(research.description,/Per-query pagesAttempted counts processed candidates and can overlap/u);
  const properties=research.outputSchema.properties;
  assert.equal(properties.used.type,'object');
  assert.equal(properties.budget.type,'object');
  assert.ok(!research.outputSchema.required.includes('used')&&!research.outputSchema.required.includes('budget'));
  assert.match(properties.used.description,/used\.pages.*charged before read/u);
  assert.match(properties.used.description,/including retries and unconfirmed reservations/u);
  assert.match(properties.used.description,/not successful pages or HTTP requests/u);
  assert.match(properties.used.description,/used\.providers.*search-provider.*unsettled reservations/u);
  assert.match(properties.budget.description,/when both fields are present/iu);
  assert.match(properties.budget.description,/not a candidate count or proof the job can resume/u);
  const plan=await client.callTool({name,arguments:{action:'plan',maxPages:3,maxProviders:2}});
  assert.ok(!plan.isError,plan.content[0]?.text);
  assert.deepEqual(plan.structuredContent.budget,{maxProviders:2,maxPages:3});
  assert.equal(plan.structuredContent.used,undefined);
});

test('authenticated Worker exposes the Full catalogue without persistent Research across default and legacy toolset values',async t=>{
  for(const mode of [undefined,'full','lite','LITE','invalid']) {
    const env={...(mode!==undefined&&{NUE_TOOLSET:mode}),MCP_AUTH_TOKEN:'local-catalogue-fixture-only'};
    const client=new Client({name:'worker-budget-help-boundary',version:'1'});
    t.after(()=>client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example.org/mcp/catalogue'),{
      requestInit:{headers:{authorization:'Bearer '+env.MCP_AUTH_TOKEN}},
      fetch:(u,i)=>worker.fetch(new Request(u,i),env),
    }));
    const {tools}=await client.listTools();
    assert.equal(tools.some(tool=>tool.name===name),false);
    assert.equal(tools.length,9);
    assert.ok(tools.some(tool=>tool.name==='nue_mcp_read_saved_output'));
  }
});
