import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/worker.mjs';

const url = 'https://docs.example.org/start';
const env = { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'offline-fixture' };

function fixture(t) {
  let body = '', calls = [];
  t.mock.method(globalThis, 'fetch', async href => {
    calls.push(href);
    assert.equal(href, url);
    return new Response('<html><title>Documentation</title><body>' + body + '</body></html>',
      { headers: { 'content-type': 'text/html' } });
  });
  async function call(name, args) {
    calls = [];
    const res = await worker.fetch(new Request('https://worker.example/mcp/offline-fixture',{
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{url,...args}}}),
    }),env);
    assert.equal(res.status,200);
    const {error,result}=await res.json();
    assert.equal(error,undefined);
    assert.equal(result.isError,undefined,result.content[0].text);
    assert.deepEqual(calls,[url]);
    return result.structuredContent;
  }
  return {
    set: html => { body = html; },
    crawl: async maxChars => (await call('nue_mcp_crawl_site',
      { engine:'local',depth:0,limit:1,maxChars,maxOutputChars:16000 })).results[0],
    fetch: async () => call('nue_mcp_fetch',{reader:'direct',maxChars:8000,maxOutputChars:16000}),
  };
}

const list = entries => '<ul>' + entries.map(([href, label]) => '<li><a href="' + href + '">' + label + '</a></li>').join('') + '</ul>';
const links = [['/overview','Published overview'],['/help','Help topics'],['/reference','Public reference']];
const desktop = list(links.map(([u, l]) => [u, l + ' from the large desktop and archive navigation']));
const mobile = list(links.map(([u, l]) => [u, l + ' from compact mobile navigation']));
const banner = alert => '<div class=nosearch><a href="/"><img alt="Site logo"></a><div>Shared site banner</div>' +
  desktop + mobile + (alert ?? '') + '</div>';
const text = 'The published guide specifies a seven-day verification period.';
const body = '<h1 id="manual">Service manual</h1><p>' + text +
  ' Retain the signed evidence with the dated source page.'.repeat(7) + '</p>' +
  '<h2>Reference directory</h2>' + list([['/latest','Latest handbook'],['/history','Prior handbooks']]);

test('a closed paired-menu header is deferred, while author prose, directory and full source stay intact', async t => {
  const f = fixture(t);
  f.set(banner() + body);
  const compact = await f.crawl(500), expanded = await f.crawl(8000);
  const source = await f.fetch();
  assert.match(compact.text, /Service manual/u);
  assert.match(compact.text, /seven-day verification period/u);
  assert.ok(compact.text.includes(url + '#manual'));
  assert.match(compact.text, /Shared site banner/u);
  assert.doesNotMatch(compact.text, /large desktop and archive navigation/u);
  assert.ok(expanded.text.indexOf('Reference directory') < expanded.text.indexOf('compact mobile navigation'));
  assert.match(expanded.text, /Latest handbook/u);
  assert.match(expanded.text, /compact mobile navigation/u);
  assert.equal(expanded.truncated,false);
  assert.ok(source.text.indexOf('Shared site banner') < source.text.indexOf('Service manual'));
});

test('unmarked announcements outside the duplicated lists remain before the source body', async t => {
  const f = fixture(t);
  const notice = 'Service alert: the device calibration procedure is suspended.';
  f.set(banner('<div>' + notice + '</div>') + body);
  const r = await f.crawl(500);
  assert.ok(r.text.indexOf(notice) >= 0 && r.text.indexOf(notice) < r.text.indexOf('Service manual'));
  assert.match(r.text, /seven-day verification period/u);
  assert.doesNotMatch(r.text, /large desktop and archive navigation/u);
});

test('short bodies, alert-bearing headers and independently selected main regions keep the original preview', async t => {
  const f = fixture(t);
  const cases = [
    [banner() + '<h1>Quick note</h1><p>Check the license.</p>', 'Shared site banner', 'Quick note'],
    [banner().replace('</ul>', '') + body, 'Shared site banner', 'Service manual'],
    [banner('<div role="alert">Important operational alert.</div>') + body, 'Important operational alert', 'Service manual'],
    ['<p>Unselected prelude.</p><main>' + banner() + body + '</main>', 'compact mobile navigation', 'Service manual'],
    ['<div class=nosearch><h1>Actual directory</h1><p>This is the authored directory text.</p>' +
      desktop + mobile + '</div>' + body, 'Actual directory', 'Service manual'],
  ];
  for (const [html,before,after] of cases) {
    f.set(html);
    for (const cap of [500,8000]) {
      const r = await f.crawl(cap), source = await f.fetch();
      assert.deepEqual(r.text, source.text.slice(0, cap));
      assert.ok(source.text.indexOf(before) >= 0 && source.text.indexOf(before) < source.text.indexOf(after));
    }
  }
});
