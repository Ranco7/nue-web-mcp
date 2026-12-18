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
const workerEnv = { MCP_AUTH_TOKEN: token };
const headers = { authorization: 'Bearer ' + token };
const client = () => new Client({ name: 'transport-contract', version: '1' });

test('stdio, Streamable HTTP and Worker expose the expected Full tools by default', async t => {
  const service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: token });
  t.after(() => new Promise((resolve, reject) => service.server.close(error => error ? reject(error) : resolve())));
  const transports = [
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/stdio.mjs', import.meta.url))],
      env: {},
      stderr: 'ignore',
    }),
    new StreamableHTTPClientTransport(new URL(service.url), { requestInit: { headers } }),
    new StreamableHTTPClientTransport(new URL(workerUrl), {
      requestInit: { headers },
      fetch: (input, init) => worker.fetch(new Request(input, init), workerEnv),
    }),
  ];
  const names = [], inspectTitles = [];
  for (const transport of transports) {
    const connected = client();
    await connected.connect(transport);
    try {
      const { tools } = await connected.listTools();
      names.push(tools.map(tool => tool.name).sort());
      const inspect = tools.find(tool => tool.name === 'nue_mcp_inspect_page');
      inspectTitles.push(inspect.title);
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
  assert.deepEqual(names[2], names[0].filter(name => name !== 'nue_mcp_research_job'));
  assert.match(inspectTitles[0], /\bPDFs?\b/iu);
  assert.match(inspectTitles[1], /\bPDFs?\b/iu);
  assert.doesNotMatch(inspectTitles[2], /\bPDFs?\b/iu);
});

test('Worker checks MCP protocol versions before rejecting stateless GET and DELETE', async () => {
  const headersFor = version => ({
    ...headers,
    origin: 'https://allowed.example',
    ...(version !== undefined && { 'mcp-protocol-version': version }),
  });
  const env = { ...workerEnv, ALLOWED_ORIGINS: 'https://allowed.example' };
  for (const method of ['GET', 'DELETE']) {
    const request = version => worker.fetch(new Request(workerUrl, {
      method, headers: headersFor(version),
    }), env);
    for (const version of ['2099-01-01', '2024-11-05', '']) {
      const reply = await request(version);
      assert.equal(reply.status, 400);
      assert.deepEqual(await reply.json(), {
        jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unsupported MCP protocol version' },
      });
    }
    for (const version of [undefined, '2025-03-26', '2025-06-18', '2025-11-25']) {
      const reply = await request(version);
      assert.equal(reply.status, 405);
      assert.equal(reply.headers.get('allow'), 'POST');
      assert.deepEqual(await reply.json(), { error: 'POST only' });
    }
  }
  for (const method of ['OPTIONS', 'HEAD', 'PUT']) {
    const reply = await worker.fetch(new Request(workerUrl, {
      method, headers: headersFor('2099-01-01'),
    }), env);
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.get('allow'), 'POST');
  }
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

test('Full publishes only follow-ups clients can actually call, including legacy toolset values', async t => {
  const url = 'https://docs.example.org/audit';
  const surface = new Map();
  let body = 'published text\n'.repeat(16000).trim();
  const fetchDefault = globalThis.fetch;
  const sections='## Staging\n```json\n{"replicas":2}\n```\n\n## Production\n```json\n{"replicas":5}\n```';
  t.mock.method(globalThis, 'fetch', (u, init) => String(u) === url+'/sections'
    ? Promise.resolve(new Response(sections,{headers:{'content-type':'text/markdown'}}))
    : String(u) === url
    ? Promise.resolve(new Response(body, {headers:{'content-type':'text/plain'}}))
    : fetchDefault(u, init));
  for (const toolset of [undefined, 'full', 'lite', 'LITE', 'invalid']) {
    const connected = client();
    t.after(() => connected.close());
    const env = toolset === undefined ? { ...workerEnv } : { ...workerEnv, NUE_TOOLSET: toolset };
    await connected.connect(new StreamableHTTPClientTransport(new URL(workerUrl), {
      requestInit: {headers}, fetch: (input, init) => worker.fetch(new Request(input, init), env),
    }));
    const {tools} = await connected.listTools();
    const call = async (name, args) => {
      const r = await connected.callTool({name, arguments:args});
      assert.equal(r.isError,undefined,r.content[0].text);
      return r.structuredContent;
    };
    surface.set(toolset ?? 'default',{tools,call});
  }
  const full=surface.get('default'), fetchName='nue_mcp_fetch';
  const schema = s => s.tools.find(x=>x.name===fetchName).inputSchema.properties;
  const fullToolNames = full.tools.map(x => x.name).sort();
  assert.equal(fullToolNames.length, 9);
  assert.ok(schema(full).sourceVersion);
  for (const key of ['full', 'lite', 'LITE', 'invalid']) {
    const legacy = surface.get(key);
    assert.deepEqual(legacy.tools.map(x => x.name).sort(), fullToolNames);
    assert.deepEqual(Object.keys(schema(legacy)).sort(), Object.keys(schema(full)).sort());
  }
  const inspected=await full.call('nue_mcp_inspect_page',{url:url+'/sections',engine:'local',prompt:'Production replicas',
    schema:{type:'object',properties:{replicas:{type:'integer'}},required:['replicas']}});
  assert.equal(inspected.fields.replicas,5);
  assert.equal(inspected.extraction.status,'complete');
  for (const key of ['default', 'lite']) {
    const target = surface.get(key);
    const page=await target.call(fetchName, {url, reader:'direct', maxChars:1000});
    const next=page.metadata.sourceContinuation;
    assert.equal(next.tool,fetchName);
    const resumed=await target.call(next.tool,{...next.arguments,maxChars:1000});
    assert.equal(page.text+resumed.text,body.slice(0,2000));
  }
});
