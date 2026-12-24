import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const inspectDef = full.find(tool => tool.name === 'nue_mcp_inspect_page');
const url = 'https://docs.example.org/changelog.txt';

async function inspect(args) {
  const r = await callTool(inspectDef, inspectDef.input.parse({ url, engine: 'local', ...args }), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent;
}

test('inspect_page previousText diffLines preserves exact change output, truncation, and maxEditLength:1500 cap', async t => {
  let body = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  }));

  // Identical text (including Unicode / CJK / emoji)
  body = 'Line 1: 路径 Path.exists()\nLine 2: 🌙 end\n';
  const same = await inspect({ previousText: body, maxChars: 2000, maxUtf8Bytes: 8000 });
  assert.equal(same.changes.status, 'same');
  assert.deepEqual(same.changes.lines, []);
  assert.equal(same.changes.truncated, false);

  // Small edit & trailing newline difference
  const prev = 'Alpha\nBeta\nGamma\n';
  body = 'Alpha\nBeta updated\nGamma';
  const edited = await inspect({ previousText: prev, maxChars: 2000, maxUtf8Bytes: 8000 });
  assert.equal(edited.changes.status, 'changed');
  assert.deepEqual(edited.changes.lines, [
    { type: 'removed', text: 'Beta\nGamma\n' },
    { type: 'added', text: 'Beta updated\nGamma' },
  ]);
  assert.equal(edited.changes.truncated, false);

  // Over 80 modified hunks and >1200-char line truncation
  const prevLong = Array.from({ length: 50 }, (_, i) => `keep-${i}\nold-${i}\n`).join('') + 'x'.repeat(1300) + '\n';
  body = Array.from({ length: 50 }, (_, i) => `keep-${i}\nnew-${i}\n`).join('') + 'y'.repeat(1300) + '\n';
  const trunc = await inspect({ previousText: prevLong, maxChars: 2000, maxUtf8Bytes: 12000 });
  assert.equal(trunc.changes.status, 'changed');
  assert.equal(trunc.changes.truncated, true);
  assert.ok(trunc.changes.lines.length <= 80);

  // Exact maxEditLength: 1500 boundary (1500 succeeds; 1502 returns undefined -> truncated: true, no lines)
  const prev1500 = Array.from({ length: 750 }, (_, i) => `old-${i}\n`).join('');
  body = Array.from({ length: 750 }, (_, i) => `new-${i}\n`).join('');
  const atCap = await inspect({ previousText: prev1500, maxChars: 2000, maxUtf8Bytes: 12000 });
  assert.equal(atCap.changes.status, 'changed');
  assert.ok(Array.isArray(atCap.changes.lines) && atCap.changes.lines.length > 0);

  const prev1502 = Array.from({ length: 751 }, (_, i) => `old-${i}\n`).join('');
  body = Array.from({ length: 751 }, (_, i) => `new-${i}\n`).join('');
  const overCap = await inspect({ previousText: prev1502, maxChars: 2000, maxUtf8Bytes: 12000 });
  assert.equal(overCap.changes.status, 'changed');
  assert.equal(overCap.changes.lines, undefined);
  assert.equal(overCap.changes.truncated, true);
});
