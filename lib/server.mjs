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
class CatalogServer extends McpServer {
  connect(transport) {
    return super.connect({
      get sessionId() { return transport.sessionId; },
      setProtocolVersion: transport.setProtocolVersion?.bind(transport),
      send: transport.send.bind(transport),
      close: transport.close.bind(transport),
      onerror: transport.onerror,
      onclose: transport.onclose,
      onmessage: transport.onmessage,
      start() {
        transport.onerror = this.onerror;
        transport.onclose = this.onclose;
        transport.onmessage = (message, extra) => this.onmessage(publicToolRequest(message), extra);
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
  });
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
