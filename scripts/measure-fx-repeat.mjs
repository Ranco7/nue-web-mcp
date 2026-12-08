// Two identical MCP calls per public post, measured over loopback HTTP.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { startHttpServer } from '../lib/http.mjs';
import { sets } from './web-core-fixtures.mjs';

const split = process.argv[2] ?? 'holdout';
if (!['holdout', 'followup'].includes(split)) throw Error('Expected holdout or followup');
const direct = getGlobalDispatcher();
const proxy = process.env.NUE_COMPARE_PROXY === '1' && new EnvHttpProxyAgent();
if (proxy) setGlobalDispatcher(proxy);
const original = globalThis.fetch;
let requests = 0;
globalThis.fetch = (...args) => { requests++; return original(...args); };
const service = await startHttpServer({ host: '127.0.0.1', port: 0, toolset: 'full', authToken: '' });
const client = new Client({ name: 'fx-repeat', version: '1' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
    fetch: (url, init) => original(url, { ...init, dispatcher: direct }),
  }));
  for (const item of sets[split].read.filter(row => row.kind === 'x')) {
    for (const repeat of [false, true]) {
      requests = 0;
      const start = performance.now();
      const result = await client.callTool({ name: 'nue_mcp_fetch', arguments: { url: item.url } });
      const ms = performance.now() - start;
      const data = result.structuredContent;
      assert.equal(data?.metadata.tweetId, item.post);
      assert.ok(item.anchors.every(anchor => data.text.includes(anchor)));
      console.log(JSON.stringify({ id: item.id, repeat, ms: +ms.toFixed(2), requests }));
    }
  }
} finally {
  await client.close();
  service.server.closeAllConnections();
  await new Promise(resolve => service.server.close(resolve));
  globalThis.fetch = original;
  setGlobalDispatcher(direct);
  if (proxy) await proxy.close();
}
