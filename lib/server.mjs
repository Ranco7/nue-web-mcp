import { publicToolName, publicToolRequest } from './tool-names.mjs';
import { createSearchCache } from './search-cache.mjs';
import { researchJob } from './research-jobs.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getTools, getInstructions, SERVER_INFO, instructions, callTool } from './tools.mjs';
import { publicDispatcher } from './public-network.mjs';
import { readLocalPdf } from './pdf-extraction.mjs';
export { MAX_RESULTS_LIMIT } from './search.mjs';
export { instructions as INSTRUCTIONS };
export { SERVER_INFO };

// SDK v1 has no request middleware. Adapt its public Transport interface
// before start(), including messages already queued on stdio or in memory.
const TRACE_KEY = Symbol.for('nue.httpTrace');
const ALLOWED_RPC_METHODS = new Set([
  'initialize', 'notifications/initialized', 'ping',
  'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'prompts/list',
]);
const roundMs = (value) => Math.round(Math.max(0, value) * 10) / 10;

class CatalogServer extends McpServer {
  #trace;
  constructor(serverInfo, options, trace) {
    super(serverInfo, options);
    this.#trace = trace;
  }
  connect(transport) {
    const trace = this.#trace;
    return super.connect({
      get sessionId() { return transport.sessionId; },
      setProtocolVersion: transport.setProtocolVersion?.bind(transport),
      send: trace
        ? (message, options) => {
          if (!trace.batched && message && typeof message === 'object') {
            const elapsed = roundMs(performance.now() - trace.t0);
            if (Object.hasOwn(message, 'error') && message.error !== undefined) {
              trace.rpcStatus = 'rpc_error';
              if (typeof message.error?.code === 'number' && Number.isInteger(message.error.code))
                trace.rpcErrorCode = message.error.code;
            } else if (Object.hasOwn(message, 'result') && message.result !== undefined) {
              if (trace.method === 'tools/call') {
                trace.toolResultQueuedMs = elapsed;
                trace.rpcStatus = message.result?.isError === true
                  ? (trace.errorCode === 'ABORTED' ? 'aborted' : 'tool_error')
                  : (trace.toolResultEmpty ? 'empty' : 'ok');
              } else {
                trace.rpcResultQueuedMs = elapsed;
                trace.rpcStatus = 'ok';
              }
            }
          }
          return transport.send(message, options);
        }
        : transport.send.bind(transport),
      close: transport.close.bind(transport),
      onerror: transport.onerror,
      onclose: transport.onclose,
      onmessage: transport.onmessage,
      start() {
        transport.onerror = this.onerror;
        transport.onclose = this.onclose;
        transport.onmessage = trace
          ? (message, extra) => {
            if (trace.decodeMs === undefined) trace.decodeMs = roundMs(performance.now() - trace.t0);
            trace.messageCount = (trace.messageCount ?? 0) + (Array.isArray(message) ? message.length : 1);
            if (trace.messageCount > 1) trace.batched = true;
            if (!trace.batched && trace.method === undefined && typeof message?.method === 'string')
              trace.method = ALLOWED_RPC_METHODS.has(message.method) ? message.method : 'other';
            return this.onmessage(publicToolRequest(message), extra);
          }
          : (message, extra) => this.onmessage(publicToolRequest(message), extra);
        return transport.start();
      },
    });
  }
}

export function createServer(config = {}) {
  const apiKey = config.apiKey ?? process.env.FIRECRAWL_API_KEY;
  const toolset = config.toolset ?? process.env.NUE_TOOLSET;
  const publicOnly = config.fetch?.publicOnly !== false;
  const searchCache = config.searchCache ?? createSearchCache();
  const options = { researchJob, readLocalPdf, ...config, searchCache, defaultPreset: config.defaultPreset ?? process.env.NUE_PRESET, apiKey, fetch: {
    postCache: searchCache, ...config.fetch, publicOnly, apiKey,
    dispatcher: config.fetch?.dispatcher ?? (publicOnly ? publicDispatcher : undefined),
  } };
  options.crawlDispatcher = config.fetch?.dispatcher ?? publicDispatcher;
  const server = new CatalogServer(SERVER_INFO, {
    instructions: getInstructions(toolset),
    capabilities: { tools: {} },
  }, config[TRACE_KEY]);
  for (const def of getTools(toolset)) {
    server.registerTool(
      publicToolName(def.name),
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        outputSchema: def.output,
        annotations: def.annotations,
      },
      (args, extra) => callTool(def, args, options, config.signal
        ? AbortSignal.any([config.signal, extra.signal]) : extra.signal),
    );
  }
  return server;
}
