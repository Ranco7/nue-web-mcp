import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const search = getTools('full').find(tool => tool.name === 'nue_mcp_search_web');
const read = getTools('full').find(tool => tool.name === 'nue_mcp_read_output');
const url = 'https://example.org/notice';

function fixture(t) {
  let snippet, calls = 0;
  t.mock.method(performance, 'now', () => 0);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(String(input), 'https://api.keenable.ai/v1/search/public');
    assert.equal(JSON.parse(init.body).max_results, 1);
    calls++;
    return Response.json({ results: [{ url, title: 'Notice', snippet }] });
  });
  async function run(tool, args) {
    const r = await callTool(tool, args);
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
    return r.structuredContent;
  }
  return {
    async search(text, args = {}) {
      snippet = text;
      const before = calls;
      const view = await run(search, { query: 'orchid', providers: ['keenable'], mode: 'single', limit: 1, ...args });
      assert.equal(calls, before + 1);
      return view;
    },
    async saved({ continuation: { id, totalChars } }) {
      const before = calls;
      let text = '', offset = 0;
      do {
        const part = await run(read, { id, offset, maxUtf8Bytes: 1000 });
        assert.equal(part.offset, text.length);
        text += part.text;
        offset = part.nextOffset;
      } while (offset !== undefined);
      assert.equal(calls, before);
      assert.equal(text.length, totalChars);
      return JSON.parse(text);
    },
  };
}

test('only spare bytes can restore the complete single snippet and its returned coverage', async t => {
  const f = fixture(t);
  const text = 'a'.repeat(799) + '🌙\r\nNo orchid is permitted.';
  const full = await f.search(text);
  assert.equal(full.results[0].snippet, text);
  assert.equal(full.coverage.selected.relevant, 0);
  assert.equal(full.coverage.returned.relevant, 1);
  assert.equal(full.coverage.firstResultTermOverlap, undefined);
  assert.deepEqual(full.truncation, { resultLimit: false, responseBudget: false, excerptPreview: false });
  assert.equal(full.continuation, undefined);

  const longer = '文'.repeat(1200);
  const size = Buffer.byteLength(JSON.stringify(await f.search(longer)));
  const exact = await f.search(longer, { maxUtf8Bytes: size });
  const tight = await f.search(longer, { maxUtf8Bytes: size, maxTokens: size - 1 });
  assert.equal(exact.results[0].snippet, longer);
  assert.equal(tight.results[0].snippet, longer.slice(0, 800));
  assert.deepEqual(tight.truncation, { ...exact.truncation, excerptPreview: true });
  assert.deepEqual(tight.attempts, exact.attempts);
  assert.deepEqual(tight.providerOutcomes, exact.providerOutcomes);
  assert.deepEqual(tight.coverage, exact.coverage);
  assert.equal(exact.continuation, undefined);
  const saved = await f.saved(tight);
  assert.equal(saved.results[0].snippet, exact.results[0].snippet);
  assert.deepEqual(saved.attempts, exact.attempts);
  assert.deepEqual(saved.coverage, exact.coverage);
});

test('selecting one result does not make a filtered pool a singleton', async t => {
  const snippet = 'a'.repeat(799) + '🌙\r\nNo orchid is permitted.';
  const results = [{ url, title: 'Notice', snippet }];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(String(input), 'https://api.keenable.ai/v1/search/public');
    assert.ok(JSON.parse(init.body).max_results >= results.length);
    return Response.json({ results });
  });
  const args = { query: 'orchid', providers: ['keenable'], mode: 'single', limit: 1, includeDomains: ['example.org'] };
  for (const count of [1, 2]) {
    if (count === 2) results.push({ url: 'https://example.org/b', title: 'Schedule', snippet: 'Tuesday' });
    const reply = await callTool(search, args);
    assert.equal(reply.isError, undefined, reply.content[0].text);
    const view = reply.structuredContent;
    assert.equal(view.coverage.candidatePool.entities, count);
    assert.equal(view.coverage.selected.entities, 1);
    assert.equal(view.coverage.answerAssessment, 'not_assessed');
    assert.equal(view.results[0].url, url);
    assert.equal(view.results[0].snippet, count === 1 ? snippet : snippet.slice(0, 799));
    assert.equal(view.truncation.excerptPreview, count === 2);
    if (count === 1) assert.equal(view.continuation, undefined);
    else {
      const saved = await callTool(read, { id: view.continuation.id });
      assert.equal(JSON.parse(saved.structuredContent.text).results[0].snippet, snippet);
    }
  }
});

test('the per-result ceiling, retained truncation, selected code and merge previews survive', async t => {
  const f = fixture(t);
  const text = 'x'.repeat(2800);
  assert.equal((await f.search(text)).results[0].snippet, text);
  for (const [source, args] of [[text + 'x'], ['x'.repeat(24001)], [text, { mode: 'merge' }]]) {
    const view = await f.search(source, args);
    assert.equal(view.results[0].snippet.length, 800);
    assert.equal(view.truncation.excerptPreview, true);
    const saved = await f.saved(view);
    assert.equal(saved.truncation.excerptPreview, source.length > 24000);
    assert.equal(saved.results[0].snippet, source.slice(0, 24000));
  }
  const code = '~~~js\r\nconst orchid = 2;\r\n~~~';
  const article = 'a'.repeat(900) + '\r\n' + code;
  const selected = await f.search(article);
  assert.equal(selected.results[0].snippet, code);
  assert.equal((await f.saved(selected)).results[0].snippet, article);
});

test('whitespace alone never expands a preview; keep the complete saved text otherwise', async t => {
  const f = fixture(t);
  const shown = 'The exception is not permitted. '.repeat(25);
  const blanks = [' ', '\u3000'.repeat(2000), '\u00a0', '\u202f', '\r\n', ' \t\r\n\u2028\u2029\u3000'];
  for (const suffix of blanks) {
    const text = shown + suffix;
    const view = await f.search(text);
    assert.equal(view.results[0].snippet, shown);
    assert.equal(view.truncation.excerptPreview, true);
    assert.equal((await f.saved(view)).results[0].snippet, text);
  }
  for (const suffix of ['\r\n\u3000not permitted.\u00a0 ', '\u202f。 ', '\u3000'.repeat(1999) + '字']) {
    const text = shown + suffix;
    const view = await f.search(text);
    assert.equal(view.results[0].snippet, text);
    assert.equal(view.truncation.excerptPreview, false);
    assert.equal(view.continuation, undefined);
  }
});

test('ignore formatting-only tails without stripping content from complete excerpts', async t => {
  const f = fixture(t);
  const shown = 'The exception is not permitted. '.repeat(25);
  const empty = '\r\n\u3000\u200b\u202e\u2066\u2069\u202f\t';
  for (const [suffix, restore] of [
    ['\u200b'.repeat(2000), false],
    ['\u200d'.repeat(2000), false],
    ['\u200c\u2060\ufe0f\u00ad\u034f\u3000', false],
    [empty.repeat(200), false],
    [empty + '👩‍💻' + empty, true],
    ['\u200b'.repeat(1999) + '字', true],
  ]) {
    const text = shown + suffix;
    const view = await f.search(text);
    assert.equal(view.results[0].snippet, restore ? text : shown);
    assert.equal(view.truncation.excerptPreview, !restore);
    if (restore) assert.equal(view.continuation, undefined);
    else assert.equal((await f.saved(view)).results[0].snippet, text);
  }
});

test('a packed preview keeps its original excerpt and the saved date diagnostics', async t => {
  const snippet = 'a'.repeat(800) + ' tail text of 80 chars ' + 'b'.repeat(57);
  t.mock.method(performance, 'now', () => 0);
  t.mock.method(globalThis, 'fetch', async (input) => {
    assert.match(String(input), /^https:\/\/mcp\.exa\.ai\//u);
    return Response.json({ result: { structuredContent: { results: [{
      url: 'https://blog.python.org/a', title: 'T',
      publishedDate: '2026-12-15T00:00:00Z', text: snippet,
    }] } } });
  });
  const reply = await callTool(search, {
    query: 'tail', includeDomains: ['blog.python.org'],
    since: '2026-12-15', until: '2026-12-15', mode: 'single',
    limit: 1, providers: ['exa'], timeoutMs: 7500, maxUtf8Bytes: 2340,
  });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  const view = reply.structuredContent;
  assert.equal(view.truncation.responseBudget, false);
  assert.equal(view.truncation.excerptPreview, true);
  assert.equal(view.dateFilter, undefined);
  assert.equal(view.results[0].snippet, snippet.slice(0, 800));
  const result = await callTool(read, { id: view.continuation.id });
  assert.equal(result.isError, undefined, result.content[0].text);
  const saved = JSON.parse(result.structuredContent.text);
  assert.equal(saved.dateFilter.since, '2026-12-15');
  assert.equal(saved.results[0].snippet, snippet);
});
