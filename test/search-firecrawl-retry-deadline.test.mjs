import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { VendorError } from '../lib/util.mjs';

const full = getTools('full');
const advanced = full.find(t => t.name === 'nue_mcp_search_web');
const adaptive = full.find(t => t.name === 'nue_mcp_search');
const url = 'https://www.w3.org/TR/css-overflow-3/';
const firecrawl = 'https://api.firecrawl.dev/v2/search';
const exa = 'https://mcp.exa.ai/mcp';
const args = { query: 'CSS overflow clip edge', mode: 'auto', providers: ['exa', 'firecrawl'],
  maxProviders: 2, limit: 1, timeoutMs: 1000, since: '2025-10-07', until: '2025-10-07' };
let wallClock = Date.parse('2026-12-09T04:00:00.000Z');

function setup(t) {
  wallClock += 3600000; // Isolate the module's shared anonymous cooldown between cases.
  let now = wallClock, tick = 0, bodyClockAdvance = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => tick);
  const realTimer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (f, delay, ...rest) => realTimer(() => {
    tick = Math.max(tick, delay);
    now += bodyClockAdvance;
    f(...rest);
  }, Math.min(delay, 14)));
  const trace = [];
  let options = { retry: '120', status: 429 };
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    if (target === exa) {
      trace.push('exa');
      return Response.json({ result: { structuredContent: { results: [{ url, title: 'CSS Overflow Module Level 3',
        text: 'The CSS overflow clip edge defines where overflowing content is clipped.', publishedDate: '2025-10-07' }] } } });
    }
    assert.equal(target, options.endpoint ?? firecrawl);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    trace.push('firecrawl');
    const headers = options.retry === undefined ? {} : { 'retry-after': options.retry };
    if (options.mode === 'fast')
      return Response.json({ message: 'anonymous bucket fixture exhausted' }, { status: options.status, headers });
    const body = new ReadableStream({ start(controller) {
      if (options.upstreamError) { controller.error(options.upstreamError); return; }
      init.signal.addEventListener('abort', () => {
        trace.push('body-aborted');
        controller.error(init.signal.reason);
      }, { once: true });
    } });
    const response = new Response(body, { status: options.status, headers });
    if (options.redirected) Object.defineProperty(response, 'redirected', { value: true });
    return response;
  });
  return {
    advanced: (override = {}, config = {}, signal) => {
      tick = 0;
      return callTool(advanced, { ...args, ...override }, config, signal);
    },
    adaptive: () => {
      tick = 0;
      return callTool(adaptive, { query: args.query, providers: args.providers, limit: 1 }, { search: { timeoutMs: 1000, maxProviders: 2 } });
    },
    set: next => { options = { ...options, ...next }; },
    now: () => now,
    jump: ms => { now += ms; },
    advanceDuringBodyDeadline: ms => { bodyClockAdvance = ms; },
    trace,
  };
}
const output = r => { assert.equal(r.isError, undefined, r.content[0].text); return r.structuredContent; };
const fc = r => output(r).attempts.find(a => a.vendor === 'Firecrawl');

test('a real 429 with a future wait survives the body deadline and cools only until receipt plus delay', async t => {
  const fx = setup(t);
  const first = await fx.advanced({ maxProviders: 3 });
  assert.deepEqual(fx.trace, ['exa', 'firecrawl', 'body-aborted']); // No earlier third dispatch.
  assert.equal(fc(first).code, 'RATE_LIMIT');
  assert.equal(fc(first).reason, 'Retry-After; body timeout');
  const { code, reason } = fc(first);
  const shortestOld = { code: 'TIMEOUT', reason: 'Firecrawl timed out after 1ms' };
  assert.ok(Buffer.byteLength(JSON.stringify({ code, reason })) <= Buffer.byteLength(JSON.stringify(shortestOld)),
    'the more accurate attempt must not grow even when the old deadline was 1ms');
  assert.equal(fc(first).elapsedMs, 1000);
  assert.deepEqual(output(first).dateFilter.candidateRows, { considered: 1, inWindow: 1, outsideWindow: 0, withoutUsableDate: 0 });
  assert.equal(output(first).results[0].url, url);
  fx.jump(119999);
  const during = output(await fx.advanced());
  assert.deepEqual(during.attempts.map(a => a.vendor), ['Exa']);
  assert.deepEqual(during.rateLimitedProviders, ['firecrawl']);
  assert.equal(during.skipReasons.firecrawl, 'retry_after');
  fx.jump(1);
  const after = await fx.advanced();
  assert.equal(fc(after).code, 'RATE_LIMIT');
  assert.deepEqual(fx.trace, ['exa', 'firecrawl', 'body-aborted', 'exa', 'exa', 'firecrawl', 'body-aborted']);
});

test('ready error text still reports the provider detail; a valid canonical HTTP date also survives a stall', async t => {
  const fx = setup(t);
  fx.set({ mode: 'fast' });
  const first = await fx.advanced();
  assert.equal(fc(first).code, 'RATE_LIMIT');
  assert.match(fc(first).reason, /anonymous bucket fixture exhausted/u);
  assert.deepEqual(fx.trace, ['exa', 'firecrawl']);
  fx.jump(120000);
  fx.set({ mode: 'slow', retry: new Date(fx.now() + 30000).toUTCString() });
  assert.equal(fc(await fx.advanced()).code, 'RATE_LIMIT');
  fx.jump(29999);
  assert.equal(output(await fx.advanced()).skipReasons.firecrawl, 'retry_after');
});

test('unconfirmed, missing, expired or non-429 headers do not convert a body deadline', async t => {
  const fx = setup(t);
  const validDate = new Date(fx.now() + 60000).toUTCString();
  const badWeekday = (validDate.startsWith('Sat') ? 'Fri' : 'Sat') + validDate.slice(3);
  assert.ok(Number.isFinite(Date.parse(badWeekday)));
  for (const [status,retry] of [[429,undefined],[429,'0'],[429,'120, 121'],[429,'tomorrow'],[429,badWeekday],
    [429,new Date(fx.now()-1).toUTCString()],[200,'120'],[503,'120']]) {
    fx.set({ status,retry });
    assert.equal(fc(await fx.advanced()).code, 'TIMEOUT', `${status}: ${retry}`);
  }
  fx.set({ status: 429, retry: '120', redirected: true });
  assert.equal(fc(await fx.advanced()).code, 'TIMEOUT');
  fx.set({ status: 429, retry: '1', redirected: false });
  fx.advanceDuringBodyDeadline(1500);
  assert.equal(fc(await fx.advanced()).code, 'TIMEOUT');
  assert.equal(fx.trace.filter(x => x === 'firecrawl').length, 10);
});

test('single, merge, configured endpoints and Full Adaptive keep their previous wait behavior', async t => {
  const fx = setup(t);
  const single = await fx.advanced({ mode: 'single', providers: ['firecrawl'] });
  assert.equal(single.isError, true);
  assert.match(single.content[0].text, /^TIMEOUT:/u);
  assert.equal(fc(await fx.advanced({ mode: 'merge' })).code, 'TIMEOUT');
  assert.equal(fc(await fx.advanced({}, { search: { endpoints: { firecrawl: 'https://api.firecrawl.dev' } } })).code, 'TIMEOUT');
  fx.set({ endpoint:'https://configured.example.org/v2/search' });
  assert.equal(fc(await fx.advanced({}, { search: { endpoints: { firecrawl: 'https://configured.example.org' } } })).code, 'TIMEOUT');
  fx.set({ endpoint: firecrawl });
  assert.equal(fc(await fx.advanced({}, { search: { endpoints: {} } })).code, 'TIMEOUT');
  assert.equal(output(await fx.adaptive()).results[0].url, url);
  assert.equal(fc(await fx.advanced()).code, 'RATE_LIMIT');
  assert.equal(fx.trace.filter(x => x === 'firecrawl').length, 7);
});

test('caller cancellation and upstream stream failures are not reported as the local header recovery', async t => {
  const fx = setup(t);
  const signal = new AbortController();
  const pending = fx.advanced({}, {}, signal.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fx.trace, ['exa', 'firecrawl']);
  signal.abort();
  const aborted = await pending;
  assert.equal(aborted.isError, true);
  assert.match(aborted.content[0].text, /^ABORTED:/u);
  fx.set({ upstreamError: new Error('upstream read fixture disconnected') });
  assert.equal(fc(await fx.advanced()).code, 'NETWORK');
  fx.set({ upstreamError: new VendorError('upstream test timeout before local timer', { code:'TIMEOUT' }) });
  assert.equal(fc(await fx.advanced()).code, 'TIMEOUT');
  fx.set({ upstreamError: undefined });
  assert.equal(fc(await fx.advanced()).code, 'RATE_LIMIT');
  assert.equal(fx.trace.filter(x => x === 'firecrawl').length, 4);
});
