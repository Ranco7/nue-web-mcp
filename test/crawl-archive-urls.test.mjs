import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitArchivedCrawlPageUrls } from '../lib/crawl-output.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const root = 'https://manual.example.org/reference/';
const tools = getTools('full');
const crawl = tools.find(tool => tool.name === 'nue_mcp_crawl_site');
const output = tools.find(tool => tool.name === 'nue_mcp_read_output');
const corpus = 'This public page explains how to configure reference settings. '.repeat(80);
const response = html => new Response(html,{headers:{'content-type':'text/html'}});
const html = body => response('<!doctype html><html><head><title>Guide</title></head><body><main>' +
  body + '</main></body></html>');
const link = (url,title) => '<p><a href="'+url+'">'+title+'</a></p>';

function site(t, flags = {}) {
  const n = flags.long ? 900 : 58;
  const requested = root + 'entry?id=' + '9'.repeat(n);
  const final = flags.redirect ? root + 'current-' + 'y'.repeat(n) : requested;
  const later = root + 'separate-' + 'z'.repeat(58);
  const get = [];
  t.mock.method(globalThis,'fetch', async url => {
    get.push(url);
    if (url===root) return html('<h1>Reader index</h1>'+link(requested,'First reference')+
      link(later,'Second reference')+'<p>'+corpus+'</p>');
    if (url===requested && flags.redirect) return new Response(null,{status:302,headers:{location:final}});
    if (url===requested && flags.fail) return new Response(null,{status:404});
    if (url===final && flags.script) return response('<!doctype html><html><head><script type="text/plain">'+
      '<title>Demo: Withdrawn status</title></script><title>Reference standards</title></head>'+
      '<body><main><p>The controlling status is published here. '+corpus+'</p></main></body></html>');
    if (url===final || url===later) return html('<p>'+corpus+'</p>');
    throw Error('unfrozen test URL '+url);
  });
  return { requested,final,later,get };
}
async function callAt(cap, more={}) {
  const result=await callTool(crawl,{engine:'local',url:root,pathPrefix:'/reference/',depth:1,limit:3,maxChars:650,
    maxOutputChars:cap,maxUtf8Bytes:cap,...more});
  assert.equal(result.isError,undefined,result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  assert.ok(Buffer.byteLength(result.content[0].text)<=cap);
  assert.ok(crawl.output.safeParse(result.structuredContent).success);
  return result.structuredContent;
}
async function originalJson(view) {
  const c=view.continuation;
  const frame=await callTool(output,{id:c.id,offset:c.offset,maxUtf8Bytes:12000});
  assert.equal(frame.isError,undefined,frame.content[0].text);
  assert.equal(frame.structuredContent.totalChars,c.totalChars);
  assert.equal(frame.structuredContent.nextOffset,undefined);
  return frame.structuredContent.text;
}
function withoutRandomId(view) {
  return {...view,continuation:view.continuation&&{...view.continuation,id:'opaque archived handle'}};
}

test('only an explicit opt-in adds an address list outside results and the whole preview cursor', async t => {
  const {requested,later,get}=site(t);
  const a=await callAt(1000);
  const b=await callAt(1000,{includeArchivedPageUrls:false});
  const c=await callAt(1000,{includeArchivedPageUrls:true});
  assert.equal(a.archivedPageUrls,undefined);
  assert.deepEqual(withoutRandomId(a),withoutRandomId(b));
  const {archivedPageUrls,...rest}=c;
  assert.deepEqual(withoutRandomId(rest),withoutRandomId(a));
  assert.deepEqual(archivedPageUrls,[{url:requested}]);
  const original=await originalJson(a);
  assert.equal(await originalJson(b),original);
  assert.equal(await originalJson(c),original);
  const saved=JSON.parse(original);
  assert.deepEqual(saved.results.map(r=>r.url),[root,requested,later]);
  assert.ok(saved.results.slice(1).every(r=>r.text&&r.title==='Guide'));
  // This consumer needs no branch for a formerly impossible success-row type.
  assert.deepEqual(c.results.filter(r=>!r.error).map(r=>[typeof r.text.trim(),typeof r.title.trim(),new URL(r.finalUrl).href,
    typeof r.truncated]),[['string','string',root,'boolean']]);
  assert.deepEqual(get,[root,requested,later,root,requested,later,root,requested,later]);
});

test('an opted-in redirect keeps both distinct addresses or does not fit', async t => {
  const {requested,final,later,get}=site(t,{redirect:true});
  const short=await callAt(1000,{includeArchivedPageUrls:true,maxTokens:1000});
  const enough=await callAt(1050,{includeArchivedPageUrls:true});
  assert.equal(short.archivedPageUrls,undefined);
  assert.deepEqual(enough.archivedPageUrls,[{url:requested,finalUrl:final}]);
  assert.deepEqual(enough.results,short.results);
  assert.equal(await originalJson(short),await originalJson(enough));
  assert.deepEqual(get,[root,requested,later,final,root,requested,later,final]);
});

test('an opaque address with an old script title example gets no title, body or fabricated label', async t => {
  const {requested,later,get}=site(t,{script:true});
  const view=await callAt(1000,{includeArchivedPageUrls:true});
  assert.deepEqual(view.archivedPageUrls,[{url:requested}]);
  assert.equal(view.results.some(row=>row.url===requested),false);
  assert.equal(JSON.stringify(view).includes('Demo: Withdrawn status'),false);
  const saved=JSON.parse(await originalJson(view));
  assert.equal(saved.results[1].title,'Demo: Withdrawn status'); // inherited archive, not promoted.
  assert.match(saved.results[1].text,/controlling status/u);
  assert.deepEqual(get,[root,requested,later]);
});

test('an omitted failed or oversized first page does not get a pointer or let a later page leapfrog', async t => {
  for(const flags of [{long:true,fail:true},{long:true}]){
    await t.test(flags.fail?'HTTP error':'huge valid URL',async t=>{
      const {requested,later,get}=site(t,flags);
      const result=await callAt(1000,{includeArchivedPageUrls:true});
      assert.equal(result.archivedPageUrls,undefined);
      const saved=JSON.parse(await originalJson(result));
      assert.equal(saved.results[1].url,requested);
      assert.equal(Boolean(saved.results[1].error),Boolean(flags.fail));
      assert.equal(saved.results[2].url,later);
      assert.deepEqual(get,[root,requested,later]);
    });
  }
});

test('without a new readable snapshot for a displayed prefix the projection does nothing',()=>{
  const p=url=>({url,finalUrl:url,text:'Saved text'});
  const full={engine:'local',results:[p(root),p(root+'one'),p(root+'two')]};
  const view={engine:'local',results:[p(root)],continuation:{id:'known archive',
    tool:'nue_mcp_read_output',format:'json',offset:0,totalChars:2000}};
  for(const [first,second] of [
    [view,{...full,continuation:view.continuation}],
    [view,{...full,engine:'firecrawl'}],
    [{...view,continuation:undefined},full],
    [{...view,results:[]},full],
    [{...view,results:[full.results[0],full.results[2]]},full],
    [{...view,continuation:{...view.continuation,offset:17}},full],
  ])assert.strictEqual(fitArchivedCrawlPageUrls(first,second,{}),first);
});

test('an explicit opt-in does not create a cursor or extra field for a full one-page reply', async t => {
  const {get}=site(t);
  const view=await callAt(3500,{depth:0,limit:1,includeArchivedPageUrls:true});
  assert.equal(view.continuation,undefined);
  assert.equal(view.archivedPageUrls,undefined);
  assert.deepEqual(get,[root]);
});
