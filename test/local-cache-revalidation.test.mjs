import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const tools = getTools('full');
const inspect = tools.find(tool => tool.name === 'nue_mcp_inspect_page');
const fetchTool = tools.find(tool => tool.name === 'nue_mcp_fetch');
const url = 'https://docs.example.org/releases/current';
const scrape = 'https://api.firecrawl.dev/v2/scrape';
const previous = 'Latest release: 2.10.0\nPublished: 2026-12-01';
const current = 'Latest release: 2.11.0\nPublished: 2026-12-09';
const limits = { maxChars: 1000, maxOutputChars: 2500, maxUtf8Bytes: 2500 };

function withFetch(t, implementation) {
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  globalThis.fetch = implementation;
}

function gateway(t, directReply) {
  const requests = [];
  withFetch(t, async (uri, init) => {
    const headers = new Headers(init?.headers);
    const request = {
      uri, cache: headers.get('cache-control'),
      etag: headers.get('if-none-match'),
      modified: headers.get('if-modified-since'),
      accept: headers.get('accept'),
    };
    requests.push(request);
    if (uri === scrape) {
      request.body = JSON.parse(init.body);
      return new Response('Fixture rate limit', { status: 429 });
    }
    if (directReply) return directReply(request);
    assert.equal(uri, url);
    if (request.cache === 'no-cache' && request.etag === '"r211"')
      return new Response(null, {status:304, headers:{etag:'"r211"',age:'0'}});
    const revalidated = request.cache === 'no-cache';
    return new Response(revalidated ? current : previous, {headers:{
      'content-type':'text/plain',
      'cache-control':'public, max-age=1800',
      'age':revalidated ? '0' : '720',
      'date':new Date(Date.now()-(revalidated ? 0 : 720000)).toUTCString(),
      'etag':revalidated ? '"r211"' : '"r210"',
    }});
  });
  return requests;
}

const invoke = (args = {}, config = {}) => callTool(inspect, { url, engine:'local', ...limits, ...args }, config);
function page(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}

test('an explicit local freshness request asks the shared HTTP cache to revalidate once', async t => {
  const requests = gateway(t);
  assert.equal(page(await invoke()).text, previous);
  assert.equal(page(await invoke({fresh:false})).text, previous);
  const refreshed = page(await invoke({fresh:true}));
  assert.equal(refreshed.text, current);
  assert.equal(refreshed.validator.etag, '"r211"');
  assert.equal(refreshed.freshness, undefined);
  assert.ok(Number.isFinite(Date.parse(refreshed.retrievedAt)));
  assert.deepEqual(requests.map(({uri,cache,etag}) => [uri,cache,etag]), [
    [url,null,null],[url,null,null],[url,'no-cache',null],
  ]);
});

test('a supplied comparison text revalidates without a previous validator or extra source reads', async t => {
  const requests = gateway(t);
  for (const comparison of [{previousText:previous},{changes:true,previousText:previous},{changes:false,previousText:previous}]) {
    const refreshed = page(await invoke(comparison));
    assert.equal(refreshed.text, current);
    assert.equal(refreshed.changes.status, 'changed');
    assert.ok(refreshed.changes.lines.some(row => row.type==='added' && row.text.includes('2.11.0')));
    assert.equal(refreshed.continuation, undefined);
  }
  assert.equal(requests.length,3);
  for(const {cache,etag,modified} of requests) assert.deepEqual([cache,etag,modified],['no-cache',null,null]);
});

test('existing validator checks retain conditional refresh, replacement and a single valid 304', async t => {
  const requests = gateway(t);
  const validator = etag => ({url, preferMarkdown:false, etag});
  const updated = page(await invoke({previousValidator:validator('"r210"'),previousText:previous}));
  assert.equal(updated.text,current);
  assert.equal(updated.changes.status,'changed');
  assert.deepEqual(updated.validator,validator('"r211"'));

  const unchanged = page(await invoke({previousValidator:validator('"r211"')}));
  assert.equal(unchanged.text,'');
  assert.deepEqual(unchanged.changes,{status:'same',basis:'http_etag',httpStatus:304});
  assert.deepEqual(unchanged.validator,validator('"r211"'));
  assert.deepEqual(requests.map(({cache,etag})=>[cache,etag]),[
    ['no-cache','"r210"'],['no-cache','"r211"'],
  ]);
});

test('fresh cache requests may follow redirects and representation retries; validators never escape their binding', async t => {
  const target = 'https://mirror.example.net/releases/current';
  const requests = gateway(t, ({uri,accept}) => {
    if (uri === url) return new Response(null,{status:302,headers:{location:target}});
    assert.equal(uri,target);
    if (accept.startsWith('text/markdown,')) return new Response(null,{status:406});
    return new Response(current,{headers:{'content-type':'text/plain'}});
  });
  // A validator for the original URL must not be sent to the other site.
  const forOriginal = {url,preferMarkdown:true,etag:'"local-md"'};
  assert.equal(page(await invoke({fresh:true,preferMarkdown:true,previousValidator:forOriginal})).text,current);
  assert.deepEqual(requests.splice(0).map(({uri,cache,etag})=>[uri,cache,etag]),[
    [url,'no-cache','"local-md"'], [target,'no-cache',null], [target,'no-cache',null],
  ]);

  // At the right final URL, an HTML retry cannot reuse a Markdown validator.
  const forMarkdown = {url:target,preferMarkdown:true,lastModified:'Fri, 24 Dec 1999 23:25:39 GMT'};
  assert.equal(page(await invoke({previousText:previous,preferMarkdown:true,previousValidator:forMarkdown})).changes.status,'changed');
  assert.deepEqual(requests.splice(0).map(({uri,cache,modified})=>[uri,cache,modified]),[
    [url,'no-cache',null],[target,'no-cache',forMarkdown.lastModified],[target,'no-cache',null],
  ]);

  // Supplying an unrelated validator alone is not a freshness request.
  assert.equal(page(await invoke({previousValidator:forMarkdown})).text,current);
  assert.deepEqual(requests.map(({uri,cache,modified})=>[uri,cache,modified]),[
    [url,null,null],[target,null,null],
  ]);
});

test('explicit revalidation without a bound validator does not authorize unsolicited 304', async t => {
  const requests = gateway(t, () => new Response(null,{status:304}));
  const failure = await invoke({fresh:true});
  assert.equal(failure.isError,true);
  assert.match(failure.content[0].text,/HTTP 304/u);
  assert.deepEqual(requests.map(({cache,etag,modified})=>[cache,etag,modified]),[['no-cache',null,null]]);
});

test('the existing Firecrawl 429 to direct route carries cache intent without a third request', async t => {
  const requests = gateway(t);
  const config = {apiKey:'offline-test-key',fetch:{publicOnly:true}};
  const run = extra => invoke({engine:'firecrawl',...extra},config);

  for (const [extra, mustRefresh] of [[{},false],[{fresh:true},true],[{previousText:previous},true]]) {
    const result = page(await run(extra));
    assert.equal(result.text,mustRefresh?current:previous);
    assert.match(result.warnings.join(' '),/direct reading/u);
    if(extra.previousText!==undefined)assert.equal(result.changes.status,'changed');
    assert.deepEqual(requests.map(({uri,cache,etag})=>[uri,cache,etag]), [
      [scrape,null,null], [url,mustRefresh?'no-cache':null,null],
    ]);
    assert.equal(requests[0].body.maxAge,mustRefresh?0:undefined);
    requests.length=0;
  }
});

test('ordinary direct fetch does not inherit inspection revalidation', async t => {
  const requests = gateway(t);
  const ordinary = page(await callTool(fetchTool,{url,reader:'direct',...limits}));
  assert.equal(ordinary.text,previous);
  assert.deepEqual(requests.map(({uri,cache,etag})=>[uri,cache,etag]),[[url,null,null]]);
});

test('requesting revalidation does not claim that an intermediary honored it', async t => {
  const requests = gateway(t, () => new Response(previous,{headers:{
    'content-type':'text/plain',etag:'"r210"',age:'720',date:'Tue, 01 Dec 2026 00:00:00 GMT',
  }}));
  const response = page(await invoke({fresh:true}));
  assert.equal(response.text,previous);
  assert.equal(response.freshness,undefined);
  assert.deepEqual(requests.map(({uri,cache})=>[uri,cache]),[[url,'no-cache']]);
});

test('fresh hosted fallback does not fetch from an index if direct revalidation fails', async t => {
  const requests = gateway(t, () => new Response('Direct fixture unavailable',{status:503}));
  const failure=await invoke({engine:'firecrawl',fresh:true},{apiKey:'offline-test-key',fetch:{publicOnly:true}});
  assert.equal(failure.isError,true);
  assert.match(failure.content[0].text,/Fresh page unavailable/u);
  assert.deepEqual(requests.map(({uri,cache})=>[uri,cache]),[[scrape,null],[url,'no-cache']]);
  assert.equal(requests[0].body.maxAge,0);
});
