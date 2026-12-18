import { publicToolName } from '../lib/tool-names.mjs';
import { createSearchCache } from '../lib/search-cache.mjs';
import { z } from 'zod';
import { getTools, getInstructions, SERVER_INFO, callTool } from '../lib/tools.mjs';
import { timingSafeEqual, readBoundedBytes } from '../lib/util.mjs';
const PROTOCOLS = ['2025-03-26', '2025-06-18', '2025-11-25'];
const toolMetadata = ({ name, title, description, input, output, annotations }) => ({
  name: publicToolName(name),
  // Worker PDF parsing is hosted-only; the shared description explains it.
  title: name === 'nue_mcp_inspect_page' ? 'Extract fields or check a document for changes' : title,
  description, annotations,
  inputSchema: z.toJSONSchema(input, { io: 'input', target: 'draft-7' }),
  outputSchema: z.toJSONSchema(output, { target: 'draft-7' }),
});
const workerToolsets = new Map(['lite', 'full'].map(mode => {
  const defs = getTools(mode, { persistentResearch: false });
  return [mode, { defs, tools: defs.map(toolMetadata), instructions: getInstructions(mode) }];
}));
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
const rpcError = (id, code, message, status) =>
  json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);
const rpcResult = (id, result) => json({ jsonrpc: '2.0', id, result });
function protocolVersionError(request) {
  const protocol = request.headers.get('mcp-protocol-version');
  if (protocol !== null && !PROTOCOLS.includes(protocol))
    return rpcError(null, -32000, 'Unsupported MCP protocol version', 400);
}
const toolError = (message) => ({
  isError: true,
  content: [{ type: 'text', text: message }],
});
async function matches(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))),
  );
  return timingSafeEqual(new Uint8Array(x), new Uint8Array(y));
}
const searchCaches = new WeakMap();
async function invoke(defs, params, env, signal) {
  const name = publicToolName(params?.name);
  const def = defs.find((t) => publicToolName(t.name) === name);
  if (!def) return toolError('BAD_REQUEST: unknown tool');
  const args = def.input.safeParse(params.arguments ?? {});
  if (!args.success) return toolError('BAD_REQUEST: ' + args.error.message);
  const apiKey = env.FIRECRAWL_API_KEY;
  if (!searchCaches.has(env)) searchCaches.set(env, createSearchCache());
  return callTool(
    def,
    args.data,
    { apiKey, defaultPreset: env.NUE_PRESET, searchCache: searchCaches.get(env), fetch: { publicOnly: true, apiKey, postCache: searchCaches.get(env) } },
    signal,
  );
}
export default {
  async fetch(request, env) {
    try {
      const u = new URL(request.url);
      const toolset = workerToolsets.get(env.NUE_TOOLSET) ?? workerToolsets.get('lite');
      if (u.pathname === '/health' || u.pathname === '/healthz')
        return json({ ok: true, ...SERVER_INFO, tools: toolset.tools.map((t) => t.name) });
      const pathToken = u.pathname.startsWith('/mcp/')
        ? u.pathname.slice(5)
        : '';
      if (u.pathname !== '/mcp' && !pathToken)
        return json({ error: 'not found' }, 404);
      const origin = request.headers.get('origin');
      if (
        origin &&
        !(env.ALLOWED_ORIGINS ?? '')
          .split(',')
          .map((s) => s.trim())
          .includes(origin)
      )
        return json({ error: 'origin not allowed' }, 403);
      const provided =
        /^Bearer\s+(.+)$/i.exec(
          request.headers.get('authorization') ?? '',
        )?.[1] ?? pathToken;
      if (!env.MCP_AUTH_TOKEN)
        return json({ error: 'MCP_AUTH_TOKEN is not configured' }, 503);
      if (!(await matches(provided, env.MCP_AUTH_TOKEN)))
        return json({ error: 'unauthorized' }, 401, {
          'www-authenticate': 'Bearer realm="chatgpt-web-tools"',
        });
      const method = request.method;
      if (method !== 'POST') {
        const protocolError = (method === 'GET' || method === 'DELETE') ? protocolVersionError(request) : undefined;
        return protocolError ?? json({ error: 'POST only' }, 405, { allow: 'POST' });
      }
      if (
        !(request.headers.get('content-type') ?? '')
          .toLowerCase()
          .includes('application/json')
      )
        return json({ error: 'application/json required' }, 415);
      let msg;
      try {
        msg = JSON.parse(new TextDecoder().decode(await readBoundedBytes(request, 1 << 20, 'MCP request')));
      } catch (e) {
        return json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: e.message },
          },
          e.code === 'TOO_LARGE' ? 413 : 400,
        );
      }
      if (
        !msg ||
        msg.jsonrpc !== '2.0' ||
        typeof msg.method !== 'string' ||
        Array.isArray(msg) ||
        (Object.hasOwn(msg, 'id') && typeof msg.id !== 'string' && !Number.isFinite(msg.id))
      )
        return rpcError(null, -32600, 'Invalid Request', 400);
      if (msg.method !== 'initialize') {
        const protocolError = protocolVersionError(request);
        if (protocolError) return protocolError;
      }
      if (!Object.hasOwn(msg, 'id')) return new Response(null, { status: 202 });
      const id = msg.id;
      switch (msg.method) {
        case 'initialize':
          return rpcResult(id, {
            protocolVersion: PROTOCOLS.includes(msg.params?.protocolVersion)
              ? msg.params.protocolVersion
              : PROTOCOLS.at(-1),
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: toolset.instructions,
          });
        case 'ping':
          return rpcResult(id, {});
        case 'tools/list':
          return rpcResult(id, { tools: toolset.tools });
        case 'tools/call':
          return rpcResult(id, await invoke(toolset.defs, msg.params, env, request.signal));
        default:
          return rpcError(id, -32601, 'Method not found');
      }
    } catch (e) {
      return json({ error: 'internal error' }, 500);
    }
  },
};
