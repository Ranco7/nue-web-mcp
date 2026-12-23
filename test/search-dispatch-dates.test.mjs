import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { simpleSearch } from '../lib/search.mjs';
import { publicationWindowDay } from '../lib/publication-dates.mjs';

const def = getTools('full').find(d => d.name === 'nue_mcp_search_web');
const query = 'cobalt ledger';
const source = (n, date) => ({
  url:'https://' + n + '.example.org/brief', title:'Cobalt ledger ' + n,
  snippet:'The cobalt ledger records the original launch on September 28.', date,
});
const origin = { 'mcp.exa.ai':'exa', 'search.parallel.ai':'parallel',
  'api.keenable.ai':'keenable', 'api.firecrawl.dev':'firecrawl' };
function intercept(t, handle) {
  const called = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const key = origin[new URL(input).hostname];
    called.push(key ?? String(input));
    const rows = await handle(key, input, init);
    if (rows instanceof Response) return rows;
    if (key === 'exa') return Response.json({ result:{ structuredContent:{ results:rows.map(r => ({
      url:r.url, title:r.title, text:r.snippet, publishedDate:r.date,
    })) } } });
    if (key === 'parallel') return Response.json({ result:{ structuredContent:{ results:rows.map(r => ({
      url:r.url, title:r.title, excerpts:[r.snippet], publish_date:r.date,
    })) } } });
    if (key === 'keenable') return Response.json({ results:rows.map(r => ({...r, published_at:r.date})) });
    assert.equal(key, 'firecrawl');
    return Response.json({data:{web:rows.map(r => ({...r, description:r.snippet, publishedAt:r.date}))}});
  });
  return called;
}
async function search(args, config) {
  const r = await callTool(def, { query, ...args }, config);
  assert.equal(r.isError, undefined, r.content[0].text);
  return r.structuredContent;
}

test('a coverage stop names the skipped source without implying the first returning vendor supplied rank one', async t => {
  // Deliberately first in dispatch order, not fastest; Parallel and Keenable agree on another URL.
  const called = intercept(t, async key => {
    if (key === 'exa') await new Promise(resolve => setImmediate(resolve));
    return [source(key === 'exa' ? 'first-batch' : 'shared')];
  });
  const r = await search({ providers:['exa','parallel','keenable'], limit:2 });
  assert.deepEqual(called, ['exa','parallel','keenable']);
  assert.equal(r.vendor, 'Exa');
  assert.deepEqual(r.results[0].providers, ['parallel','keenable']);
  assert.deepEqual(r.skipped, ['firecrawl']);
  assert.deepEqual(r.skipReasons, {firecrawl:'candidate_sufficient'});
  assert.equal(r.dateFilter, undefined);
});

test('limit, gate and explicit selection have different scopes', async t => {
  const called = intercept(t, () => [source('only')]);
  const r = await search({providers:['exa'], maxProviders:2, limit:1});
  assert.deepEqual(called, ['exa']);
  assert.deepEqual(r.skipReasons, {parallel:'candidate_sufficient', firecrawl:'max_providers', keenable:'max_providers'});
  assert.deepEqual(Object.keys(r.skipReasons), r.skipped);
  const explicit = await search({ mode:'merge', providers:['exa','parallel'], maxProviders:1 });
  assert.deepEqual(explicit.skipped, ['parallel']);
  assert.deepEqual(explicit.skipReasons, {parallel:'max_providers'});
  const single = await search({mode:'single',providers:['exa']});
  assert.deepEqual(single.skipped, []);
  assert.equal(single.skipReasons, undefined);
});

test('a dispatch deadline or terminal request can stop fallback without calling it', async t => {
  let tick = 0, expire = true;
  t.mock.method(performance, 'now', () => tick);
  const called = intercept(t, key => {
    if (expire) tick = 1001;
    return key === 'parallel' ? new Response('malformed search', {status:400}) : [source('one')];
  });
  const timed = await search({providers:['exa'], limit:3}, {search:{timeoutMs:1000}});
  assert.deepEqual(called, ['exa']);
  assert.deepEqual(timed.skipReasons, {parallel:'deadline',firecrawl:'deadline',keenable:'deadline'});
  expire=false;
  const bad = await search({providers:['exa','parallel'],limit:3});
  assert.deepEqual(called.slice(1), ['exa','parallel']);
  assert.deepEqual(bad.skipReasons, {firecrawl:'terminal_provider_error',keenable:'terminal_provider_error'});
});

test('date window reports inspected source rows, not events deduced from prose or changes to a rolling page', async t => {
  const news=source('news','2026-12-01T12:00:00Z');
  const rolling={...source('rolling','2026-12-05'),title:'Cobalt ledger: rolling index'};
  const rows = [news, rolling, source('offset-in','2026-10-31T23:30:00-02:00'),
    source('offset-out','2026-11-01T00:30:00+02:00'), source('no-date'), source('invalid','not a date'),
    {...source('other','2026-12-01'),url:'https://outside.example.net/unrelated'}];
  const called = intercept(t, () => rows);
  const base={mode:'single',providers:['exa'],includeDomains:['example.org']};
  const r = await search({...base,since:'2026-11-01'});
  assert.deepEqual(called, ['exa']);
  assert.deepEqual(r.results.map(x=>x.url), [news.url,rolling.url,rows[2].url]);
  assert.equal(r.results[0].publishedAt,news.date);
  assert.ok(r.results[0].snippet.includes('September 28'));
  assert.equal(r.results[0].eventDate,undefined);
  assert.equal(r.results[1].updatedAt,undefined);
  assert.deepEqual(r.dateFilter, {since:'2026-11-01',basis:'provider_reported_publishedAt',
    updatedAt:'not_assessed',eventDate:'not_assessed',
    candidateRows:{considered:6,inWindow:3,outsideWindow:1,withoutUsableDate:2}});
  const old=await search({...base,until:'2026-10-31'});
  assert.deepEqual(old.results.map(x=>x.url), [rows[3].url]);
  assert.deepEqual(old.dateFilter.candidateRows, {considered:6,inWindow:1,outsideWindow:3,withoutUsableDate:2});
  assert.equal(old.dateFilter.since,undefined);
  assert.equal(old.dateFilter.until,'2026-10-31');
});

test('conflicting source dates survive filtering without turning an out-of-window batch into support', async t => {
  intercept(t, key => [source('shared',key==='exa' ? '2026-12-02' : '2026-09-28')]);
  const r=await search({mode:'merge',providers:['exa','parallel'],since:'2026-11-01'});
  assert.deepEqual(r.results[0].providers,['exa']);
  assert.equal(r.results[0].dateConflict,true);
  assert.deepEqual(r.results[0].publicationDates.map(x => [x.provider,x.date]), [['exa','2026-12-02'],['parallel','2026-09-28']]);
  assert.deepEqual(r.dateFilter.candidateRows,{considered:2,inWindow:1,outsideWindow:1,withoutUsableDate:0});
});

test('a pure URL makes no search provider request; first useful Lite result has its own stop', async t => {
  const url='https://example.org/news';
  const called=intercept(t, key=>key ? [source(key)] : new Response('<title>Notes</title><p>The notes record a particular event.</p>', {headers:{'content-type':'text/html'}}));
  const direct=await search({query:url});
  assert.deepEqual(called,[url]);
  assert.deepEqual(Object.keys(direct.skipReasons),direct.skipped);
  assert.ok(Object.values(direct.skipReasons).every(v=>v==='direct_url'));
  assert.equal(direct.vendor,undefined);
  const simple=await simpleSearch(query);
  assert.deepEqual(simple.skipReasons,{keenable:'first_results'});
});

test('a slower source in a dispatched wave can contribute the only qualifying result', async t => {
  let release;
  const pending = new Promise(resolve=>{release=resolve;});
  const called = intercept(t, async key => {
    if (key==='firecrawl') { await pending; return [source('unique','2026-12-01')]; }
    return [source('old','2026-09-28')];
  });
  let finished=false;
  const work = search({mode:'merge',providers:['exa','firecrawl'],since:'2026-11-01'}).then(r=>{finished=true;return r;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(called,['exa','firecrawl']); assert.equal(finished,false);
  release();
  const r=await work;
  assert.deepEqual(r.results.map(x=>x.url),[source('unique').url]);
  assert.equal(r.vendor,'Firecrawl');
  assert.deepEqual(r.dateFilter.candidateRows,{considered:2,inWindow:1,outsideWindow:1,withoutUsableDate:0});
});

test('the existing Auto timeout still cancels a stalled provider and returns its fallback within the caller budget', async t => {
  // Advance just the deadline timer, not the clocks used for provider measurement.
  const realTimer = setTimeout, configuredDeadlines = [];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    configuredDeadlines.push(ms);
    return realTimer(fn,Math.min(ms,15),...args);
  });
  const called=intercept(t, (key,_url,{signal})=>key==='firecrawl'
    ? new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    : [source('healthy')]);
  const r=await search({providers:['firecrawl'],maxProviders:2,limit:1},{search:{timeoutMs:12000}});
  assert.deepEqual(called,['firecrawl','exa']);
  assert.equal(configuredDeadlines[0],6500);
  assert.deepEqual(r.attempts.map(x=>[x.vendor,x.outcome,x.code]),
    [['Firecrawl','failed','TIMEOUT'],['Exa','results',undefined]]);
  assert.deepEqual(r.skipReasons,{parallel:'max_providers',keenable:'max_providers'});
});

test('extra diagnostics cannot displace a row or the existing coverage at a tight character or UTF-8 boundary', async t => {
  t.mock.method(performance,'now',()=>15);
  intercept(t,()=>[{...source('date','2026-12-02'),snippet:'十二月的报道回顾九月发布。'.repeat(30)}]);
  const args={providers:['exa'],maxProviders:1,since:'2026-11-01',limit:1};
  const wide=await search(args);
  const {dateFilter,skipReasons,...previous}=wide;
  const text=JSON.stringify(previous);
  assert.ok(dateFilter && skipReasons && !wide.continuation && text.length>=1000);
  for(const cap of [{maxOutputChars:text.length},{maxUtf8Bytes:Buffer.byteLength(text)}]){
    const result=await search({...args,...cap});
    assert.deepEqual(result,previous);
  }
});

test('a real Retry-After exclusion takes precedence over the max-provider cap', async t => {
  const called = intercept(t, key => key==='firecrawl' ? new Response('slow down',{status:429,headers:{'retry-after':'2'}}) : [source(key)]);
  const first = await callTool(def, {query,mode:'single',providers:['firecrawl']});
  assert.equal(first.isError,true);
  const r=await search({providers:['exa'],maxProviders:1,limit:1});
  assert.deepEqual(called,['firecrawl','exa']);
  assert.deepEqual(r.rateLimitedProviders,['firecrawl']);
  assert.deepEqual(r.skipReasons,{parallel:'max_providers',firecrawl:'retry_after',keenable:'max_providers'});
});

test('a UTC publication window excludes imprecise dates without changing the reported text', async t => {
  const admitted = ['2026-12-07', '2026-12-07T00:30:00Z', '2026-12-06T24:00:00.000Z',
    '2026-12-06 23:30:00 -0200', 'Mon, 07 Dec 2026 00:30:00 GMT',
    '2026-12-07 01:30:00 UTC', 'Mon, 07 Dec 2026 01:30:00 +0100',
    'Mon, 7 Dec 2026 00:30:00 GMT', '07 Dec 2026 00:30:00 +0000'];
  const outside = ['2026-12-07T00:30:00+08:00', '2026-12-07T24:00Z', 'Mon, 07 Dec 2026 00:30 +0100'];
  const unknown = ['2026-12', '2026-12-07T00:30:00', '2019-04-28 06:01:07',
    '2015-04-30T07:19:58', '2026-02-30T01:00Z', '2026-12-06T24:00:00.001Z',
    'Tue, 07 Dec 2026 00:30:00 GMT', '31 Apr 2026 00:30 +0000'];
  const dates = [...admitted, ...outside, ...unknown];
  intercept(t, () => dates.map((value, i) => source(String(i), value)));
  const options = { mode: 'single', providers: ['exa'], limit: dates.length };
  const d = await search({ ...options, since: '2026-12-07', until: '2026-12-07' });
  assert.deepEqual(d.results.map(row => row.publishedAt), admitted);
  assert.deepEqual(d.dateFilter.candidateRows, { considered: dates.length, inWindow: admitted.length,
    outsideWindow: outside.length, withoutUsableDate: unknown.length });
  const all = await search(options);
  assert.deepEqual(all.results.map(row => row.publishedAt), dates);
  assert.equal(all.dateFilter, undefined);
});

test('zoned publication clocks yield their UTC day across Gregorian and year boundaries', () => {
  for (const date of ['0000-01-01', '0099-12-31', '1900-02-28', '2000-02-29', '9999-12-31']) {
    const start = Date.parse(date + 'T00:00:00Z');
    for (const [clock, ms] of [['00:00', 0], ['23:59:59.999', 86_399_999], ['24:00', 86_400_000]])
      for (const [zone, minutes] of [['-23:59', -1439], ['Z', 0], ['+0001', 1], ['+14:00', 840]])
        assert.equal(publicationWindowDay(date + 'T' + clock + zone),
          Math.floor((start + ms - minutes * 60_000) / 86_400_000));
  }
  assert.equal(publicationWindowDay('Mon, 07 Dec 2026 00:30 +0100'), Date.parse('2026-12-06T00:00Z') / 86_400_000);
  assert.equal(publicationWindowDay('Tue, 1 Jul 2003 10:52:37 +0200'), Date.parse('2003-07-01T00:00Z') / 86_400_000);
  for (const date of ['1900-02-29', '2026-04-31T24:00Z', '2026-12-07T24:00:01Z', '2026-12-07T00:30+24:00',
    'Tue, 7 Dec 2026 00:30 GMT', '7 Dec 2026 00:30', '7 Xxx 2026 00:30 GMT', '7 Dec 2026 24:00 +0000'])
    assert.equal(publicationWindowDay(date), undefined);
});

test('Fast replaces a failed default source in route order, without widening healthy or empty searches', async t => {
  const compact = getTools('full').find(tool => tool.name === 'nue_mcp_search');
  let outcome = '429', failSecond = false;
  const called = intercept(t, key => {
    if (key === 'exa') {
      if (outcome === '429') return new Response('Too many requests', { status: 429 });
      if (outcome === 'wrapped') return Response.json({ result: { isError: true, content: [
        { type: 'text', text: 'web_search_exa error (429): rate limit' },
      ] } });
      if (outcome === 'empty') return [];
    }
    if (key === 'keenable' && failSecond) return new Response('unavailable', { status: 503 });
    return [source(key)];
  });
  const r = await search({}, { defaultPreset: 'fast' });
  assert.deepEqual(called.splice(0), ['exa','keenable']);
  assert.deepEqual(r.attempts.map(a => [a.vendor,a.outcome,a.code]), [
    ['Exa','failed','RATE_LIMIT'], ['Keenable','results',undefined],
  ]);
  assert.deepEqual(r.providerOutcomes, { withCandidates: 1, empty: 0, failed: 1 });
  assert.deepEqual(r.results[0].providers, ['keenable']);
  assert.equal(r.coverage.targetProviders, 1);
  outcome = 'wrapped'; failSecond = true;
  const next = await callTool(compact, { query, preset: 'fast' });
  assert.equal(next.isError, undefined, next.content[0].text);
  assert.deepEqual(called.splice(0), ['exa','keenable','parallel']);
  assert.equal(next.structuredContent.results[0].url, source('parallel').url);
  for (outcome of ['healthy','empty']) {
    const answer = await search({ preset: 'fast' });
    assert.deepEqual(called.splice(0), ['exa']);
    assert.equal(answer.results.length, outcome === 'empty' ? 0 : 1);
  }
});

test('Fast leaves explicit caps, selections, terminal errors and cancellation alone', async t => {
  let status = 429;
  let abort;
  const called = intercept(t, () => {
    abort?.abort();
    return new Response('refused', { status });
  });
  for (const [options, expected] of [
    [{ maxProviders: 1 }, ['exa']], [{ providers: ['exa'] }, ['exa']],
    [{ mode: 'single', providers: ['parallel'] }, ['parallel']],
    [{ mode: 'merge', providers: ['parallel','keenable'] }, ['parallel','keenable']],
  ]) {
    const r = await callTool(def, { query, preset: 'fast', ...options });
    assert.equal(r.isError, true);
    assert.deepEqual(called.splice(0), expected);
  }
  status = 400;
  const terminal = await callTool(def, { query, preset: 'fast' });
  assert.match(terminal.content[0].text, /^BAD_REQUEST:/u);
  assert.deepEqual(called.splice(0), ['exa']);
  abort = new AbortController();
  const cancelled = await callTool(def, { query, preset: 'fast' }, {}, abort.signal);
  assert.match(cancelled.content[0].text, /^ABORTED:/u);
  assert.deepEqual(called, ['exa']);
});

test('a backup cooled by a simultaneous search is skipped without a second request', async t => {
  // The shared cooldown from this sample ends before any following test.
  const now = Date.now() - 120_000;
  t.mock.method(Date, 'now', () => now);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const called = intercept(t, async key => {
    if (key === 'exa') { await hold; return new Response('busy', { status: 429 }); }
    if (key === 'keenable') return new Response('busy', { status: 429, headers: { 'retry-after': '45' } });
    return [source(key)];
  });
  const pending = search({ preset: 'fast' });
  assert.deepEqual(called, ['exa']);
  try {
    const concurrent = await callTool(def, { query, mode: 'single', providers: ['keenable'] });
    assert.match(concurrent.content[0].text, /^RATE_LIMIT:/u);
  } finally { release(); }
  const recovered = await pending;
  assert.deepEqual(called, ['exa','keenable','parallel']);
  assert.deepEqual(recovered.attempts.map(a => a.vendor), ['Exa','Parallel']);
  assert.equal(recovered.skipReasons.keenable, 'retry_after');
  assert.equal(recovered.results[0].url, source('parallel').url);
});

test('Fast substitutes within the remaining deadline and never re-queries a cooling source', async t => {
  let tick = 0, elapsed = 850, cacheThrottle = false;
  t.mock.method(performance, 'now', () => tick);
  const timers = [], realTimer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    timers.push(ms); return realTimer(fn, ms, ...rest);
  });
  const called = intercept(t, key => {
    if (key !== 'exa') return [source(key)];
    tick += elapsed;
    return new Response('busy', { status: 429, headers: cacheThrottle ? { 'retry-after': '10' } : {} });
  });
  const options = { query, preset: 'fast', timeoutMs: 1000 };
  await search(options);
  assert.deepEqual(called.splice(0), ['exa','keenable']);
  assert.deepEqual(timers.splice(0), [1000,150]);
  elapsed = 1000;
  const expired = await callTool(def, options);
  assert.equal(expired.isError, true);
  assert.deepEqual(called.splice(0), ['exa']);
  elapsed = 10; cacheThrottle = true;
  await search(options);
  assert.deepEqual(called.splice(0), ['exa','keenable']);
  const subsequent = await search(options);
  assert.deepEqual(called, ['keenable']);
  assert.equal(subsequent.skipReasons.exa, 'retry_after');
});
