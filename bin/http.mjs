#!/usr/bin/env node
/**
 * Streamable HTTP entry point: what you expose to ChatGPT.
 *
 *   PORT=8787 ALLOWED_ORIGINS=https://chatgpt.com node bin/http.mjs
 *
 * @module bin/http
 */

import { writeSync } from 'node:fs';
import { startHttpServer } from '../lib/http.mjs';
import { SERVER_INFO, retiredToolsetNotice } from '../lib/server.mjs';

const { server, port, url } = await startHttpServer();
process.stderr.write(`${SERVER_INFO.title} listening on ${url} (port ${port})\n`);
const toolsetNotice = retiredToolsetNotice(process.env.NUE_TOOLSET);
if (toolsetNotice) process.stderr.write(`${toolsetNotice}\n`);

const shutdownGraceMs = 8_000;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!server.listening) return;
    server.close();
    process.stderr.write(`received ${signal}, draining active requests\n`);
    setTimeout(() => {
      // Some requests have since finished on keep-alive sockets. Reap those before declaring a forced exit.
      server.closeIdleConnections();
      // Allow close events to settle; neither timer keeps an otherwise idle process alive.
      setTimeout(() => {
        writeSync(process.stderr.fd, 'shutdown timed out; forcing process exit\n');
        process.exit(1);
      }, 100).unref();
    }, shutdownGraceMs).unref();
  });
}
