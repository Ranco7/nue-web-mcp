import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const inspect = getTools('full').find(t => t.name === 'nue_mcp_inspect_page');
const url = 'https://sqlite.org/releaselog/3_55_0.html';
const heading = 'SQLite Release 3.55.0 On 2026-12-07';
const date = '2026-12-07';
const version = { type: 'string' };
const calendar = { type: 'string', format: 'date' };
const schemaFor = (key, definition) => ({
  type:'object', properties:{version, [key]:definition}, required:['version',key],
});

function fixture(t) {
  let markup='<main><h2>'+heading+'</h2><p>Publisher news.</p></main>', calls=0;
  t.mock.method(globalThis,'fetch',async target=>{
    calls++;
    assert.equal(target,url);
    return new Response(markup,{headers:{'content-type':'text/html'}});
  });
  return {
    set(markdown){markup=markdown;},
    async run(key,definition, other={}) {
      calls=0;
      const result=await callTool(inspect,{
        engine:'local',url,schema:schemaFor(key,definition),maxOutputChars:6000,maxUtf8Bytes:6000,...other,
      });
      assert.ok(!result.isError,result.content[0].text);
      assert.equal(calls,1);
      const page=result.structuredContent;
      for(const proof of page.evidence)assert.equal(page.text.slice(proof.start,proof.end),proof.quote);
      return page;
    },
  };
}

test('redundant calendar format marks leave exact publisher-heading evidence and verdict unchanged',async t=>{
  const doc=fixture(t);
  for(const [key,description,unannotated] of [
    ['release_date','Release date (YYYY-MM-DD)','Release date'],
    ['Release-Date','The release date (YYYY-MM-DD)','The release date'],
    ['release_date','该页发布日期（YYYY-MM-DD）','该页发布日期'],
    ['发布日期','本页的发布日期（YYYY-MM-DD）','本页的发布日期'],
    ['发行日期','发行日期（YYYY-MM-DD）','发行日期'],
  ]) {
    const bare=await doc.run(key,{...calendar,description:unannotated});
    const marked=await doc.run(key,{...calendar,description});
    assert.deepEqual(marked.fields,{version:'3.55.0',[key]:date},description);
    assert.deepEqual(marked.evidence,bare.evidence,description);
    assert.equal(marked.evidence.find(r=>r.path==='/'+key).quote,'## '+heading);
    assert.deepEqual(marked.extraction.verification,bare.extraction.verification);
    assert.equal(marked.extraction.status,'complete');
  }
});

test('distinct document dates remain independent of the release heading',async t=>{
  const doc=fixture(t);
  doc.set('<main><h2>'+heading+'</h2><p>Document date: 2026-12-08</p></main>');
  const generic={...calendar,description:'Document date (YYYY-MM-DD)'};
  for(const description of [generic.description,'Document date (YYYY-MM-DD) and release date (YYYY-MM-DD)']){
    const page=await doc.run('date',{...generic,description,title:'Document date'},
      {prompt:'Extract the version and date from this document'});
    assert.deepEqual(page.fields,{version:'3.55.0',date:'2026-12-08'});
    assert.match(page.evidence.find(p=>p.path==='/date').quote,/Document date: 2026-12-08/u);
    assert.equal(page.fieldConflicts,undefined);
  }
  // No title override is needed to protect the generic date role.
  const page=await doc.run('date',generic,{prompt:'Extract the version and date from this document'});
  assert.deepEqual(page.fields,{version:'3.55.0',date:'2026-12-08'});
  assert.equal(page.fieldConflicts,undefined);
});

test('the calendar mark does not widen the heading intent gate or apply to other schema slots',async t=>{
  const doc=fixture(t);
  for(const [key,definition,overrides={}] of [
    ...[
      'First release date (YYYY-MM-DD)','Last updated date (YYYY-MM-DD)',
      'The release date from the publisher (YYYY-MM-DD)','Git release date (YYYY-MM-DD)',
      'The release date and version (YYYY-MM-DD)','Document date and release date (YYYY-MM-DD)',
      'Document date (YYYY-MM-DD)','From the heading (YYYY-MM-DD)','发布日期与日期（YYYY-MM-DD）',
      '首次发布日期（YYYY-MM-DD）','发布方的发布日期（YYYY-MM-DD）','取较早的发布日期（YYYY-MM-DD）',
      '文档的日期（YYYY-MM-DD）','[Release date](YYYY-MM-DD)',
      'Release date (YYYY-MM-DD) (YYYY-MM-DD)','Release date (YYYY-MM-DD and UTC)',
      'Release date (YYYY-MM-DD）','Release date YYYY-MM-DD','Release date (DD-MM-YYYY)',
      'Release date (yyyy-mm-dd)','Release date (YYYY-MM-DD).','(YYYY-MM-DD)','（YYYY-MM-DD）',
    ].map(description=>['release_date',{...calendar,description}]),
    ['date',{...calendar,description:'Release date (YYYY-MM-DD)'}],
    ['release_date',{type:'string',description:'Release date (YYYY-MM-DD)'}],
    ['release_date',{...calendar,title:'Release date (YYYY-MM-DD)'}],
    ['release_date',{...calendar,format:'date-time',description:'Release date (YYYY-MM-DD)'}],
    ['release_date',{...calendar},{prompt:'Extract the release date (YYYY-MM-DD)'}],
    ['release_date',{...calendar},{schema:{...schemaFor('release_date',calendar),description:'Release date (YYYY-MM-DD)'}}],
  ]) {
    const page=await doc.run(key,definition,overrides);
    assert.ok(!Object.hasOwn(page.fields,key),JSON.stringify([key,definition,overrides]));
    assert.ok(page.evidence.every(r=>r.path!=='/'+key));
    assert.equal(page.extraction.verification.matchesRequestedSchema,false);
  }
});

test('matching format hints preserve strict field constraints and real release-date conflicts',async t=>{
  const doc=fixture(t);
  const requested={...calendar,description:'Release date (YYYY-MM-DD)'};
  for(const reject of [{pattern:'^2024-'},{enum:['2026-12-08']},{const:'2026-12-08'}]){
    const page=await doc.run('release_date',{...requested,...reject});
    assert.deepEqual(page.fields,{version:'3.55.0'});
    assert.equal(page.extraction.verification.matchesRequestedSchema,false);
  }
  const positive=await doc.run('release_date',{...requested,pattern:'^2026-12-07$'});
  assert.equal(positive.fields.release_date,date);
  assert.equal(positive.extraction.verification.matchesRequestedSchema,true);
  doc.set('<main><h2>'+heading+'</h2><p>Release date: 2026-12-08</p></main>');
  const bare=await doc.run('release_date',calendar);
  const conflict=await doc.run('release_date',requested);
  assert.deepEqual(conflict.fields,{version:'3.55.0'});
  assert.deepEqual(conflict.fieldConflicts,bare.fieldConflicts);
  assert.equal(conflict.fieldConflicts[0].path,'/release_date');
  assert.deepEqual(conflict.extraction.verification.conflicting,['/release_date']);
  assert.equal(conflict.extraction.verification.matchesRequestedSchema,false);
});
