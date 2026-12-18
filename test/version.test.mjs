import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SERVER_INFO, VERSION } from '../lib/tools.mjs';
import { userAgent } from '../lib/util.mjs';

test('calendar release version matches package, lockfile, MCP and user agent', () => {
  const read = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
  const [year, month, day] = VERSION.split('.').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  assert.match(VERSION, /^20\d{2}\.[1-9]\d?\.[1-9]\d?$/u);
  assert.deepEqual([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()], [year, month, day]);
  assert.equal(read('package.json').version, VERSION);
  const lock = read('package-lock.json');
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[''].version, VERSION);
  assert.equal(SERVER_INFO.version, VERSION);
  assert.equal(userAgent(), 'nue-web-mcp/' + VERSION);
});
