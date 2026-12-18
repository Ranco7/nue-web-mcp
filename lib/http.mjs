import { publicToolName } from './tool-names.mjs';
import { createSearchCache } from './search-cache.mjs';
/**
 * Streamable HTTP entry point.
 *
 * ChatGPT connects to a remote MCP server over Streamable HTTP, so this module
 * is the public surface: a single `/mcp` endpoint that speaks JSON-RPC in both
 * directions, plus a health endpoint for tunnel and uptime checks.
 *
 * Design notes:
 *
 * - **Stateless** (`sessionIdGenerator: undefined`). Every POST carries a
 *   complete JSON-RPC exchange, so any instance can serve any request and a
 *   restart never strands a session. ChatGPT's own clients tolerate this.
 * - **Origin validation** is enforced even though it is a server-to-server
 *   deployment: without it a browser on a user's machine could reach the
 *   endpoint (DNS-rebinding class of attack).
 * - **Bounded bodies** keep a hostile client from exhausting memory.
 *
 * @module http
 */

import { createServer as createHttpServer } from 'node:http';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from './server.mjs';
import { getTools, SERVER_INFO } from './tools.mjs';
import { createHash, timingSafeEqual } from 'node:crypto';

/** Default listen port; override with `PORT`. */
export const DEFAULT_PORT = 8787;
/** Path the MCP endpoint is served on. */
export const MCP_PATH = '/mcp';

/**
 * Convert a Node `IncomingMessage` into a Web `Request`.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {AbortSignal} signal - cancels when the HTTP client disconnects.
 * @returns {Request | undefined}
 */
function toWebRequest(request, signal) {
  const host = request.headers.host ?? `127.0.0.1:${DEFAULT_PORT}`;
  if (typeof host !== 'string' || /[\s/@?#\\]/u.test(host)) return undefined;
  let url;
  try {
    url = new URL(request.url ?? '/', `http://${host}`);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  const method = request.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(url, {
    method,
    headers,
    signal,
    ...(hasBody ? { body: request, duplex: 'half' } : {}),
  });
}

function waitForDrain(target, signal) {
  if (signal?.aborted || target.destroyed || target.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      target.off?.('drain', done);
      target.off?.('close', done);
      target.off?.('error', done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    target.once?.('drain', done);
    target.once?.('close', done);
    target.once?.('error', done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Write a Web `Response` back to a Node `ServerResponse`.
 *
 * @param {Response} response
 * @param {import('node:http').ServerResponse} target
 * @param {AbortSignal} [signal] - cancels the upstream stream on disconnect.
 */
async function writeWebResponse(response, target, signal) {
  let cancelled;
  const closed = () => Boolean(cancelled || signal?.aborted || target.destroyed || target.writableEnded);
  if (closed()) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  target.writeHead(response.status, headers);
  if (response.body === null) {
    target.end();
    return;
  }
  if (/^text\/event-stream(?:$|[;\s])/iu.test((response.headers.get('content-type') ?? '').trim())) {
    target.flushHeaders?.();
  }
  const reader = response.body.getReader();
  let finished = false;
  const cancel = () => {
    cancelled ??= reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  target.once?.('close', cancel);
  try {
    if (closed()) {
      cancel();
      return;
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (closed()) {
        cancel();
        break;
      }
      if (!target.write(Buffer.from(value)) && !closed()) {
        await waitForDrain(target, signal);
        if (closed()) {
          cancel();
          break;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    target.off?.('close', cancel);
    if (!finished) cancel();
    if (cancelled) await cancelled;
    reader.releaseLock();
    if (!target.destroyed && !target.writableEnded) target.end();
  }
}

/** Extract a Bearer token using RFC 9110 / RFC 6750 case-insensitive scheme matching. */
function bearerToken(header) {
  if (typeof header !== 'string') return undefined;
  return /^Bearer[ \t]+(\S.*)$/i.exec(header)?.[1];
}

/**
 * Decide whether a browser-origin request may talk to this endpoint.
 *
 * Requests without an `Origin` header are server-to-server or non-browser
 * clients and are always allowed; a present `Origin` must be on the allow list.
 *
 * @param {string | undefined} origin
 * @param {string[]} allowedOrigins
 * @returns {boolean}
 */
function originAllowed(origin, allowedOrigins) {
  if (origin === undefined || origin.length === 0) return true;
  if (allowedOrigins.length === 0) return false;
  return allowedOrigins.includes(origin);
}

/**
 * Build the HTTP handler.
 *
 * @param {object} [options]
 * @param {string[]} [options.allowedOrigins] - origins permitted to call `/mcp` from a browser.
 * @param {object} [options.search] - search config forwarded to the MCP server.
 * @param {object} [options.fetch] - fetch config forwarded to the MCP server.
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHandler(options = {}) {
  const digest = text => createHash('sha256').update(text).digest();
  const token = options.authToken ?? process.env.MCP_AUTH_TOKEN;
  const expectedTokenDigest = token ? digest(token) : undefined;
  const allowedOrigins = options.allowedOrigins ?? [];
  const toolset = options.toolset ?? process.env.NUE_TOOLSET;
  const searchCache = options.searchCache ?? createSearchCache();
  const enabledTools = getTools(toolset).map(def => publicToolName(def.name));

  return async function handler(request, response) {
    const path = (request.url ?? '/').split('?')[0];

    if (path === '/health' || path === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, ...SERVER_INFO, tools: enabledTools }));
      return;
    }
    if (path !== MCP_PATH) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found', mcp: MCP_PATH }));
      return;
    }
    if (expectedTokenDigest) {
      const provided = bearerToken(request.headers.authorization);
      if (!provided || !timingSafeEqual(digest(provided), expectedTokenDigest)) {
        response.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }
    if (!originAllowed(request.headers.origin, allowedOrigins)) {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'origin not allowed' }));
      return;
    }
    // No standalone SSE channel or session termination. The SDK still handles
    // POST version negotiation, including the initialize exception.
    if ((request.method ?? 'GET') !== 'POST') {
      const version = request.headers['mcp-protocol-version'];
      if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unsupported MCP protocol version' },
        }));
        return;
      }
      response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'POST only' }));
      return;
    }

    const disconnected = new AbortController();
    const onDisconnect = () => {
      if (!response.writableFinished) disconnected.abort();
    };
    if ((response.destroyed || response.closed) && !response.writableFinished) disconnected.abort();
    else {
      response.once?.('close', onDisconnect);
      response.once?.('error', onDisconnect);
    }

    try {
      const webRequest = toWebRequest(request, disconnected.signal);
      if (!webRequest) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'invalid host header' }));
        return;
      }
      // A stateless transport serves exactly one HTTP request: the SDK keeps
      // per-request stream state on it, so a shared instance would cross-talk
      // between concurrent callers. Building one per request is cheap — the
      // MCP server object itself holds no per-request state.
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: false,
        maxRequestBodySize: 1 << 20,
      });
      const mcpServer = createServer({
        toolset, searchCache, defaultPreset: options.defaultPreset, search: options.search, apiKey: options.apiKey, fetch: options.fetch,
        signal: disconnected.signal, researchDir: options.researchDir,
      });
      await mcpServer.connect(transport);
      try {
        const webResponse = await transport.handleRequest(webRequest);
        await writeWebResponse(webResponse, response, disconnected.signal);
      } finally {
        // Closing the pair releases the SSE writer; the HTTP response is
        // already fully written or cancelled by now.
        await transport.close().catch(() => {});
        await mcpServer.close().catch(() => {});
      }
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: error instanceof Error ? error.message : 'internal error' }),
        );
      } else {
        response.end();
      }
    } finally {
      response.off?.('close', onDisconnect);
      response.off?.('error', onDisconnect);
    }
  };
}

/**
 * Start the HTTP server.
 *
 * @param {object} [options]
 * @param {number} [options.port] - defaults to `PORT` or {@link DEFAULT_PORT}.
 * @param {string} [options.host] - defaults to `HOST` or `0.0.0.0` (containers need this).
 * @param {string[]} [options.allowedOrigins] - defaults to `ALLOWED_ORIGINS` (comma separated).
 * @param {object} [options.search]
 * @param {object} [options.fetch]
 * @param {string} [options.researchDir] - directory for resumable research checkpoints.
 * @returns {Promise<{ server: import('node:http').Server, port: number, url: string }>}
 */
export async function startHttpServer(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? DEFAULT_PORT);
  const host = options.host ?? process.env.HOST ?? '0.0.0.0';
  const allowedOrigins =
    options.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);

  const server = createHttpServer(createHandler({ ...options, allowedOrigins }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  return { server, port: actualPort, url: `http://${host}:${actualPort}${MCP_PATH}` };
}
