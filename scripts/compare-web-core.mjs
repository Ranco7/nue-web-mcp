import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { decodeEntities } from '../lib/html-extraction.mjs';
import { startHttpServer } from '../lib/http.mjs';
import { createServer } from '../lib/server.mjs';
import { sets } from './web-core-fixtures.mjs';

const [split, ...options] = process.argv.slice(2);
const urlOnly = options.includes('--cite-url-only');
const requested = options.filter(value => value !== '--cite-url-only');
const phase = sets[split];
const pairedHttp = split === 'followup' || split === 'repeatHoldout';
if (!phase || !Object.hasOwn(sets, split)) throw Error('Use tune, holdout, followup or repeatHoldout, followed by optional vendor names');
const vendors = ['nue', 'exa', 'parallel', 'firecrawl'];
const selected = requested.length ? [...new Set(requested)] : vendors;
if (selected.some(name => !vendors.includes(name))) throw Error('Unknown vendor');
const timeout = 25000;
const textBudget = 12000;
const searchObjective = 'Put the single best source for the supplied query first.';
const readObjective = 'Return the main text of the supplied URL.';
const endpoints = {
  exa: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa',
  parallel: 'https://mcp.parallel.ai/mcp',
  firecrawl: 'https://mcp.firecrawl.dev/v2/mcp',
};

function toolsFor(vendor, task, fixture) {
  const { url, query } = fixture;
  if (task === 'search') {
    if (vendor === 'nue') return ['nue_mcp_search', { query, limit: 5 }];
    if (vendor === 'exa') return ['web_search_exa', { query, numResults: 5, objective: searchObjective }];
    if (vendor === 'parallel') return ['web_search', { search_queries: [query], objective: searchObjective }];
    return ['firecrawl_search', { query, limit: 5, objective: searchObjective }];
  }
  if (vendor === 'nue') return task === 'cite'
    ? ['nue_mcp_read_pages', { urls: [url], query, maxOutputChars: textBudget }]
    : ['nue_mcp_fetch', { url, maxChars: textBudget, maxOutputChars: textBudget + 2000 }];
  if (vendor === 'exa') return ['web_fetch_exa', { urls: [url], maxCharacters: textBudget }];
  if (vendor === 'parallel') return ['web_fetch', { urls: [url], objective: query ?? readObjective, full_content: task === 'read' }];
  return ['firecrawl_scrape', { url, objective: query ?? readObjective, formats: ['markdown'] }];
}

function textContent(reply) {
  return reply.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
}

function payload(reply, vendor) {
  if (reply.isError) throw Error(textContent(reply) || 'Empty MCP tool error');
  if (vendor === 'exa') return textContent(reply);
  return reply.structuredContent ?? JSON.parse(textContent(reply));
}

function rateState(error) {
  const message = String(error.message);
  if (error.code === 429 || /\b429\b|rate[_ ]limit|rate.?limited|daily limit|quota (?:exceeded|exhausted)|out of credits/iu.test(message)) return 'quota';
  if (error.code === 401 || /\b401\b|unauthorized|api key required|authentication required/iu.test(message)) return 'auth';
  if (/time(?:d)?[ _-]?out|deadline exceeded/iu.test(message)) return 'timeout';
  return 'error';
}

function canonical(raw, fixture) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return;
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/^www\./u, '');
  let path = url.pathname.replace(/\/$/u, '');
  if (fixture.post && /^(?:(?:api(?:\.d)?\.|mobile\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx)\.com)$/u.test(host)) {
    const match = /\/(?:status|statuses)\/(\d+)(?:\/(?:video|photo)\/\d+)?$/u.exec(path);
    if (match) return 'x:' + match[1];
  }
  if (fixture.versions && host === 'docs.python.org') path = path.replace(/^\/3\.\d+\//u, '/3/');
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|trk|fbclid|gclid|ref_src)$/iu.test(key)) url.searchParams.delete(key);
  }
  return host + path + url.search;
}

function sourceIsExpected(source, fixture) {
  const key = canonical(source, fixture);
  return Boolean(key && [fixture.url, ...(fixture.aliases ?? [])].some(url => canonical(url, fixture) === key));
}

function exaSources(data) {
  const headers = [...data.matchAll(/^URL(?: Source)?:\s*(https?:\/\/[^\s]+)[^\S\r\n]*/gmu)];
  return headers.map((item, index) => ({ url: item[1], text: data.slice(item.index + item[0].length, headers[index + 1]?.index) }));
}

function firstSource(vendor, data) {
  if (vendor === 'exa') return exaSources(data)[0]?.url;
  if (vendor === 'firecrawl') return (data.web ?? data.data?.web)?.[0]?.url;
  return data.results?.[0]?.url;
}

function pageParts(vendor, task, data) {
  if (vendor === 'exa') return exaSources(data);
  if (vendor === 'nue') {
    if (task === 'read' || urlOnly || split === 'followup') return [{ url: data.metadata?.finalUrl ?? data.url, text: data.text, reader: data.metadata?.extractor }];
    const row = data.results?.[0];
    if (row?.error) throw Error(row.error);
    return (row?.passages ?? []).map(p => ({ url: row.finalUrl ?? row.url, text: p.text, reader: row.reader, scope: row.passageScope?.kind }));
  }
  if (vendor === 'parallel') return (data.results ?? []).flatMap(row => {
    const texts = typeof row.full_content === 'string' ? [row.full_content] : row.excerpts ?? [];
    return texts.map(text => ({ url: row.url, text: typeof text === 'string' ? text : text.text }));
  });
  const row = data.data?.markdown ? data.data : data;
  if (row.error && !row.markdown) throw Error(String(row.error));
  return [{ url: row.metadata?.sourceURL ?? row.metadata?.url ?? row.sourceUrl ?? row.url, text: row.markdown }];
}

function normalized(text) {
  const characters = [], starts = [], ends = [];
  for (const { 0: token, index } of text.matchAll(/`+|\*{2,3}|&(?:#x?[a-f0-9]+|\w+);|\s+|./gisu)) {
    if (token.startsWith('`') || /^\*{2,3}$/u.test(token)) continue;
    const decoded = decodeEntities(token);
    const visible = /^\s+$/u.test(decoded) ? ' ' : decoded;
    if (visible === ' ' && characters.at(-1) === ' ') continue;
    characters.push(visible);
    for (let unit = 0; unit < visible.length; unit++) {
      starts.push(index);
      ends.push(index + token.length);
    }
  }
  return { text: characters.join(''), starts, ends };
}

function measure(vendor, task, data, fixture) {
  if (task === 'search') {
    const first = firstSource(vendor, data);
    return { hit: sourceIsExpected(first, fixture), ...(first && { first }) };
  }
  let left = textBudget;
  const rows = [];
  for (const part of pageParts(vendor, task, data)) {
    if (typeof part.text !== 'string') continue;
    const text = part.text.slice(0, left);
    left -= text.length;
    if (sourceIsExpected(part.url, fixture)) rows.push({ ...part, text, normalized: normalized(text) });
    if (!left) break;
  }
  const source = rows[0]?.url;
  if (task === 'read') {
    const missing = fixture.anchors.filter(anchor =>
      !rows.some(row => row.normalized.text.includes(normalized(anchor).text)));
    return { hit: missing.length === 0, matched: fixture.anchors.length - missing.length, expected: fixture.anchors.length,
      chars: textBudget - left, ...(source && { source }), ...(rows[0]?.reader && { reader: rows[0].reader }) };
  }
  const expected = normalized(fixture.quote).text;
  for (const row of rows) {
    const at = row.normalized.text.indexOf(expected);
    if (at === -1) continue;
    const start = row.normalized.starts[at], end = row.normalized.ends[at + expected.length - 1];
    return { hit: true, source: row.url, reference: fixture.url,
      quote: row.text.slice(start, end), start, end, partSha256: createHash('sha256').update(row.text).digest('hex'),
      ...(row.reader && { reader: row.reader }), ...(row.scope && { scope: row.scope }) };
  }
  return { hit: false, chars: textBudget - left, ...(source && { source }), ...(rows[0]?.reader && { reader: rows[0].reader }) };
}

const sequence = [];
for (let index = 0; index < Math.max(...Object.values(phase).map(rows => rows.length)); index++) {
  for (const task of urlOnly ? ['cite'] : ['read', 'search', 'cite']) {
    const fixture = phase[task][index];
    if (!fixture) continue;
    sequence.push([task, fixture]);
    if (pairedHttp && task === 'search') sequence.push([task, fixture, true]);
  }
}
const proxy = process.env.NUE_COMPARE_PROXY === '1' ? new EnvHttpProxyAgent() : undefined;
const previousDispatcher = getGlobalDispatcher();
if (proxy) setGlobalDispatcher(proxy);
const context = new AsyncLocalStorage();
const originalFetch = globalThis.fetch;
let loopbackCase;
globalThis.fetch = (...args) => {
  const active = loopbackCase ?? context.getStore();
  if (active) active.fetches++;
  return originalFetch(...args);
};

async function run(vendor) {
  const client = new Client({ name: 'nue-core-comparison', version: '1.0.0' });
  let server, service, initializationError;
  try {
    if (vendor === 'nue' && pairedHttp) {
      service = await startHttpServer({ host: '127.0.0.1', port: 0, authToken: '', toolset: 'full', apiKey: '',
        fetch: proxy ? { dispatcher: proxy } : {} });
      await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
        fetch: (input, init) => originalFetch(input, { ...init, dispatcher: previousDispatcher }),
      }));
    } else if (vendor === 'nue') {
      server = createServer({ toolset: 'full', apiKey: '', fetch: proxy ? { dispatcher: proxy } : {} });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(remote);
      await client.connect(local);
    } else {
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoints[vendor]), {
        fetch: (input, init) => fetch(input, {
          ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
        }),
      }));
    }
  } catch (error) {
    initializationError = rateState(error);
    console.log(JSON.stringify({ split, vendor, task: 'initialize', status: initializationError, calls: 0 }));
  }
  const blocked = new Map();
  try {
    for (const [task, fixture, repeat] of sequence) {
      const identity = { split, vendor, task, id: fixture.id,
        ...(repeat && { repeat: true }), ...((urlOnly || (split === 'followup' && task === 'cite')) && { input: 'url' }), ...(fixture.kind && { kind: fixture.kind }) };
      const operation = task === 'search' ? 'search' : 'read';
      const reason = initializationError ?? blocked.get(operation);
      if (reason) {
        console.log(JSON.stringify({ ...identity, status: reason + '_skipped', calls: 0 }));
        continue;
      }
      const [name, args] = identity.input === 'url' ? toolsFor(vendor, 'read', { url: fixture.url }) : toolsFor(vendor, task, fixture);
      const observed = { fetches: 0 };
      if (service) loopbackCase = observed;
      const start = performance.now();
      let result, elapsedMs;
      try {
        const call = () => client.callTool({ name, arguments: args }, undefined, { timeout });
        const reply = await (vendor === 'nue' ? context.run(observed, call) : call());
        elapsedMs = Number((performance.now() - start).toFixed(3));
        result = { status: 'completed', ...measure(vendor, task, payload(reply, vendor), fixture) };
      } catch (error) {
        const status = rateState(error);
        result = { status, ...(!['quota', 'auth'].includes(status) && { error: error.message.slice(0, 250) }) };
        if (['quota', 'auth'].includes(status)) blocked.set(operation, status);
      }
      loopbackCase = undefined;
      console.log(JSON.stringify({ ...identity, calls: 1, elapsedMs: elapsedMs ?? Number((performance.now() - start).toFixed(3)),
        ...(vendor === 'nue' && observed), ...result }));
    }
  } finally {
    await client.close();
    await server?.close();
    if (service) {
      service.server.closeAllConnections();
      await new Promise(resolve => service.server.close(resolve));
    }
  }
}

try {
  for (const vendor of selected) await run(vendor);
} finally {
  globalThis.fetch = originalFetch;
  if (proxy) {
    setGlobalDispatcher(previousDispatcher);
    await proxy.close();
  }
}
