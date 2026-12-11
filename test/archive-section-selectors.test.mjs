import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jsonSnapshot, readOutput} from '../lib/output-budget.mjs';

const doc='https://owner.example/docs?q=original';
const raw=doc+'#章节', encoded=doc+'#'+encodeURIComponent('章节'), lower=encoded.replace(/%[\dA-F]{2}/gu,m=>m.toLowerCase());
const prose1='Domain of the first observation.',prose2='Actual text for the second observation.';
const row=(url,text,extra={})=>({url,reader:'direct',passageScope:{kind:'fragment',start:12,end:12+text.length},
  passages:[{text,start:12,end:12+text.length}],...extra});
const save=async results=>(await jsonSnapshot({results},'read_pages')).id;
const get=(id,sourceUrl,find)=>readOutput({id,sourceUrl,find,maxUtf8Bytes:1200});

test('section spelling may select exactly one verified read, without relabelling the stored citation',async()=>{
 const id=await save([row(raw,prose1),row(doc+'#另一节',prose2)]);
 const old=await get(id,raw,'first observation');
 assert.deepEqual(await get(id,encoded,'first observation'),old);
 assert.deepEqual(await get(id,lower,'first observation'),old);
 assert.equal(old.matches[0].url,raw);
 assert.deepEqual((await get(id,encoded,'second observation')).matches,[]);
});
test('exact access selects the stored input; equal decoded spellings never silently select between rows',async()=>{
 const id=await save([row(raw,prose1),row(encoded,prose2)]);
 assert.equal((await get(id,raw,'first observation')).matches[0].url,raw);
 assert.equal((await get(id,encoded,'second observation')).matches[0].url,encoded);
 await assert.rejects(()=>get(id,lower,'first observation'),/several saved inputs/u);
 for(const other of [
   {url:encoded,error:'not reachable'},
   row(doc,prose2,{requestedUrl:encoded,fragmentStatus:'unresolved',passageScope:{kind:'first_window'}}),
   row(doc,prose2,{unresolvedFragment:encoded.slice(doc.length),passageScope:{kind:'first_window'}}),
   row(doc,prose2,{unscopedFragment:encoded.slice(doc.length),passageScope:{kind:'first_window'}}),
 ]) {
   const id=await save([row(raw,prose1),other]);
   await assert.rejects(()=>get(id,lower,'first observation'),/several saved inputs/u);
 }
});
test('browser routes, observed fragments, unverified rows, and other document spellings are not aliases',async()=>{
 const id=await save([row(raw,prose1)]);
 for(const url of [
   doc+'#'+encodeURIComponent('章/节'),
   doc+'#%C0%BC',doc+'#章#节',doc+'#章\n节',
   doc+'#'+encodeURIComponent(encodeURIComponent('章节')),
   doc+'#'+encodeURIComponent('章节')+':~:text=first',
   doc.replace('original','another')+encoded.slice(doc.length),
   doc.replace('https','http')+encoded.slice(doc.length),
 ]) await assert.rejects(()=>get(id,url,'first observation'),/must exactly match/u);
 for(const other of [
   row(raw,prose1,{reader:'jina'}),
   row(raw,prose1,{partialSource:'HTTP 206 fragment'}),
   row(raw,prose1,{fragmentStatus:'unresolved'}),
   row(raw,prose1,{passageScope:{kind:'first_window'}}),
   row(doc,prose1,{unscopedFragment:raw.slice(doc.length)}),
 ]) await assert.rejects(()=>save([other]).then(id=>get(id,encoded,'first observation')),/must exactly match/u);
});
test('non-ASCII composed spelling is distinct; actual percent case and Unicode scalar from same input agree',async()=>{
 const url=doc+'#é𠀀';
 const id=await save([row(url,prose1)]);
 assert.equal((await get(id,doc+'#'+encodeURIComponent('é𠀀'),'first observation')).matches[0].url,url);
 await assert.rejects(()=>get(id,doc+'#'+encodeURIComponent('e\u0301𠀀'),'first observation'),/must exactly match/u);
});
