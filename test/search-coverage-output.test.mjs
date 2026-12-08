import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const search = getTools('full').find(tool => tool.name === 'nue_mcp_search_web');
const reader = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
const query = 'cobalt ledger memento code example';
const resultUrl = 'https://docs.example.org/specimen';
const example = '\x60\x60\x60js\nconst marker = 1;\n\x60\x60\x60';
const laterProse = 'The cobalt ledger records a memento of each specimen.';
const text = example + '\n\n' + 'Appendix entries group by proximity.\n'.repeat(100) + '\n' + laterProse;

async function readSnapshot(id) {
  let output = '', offset = 0;
  do {
    const reply = await callTool(reader, { id, offset, maxUtf8Bytes: 1200 });
    assert.equal(reply.isError, undefined, reply.content[0].text);
    output += reply.structuredContent.text;
    offset = reply.structuredContent.nextOffset;
  } while (offset !== undefined);
  return JSON.parse(output);
}

test('search continuation counts the visible evidence instead of copying the preview counts', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(String(input), 'https://mcp.exa.ai/mcp');
    calls++;
    return Response.json({ result: { structuredContent: { results: [
      { url: resultUrl, title: 'Specimen notes', text },
    ] } } });
  });
  const reply = await callTool(search, { query, providers: ['exa'], limit: 1, maxProviders: 1 });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  const preview = reply.structuredContent;
  assert.equal(preview.truncation.excerptPreview, true);
  assert.ok(preview.results[0].snippet.startsWith(example));
  assert.ok(!preview.results[0].snippet.includes(laterProse));
  assert.deepEqual(preview.coverage.returned, { entities: 1, relevant: 0, domains: 0, sufficient: false });

  const resumed = await readSnapshot(preview.continuation.id);
  assert.equal(resumed.results[0].snippet, text);
  assert.equal(resumed.truncation.excerptPreview, false);
  assert.deepEqual(resumed.coverage.candidatePool, preview.coverage.candidatePool);
  assert.deepEqual(resumed.coverage.selected, preview.coverage.selected);
  assert.deepEqual(resumed.coverage.returned, { entities: 1, relevant: 1, domains: 1, sufficient: true });
  assert.equal(resumed.coverage.basis, 'term_overlap');
  assert.equal(preview.coverage.basis, 'term_overlap');
  assert.equal(calls, 1);
});
