import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { webSearch } from '../lib/search.mjs';
import { searchCitation } from '../lib/citation-search.mjs';
import { CITATION_VENDOR, VENDOR_ORDER } from '../lib/search-providers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STDIO_ENTRY = path.join(ROOT, 'bin', 'stdio.mjs');
const CITATION_URL_RE = /^https:\/\/(?:www\.rfc-editor\.org\/rfc\/|api\.crossref\.org\/works\/)/u;

const RFC_9110 = {
  doc_id: 'RFC9110',
  title: 'HTTP Semantics',
  authors: ['R. Fielding, Ed.', 'M. Nottingham, Ed.'],
  pub_date: 'June 2022',
  status: 'INTERNET STANDARD',
};

const DOI_12345 = {
  message: {
    DOI: '10.5555/12345',
    title: ['Example Crossref Record'],
    author: [{ given: 'Ada', family: 'Lovelace' }],
    published: { 'date-parts': [[2024, 6]] },
  },
};

function urlOf(input) {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

async function withMockFetch(handler, run) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = urlOf(input);
    seen.push(url);
    return handler(url, init);
  };
  try {
    return await run(seen);
  } finally {
    globalThis.fetch = original;
  }
}

test('a Crossref field lookup can cite an unsigned work without inventing authors or date precision', async () => {
  const id = '10.1007/978-3-030-58558-7';
  const work = { DOI: id, title: ['Computer Vision – ECCV 2020'], editor: [{ family: 'Vedaldi' }],
    'container-title': ['Lecture Notes in Computer Science'], published: { 'date-parts': [[2020]] } };
  await withMockFetch(() => Response.json({ message: work }), async (seen) => {
    const fields = [id + ' title', 'What is the publication date of https://doi.org/' + id + '?',
      id + ' publication year', '请问 ' + id + ' 的题名是什么？', 'the title for ' + id,
      'le titre de ' + id, 'el título de ' + id, id + ' のタイトル'];
    for (const query of fields) {
      const [row] = await searchCitation(undefined, query, 1);
      assert.deepEqual(row, { url: 'https://doi.org/' + id, title: work.title[0],
        snippet: [work.title[0], work['container-title'][0], '2020', id].join(' · ') });
    }
    assert.deepEqual(seen, fields.map(() => 'https://api.crossref.org/works/' + encodeURIComponent(id)));
    work.author = [];
    assert.equal((await searchCitation(undefined, id + ' title', 1))[0].title, work.title[0]);
    for (const q of [id, id + ' 题名和作者', 'who wrote ' + id, id + ' citation', id + ' metadata',
      id + ' title and year', id + ' title and', id + ' who title',
      'le titre et auteur de ' + id, 'el título y autor de ' + id, id + ' のタイトルと著者']) {
      await assert.rejects(() => searchCitation(undefined, q, 1), { code: 'INVALID_RESPONSE' }, q);
    }
    const before = seen.length;
    assert.deepEqual(await searchCitation(undefined, id + ' not the title', 1), []);
    assert.equal(seen.length, before); // A rejected query must not open the registry route.
  });
});

test('required Crossref fields come from the request, never the DOI spelling', async () => {
  const id = '10.5555/author-title-year';
  const record = { DOI: id, title: ['Title with no date'] };
  let work = record;
  await withMockFetch(() => Response.json({ message: work }), async () => {
    assert.equal((await searchCitation(undefined, id + ' title', 1))[0].title, work.title[0]);
    for (const q of [id, id + ' author', id + ' year', id + ' 发表日期']) {
      await assert.rejects(() => searchCitation(undefined, q, 1), { code: 'INVALID_RESPONSE' }, q);
    }
    for (const bad of [{ DOI: '10.5555/other' }, { title: ['  '] }, { author: {} }, { author: [{}] }]) {
      work = { ...record, ...bad };
      await assert.rejects(() => searchCitation(undefined, id + ' title', 1), { code: 'INVALID_RESPONSE' });
    }
    work = { ...record, author: [{ name: 'A Collective' }] };
    assert.equal((await searchCitation(undefined, id + ' title', 1))[0].snippet,
      'Title with no date · A Collective · ' + id);
    work.published = { 'date-parts': [[]] };
    await assert.rejects(() => searchCitation(undefined, id + ' publication date', 1), { code: 'INVALID_RESPONSE' });
  });
});

test('explicit options.endpoints never bypasses to public citation registries', async () => {
  await withMockFetch(async () => new Response('down', { status: 500 }), async (seen) => {
    await assert.rejects(() =>
      webSearch('RFC 9110 title and authors', {
        endpoints: { exa: 'http://127.0.0.1:1/exa' },
        maxProviders: 1,
      }),
    );
    assert.ok(seen.length > 0);
    assert.ok(!seen.some((u) => CITATION_URL_RE.test(u)));
  });
});

test('404/410 from citation registry yields clean empty rather than ALL_VENDORS_FAILED, while 500 stays failed', async () => {
  await withMockFetch(async (url) => {
    if (url.endsWith('/rfc99999.json')) return new Response('Not Found', { status: 404 });
    if (url.includes('10.5555%2F410')) return new Response('Gone', { status: 410 });
    return new Response('err', { status: 500 });
  }, async (seen) => {
    assert.deepEqual(await searchCitation(undefined, 'RFC 99999 title and authors', 5), []);
    assert.deepEqual(await searchCitation(undefined, '10.5555/410 title and authors', 5), []);

    seen.length = 0;
    const fastRfc = await webSearch('RFC 99999 title and authors', { maxProviders: 1 });
    assert.deepEqual(seen, ['https://www.rfc-editor.org/rfc/rfc99999.json']);
    assert.deepEqual(fastRfc.results, []);
    assert.equal(fastRfc.attempts[0].outcome, 'empty');
    assert.deepEqual(fastRfc.providerOutcomes, { withCandidates: 0, empty: 1, failed: 0 });

    seen.length = 0;
    const fastDoi = await webSearch('10.5555/410 title and authors', { maxProviders: 1 });
    assert.deepEqual(seen, ['https://api.crossref.org/works/10.5555%2F410']);
    assert.deepEqual(fastDoi.results, []);
    assert.equal(fastDoi.attempts[0].outcome, 'empty');
  });

  // 500 outage still fails honestly without exceeding Fast 1-provider budget.
  await withMockFetch(async () => new Response('boom', { status: 500 }), async (seen) => {
    await assert.rejects(
      () => webSearch('RFC 99998 title and authors', { maxProviders: 1 }),
      (err) => err.code === 'ALL_VENDORS_FAILED' && err.attemptCount === 1 && err.attempts[0].outcome === 'failed',
    );
    assert.deepEqual(seen, ['https://www.rfc-editor.org/rfc/rfc99998.json']);
  });
});

test('Full auto restores parallel first web wave after citation 404 miss and keeps all-empty clean', async () => {
  let inFlightWeb = 0;
  let maxInFlightWeb = 0;
  await withMockFetch(async (url) => {
    if (url === 'https://www.rfc-editor.org/rfc/rfc99997.json') {
      return new Response('Not Found', { status: 404 });
    }
    inFlightWeb++;
    maxInFlightWeb = Math.max(maxInFlightWeb, inFlightWeb);
    await new Promise((r) => setTimeout(r, 30));
    inFlightWeb--;
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async (seen) => {
    let attempts;
    try {
      const res = await webSearch('RFC 99997 title and authors');
      attempts = res.attempts;
      assert.deepEqual(res.results, []);
      assert.equal(res.providerOutcomes.failed, 0);
    } catch (err) {
      // Even if a vendor parser treats generic empty JSON as failed, citation itself must be empty & Wave 1 parallel.
      attempts = err.attempts;
    }
    assert.equal(seen[0], 'https://www.rfc-editor.org/rfc/rfc99997.json');
    assert.equal(attempts[0].vendor, CITATION_VENDOR.label);
    assert.equal(attempts[0].outcome, 'empty');
    assert.ok(maxInFlightWeb >= 2, `expected parallel first web wave after citation miss, got maxInFlight=${maxInFlightWeb}`);
  });
});

test('RFC Editor 429 Retry-After cools citation:rfc only and does not pollute healthy Crossref DOI', async () => {
  await withMockFetch(async (url) => {
    if (url === 'https://www.rfc-editor.org/rfc/rfc9110.json') {
      return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '2' } });
    }
    if (url === 'https://api.crossref.org/works/10.5555%2F12345') {
      return new Response(JSON.stringify(DOI_12345), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('down', { status: 500 });
  }, async (seen) => {
    await assert.rejects(() => webSearch('RFC 9110 title and authors', { maxProviders: 1 }));
    assert.deepEqual(seen, ['https://www.rfc-editor.org/rfc/rfc9110.json']);

    // Healthy Crossref DOI must still succeed directly without being polluted by RFC 429.
    seen.length = 0;
    const doi = await webSearch('10.5555/12345 title and authors');
    assert.deepEqual(seen, ['https://api.crossref.org/works/10.5555%2F12345']);
    assert.equal(doi.vendor, CITATION_VENDOR.label);
    assert.equal(doi.results[0].title, 'Example Crossref Record');
    assert.equal(doi.skipReasons.exa, 'citation_match');
    assert.equal(doi.coverage.stopReason, 'citation_match');
    assert.equal(doi.rateLimitedProviders, undefined);

    // Follow-up RFC query still respects RFC cooldown and keeps public 'citation' tag.
    seen.length = 0;
    await assert.rejects(() => webSearch('RFC 9110 title and authors', { maxProviders: 1 }));
    assert.ok(!seen.some((u) => CITATION_URL_RE.test(u)));
  });
});

test('real MCP tools/list & tools/call outputSchema validates citation_match across presets and Fast 404 empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nue-mcp-schema-'));
  const logFile = path.join(tmpDir, 'fetch.log');
  const preloadFile = path.join(tmpDir, 'preload.mjs');
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(preloadFile, `
    import fs from 'node:fs';
    const log = process.env.MOCK_FETCH_LOG;
    const RFC = ${JSON.stringify(RFC_9110)};
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fs.appendFileSync(log, url + '\\n');
      if (url === 'https://www.rfc-editor.org/rfc/rfc9110.json') {
        return new Response(JSON.stringify(RFC), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://www.rfc-editor.org/rfc/rfc99999.json') {
        return new Response('Not Found', { status: 404 });
      }
      return new Response('down', { status: 500 });
    };
  `);

  const childEnv = { ...process.env, MOCK_FETCH_LOG: logFile };
  delete childEnv.NUE_PRESET;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', preloadFile, STDIO_ENTRY],
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'citation-hardening', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'nue_mcp_search_with_controls');
    assert.ok(tool);

    const skipSchema = tool.outputSchema?.properties?.skipReasons;
    const skipEnum = (skipSchema?.additionalProperties ?? Object.values(skipSchema?.patternProperties ?? {})[0])?.enum;
    assert.ok(skipEnum?.includes('citation_match'));
    assert.deepEqual(tool.inputSchema?.properties?.providers?.items?.enum, VENDOR_ORDER);

    const presets = [undefined, ...(tool.inputSchema?.properties?.preset?.enum ?? ['fast', 'normal', 'deep', 'max'])];
    for (const preset of presets) {
      fs.writeFileSync(logFile, '');
      const args = preset ? { query: 'RFC 9110 title and authors', preset } : { query: 'RFC 9110 title and authors' };
      const res = await client.callTool({ name: 'nue_mcp_search_with_controls', arguments: args });
      assert.notEqual(res.isError, true, `preset=${preset ?? 'default'}: ${JSON.stringify(res)}`);
      assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split('\n'), ['https://www.rfc-editor.org/rfc/rfc9110.json']);
      const sc = res.structuredContent;
      assert.equal(sc.attempts[0].vendor, CITATION_VENDOR.label);
      assert.equal(sc.coverage.basis, 'term_overlap');
      assert.equal(sc.coverage.stopReason, 'citation_match');
      for (const reason of Object.values(sc.skipReasons)) assert.ok(skipEnum.includes(reason));
      if (preset === 'fast') {
        for (const reason of Object.values(sc.skipReasons)) assert.equal(reason, 'max_providers');
      } else {
        assert.equal(sc.skipReasons.exa, 'citation_match');
      }
    }

    // Fast 404 returns valid empty MCP structuredContent within 1 upstream.
    fs.writeFileSync(logFile, '');
    const emptyRes = await client.callTool({
      name: 'nue_mcp_search_with_controls',
      arguments: { query: 'RFC 99999 title and authors', preset: 'fast' },
    });
    assert.notEqual(emptyRes.isError, true);
    assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split('\n'), ['https://www.rfc-editor.org/rfc/rfc99999.json']);
    assert.deepEqual(emptyRes.structuredContent.results, []);
    assert.deepEqual(emptyRes.structuredContent.providerOutcomes, { withCandidates: 0, empty: 1, failed: 0 });
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
