import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpServer } from '../lib/http.mjs';
import worker from '../src/worker.mjs';

const token = 'transport-fixture-token';
const workerUrl = 'https://worker.example.org/mcp';
const workerEnv = { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: token };
const headers = { authorization: 'Bearer ' + token };
const client = () => new Client({ name: 'transport-contract', version: '1' });

test('stdio, Streamable HTTP and Worker expose the expected Full tools', async t => {
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, toolset: 'full', authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));
  const transports = [
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/stdio.mjs', import.meta.url))],
      env: { NUE_TOOLSET: 'full' },
      stderr: 'ignore',
    }),
    new StreamableHTTPClientTransport(new URL(service.url), { requestInit: { headers } }),
    new StreamableHTTPClientTransport(new URL(workerUrl), {
      requestInit: { headers },
      fetch: (input, init) => worker.fetch(new Request(input, init), workerEnv),
    }),
  ];
  const names = [];
  for (const transport of transports) {
    const connected = client();
    await connected.connect(transport);
    try {
      const { tools } = await connected.listTools();
      names.push(tools.map(tool => tool.name).sort());
      const inspect = tools.find(tool => tool.name === 'nue_mcp_inspect_page');
      assert.deepEqual(inspect.inputSchema.properties.engine.enum, ['local', 'firecrawl']);
      const reply = await connected.callTool({
        name: inspect.name, arguments: { url: 'not a URL', engine: 'local' },
      });
      assert.equal(reply.isError, true);
      assert.match(reply.content[0].text, /BAD_REQUEST/);
    } finally {
      await connected.close();
    }
  }
  assert.deepEqual(names[1], names[0]);
  assert.deepEqual(names[2], names[0].filter(name => name !== 'nue_mcp_research'));
});

test('Worker negotiates unknown initialization versions and rejects invalid requests', async () => {
  const request = (message, version) => worker.fetch(new Request(workerUrl, {
    method: 'POST',
    headers: {
      ...headers, 'content-type': 'application/json',
      ...(version && { 'mcp-protocol-version': version }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  }), workerEnv);
  const initialized = await request({ id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, '2099-01-01');
  assert.equal(initialized.status, 200);
  assert.equal((await initialized.json()).result.protocolVersion, '2025-11-25');
  const unsupported = await request({ id: 1, method: 'tools/list' }, '2099-01-01');
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, -32000);
  const invalid = await request({ id: { unexpected: 'id' }, method: 'tools/list' });
  assert.equal(invalid.status, 400);
  const error = await invalid.json();
  assert.equal(error.id, null);
  assert.equal(error.error.code, -32600);
});

test('HTTP research uses the checkpoint directory supplied by the caller', async t => {
  const researchDir = await mkdtemp(join(tmpdir(), 'nue-http-research-'));
  const searchEndpoint = 'https://search.example.org/mcp';
  const wireFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => input === searchEndpoint
    ? Promise.resolve(new Response('unavailable', { status: 503 }))
    : wireFetch(input, init));
  const service = await startHttpServer({
    host: '127.0.0.1', port: 0, toolset: 'full', authToken: token,
    researchDir, search: { providers: ['exa'], endpoints: { exa: searchEndpoint } },
  });
  const connected = client();
  t.after(async () => {
    await connected.close();
    await new Promise(resolve => service.server.close(resolve));
    await rm(researchDir, { recursive: true, force: true });
  });
  await connected.connect(new StreamableHTTPClientTransport(new URL(service.url), { requestInit: { headers } }));
  const call = args => connected.callTool({ name: 'nue_mcp_research', arguments: args });
  const start = await call({ action: 'start', query: 'HTTP checkpoint fixture', maxProviders: 1, maxPages: 1 });
  const id = start.structuredContent.threadId;
  for (let i = 0; i < 30; i++) {
    const reply = await call({ action: 'status', threadId: id });
    if (reply.structuredContent.status === 'running') {
      await delay(10);
      continue;
    }
    const saved = JSON.parse(await readFile(join(researchDir, id + '.json'), 'utf8'));
    assert.equal(saved.threadId, id);
    assert.equal(saved.status, 'retry_pending');
    return;
  }
  assert.fail('Research did not settle');
});
