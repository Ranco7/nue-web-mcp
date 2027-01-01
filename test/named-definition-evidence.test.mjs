import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findEvidencePassages, namedDefinitionEvidence, NAMED_DEFINITION_EVIDENCE} from '../lib/passages.mjs';
import {readPages} from '../lib/research.mjs';
import {budgetOutput} from '../lib/output-budget.mjs';

async function replay(t,text,query,maxOutputChars) {
  const url='https://docs.example.org/definitions.txt';
  t.mock.method(globalThis,'fetch',async()=>new Response(text,{headers:{'content-type':'text/plain'}}));
  const args={urls:[url],query,reader:'direct',maxChars:7000,maxOutputChars};
  const value=await readPages(args,{fetch:{publicOnly:true}});
  const descriptors=Object.getOwnPropertyDescriptors(value.results[0]);
  delete descriptors[NAMED_DEFINITION_EVIDENCE];
  const baseline=await budgetOutput({...value,results:[Object.defineProperties({},descriptors)]},args,undefined,'read_pages');
  const candidate=await budgetOutput(value,args,undefined,'read_pages');
  return {baseline,candidate};
}
const quoteContains=(p,q)=>p.start<=q.start&&p.end>=q.end&&p.text.slice(q.start-p.start,q.end-p.start)===q.text;

test('named definition request supplements ordinary response without losing existing source slices', async t => {
  const filler='Definition of domain names and labels. '.repeat(90);
  const u='A "U-label" is an example Unicode label. It is normalized and contains a non-ASCII character. 🌙';
  const a='An "A-label" is a distinct example ASCII encoding. It must satisfy a separate validity rule.';
  const text=[filler,u,filler,a,filler].join('\n\n');
  const {baseline,candidate}=await replay(t,text,'A-label U-label definition Internationalized domain names',14000);
  const hits=candidate.results[0].passages;
  for(const s of [a,u])assert.ok(hits.some(p=>p.text.includes(s)));
  for(const q of baseline.results[0].passages)assert.ok(hits.some(p=>quoteContains(p,q)));
  for (const [i,p] of hits.entries()) {
    assert.equal(p.text,text.slice(p.start,p.end));
    assert.ok(p.text.isWellFormed());
    if(i)assert.ok(hits[i-1].end<=p.start);
  }
});

test('definition-shaped tutorial example must not replace baseline normative evidence in compact output', async t => {
  const filler='Unrelated content with numerous statements about protocols without the keyword. '.repeat(20);
  const fake='A U-label is an example of an opaque name displayed in this tutorial. It is not intended as a normative explanation.';
  const real='A U-label is a Unicode label normalized to NFC that includes at least one non-ASCII character and satisfies IDNA validity restrictions. This is the formal definition.';
  const big='U-label definition as specified in a previous section. '.repeat(30);
  const text=[filler,fake,filler,real,filler,big,filler,big].join('\n\n');
  const {baseline,candidate}=await replay(t,text,'U-label definition',800);
  assert.ok(baseline.results[0].passages.some(p=>p.text.includes('normalized to NFC')));
  assert.deepEqual(candidate.results[0].passages,baseline.results[0].passages);
  assert.ok(Buffer.byteLength(JSON.stringify(candidate))<=800);
});

test('exact query remains unchanged', () => {
  const text='A URI is a resource reference. URI definition. URI syntax.';
  const exact=findEvidencePassages(text,'"URI"');
  assert.equal(exact.length,3);
  assert.ok(exact.every(p=>p.text==='URI'&&p.queryMatch==='exact'));
});

test('hard-wrapped definition stays an intact paragraph; clipped or unfinished paragraphs are rejected', () => {
  const body='A "U-label" is an IDNA-valid string of Unicode characters, in\n   Normalization Form C (NFC) and including at least one non-ASCII\n   character.';
  const text='Introduction.\n\n'+body+'\n\nMore discussion.';
  const [hit]=namedDefinitionEvidence(text,'U-label definition',17);
  assert.equal(hit.text,body);
  assert.equal(hit.text,text.slice(hit.start-17,hit.end-17));
  assert.deepEqual(namedDefinitionEvidence(body,'U-label definition'),[]);
  assert.deepEqual(namedDefinitionEvidence(body.slice(0,-11)+'\n\nMore discussion.','U-label definition'),[]);
});
