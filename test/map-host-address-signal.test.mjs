import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const defs=getTools('full');
const def=defs.find(d=>d.name==='nue_mcp_map_site');
const origin='https://sqlite.example.org', index=origin+'/releaselog/3_55_0.html';
const expectedNote='For the links shown, the query matched only the site address, not their paths, labels or descriptions.';
const note=/matched only the site address/i;
const base={url:index,engine:'local',limit:3};
const type=(contentType,body)=>new Response(body,{headers:{'content-type':contentType}});
const links=(entries)=>entries.map(([path,text])=>'<a href="'+path+'">'+text+'</a>').join('\n');
const navigation=links([
  ['/index.html','Home'],['/about.html','About'],['/docs.html','Documentation'],
  ['/changes.html','Complete list of SQLite releases'],
]);

function site(t, markup) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async target=>{
    assert.equal(new URL(target).origin,origin);
    calls.push(target);
    if(target===index)return type('text/html','<!doctype html>'+markup);
    if(target===origin+'/robots.txt')return type('text/plain','User-agent: *\nAllow: /');
    if(target===origin+'/sitemap.xml')return new Response(null,{status:404});
    return type('text/html','<h1>ordinary internal page</h1>');
  });
  const call=async options=>{
    calls.length=0;
    const r=await callTool(def,{...base,...options});
    assert.equal(r.isError,undefined,r.content[0].text);
    assert.ok(def.output.safeParse(r.structuredContent).success);
    return r.structuredContent;
  };
  return {call,calls};
}

test('a host-only topical hit warns without translating or changing local mapping', async t=>{
  const {call,calls}=site(t,navigation);
  const all=await call({});
  const weak=await call({query:'SQLite 发布变更与版本日志'});
  assert.deepEqual(calls,[index,origin+'/robots.txt',origin+'/sitemap.xml']);
  assert.equal(weak.warnings.length,all.warnings.length+1);
  assert.equal(weak.warnings.at(-1),expectedNote);
  assert.deepEqual({...weak,warnings:weak.warnings.slice(0,-1)},all);
  const targeted=await call({query:'SQLite 发布变更与版本日志 changes'});
  assert.deepEqual(calls,[index,origin+'/robots.txt',origin+'/sitemap.xml']);
  assert.equal(targeted.links[0].url,origin+'/changes.html');
  assert.equal(targeted.links[0].firstSource,'input-page');
  assert.ok(targeted.warnings.every(w=>!note.test(w)));
});

test('site navigation and actual project, version or decoded-path matches do not get the warning', async t=>{
  const {call}=site(t,links([
    ['/manual','SQLite manual'],['/release','Version 3.55.0'],
    ['/%E5%8F%91%E5%B8%83','Actual release'],['https://sqlite.org/changes.html','External releases'],
  ]));
  for(const query of [undefined,'SQLite','sqlite.example.org','https://sqlite.example.org/',
    'SQLite 发布变更与版本日志','SQLite 3.55.0','SQLite 发布','sqlite.org nonexistent']){
    const r=await call({query});
    assert.ok(r.links.every(x=>new URL(x.url).origin===origin));
    assert.ok(r.warnings.every(w=>!note.test(w)),String(query));
  }
});


test('a clipped map and its archived original never acquire an extra host warning', async t=>{
  const entries=Array.from({length:12},(_,i)=>['/nav/'+i,'页面指南'.repeat(32)]);
  const {call,calls}=site(t,links(entries));
  const args={query:'SQLite 发布变更与版本日志',limit:entries.length};
  const wide=await call(args);
  assert.match(wide.warnings.at(-1),note);
  const narrow=await call({...args,maxOutputChars:1000,maxUtf8Bytes:1000,maxTokens:1000});
  assert.ok(narrow.continuation?.id);
  assert.ok(narrow.warnings.every(w=>!note.test(w)));
  assert.deepEqual(calls,[index,origin+'/robots.txt',origin+'/sitemap.xml']);
  const r=await callTool(defs.find(d=>d.name==='nue_mcp_read_output'),{
    id:narrow.continuation.id,maxOutputChars:10000,maxUtf8Bytes:10000,
  });
  assert.equal(r.isError,undefined,r.content[0].text);
  const saved=JSON.parse(r.structuredContent.text);
  assert.equal(saved.links.length,wide.links.length);
  assert.deepEqual(saved.warnings,wide.warnings.slice(0,-1));
  assert.equal(calls.length,3);
});


test('a literal anchor hidden by existing fragment deduplication receives only a visible-link description', async t=>{
  const {call,calls}=site(t,links([
    ['/vtab.html#xbestindex','xBestIndex'],['/vtab.html#shadowtab','shadow tables'],
    ['/index.html','Home'],['/about.html','About'],
  ]));
  const r=await call({query:'SQLite xBestIndex'});
  assert.deepEqual(r.links[0],{url:origin+'/vtab.html',title:'shadow tables',firstSource:'input-page'});
  assert.equal(r.warnings.at(-1),expectedNote);
  assert.deepEqual(calls,[index,origin+'/robots.txt',origin+'/sitemap.xml']);
});
