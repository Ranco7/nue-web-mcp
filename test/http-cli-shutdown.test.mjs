import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get, request } from 'node:http';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('HTTP CLI drains an accepted MCP request and refuses new connections on shutdown',
  { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/http.mjs', import.meta.url))], {
      env: { HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    t.after(() => child.kill('SIGKILL'));
    const exited = once(child, 'exit');
    const log = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
    const url = (await log.next()).value.match(/http:\/\/[^\s]+/u)[0];
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', connection: 'close' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const normal = await fetch(url, { method: 'POST', headers, body });
    assert.equal(normal.status, 200);
    const expected = await normal.text();
    assert.match(expected, /"tools":\[/u);

    // 100 Continue witnesses acceptance without racing the signal against TCP delivery.
    const req = request(url, { method: 'POST', agent: false, headers: { ...headers, expect: '100-continue', 'content-length': Buffer.byteLength(body) } });
    t.after(() => req.destroy());
    const reply = once(req, 'response');
    const release = async () => {
      const accepted = once(req, 'continue');
      req.flushHeaders();
      await accepted;
      child.kill('SIGTERM');
      await log.next();
      const fresh = get(new URL('/health', url), { agent: false });
      await assert.rejects(once(fresh, 'response'), { code: 'ECONNREFUSED' });
      child.kill('SIGINT');
      req.end(body);
    };
    const [[response]] = await Promise.all([reply, release()]);
    assert.equal(response.statusCode, 200);
    assert.equal(await text(response), expected);
    assert.deepEqual(await exited, [0, null]);
  });
