#!/usr/bin/env node
/**
 * stdio entry point: for local MCP clients and the OpenAI Secure MCP Tunnel,
 * which runs an MCP server inside your network and forwards requests to it.
 *
 * @module bin/stdio
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, SERVER_INFO, retiredToolsetNotice } from '../lib/server.mjs';

const transport = new StdioServerTransport();
await createServer().connect(transport);
process.stderr.write(`${SERVER_INFO.title} connected over stdio\n`);
const toolsetNotice = retiredToolsetNotice(process.env.NUE_TOOLSET);
if (toolsetNotice) process.stderr.write(`${toolsetNotice}\n`);
