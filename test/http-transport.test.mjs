import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHandler, startHttpServer } from '../lib/http.mjs';
import worker from '../src/worker.mjs';

const token = 'http-transport-fixture-token';
const workerUrl = 'https://worker.example.org/mcp';
const workerEnv = { NUE_TOOLSET: 'lite', MCP_AUTH_TOKEN: token };
const rpcAccept = 'application/json, text/event-stream';

function trackIntervals(t) {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const active = new Set();
  let created = 0;
  globalThis.setInterval = (...args) => {
    const id = origSet(...args);
    created++;
    active.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    active.delete(id);
    return origClear(id);
  };
  t.after(() => {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
    for (const id of active) origClear(id);
  });
  return { active, created: () => created };
}

async function pollUntil(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(10);
  }
  return predicate();
}

function makeSyntheticRequest({ method = 'POST', url = '/mcp', headers = {}, body = '' } = {}) {
  const stream = Readable.from(body ? [Buffer.from(body)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeSyntheticResponse({ backpressure = false, destroyed = false } = {}) {
  const res = new EventEmitter();
  res.statusCode = undefined;
  res.headers = {};
  res.headersSent = false;
  res.flushed = false;
  res.destroyed = destroyed;
  res.writableEnded = false;
  res.writableFinished = false;
  res.chunks = [];
  res.endCalls = 0;
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    res.headersSent = true;
    return res;
  };
  res.flushHeaders = () => {
    res.flushed = true;
  };
  let backpressureApplied = false;
  res.write = (chunk) => {
    res.chunks.push(Buffer.from(chunk));
    if (backpressure && !backpressureApplied) {
      backpressureApplied = true;
      res.emit('backpressure');
      return false;
    }
    return true;
  };
  res.end = (chunk) => {
    res.endCalls++;
    if (chunk !== undefined) res.chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.writableFinished = true;
    res.emit('finish');
    res.emit('close');
    return res;
  };
  return res;
}

test('SDK Streamable HTTP sessions leave zero leaked SSE keep-alive timers', async t => {
  const timers = trackIntervals(t);
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  for (let i = 0; i < 3; i++) {
    const client = new Client({ name: 'timer-audit', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { authorization: 'Bearer ' + token } },
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.length > 0);
    } finally {
      await client.close();
    }
  }

  assert.ok(timers.created() > 0, 'expected SDK SSE responses to arm keep-alive timers');
  assert.equal(timers.active.size, 0, 'all SSE keep-alive timers must be cleared on session close');
});

test('stateless /mcp rejects non-POST with 405 matching Worker parity and no timers', async t => {
  const timers = trackIntervals(t);
  const service = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    allowedOrigins: ['https://allowed.example'],
  });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  for (const method of ['GET', 'DELETE', 'PUT']) {
    const headers = {
      authorization: 'Bearer ' + token,
      accept: rpcAccept,
      origin: 'https://allowed.example',
    };
    const [nodeRes, workerRes] = await Promise.all([
      fetch(service.url, { method, headers }),
      worker.fetch(new Request(workerUrl, { method, headers }), {
        ...workerEnv,
        ALLOWED_ORIGINS: 'https://allowed.example',
      }),
    ]);
    assert.equal(nodeRes.status, 405, `Node ${method} /mcp status`);
    assert.equal(workerRes.status, 405, `Worker ${method} /mcp status`);
    assert.equal(nodeRes.headers.get('allow'), 'POST');
    assert.equal(workerRes.headers.get('allow'), 'POST');
    assert.deepEqual(await nodeRes.json(), { error: 'POST only' });
    assert.deepEqual(await workerRes.json(), { error: 'POST only' });
  }
  assert.equal(timers.created(), 0, 'non-POST requests must not construct an SSE transport');

  const unauth = await fetch(service.url, { method: 'GET' });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');

  const badOrigin = await fetch(service.url, {
    method: 'GET',
    headers: { authorization: 'Bearer ' + token, origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(await badOrigin.json(), { error: 'origin not allowed' });
});

test('Node rejects unsupported MCP versions before the stateless method check', async t => {
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  for (const method of ['GET', 'DELETE']) {
    const headers = {
      authorization: 'Bearer ' + token,
      accept: rpcAccept,
      'mcp-protocol-version': '2099-01-01',
    };
    const invalid = await fetch(service.url, { method, headers });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, -32000);
    headers['mcp-protocol-version'] = '2025-11-25';
    const supported = await fetch(service.url, { method, headers });
    assert.equal(supported.status, 405);
    assert.equal(supported.headers.get('allow'), 'POST');
    await supported.text();
  }
});

test('POST /mcp flushes SSE headers immediately before a slow tool completes', async t => {
  const targetUrl = 'https://slow-flush.example.test/page';
  let releaseUpstream;
  let markUpstreamStarted;
  const upstreamStarted = new Promise((resolve) => { markUpstreamStarted = resolve; });
  let upstreamResolved = false;
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input) === targetUrl) {
      return new Promise((resolve) => {
        releaseUpstream = () => {
          upstreamResolved = true;
          resolve(new Response('flushed-body-sentinel', { headers: { 'content-type': 'text/plain' } }));
        };
        markUpstreamStarted();
      });
    }
    return origFetch(input, init);
  });
  t.after(() => releaseUpstream?.());

  const service = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    fetch: { publicOnly: false },
  });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'nue_mcp_fetch', arguments: { url: targetUrl } },
  });

  const { res } = await new Promise((resolve, reject) => {
    const req = http.request(service.url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: rpcAccept,
        'content-length': Buffer.byteLength(body),
      },
    }, (response) => resolve({ req, res: response }));
    req.on('error', reject);
    req.end(body);
  });

  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /^text\/event-stream/i);
  assert.equal(upstreamResolved, false, 'SSE headers must flush before the tool finishes');

  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });

  await upstreamStarted;
  assert.equal(upstreamResolved, false);
  releaseUpstream();
  const payload = await finished;
  assert.match(payload, /flushed-body-sentinel/);
});

test('POST /mcp client disconnect clears SSE keep-alive immediately even when tool ignores abort', async t => {
  const timers = trackIntervals(t);
  const targetUrl = 'https://hang-disconnect.example.test/page';
  let releaseUpstream;
  let markUpstreamStarted;
  const upstreamStarted = new Promise((resolve) => { markUpstreamStarted = resolve; });
  let signalAborted = false;
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount++; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input) === targetUrl) {
      if (init?.signal?.aborted) signalAborted = true;
      else init?.signal?.addEventListener('abort', () => { signalAborted = true; }, { once: true });
      return new Promise((resolve) => {
        releaseUpstream = () => resolve(new Response('late-body', { headers: { 'content-type': 'text/plain' } }));
        markUpstreamStarted();
      });
    }
    return origFetch(input, init);
  });
  t.after(() => releaseUpstream?.());

  const service = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    fetch: { publicOnly: false },
  });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'nue_mcp_fetch', arguments: { url: targetUrl } },
  });

  const { req, res } = await new Promise((resolve, reject) => {
    const request = http.request(service.url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: rpcAccept,
        'content-length': Buffer.byteLength(body),
      },
    }, (response) => resolve({ req: request, res: response }));
    request.on('error', reject);
    request.end(body);
  });

  assert.equal(res.statusCode, 200);
  await upstreamStarted;
  assert.equal(timers.active.size, 1, 'SSE keep-alive timer should be active while stream is open');

  req.destroy();
  const cleaned = await pollUntil(() => timers.active.size === 0 && signalAborted, 1000);
  assert.equal(cleaned, true, 'disconnect must clear SSE timer and abort tool signal before upstream resolves');
  assert.equal(timers.active.size, 0);

  releaseUpstream();
  await delay(30);
  assert.equal(unhandledCount, 0, 'late upstream completion after disconnect must not raise unhandledRejection');
});

test('Bearer auth uses RFC 9110 case-insensitive scheme matching on Node and Worker', async t => {
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const sendBoth = (authorization) => {
    const headers = {
      'content-type': 'application/json',
      accept: rpcAccept,
      ...(authorization !== undefined ? { authorization } : {}),
    };
    return Promise.all([
      fetch(service.url, { method: 'POST', headers, body: pingBody }),
      worker.fetch(new Request(workerUrl, { method: 'POST', headers, body: pingBody }), workerEnv),
    ]);
  };

  for (const valid of ['Bearer ' + token, 'bearer ' + token, 'BEARER   ' + token, 'Bearer\t' + token]) {
    const [nodeRes, workerRes] = await sendBoth(valid);
    assert.equal(nodeRes.status, 200, `Node should accept "${valid}"`);
    assert.equal(workerRes.status, 200, `Worker should accept "${valid}"`);
    await nodeRes.text();
    await workerRes.text();
  }

  for (const invalid of [undefined, 'Basic ' + token, 'Bearer ', 'Bearer   ', 'Bearer ' + token + ' extra', 'Bearer wrong', 'Bearer' + token]) {
    const [nodeRes, workerRes] = await sendBoth(invalid);
    assert.equal(nodeRes.status, 401, `Node should reject "${String(invalid)}"`);
    assert.equal(workerRes.status, 401, `Worker should reject "${String(invalid)}"`);
    assert.equal(nodeRes.headers.get('www-authenticate'), 'Bearer');
    assert.deepEqual(await nodeRes.json(), { error: 'unauthorized' });
    await workerRes.text();
  }

  const openService = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: '' });
  t.after(() => new Promise((resolve, reject) => openService.server.close(error => error ? reject(error) : resolve())));
  const openRes = await fetch(openService.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: rpcAccept },
    body: pingBody,
  });
  assert.equal(openRes.status, 200);
  await openRes.text();
});

test('malformed Host headers return 400 while valid IPv6 Host headers succeed', async t => {
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));

  const rawResp = await new Promise((resolve, reject) => {
    const sock = net.connect(service.port, '127.0.0.1', () => {
      sock.write(
        'POST /mcp HTTP/1.1\r\n' +
        'Host: evil.example/path\r\n' +
        `Authorization: Bearer ${token}\r\n` +
        'Content-Type: application/json\r\n' +
        'Content-Length: 2\r\n' +
        'Connection: close\r\n\r\n{}',
      );
    });
    let data = '';
    sock.on('data', (chunk) => { data += chunk; });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
  assert.match(rawResp, /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.match(rawResp, /\{"error":"invalid host header"\}/);

  const handler = createHandler({ authToken: token });
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  for (const badHost of ['evil.example\\path', 'user:pass@example.com', 'bad host', '', 'example.com:notaport']) {
    const req = makeSyntheticRequest({
      headers: {
        host: badHost,
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: rpcAccept,
      },
      body: pingBody,
    });
    const res = makeSyntheticResponse();
    await handler(req, res);
    assert.equal(res.statusCode, 400, `expected 400 for Host "${badHost}"`);
    assert.deepEqual(JSON.parse(Buffer.concat(res.chunks).toString('utf8')), { error: 'invalid host header' });
  }

  const ipv6Req = makeSyntheticRequest({
    headers: {
      host: '[::1]:8787',
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: rpcAccept,
    },
    body: pingBody,
  });
  const ipv6Res = makeSyntheticResponse();
  await handler(ipv6Req, ipv6Res);
  assert.equal(ipv6Res.statusCode, 200);
});

test('response writer handles backpressure, disconnect during drain, and destroyed targets', async t => {
  const timers = trackIntervals(t);
  const handler = createHandler({ authToken: token });
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' });
  const headers = {
    host: '127.0.0.1:8787',
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    accept: rpcAccept,
  };

  // Case A: backpressure pauses writing until 'drain' fires, then completes cleanly.
  const drainRes = makeSyntheticResponse({ backpressure: true });
  const backpressureHit = new Promise((resolve) => drainRes.once('backpressure', resolve));
  const drainDone = handler(makeSyntheticRequest({ headers, body: pingBody }), drainRes);
  await backpressureHit;
  assert.equal(drainRes.flushed, true, 'SSE response headers must be flushed');
  assert.equal(drainRes.writableEnded, false, 'response must wait for drain before ending');
  drainRes.emit('drain');
  await drainDone;
  assert.equal(drainRes.statusCode, 200);
  assert.equal(drainRes.writableEnded, true);
  assert.match(Buffer.concat(drainRes.chunks).toString('utf8'), /"id":9/);
  assert.equal(timers.active.size, 0);

  // Case B: client disconnects while blocked on drain; handler exits cleanly without calling end().
  const closedDuringDrainRes = makeSyntheticResponse({ backpressure: true });
  const bpHit2 = new Promise((resolve) => closedDuringDrainRes.once('backpressure', resolve));
  const closedDone = handler(makeSyntheticRequest({ headers, body: pingBody }), closedDuringDrainRes);
  await bpHit2;
  closedDuringDrainRes.destroyed = true;
  closedDuringDrainRes.emit('close');
  await closedDone;
  assert.equal(closedDuringDrainRes.endCalls, 0, 'must not call end() on a destroyed response');
  assert.equal(timers.active.size, 0);

  // A write error is terminal even before the socket reports itself destroyed.
  const failedRes = makeSyntheticResponse({ backpressure: true });
  const blocked = new Promise(resolve => failedRes.once('backpressure', resolve));
  const body = JSON.stringify([1, 2].map(id => ({ jsonrpc: '2.0', id, method: 'ping' })));
  const failedDone = handler(makeSyntheticRequest({ headers, body }), failedRes);
  await blocked;
  failedRes.emit('error', new Error('write failed'));
  await failedDone;
  assert.equal(failedRes.chunks.length, 1, 'must not write another frame after error');
  assert.equal(failedRes.listenerCount('error'), 0);
  assert.equal(failedRes.listenerCount('drain'), 0);
  assert.equal(timers.active.size, 0);

  // Case C: response is already destroyed before writeWebResponse starts.
  const destroyedRes = makeSyntheticResponse({ destroyed: true });
  await handler(makeSyntheticRequest({ headers, body: pingBody }), destroyedRes);
  assert.equal(destroyedRes.headersSent, false);
  assert.equal(destroyedRes.endCalls, 0);
  assert.equal(timers.active.size, 0);
});
