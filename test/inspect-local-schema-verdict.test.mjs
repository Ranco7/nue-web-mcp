import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const inspect=getTools('full').find(tool=>tool.name==='nue_mcp_inspect_page');
const url='https://sqlite.org/releaselog/3_55_0.html';
const heading='SQLite Release 3.55.0 On 2026-12-07';
const version={type:'string'};
const properties={version,release_date:{type:'string',format:'date'}};

function stub(t, body='<main><h2>'+heading+'</h2><p>SQLite release notes.</p></main>', media='text/html'){
  const requests=[];
  t.mock.method(globalThis,'fetch',async target=>{
    requests.push(target);assert.equal(target,url);
    return new Response(body,{headers:{'content-type':media}});
  });
  return async schema=>{
    requests.length=0;
    const r=await callTool(inspect,{engine:'local',url,schema,maxOutputChars:6000,maxUtf8Bytes:6000});
    assert.equal(r.isError,undefined,r.content[0].text);
    assert.deepEqual(requests,[url]);
    assert.ok(Buffer.byteLength(r.content[0].text)<=6000);
    const x=r.structuredContent;
    for(const e of x.evidence)assert.equal(x.text.slice(e.start,e.end),e.quote);
    return x;
  };
}

test('required fields need not be declared in properties and do not appear by default', async t=>{
  const run=stub(t);
  for(const props of [{version},undefined]){
    const x=await run({type:'object',...(props&&{properties:props}),required:['version','release_date']});
    assert.deepEqual(x.fields,props?{version:'3.55.0'}:{});
    assert.equal(x.extraction.verification.matchesRequestedSchema,false);
    assert.equal(x.extraction.status,'partial');
    assert.deepEqual(x.extraction.verification.missing,props?['release_date']:['version','release_date']);
  }
  const ok=await run({type:'object',properties:{version},required:['version']});
  assert.equal(ok.extraction.verification.matchesRequestedSchema,true);
  assert.equal(ok.extraction.status,'complete');
});

test('a conjunctive schema checks its constraints even when its members omit type', async t=>{
  const run=stub(t);
  const wrong=await run({type:'object',properties,
    allOf:[{required:['version','release_date'],properties:{release_date:{format:'date-time'}}}]});
  assert.deepEqual(wrong.fields,{version:'3.55.0',release_date:'2026-12-07'});
  assert.equal(wrong.extraction.verification.matchesRequestedSchema,false);
  assert.equal(wrong.extraction.status,'partial');
  const needed=await run({type:'object',properties:{version},allOf:[{required:['release_date']}]});
  assert.equal(needed.extraction.verification.matchesRequestedSchema,false);
  assert.deepEqual(needed.extraction.verification.missing,['release_date']);
  const valid=await run({type:'object',properties,allOf:[{required:['version']},{required:['release_date'],properties:{release_date:{format:'date'}}}]});
  assert.equal(valid.extraction.verification.matchesRequestedSchema,true);
  assert.equal(valid.extraction.status,'complete');
});

test('nested obligations use original evidence, and unknown assertions cannot certify it', async t=>{
  const text='{"release":{"version":"3.55.0"}}';
  const run=stub(t,text,'application/json');
  const release={type:'object',properties:{version}};
  const base={type:'object',properties:{release},required:['release']};
  const incomplete=await run({...base,
    allOf:[{properties:{release:{required:['release_date']}}}]});
  assert.deepEqual(incomplete.fields,{release:{version:'3.55.0'}});
  assert.equal(incomplete.extraction.verification.matchesRequestedSchema,false);
  assert.equal(incomplete.extraction.status,'partial');
  const unverified=await run({...base,allOf:[{if:{required:['release']},then:{required:['other']}}]});
  assert.deepEqual(unverified.fields,incomplete.fields);
  assert.deepEqual(unverified.evidence,incomplete.evidence);
  assert.ok(!Object.hasOwn(unverified.extraction.verification,'matchesRequestedSchema'));
  assert.equal(unverified.extraction.status,'partial');
  assert.match(unverified.warnings.join(' '),/could not verify the full requested schema/u);
  const complete=await run(base);
  assert.deepEqual(complete.fields,incomplete.fields);
  assert.equal(complete.extraction.verification.matchesRequestedSchema,true);
  assert.equal(complete.extraction.status,'complete');
});


test('unsupported interacting assertions do not produce either conformance or a false mismatch', async t=>{
  const run=stub(t,'{"release":{"version":"3.55.0"}}','application/json');
  const root={type:'object',properties:{release:{type:'object'}}};
  for(const branch of [
    {patternProperties:{'^release$':{type:'object'}},additionalProperties:false},
    {$ref:'https://schema.example.org/publisher',additionalProperties:false},
  ]){
    const x=await run({...root,allOf:[branch]});
    assert.deepEqual(x.fields,{release:{version:'3.55.0'}});
    assert.ok(!Object.hasOwn(x.extraction.verification,'matchesRequestedSchema'));
    assert.equal(x.extraction.status,'partial');
    assert.match(x.warnings.join(' '),/could not verify the full requested schema/u);
  }
});

test('dormant object keywords must have valid declaration shapes, without invoking valid dormant assertions', async t=>{
  const run=stub(t);
  for (const flag of [
    {required:true},
    {allOf:[{properties:{missing:{required:null}}}]},
    {anyOf:[{dependentRequired:{available:'published_at'}}]},
    {items:{properties:{count:{minLength:-1}}}},
  ]) {
    const x=await run({type:'object',properties:{...properties,flag},required:['version','release_date']});
    assert.deepEqual(x.fields,{version:'3.55.0',release_date:'2026-12-07'});
    assert.ok(!Object.hasOwn(x.extraction.verification,'matchesRequestedSchema'));
  }
  const x=await run({type:'object',properties:{...properties,
    flag:{type:'object',dependentRequired:{available:['published_at']},default:{required:true}},
  },required:['version','release_date'],examples:[{required:true}]});
  assert.deepEqual(x.fields,{version:'3.55.0',release_date:'2026-12-07'});
  assert.equal(x.extraction.verification.matchesRequestedSchema,true);
  assert.deepEqual(x.extraction.verification.missing,['flag']);
  assert.equal(x.extraction.status,'partial');
});

test('draft-07 refs cannot supply missing sibling requirements; 2020-12 keeps those obligations', async t=>{
  const run=stub(t);
  const def={type:'object',properties:{version}};
  const required=['release_date'];
  const older=await run({$schema:'http://json-schema.org/draft-07/schema#',
    $ref:'#/definitions/Release',definitions:{Release:def},properties:{version},required});
  assert.deepEqual(older.fields,{version:'3.55.0'});
  assert.ok(!Object.hasOwn(older.extraction.verification,'matchesRequestedSchema'));
  assert.equal(older.extraction.verification.missing,undefined);
  assert.equal(older.extraction.unresolvedFields,undefined);
  const modern=await run({$schema:'https://json-schema.org/draft/2020-12/schema',
    $ref:'#/$defs/Release',$defs:{Release:def},properties:{version},required});
  assert.deepEqual(modern.fields,older.fields);
  assert.deepEqual(modern.evidence,older.evidence);
  assert.equal(modern.extraction.verification.matchesRequestedSchema,false);
  assert.deepEqual(modern.extraction.verification.missing,['release_date']);
});
