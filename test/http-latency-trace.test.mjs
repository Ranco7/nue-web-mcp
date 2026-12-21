import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createStubServer } from 'node:http';
import { startHttpServer } from '../lib/http.mjs';

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function parseSseJsonRpc(body) {
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .map((payload) => JSON.parse(payload));
}

async function startLocalStub(t) {
  const server = createStubServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Slow</title><p>Slow local stub content.</p>');
      }, 120);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeServer(server));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('HTTP 406/400 SDK rejections report rpcStatus=http_error without altering responses', async (t) => {
  const prevEnv = process.env.NUE_TRACE;
  delete process.env.NUE_TRACE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.NUE_TRACE;
    else process.env.NUE_TRACE = prevEnv;
  });

  const traces = [];
  const off = await startHttpServer({ host: '127.0.0.1', port: 0, toolset: 'full', authToken: '' });
  const on = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    toolset: 'full',
    authToken: '',
    onTrace: (record) => traces.push(record),
  });
  t.after(() => Promise.all([closeServer(off.server), closeServer(on.server)]));

  // 1) Missing Accept: text/event-stream -> 406
  const initBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'local-test', version: '0' } },
  });
  const [res406Off, res406On] = await Promise.all([
    fetch(off.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: initBody }),
    fetch(on.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: initBody }),
  ]);
  assert.equal(res406Off.status, 406);
  assert.equal(res406On.status, 406);
  assert.equal(await res406On.text(), await res406Off.text());

  assert.equal(traces.length, 1);
  assert.equal(traces[0].status, 406);
  assert.equal(traces[0].rpcStatus, 'http_error');
  assert.equal(traces[0].aborted, false);
  assert.equal(typeof traces[0].totalMs, 'number');
  assert.equal(traces[0].tool, undefined);
  assert.equal(traces[0].toolResultQueuedMs, undefined);

  // 2) Malformed JSON -> 400
  const badBody = '{bad-json-secret-token';
  const [res400Off, res400On] = await Promise.all([
    fetch(off.url, { method: 'POST', headers: MCP_HEADERS, body: badBody }),
    fetch(on.url, { method: 'POST', headers: MCP_HEADERS, body: badBody }),
  ]);
  assert.equal(res400Off.status, 400);
  assert.equal(res400On.status, 400);
  assert.equal(await res400On.text(), await res400Off.text());

  assert.equal(traces.length, 2);
  assert.equal(traces[1].status, 400);
  assert.equal(traces[1].rpcStatus, 'http_error');
  assert.equal(traces[1].aborted, false);
  assert.doesNotMatch(JSON.stringify(traces[1]), /bad-json-secret-token/);

  // 3) Precise RPC error on HTTP 200 stays rpc_error (not overwritten)
  const resRpcErr = await fetch(on.url, {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown/method', params: {} }),
  });
  assert.equal(resRpcErr.status, 200);
  await resRpcErr.text();

  assert.equal(traces.length, 3);
  assert.equal(traces[2].status, 200);
  assert.equal(traces[2].rpcStatus, 'rpc_error');
  assert.equal(traces[2].rpcErrorCode, -32601);
  assert.equal(traces[2].method, 'other');
});

test('JSON-RPC batch keeps HTTP 200 + both IDs and emits one isolated request-level trace', async (t) => {
  const prevEnv = process.env.NUE_TRACE;
  delete process.env.NUE_TRACE;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.NUE_TRACE;
    else process.env.NUE_TRACE = prevEnv;
  });

  const stubBase = await startLocalStub(t);
  const traces = [];
  const off = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    toolset: 'full',
    authToken: '',
    fetch: { publicOnly: false },
  });
  const on = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    toolset: 'full',
    authToken: '',
    fetch: { publicOnly: false },
    onTrace: (record) => traces.push(record),
  });
  t.after(() => Promise.all([closeServer(off.server), closeServer(on.server)]));

  const batchBody = JSON.stringify([
    {
      jsonrpc: '2.0',
      id: 'batch-slow-id',
      method: 'tools/call',
      params: { name: 'nue_mcp_fetch', arguments: { url: `${stubBase}/slow`, reader: 'direct' } },
    },
    {
      jsonrpc: '2.0',
      id: 'batch-fast-id',
      method: 'tools/call',
      params: { name: 'nue_mcp_fetch', arguments: { url: `${stubBase}/fast-404`, reader: 'direct' } },
    },
  ]);

  const [resOff, resOn] = await Promise.all([
    fetch(off.url, { method: 'POST', headers: MCP_HEADERS, body: batchBody }),
    fetch(on.url, { method: 'POST', headers: MCP_HEADERS, body: batchBody }),
  ]);
  assert.equal(resOff.status, 200);
  assert.equal(resOn.status, 200);

  const msgsOff = parseSseJsonRpc(await resOff.text());
  const msgsOn = parseSseJsonRpc(await resOn.text());
  assert.deepEqual(
    msgsOn.map((m) => m.id).sort(),
    ['batch-fast-id', 'batch-slow-id'],
  );
  assert.equal(msgsOn.length, msgsOff.length);
  const byId = new Map(msgsOn.map((m) => [m.id, m]));
  assert.notEqual(byId.get('batch-slow-id').result?.isError, true);
  assert.match(byId.get('batch-slow-id').result?.structuredContent?.text ?? '', /Slow local stub content/);
  assert.equal(byId.get('batch-fast-id').result?.isError, true);

  assert.equal(traces.length, 1);
  const rec = traces[0];
  assert.equal(rec.status, 200);
  assert.equal(rec.batched, true);
  assert.equal(rec.batchSize, 2);
  assert.equal(rec.rpcStatus, 'batched');
  assert.equal(rec.aborted, false);
  assert.ok(rec.totalMs >= 100, `expected totalMs >= 100, got ${rec.totalMs}`);
  assert.equal(typeof rec.decodeMs, 'number');

  for (const forbidden of [
    'method', 'tool', 'runMs', 'packMs', 'commitMs', 'archived',
    'resultCount', 'cache', 'attempts', 'toolResultQueuedMs', 'rpcResultQueuedMs',
    'errorCode', 'rpcErrorCode',
  ]) {
    assert.equal(Object.hasOwn(rec, forbidden), false, `batch trace must omit ${forbidden}`);
  }
  const serialized = JSON.stringify(rec);
  assert.doesNotMatch(serialized, /127\.0\.0\.1|batch-slow-id|batch-fast-id|Slow local stub/);
});
