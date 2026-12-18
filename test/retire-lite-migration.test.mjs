import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHandler } from '../lib/http.mjs';
import * as searchCache from '../lib/search-cache.mjs';
import { createServer, INSTRUCTIONS, retiredToolsetNotice } from '../lib/server.mjs';
import { presets } from '../lib/tool-budgets.mjs';
import { publicToolName } from '../lib/tool-names.mjs';
import { getInstructions, getTools, instructions } from '../lib/tools.mjs';
import worker from '../src/worker.mjs';

const NODE_FULL_TOOLS = getTools().map(def => publicToolName(def.name)).sort();
const WORKER_FULL_TOOLS = NODE_FULL_TOOLS.filter(name => name !== 'nue_mcp_research_job');
const TOKEN = 'retire-lite-fixture-token';
const WORKER_URL = 'https://worker.example.org/mcp';

function makeSyntheticRequest({ method = 'POST', url = '/mcp', headers = {}, body = '' } = {}) {
  const stream = Readable.from(body ? [Buffer.from(body)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeSyntheticResponse() {
  const res = new EventEmitter();
  res.statusCode = undefined;
  res.headers = {};
  res.headersSent = false;
  res.destroyed = false;
  res.writableEnded = false;
  res.writableFinished = false;
  res.chunks = [];
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    res.headersSent = true;
    return res;
  };
  res.flushHeaders = () => {};
  res.write = chunk => {
    res.chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = chunk => {
    if (chunk !== undefined) res.chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.writableFinished = true;
    res.emit('finish');
    res.emit('close');
    return res;
  };
  return res;
}

function parseSseJson(text) {
  return text
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => JSON.parse(line.slice(5).trim()));
}

test('Lite exports and branches are retired while Full API remains backward-compatible', () => {
  assert.equal('liteCacheKey' in searchCache, false);
  assert.equal(NODE_FULL_TOOLS.length, 10);
  assert.equal(WORKER_FULL_TOOLS.length, 9);
  assert.equal(INSTRUCTIONS, instructions);

  for (const mode of [undefined, '', 'full', 'FULL', 'lite', 'LITE', 'invalid']) {
    assert.deepEqual(getTools(mode).map(d => publicToolName(d.name)).sort(), NODE_FULL_TOOLS);
    assert.deepEqual(
      getTools(mode, { persistentResearch: false }).map(d => publicToolName(d.name)).sort(),
      WORKER_FULL_TOOLS,
    );
    assert.equal(getInstructions(mode), instructions);
  }
  assert.deepEqual(
    getTools({ persistentResearch: false }).map(d => publicToolName(d.name)).sort(),
    WORKER_FULL_TOOLS,
  );

  // Reference cache key stays intact and distinguishes Fast preset budgets from defaults.
  const query = 'Archive reference documentation';
  const defaultKey = searchCache.fullReferenceCacheKey({ query });
  const fastKey = searchCache.fullReferenceCacheKey({ query, limit: 4, maxProviders: 1, timeoutMs: 5000 });
  assert.ok(defaultKey?.startsWith('full:'));
  assert.ok(fastKey?.startsWith('full:'));
  assert.notEqual(defaultKey, fastKey);
  assert.equal(searchCache.fullReferenceCacheKey({ query: 'latest archive documentation' }), undefined);
  assert.equal(searchCache.fullReferenceCacheKey({ query: 'https://example.org/docs' }), undefined);
  assert.equal(searchCache.fullReferenceCacheKey({ query }, { endpoints: {} }), undefined);
});

test('retiredToolsetNotice stays silent for default/full and gives safe migration notes otherwise', () => {
  for (const quiet of [undefined, null, '', '   ', 'full', 'FULL', ' full ']) {
    assert.equal(retiredToolsetNotice(quiet), undefined);
  }
  for (const lite of ['lite', 'LITE', ' Lite ']) {
    const note = retiredToolsetNotice(lite);
    assert.match(note, /NUE_TOOLSET=lite is retired/u);
    assert.match(note, /preset:"fast"/u);
    assert.match(note, /NUE_PRESET=fast/u);
  }
  const secretToken = 'invalid-secret-value\ninjected-line';
  const generic = retiredToolsetNotice(secretToken);
  assert.match(generic, /NUE_TOOLSET is retired/u);
  assert.doesNotMatch(generic, /invalid-secret-value|injected-line/u);
});

test('stdio CLI serves Full across unset/full/lite/LITE/invalid with clean MCP stdout and stderr notice only when retired', async t => {
  const stdioBin = fileURLToPath(new URL('../bin/stdio.mjs', import.meta.url));
  for (const [label, value, expectNotice] of [
    ['unset', undefined, false],
    ['full', 'full', false],
    ['FULL', 'FULL', false],
    ['lite', 'lite', true],
    ['LITE', 'LITE', true],
    ['invalid', 'invalid', true],
  ]) {
    const env = { ...process.env };
    delete env.NUE_TOOLSET;
    if (value !== undefined) env.NUE_TOOLSET = value;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [stdioBin],
      env,
      stderr: 'pipe',
    });
    let stderrText = '';
    const client = new Client({ name: 'stdio-migration-' + label, version: '1' });
    t.after(() => client.close().catch(() => {}));
    const connectPromise = client.connect(transport);
    transport.stderr?.on('data', chunk => { stderrText += chunk.toString('utf8'); });
    await connectPromise;

    assert.equal(client.getInstructions(), instructions, label);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), NODE_FULL_TOOLS, label);
    const plan = await client.callTool({ name: 'nue_mcp_research_job', arguments: { action: 'plan', preset: 'fast' } });
    assert.equal(plan.isError, undefined, label);
    assert.deepEqual(plan.structuredContent.budget, { maxProviders: 1, maxPages: 1 });
    await client.close();

    if (expectNotice) {
      assert.match(stderrText, /NUE_TOOLSET.*retired/u, label);
      if (value === 'invalid') assert.doesNotMatch(stderrText, /\binvalid\b/u);
    } else {
      assert.doesNotMatch(stderrText, /NUE_TOOLSET.*retired/u, label);
    }
  }
});

test('in-process HTTP handler and Worker expose Full across unset/full/lite/LITE/invalid toolset values', async t => {
  const prevEnv = process.env.NUE_TOOLSET;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.NUE_TOOLSET;
    else process.env.NUE_TOOLSET = prevEnv;
  });

  const rpcHeaders = {
    host: '127.0.0.1:8787',
    authorization: 'Bearer ' + TOKEN,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  for (const mode of [undefined, 'full', 'lite', 'LITE', 'invalid']) {
    if (mode === undefined) delete process.env.NUE_TOOLSET;
    else process.env.NUE_TOOLSET = mode;

    // Node HTTP handler (options.toolset + env.NUE_TOOLSET)
    const handler = createHandler({ authToken: TOKEN, ...(mode !== undefined && { toolset: mode }) });
    const healthRes = makeSyntheticResponse();
    await handler(makeSyntheticRequest({ method: 'GET', url: '/health', headers: { host: '127.0.0.1:8787' } }), healthRes);
    assert.equal(healthRes.statusCode, 200);
    const healthJson = JSON.parse(Buffer.concat(healthRes.chunks).toString('utf8'));
    assert.deepEqual([...healthJson.tools].sort(), NODE_FULL_TOOLS);

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'http-migration', version: '1' } },
    });
    const initRes = makeSyntheticResponse();
    await handler(makeSyntheticRequest({ headers: rpcHeaders, body: initBody }), initRes);
    assert.equal(initRes.statusCode, 200);
    const [initMsg] = parseSseJson(Buffer.concat(initRes.chunks).toString('utf8'));
    assert.equal(initMsg.result.instructions, instructions);

    const listBody = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = makeSyntheticResponse();
    await handler(makeSyntheticRequest({ headers: rpcHeaders, body: listBody }), listRes);
    assert.equal(listRes.statusCode, 200);
    const [listMsg] = parseSseJson(Buffer.concat(listRes.chunks).toString('utf8'));
    assert.deepEqual(listMsg.result.tools.map(tool => tool.name).sort(), NODE_FULL_TOOLS);

    // Cloudflare Worker
    const workerEnv = { MCP_AUTH_TOKEN: TOKEN, ...(mode !== undefined && { NUE_TOOLSET: mode }) };
    const wHealth = await worker.fetch(new Request('https://worker.example.org/health'), workerEnv);
    assert.equal(wHealth.status, 200);
    assert.deepEqual([...(await wHealth.json()).tools].sort(), WORKER_FULL_TOOLS);

    const wInit = await worker.fetch(new Request(WORKER_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: initBody,
    }), workerEnv);
    assert.equal(wInit.status, 200);
    assert.equal((await wInit.json()).result.instructions, instructions);

    const wList = await worker.fetch(new Request(WORKER_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: listBody,
    }), workerEnv);
    assert.equal(wList.status, 200);
    assert.deepEqual((await wList.json()).result.tools.map(tool => tool.name).sort(), WORKER_FULL_TOOLS);
  }
});

test('Fast preset and NUE_PRESET=fast remain intact on Node and Worker even when legacy NUE_TOOLSET=lite is set', async t => {
  assert.deepEqual(presets.fast, {
    limit: 4,
    maxProviders: 1,
    timeoutMs: 5000,
    researchProviders: 1,
    maxPages: 1,
  });

  const rows = Array.from({ length: 6 }, (_, i) => ({
    url: `https://example.org/fast-doc-${i + 1}`,
    title: `Fast budget entry ${i + 1}`,
    text: `Cobalt calibration specification entry ${i + 1} with deterministic text.`,
  }));
  const calledHosts = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const host = new URL(String(input)).hostname;
    calledHosts.push(host);
    if (host.includes('keenable')) return Response.json({ results: rows.map(r => ({ ...r, snippet: r.text })) });
    return Response.json({ result: { structuredContent: { results: rows } } });
  });

  // 1) Explicit preset: "fast" on nue_mcp_search via createServer({ toolset: 'lite' })
  const server = createServer({ toolset: 'lite', apiKey: '' });
  const client = new Client({ name: 'fast-preservation-node', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });

  const explicitFast = await client.callTool({
    name: 'nue_mcp_search',
    arguments: { query: 'cobalt calibration specification', preset: 'fast' },
  });
  assert.equal(explicitFast.isError, undefined, explicitFast.content[0]?.text);
  assert.equal(explicitFast.structuredContent.results.length, 4);
  assert.equal(calledHosts.length, 1, 'preset:fast must cap search dispatch to 1 provider');

  // 2) defaultPreset: "fast" on Node server (simulating NUE_PRESET=fast) with legacy toolset: "lite"
  calledHosts.length = 0;
  const presetServer = createServer({ toolset: 'lite', defaultPreset: 'fast', apiKey: '' });
  const presetClient = new Client({ name: 'fast-default-preset-node', version: '1' });
  const [c, d] = InMemoryTransport.createLinkedPair();
  await presetServer.connect(c);
  await presetClient.connect(d);
  t.after(async () => { await presetClient.close(); await presetServer.close(); });

  const defaultFastSearch = await presetClient.callTool({
    name: 'nue_mcp_search',
    arguments: { query: 'cobalt calibration specification' },
  });
  assert.equal(defaultFastSearch.isError, undefined, defaultFastSearch.content[0]?.text);
  assert.equal(defaultFastSearch.structuredContent.results.length, 4);
  assert.equal(calledHosts.length, 1, 'defaultPreset:fast must cap nue_mcp_search to 1 provider');

  const defaultFastPlan = await presetClient.callTool({
    name: 'nue_mcp_research_job',
    arguments: { action: 'plan' },
  });
  assert.equal(defaultFastPlan.isError, undefined);
  assert.deepEqual(defaultFastPlan.structuredContent.budget, { maxProviders: 1, maxPages: 1 });

  // 3) Worker env.NUE_PRESET='fast' + env.NUE_TOOLSET='lite'
  calledHosts.length = 0;
  const workerRes = await worker.fetch(new Request(WORKER_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nue_mcp_search', arguments: { query: 'cobalt calibration specification' } },
    }),
  }), { NUE_TOOLSET: 'lite', NUE_PRESET: 'fast', MCP_AUTH_TOKEN: TOKEN });
  assert.equal(workerRes.status, 200);
  const workerPayload = await workerRes.json();
  assert.equal(workerPayload.result.isError, undefined);
  assert.equal(workerPayload.result.structuredContent.results.length, 4);
  assert.equal(calledHosts.length, 1, 'Worker NUE_PRESET=fast must cap dispatch to 1 provider');
});

test('legacy and current package.json bin names stay intact for installed environments', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.bin, {
    'nue-web-mcp': 'bin/http.mjs',
    'nue-web-mcp-stdio': 'bin/stdio.mjs',
    'nue-mcp': 'bin/http.mjs',
    'nue-mcp-stdio': 'bin/stdio.mjs',
    'chatgpt-web-tools-mcp': 'bin/http.mjs',
    'chatgpt-web-tools-mcp-stdio': 'bin/stdio.mjs',
  });
});
