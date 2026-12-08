import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { webFetch } from '../lib/fetch.mjs';

const article = 'A verified account of a public subject with useful independent details. '.repeat(12);
const healthyExa = () => Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: article }] } });
const limited = (body = 'Quota exceeded') => new Response(body, { status: 429, headers: { 'retry-after': '10' } });
const gate = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

let nextClock = Date.now();
function fixture(t) {
  let now = (nextClock += 100000), calls = 0, n = 0, exa = async () => healthyExa();
  const prefix = now.toString(36);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('https://mcp.exa.ai')) {
      calls++;
      return exa(options.signal);
    }
    if (String(url).startsWith('https://r.jina.ai')) return new Response(article);
    return new Response('unavailable', { status: 503 });
  });
  return { read: (options, signal) => webFetch('https://r' + prefix + '-' + (++n) + '.example.org/page', options, signal),
    get calls() { return calls; }, after: ms => { now += ms; }, use: f => { exa = f; } };
}

test('a single recovery probe prevents repeated 429s while healthy reads stay parallel', async t => {
  const f = fixture(t);
  const hold = gate();
  f.use(() => hold.promise.then(healthyExa));
  const first = [f.read(), f.read(), f.read()];
  await nextTurn();
  assert.equal(f.calls, 3, 'healthy Exa reads at independent URLs are concurrent');
  hold.resolve();
  assert.ok((await Promise.all(first)).every(x => x.extractor === 'exa'));

  f.use(async () => limited());
  assert.equal((await f.read()).extractor, 'jina');
  assert.equal(f.calls, 4);
  await f.read(); // still cooling
  assert.equal(f.calls, 4);
  f.after(10001);

  const probe = gate();
  f.use(() => probe.promise.then(() => limited()));
  const wave = [f.read(), f.read(), f.read()];
  await nextTurn();
  const beforeResume = f.calls;
  probe.resolve();
  const results = await Promise.all(wave);
  assert.equal(beforeResume - 4, 1, 'one independent URL checks whether the upstream has recovered');
  assert.ok(results.every(r => r.extractor === 'jina'));
  assert.equal(results.filter(r => r.attempts.some(a => a.extractor === 'exa' && a.skipped)).length, 2);
  assert.equal((await f.read()).extractor,'jina'); // failed probe renewed the cooldown
  assert.equal(f.calls, 5);

  f.use(async () => healthyExa());
  assert.equal((await f.read({reader:'exa'})).extractor, 'exa'); // user may force Exa even in cooldown
  f.after(10001);
  assert.equal((await f.read()).extractor,'exa'); // recovery confirmed
  const more = gate();
  f.use(() => more.promise.then(healthyExa));
  const before = f.calls;
  const normal = [f.read(),f.read(),f.read()];
  await nextTurn();
  const reached = f.calls - before;
  more.resolve();
  await Promise.all(normal);
  assert.equal(reached, 3, 'healthy throughput is restored immediately');
});

test('an aborted recovery probe releases admission, without committing a successful recovery', async t => {
  const f = fixture(t);
  f.use(async () => limited());
  await f.read();
  f.after(10001);
  const entered = gate();
  f.use(signal => new Promise((_, reject) => {
    entered.resolve();
    signal.addEventListener('abort', () => reject(signal.reason), {once:true});
  }));
  const caller = new AbortController();
  const probe = f.read({}, caller.signal);
  await entered.promise;
  assert.ok((await f.read()).attempts.some(a => a.extractor === 'exa' && a.skipped));
  caller.abort();
  await assert.rejects(probe, {code:'ABORTED'});
  f.use(async () => healthyExa());
  assert.equal((await f.read()).extractor, 'exa');
  assert.equal(f.calls, 3);
});

test('known rate limit falls back before the slow error body finishes; explicit reads keep its detail', async t => {
  const f = fixture(t);
  const headers = gate();
  let bodyController, cancelled = false;
  f.use(async () => {
    headers.resolve();
    return limited(new ReadableStream({start(c) { bodyController = c; }, cancel() { cancelled = true; }}));
  });
  let firstFinished = false;
  const first = f.read().then(result => { firstFinished = true; return result; });
  await headers.promise;
  await nextTurn();
  const firstBeforeBody = firstFinished;
  const cancelledBeforeBody = cancelled;
  f.use(async () => limited('Please wait for more capacity'));
  const second = await f.read();
  if (!cancelled) bodyController.close(); // clean up even on the old implementation
  await first;
  assert.equal(firstBeforeBody, true, 'the fallback is independent of the rate-limit body');
  assert.equal(cancelledBeforeBody, true, 'unused body is released');
  assert.equal(f.calls, 1, 'the next unrelated URL does not call the known-limited reader');
  assert.ok(second.attempts.some(a => a.extractor === 'exa' && a.skipped));
  await assert.rejects(f.read({reader:'exa'}), e => e.attempts.some(a => a.reason.includes('Please wait for more capacity')));
  f.after(20000); // leave the module healthy for later cases
  f.use(async () => healthyExa());
  await f.read();
});

test('a missing Retry-After retains the diagnostic and admits the next request', async t => {
  const f = fixture(t);
  f.use(async () => new Response('no retry policy', {status:429}));
  const first = await f.read();
  assert.ok(first.attempts.some(a => a.extractor === 'exa' && a.reason.includes('no retry policy')));
  f.use(async () => healthyExa());
  assert.equal((await f.read()).extractor, 'exa');
  assert.equal(f.calls, 2);
});

test('a concurrent explicit throttle takes precedence over an already running successful recovery probe', async t => {
  const f = fixture(t);
  f.use(async () => limited());
  await f.read();
  f.after(10001);
  const started = gate(), finish = gate();
  f.use(async () => { started.resolve(); await finish.promise; return healthyExa(); });
  const probe = f.read();
  await started.promise;
  f.use(async () => limited());
  await assert.rejects(f.read({reader:'exa'}), e => e.attempts.some(a => a.code === 'RATE_LIMIT'));
  finish.resolve();
  assert.equal((await probe).extractor, 'exa');
  assert.ok((await f.read()).attempts.some(a => a.extractor === 'exa' && a.skipped));
  assert.equal(f.calls, 3);
});
