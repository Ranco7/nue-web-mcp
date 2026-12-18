import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/worker.mjs';
import {sourceSnapshot} from '../lib/output-budget.mjs';

async function surface(t, mode='full') {
  const env={NUE_TOOLSET:mode,MCP_AUTH_TOKEN:'saved-archive-fixture-only'};
  const client=new Client({name:'archive-literal-fixture',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://worker.example/mcp/archive-test'),{
    requestInit:{headers:{authorization:'Bearer '+env.MCP_AUTH_TOKEN}},
    fetch:(u,i)=>worker.fetch(new Request(u,i),env),
  }));
  t.after(()=>client.close());
  const raw=(n,args)=>client.callTool({name:'nue_mcp_'+n,arguments:args});
  return {list:()=>client.listTools(),raw,async call(n,args){
    const r=await raw(n,args);
    assert.ok(!r.isError,r.content[0]?.text);
    assert.deepEqual(r.structuredContent,JSON.parse(r.content[0].text));
    return r.structuredContent;
  }};
}
function rejected(reply,pattern) {
  assert.equal(reply.isError,true,JSON.stringify(reply));
  if(pattern)assert.match(reply.content[0].text,pattern);
}
const budget={maxOutputChars:1000,maxUtf8Bytes:1000,maxTokens:1000};
function sliceChecked(view,raw,literal) {
  const i=raw.indexOf(literal);
  assert.ok(i>=0);
  assert.deepEqual(view.archiveMatch,{start:i,end:i+literal.length});
  assert.equal(view.text,raw.slice(view.offset,view.offset+view.text.length));
  assert.equal(view.text.slice(i-view.offset,i-view.offset+literal.length),literal);
  assert.equal(view.totalChars,raw.length);
  assert.ok(view.text.isWellFormed());
  assert.equal(view.matches,undefined);
  assert.equal(view.sourceUrl,undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(view))<=1000);
}

test('Full locator finds its first raw archived match, with UTF-16 coordinates and nonbreaking context',async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('saved output must not issue a network request'));
  const note='完整  公告🌙';
  const main='Prefix record.\n'+('🌙'+'甲'.repeat(119))+note+('乙'.repeat(119)+'🌙');
  const large='織'.repeat(459952) + main + '\n'+note+' following reprint.';
  const {id}=await sourceSnapshot(large);
  const f=await surface(t);
  const tool=(await f.list()).tools.find(x=>x.name==='nue_mcp_read_saved_output');
  assert.ok(tool.inputSchema.properties.findArchive);
  assert.ok(tool.outputSchema.properties.archiveMatch);
  const out=await f.call('read_output',{id,findArchive:note,...budget});
  sliceChecked(out,large,note);
  assert.ok(out.archiveMatch.start>459952);
  const older=await f.call('read_output',{id,offset:out.archiveMatch.start,...budget});
  assert.ok(older.text.startsWith(note));
  assert.equal(older.archiveMatch,undefined);
  const dash=await f.call('read_output',{id,findArchive:'  公告🌙',...budget});
  sliceChecked(dash,large,'  公告🌙');
  for(const findArchive of ['完整 公告🌙','missing in saved output','Prefix RECORD.']){
    const absent=await f.call('read_output',{id,findArchive,...budget});
    assert.deepEqual(absent,{id,offset:0,text:'',totalChars:large.length,archiveMatch:null});
  }
  for(const supplied of [{offset:0},{find:'Note'},{sourceUrl:'https://example.org/record'}])
    rejected(await f.raw('read_output',{id,findArchive:note,...supplied}),/findArchive.*(?:separate|combine)/u);
  for(const value of ['', '   ', '\ud83c','a'.repeat(161),'🌙'.repeat(81)])
    rejected(await f.raw('read_output',{id,findArchive:value}));
  rejected(await f.raw('read_output',{id:crypto.randomUUID(),findArchive:note}),/OUTPUT_EXPIRED/u);
  rejected(await f.raw('read_output',{id,find:note,sourceUrl:'https://example.org/record'}),/find applies/u);
});

test('the minimum UTF-8 budget counts actual JSON escapes, even for an individually non-fitting match',async t=>{
  const literal='漢'.repeat(160);
  const piece='𠮷'.repeat(240)+literal+'🌙'.repeat(240);
  const control='\u0001'.repeat(160);
  const {id}=await sourceSnapshot(piece+' some source '+control);
  const f=await surface(t);
  const view=await f.call('read_output',{id,findArchive:literal,maxOutputChars:990,maxUtf8Bytes:1200,maxTokens:1000});
  sliceChecked(view,piece+' some source '+control,literal);
  assert.deepEqual(view.adjustments,[{parameter:'maxOutputChars',requested:990,applied:1000}]);
  rejected(await f.raw('read_output',{id,findArchive:control,...budget}),/BUDGET_TOO_SMALL/u);
  const ample=await f.call('read_output',{id,findArchive:control,maxUtf8Bytes:2000});
  assert.ok(ample.archiveMatch);
  assert.equal(ample.text.slice(ample.archiveMatch.start-ample.offset,ample.archiveMatch.end-ample.offset),control);
});

test('serialized JSON uses serialized spelling and no longer readable bytes than the existing cursor',async t=>{
  const url='https://manual.example.org/fixture';
  const term='书名 "quoted" file \\ directory 🌙';
  const encoded=JSON.stringify(term).slice(1,-1);
  const inaccessible='UNREAD_FAR_TAIL_ENTRY';
  const content=('Preamble entries for a manual.\n'+term+'\n'+'Public plain text. '.repeat(12000)).slice(0,204000)+inaccessible;
  let upstream=0;
  t.mock.method(globalThis,'fetch',async input=>{
    assert.equal(String(input),url);upstream++;
    return new Response(content,{headers:{'content-type':'text/plain; charset=utf-8'}});
  });
  const f=await surface(t);
  const top=await f.call('fetch',{url,reader:'direct',maxChars:200000,...budget});
  const {id}=top.continuation;
  let offset=0, archive='';
  do {
    const part=await f.call('read_output',{id,offset,maxOutputChars:500000,maxUtf8Bytes:200000});
    assert.equal(part.offset,offset);
    archive+=part.text;
    offset=part.nextOffset;
    assert.equal(archive.length,offset??part.totalChars);
  } while (offset!==undefined);
  assert.equal(JSON.parse(archive).text.length,200000);
  const shifted=await f.call('read_output',{id,findArchive:encoded,...budget});
  sliceChecked(shifted,archive,encoded);
  assert.equal((await f.call('read_output',{id,findArchive:term,...budget})).archiveMatch,null);
  assert.equal((await f.call('read_output',{id,findArchive:inaccessible,...budget})).archiveMatch,null);
  assert.equal(upstream,1);
});

test('legacy NUE_TOOLSET=lite migrates to the Full saved-output schema while keeping offset-only reads intact',async t=>{
  const f=await surface(t,'lite');
  const tool=(await f.list()).tools.find(x=>x.name==='nue_mcp_read_saved_output');
  assert.ok(tool.inputSchema.properties.findArchive);
  assert.ok(tool.outputSchema.properties.archiveMatch);
  const {id}=await sourceSnapshot('first plain page');
  const out=await f.call('read_output',{id,offset:6});
  assert.equal(out.text,'plain page');
  assert.equal(out.archiveMatch,undefined);
});
