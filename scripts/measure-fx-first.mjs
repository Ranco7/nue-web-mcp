// First read per post through the full loopback HTTP server, including the upstream body.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { startHttpServer } from '../lib/http.mjs';
const posts = [
  'https://x.com/NASA/status/1383221042504638464',
  'https://api.fxtwitter.com/2/status/1244763786789060610',
  'https://fixupx.com/NASAPersevere/status/1413158800517783558',
  'https://x.com/NASAPersevere/status/1606429868442669056',
  'https://api.fxtwitter.com/2/status/1380404668069650437',
  'https://fixupx.com/NASAJPL/status/1412092497552019458',
];
const direct = getGlobalDispatcher();
const proxy = process.env.NUE_COMPARE_PROXY === '1' && new EnvHttpProxyAgent();
if (proxy) setGlobalDispatcher(proxy);
const original = globalThis.fetch;
let requests, upstream, body;
globalThis.fetch = async (...args) => {
  requests++;
  const start = performance.now();
  const response = await original(...args);
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) { body.push(chunk); controller.enqueue(chunk); },
    flush() { upstream += performance.now() - start; },
  }));
  return new Response(stream, { status: response.status, headers: response.headers });
};
const service = await startHttpServer({ host: '127.0.0.1', port: 0, toolset: 'full', authToken: '' });
const client = new Client({ name: 'fx-repeat', version: '1' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
    fetch: (url, init) => original(url, { ...init, dispatcher: direct }),
  }));
  for (const url of posts) {
    requests = 0; upstream = 0; body = [];
    const start = performance.now();
    const reply = await client.callTool({ name: 'nue_mcp_fetch', arguments: { url } });
    const total = performance.now() - start;
    const post = JSON.parse(Buffer.concat(body)).status;
    assert.equal(post.id, url.split('/').at(-1));
    assert.ok(post.text?.trim() && reply.structuredContent.text.includes(post.text.trim()));
    assert.equal(reply.structuredContent.metadata.tweetId, post.id);
    assert.equal(requests, 1);
    console.log(JSON.stringify({ url, requests, total: +total.toFixed(2),
      upstream: +upstream.toFixed(2), remainder: +(total-upstream).toFixed(2) }));
  }
} finally {
  await client.close();
  service.server.closeAllConnections();
  await new Promise(resolve => service.server.close(resolve));
  globalThis.fetch = original;
  setGlobalDispatcher(direct);
  if (proxy) await proxy.close();
}
