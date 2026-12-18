#!/usr/bin/env node
/**
 * Streamable HTTP entry point: what you expose to ChatGPT.
 *
 *   PORT=8787 ALLOWED_ORIGINS=https://chatgpt.com node bin/http.mjs
 *
 * @module bin/http
 */

import { startHttpServer } from '../lib/http.mjs';
import { SERVER_INFO, retiredToolsetNotice } from '../lib/server.mjs';

const { port, url } = await startHttpServer();
process.stderr.write(`${SERVER_INFO.title} listening on ${url} (port ${port})\n`);
const toolsetNotice = retiredToolsetNotice(process.env.NUE_TOOLSET);
if (toolsetNotice) process.stderr.write(`${toolsetNotice}\n`);

/** Shut down cleanly so container orchestrators can roll instances. */
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    process.stderr.write(`received ${signal}, shutting down\n`);
    process.exit(0);
  });
}
