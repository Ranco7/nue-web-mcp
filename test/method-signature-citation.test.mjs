import assert from 'node:assert/strict';
import test from 'node:test';
import {budgetOutput} from '../lib/output-budget.mjs';
import {methodSignatureFragment,sectionFragment,unscopedDocumentUrl} from '../lib/page-url.mjs';

const doc='https://java.example.org/docs/example.html';
const method=doc+'#binarySearch(java.util.List,T)';
const another=doc+'#binarySearch(java.util.List,T,java.util.Comparator)';
const encoded=doc+'#binarySearch(int%5B%5D,int)';
test('signature candidates are not existing section witnesses, browser directives or hash routes',()=>{
 assert.equal(methodSignatureFragment(method),'binarySearch(java.util.List,T)');
 assert.equal(methodSignatureFragment(encoded),'binarySearch(int[],int)');
 assert.equal(methodSignatureFragment(doc+'#%3Cinit%3E%28int%29'),'<init>(int)');
 assert.equal(methodSignatureFragment(doc+'#of(java.lang.String...)'),'of(java.lang.String...)');
  assert.equal(sectionFragment(method),undefined);
 for(const input of ['#/app/(x)','#:~:text=foo','#binarySearch(T):~:text=foo','#binarySearch(int%255B%255D,int)','#binarySearch(T%2Ffoo)'])
  assert.equal(methodSignatureFragment(doc+input),undefined,input);
 assert.equal(unscopedDocumentUrl(method,another,'direct'),doc);
 assert.equal(unscopedDocumentUrl(method,another,'firecrawl'),undefined);
});

test('a budgeted plain read carries its not-scoped signature identity',async()=>{
 const row={url:doc,finalUrl:doc,requestedUrl:method,fragmentStatus:'not_scoped',
  title:'API manual',reader:'direct',text:'Complete source content. '.repeat(180)};
 const reply=await budgetOutput({results:[row]}, {maxUtf8Bytes:1000}, undefined, 'read_pages');
 const shown=reply.results[0];
 assert.ok(reply.continuation);
 assert.equal(shown.url,doc);
 assert.equal(shown.requestedUrl??shown.url+shown.unscopedFragment,method);
 assert.ok(shown.fragmentStatus==='not_scoped'||shown.unscopedFragment);
 assert.ok(Buffer.byteLength(JSON.stringify(reply))<=1000);
});
