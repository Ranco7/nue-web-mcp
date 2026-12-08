import { createSearchCache } from './search-cache.mjs';
import { researchJob } from './research-jobs.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getTools, getInstructions, SERVER_INFO, instructions, callTool } from './tools.mjs';
import { publicDispatcher } from './public-network.mjs';
import { readLocalPdf } from './pdf-extraction.mjs';
export { MAX_RESULTS_LIMIT } from './search.mjs';
export { instructions as INSTRUCTIONS };
export { SERVER_INFO };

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
  const server = new McpServer(SERVER_INFO, {
    instructions: getInstructions(toolset),
    capabilities: { tools: {} },
  });
  for (const def of getTools(toolset)) {
    server.registerTool(
      def.name,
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
