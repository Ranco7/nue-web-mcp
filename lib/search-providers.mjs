import { retainExcerpt, upstreamExcerpt } from './search-excerpts.mjs';
import { searchCitation } from './citation-search.mjs';
import { selectSearchExcerpt } from './passages.mjs';
import { VendorError, postForText, oneLine } from './util.mjs';
import { parseMcpEnvelope } from './mcp-envelope.mjs';

/** Exa's public MCP endpoint (JSON-RPC over HTTP; SSE or JSON responses). */
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp';
/** Parallel's public MCP endpoint (JSON-RPC over HTTP; JSON responses). */
const PARALLEL_MCP_URL = 'https://search.parallel.ai/mcp';
/** Firecrawl's public REST API; `/v2/search` is appended. */
const FIRECRAWL_API_URL = 'https://api.firecrawl.dev';
/** Keenable's public REST API; `/v1/search/public` is appended. */
const KEENABLE_API_URL = 'https://api.keenable.ai';
/** Keenable's mandatory anonymous app id header, matching the upstream client. */
const KEENABLE_TITLE = 'hermes-agent';

/** Cap on snippet length so a verbose vendor cannot flood the model's context. */
const SNIPPET_LIMIT = 800;
export const MAX_RESULTS_LIMIT = 20;

/** `Published: N/A`, `null`, `''` and junk all mean "no date". */
function cleanDate(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || /^n\/?a$/iu.test(trimmed) || trimmed === 'null') return undefined;
  return trimmed;
}

/**
 * Build one normalized result, omitting empty optional fields.
 *
 * `id` is the canonical URL itself. OpenAI's canonical `fetch` tool takes a
 * document `id` (not a URL), and requires identifiers to be *stable*, so that a
 * later `fetch` resolves the same document. A per-response counter (`r1`, `r2`)
 * would not survive a round trip; the URL does, and it is also what citations
 * need.
 *
 * @returns {{ id: string, title: string, url: string, snippet?: string, publishedAt?: string } | undefined}
 */
function toResult({ url, title, snippet, publishedAt, sourceScore, canonicalUrl, matchText, structuredDoi, syndicationText }) {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  if (!URL.canParse(cleanUrl) || !/^https?:\/\/\S+$/iu.test(cleanUrl)) return undefined;
  const parsed = new URL(cleanUrl);
  if (parsed.username || parsed.password) return undefined;
  const cleanTitle = oneLine(title, 300);
  const cleanSnippet = oneLine(snippet, SNIPPET_LIMIT);
  const date = cleanDate(publishedAt);
  return {
    id: cleanUrl,
    canonicalUrl,
    ...(typeof structuredDoi==='string' ? {structuredDoi} : {}),
    matchText: oneLine(matchText ?? snippet, 3200),
    ...(typeof syndicationText==='string'?{syndicationText:syndicationText.slice(0,3200)}:{}),
    ...(Number.isFinite(sourceScore) ? {sourceScore} : {}),
    title: cleanTitle.length > 0 ? cleanTitle : cleanUrl,
    url: cleanUrl,
    ...(cleanSnippet.length > 0 ? { snippet: cleanSnippet } : {}),
    ...(date === undefined ? {} : { publishedAt: date }),
  };
}

function normalizeResults(rows, snippetQuery, retainEvidence) {
  const seen = new Set();
  const results = [];
  for (const [index, row] of rows.entries()) {
    const result = toResult(row);
    if (!result || seen.has(result.url)) continue;
    if (snippetQuery && typeof row.snippet === 'string' && row.snippet.length > SNIPPET_LIMIT)
      result.snippet = selectSearchExcerpt(row.snippet, snippetQuery, SNIPPET_LIMIT);
    if (retainEvidence && typeof row.snippet === 'string' && (row.snippet.length > SNIPPET_LIMIT || /[\r\n\t]/u.test(row.snippet)))
      result[upstreamExcerpt] = retainExcerpt(row.snippet, result.url);
    seen.add(result.url);
    results.push({ ...result, sourceRank: index + 1 });
    if (results.length === MAX_RESULTS_LIMIT) break;
  }
  return results;
}

/**
 * Parse Exa's `---`-separated `Title:` / `URL:` / `Highlights:` blocks.
 *
 * `Highlights:` runs until the next labelled field; a URL is only taken from a
 * block's `URL:` line, so links that merely appear inside highlights are not
 * returned as results.
 *
 * @param {string} text - the MCP tool text payload.
 * @returns {object[]} raw rows in vendor order.
 */
export function parseExaSearchText(text) {
  const rows = [];
  const lines = String(text).replace(/\r\n?/gu, '\n').split('\n');
  let title = '', url = '', published = '', inHighlights = false, fence;
  let highlightLines = [];
  function finish() {
    if (url) rows.push({ url, title, snippet: highlightLines.join('\n'), publishedAt: published });
    title = url = published = ''; highlightLines = []; inHighlights = false; fence = undefined;
  }
  for (const [i,line] of lines.entries()) {
    // A rule inside Markdown is not a record separator. A new record needs protocol headers.
    if (line.trimEnd() === '---') {
      let next=i+1;
      while (next < lines.length && !lines[next].trim()) next++;
      const hasTitle = /^Title:/.test(lines[next] ?? '');
      let field = next + Number(hasTitle);
      while (field < lines.length && !lines[field].trim()) field++;
      if (/^URL:\s*https?:\/\/\S+\s*$/iu.test(lines[field] ?? '')) {
        field++;
        while (/^(?:Published|Author):/.test(lines[field] ?? '')) field++;
        const hasBody = /^(?:Highlights|Text):/u.test(lines[field] ?? '');
        // Short URL-only fixtures need a payload. Inside a truncated code fence
        // require payload framing as well, so a literal Title/URL example survives.
        if ((hasTitle && !fence) || hasBody) { finish(); continue; }
      }
    }
    if (inHighlights) {
      const mark = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line);
      if (mark) {
        if (fence && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
        else if (!fence && !(mark[1][0] === '`' && mark[2].includes('`'))) fence = mark[1];
        highlightLines.push(line); continue;
      }
      // Some upstream versions place the author footer after the highlight.
      if (!fence && /^Author:/.test(line)) {
        let next = i+1;
        while (next < lines.length && !lines[next].trim()) next++;
        if (next === lines.length || lines[next] === '---') continue;
      }
      highlightLines.push(line); continue;
    }
    if (line.startsWith('Title:')) title = line.slice(6).trim();
    else if (line.startsWith('URL:')) url = line.slice(4).trim();
    else if (line.startsWith('Published:')) published = line.slice(10).trim();
    else if (/^(?:Highlights|Text):/.test(line)) {
      inHighlights = true;
      const first = line.slice(line.indexOf(':') + 1).replace(/^ /u,'');
      if (first) {
        highlightLines.push(first);
        fence = /^ {0,3}(`{3,}|~{3,})[^`]*$/u.exec(first)?.[1];
      }
    }
  }
  finish();
  return rows;
}

/**
 * Exa via its public MCP `web_search_exa` tool.
 *
 * @param {string} endpoint
 * @param {string} query
 * @param {number} limit
 * @param {AbortSignal} signal
 * @returns {Promise<object[]>}
 */
async function searchExa(endpoint, query, limit, signal, objective) {
  const body = await postForText(
    endpoint,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query, numResults: limit, objective },
      },
    },
    { accept: 'application/json, text/event-stream' },
    signal,
    'Exa',
  );
  return parseExaSearchResponse(body);
}

// Decode both MCP response shapes while preserving the upstream order and excerpts.
export function parseExaSearchResponse(body) {
  const envelope = parseMcpEnvelope('Exa', body);
  const structured = envelope.structured?.results;
  if (Array.isArray(structured)) {
    const rows = structured.map(row => ({
      url: row?.url, title: row?.title, publishedAt: row?.publishedDate,
      structuredDoi: row?.doi ?? row?.metadata?.doi,
      syndicationText: row?.text ?? row?.summary,
      snippet: (Array.isArray(row?.highlights) && row.highlights.filter(s => typeof s === 'string' && s.trim()).join('\n\n')) || row?.text || row?.summary,
    }));
    if (rows.some(row => toResult(row)) || !envelope.text.trim()) return rows;
  }
  const rows = envelope.texts.flatMap(parseExaSearchText);
  if (!rows.length && !/^no (?:search )?results(?: (?:found|available))?[.!]?(?:\s+Please try a different query[.!]?)?$/i.test(envelope.text.trim()))
    throw invalidResponse('Exa', 'unrecognized result text');
  return rows;
}

/** Random session id for Parallel's free-tier rate limiting (carries no user identity). */
function randomSessionId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Parallel via its public MCP `web_search` tool.
 *
 * @param {string} endpoint
 * @param {string} query
 * @param {number} limit
 * @param {AbortSignal} signal
 * @returns {Promise<object[]>}
 */
async function searchParallel(endpoint, query, limit, signal, objective) {
  const body = await postForText(
    endpoint,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search',
        arguments: {
          objective,
          search_queries: [query],
          session_id: randomSessionId(),
        },
      },
    },
    { accept: 'application/json, text/event-stream' },
    signal,
    'Parallel',
  );
  const envelope = parseMcpEnvelope('Parallel', body);
  const payload = Array.isArray(envelope.structured?.results)
    ? envelope.structured : parseJson(envelope.text, 'Parallel');
  const rows = requireRows(payload?.results, 'Parallel');
  return rows.map((row) => ({
    url: row?.url,
    canonicalUrl: row?.canonicalUrl ?? row?.canonical_url ?? row?.metadata?.canonicalUrl,
    structuredDoi: row?.doi ?? row?.metadata?.doi,
    matchText: row?.markdown ?? row?.text,
    sourceScore: row?.score ?? row?.relevance_score,
    title: row?.title,
    snippet: Array.isArray(row?.excerpts)
      ? row.excerpts.filter((value) => typeof value === 'string').join('\n\n')
      : (row?.excerpt ?? row?.description),
    publishedAt: row?.publish_date ?? row?.published_date,
  }));
}

/**
 * Firecrawl via its public REST `/v2/search` endpoint (no Authorization).
 *
 * @param {string} endpoint
 * @param {string} query
 * @param {number} limit
 * @param {AbortSignal} signal
 * @param {string} _objective
 * @param {(until: number) => void} [observeRetryAt]
 * @returns {Promise<object[]>}
 */
async function searchFirecrawl(endpoint, query, limit, signal, _objective, observeRetryAt) {
  const body = await postForText(
    `${endpoint}/v2/search`,
    { query, limit },
    {},
    signal,
    'Firecrawl',
    { observeRetryAt },
  );
  const payload = parseJson(body, 'Firecrawl');
  const web = payload?.data?.web ?? payload?.data;
  const rows = requireRows(Array.isArray(web) ? web : payload?.web, 'Firecrawl');
  return rows.map((row) => ({
    url: row?.url,
    canonicalUrl: row?.canonicalUrl ?? row?.canonical_url ?? row?.metadata?.canonicalUrl,
    structuredDoi: row?.doi ?? row?.metadata?.doi,
    matchText: row?.markdown ?? row?.text,
    sourceScore: row?.score ?? row?.relevance_score,
    title: row?.title ?? row?.metadata?.title,
    snippet: row?.description ?? row?.metadata?.description ?? row?.markdown,
    publishedAt: row?.publishedAt ?? row?.metadata?.publishedTime,
  }));
}

/**
 * Keenable via its public REST `/v1/search/public` endpoint.
 *
 * Requires the `X-Keenable-Title` header; without it the endpoint refuses the
 * request outright.
 *
 * @param {string} endpoint
 * @param {string} query
 * @param {number} limit
 * @param {AbortSignal} signal
 * @returns {Promise<object[]>}
 */
async function searchKeenable(endpoint, query, limit, signal) {
  const body = await postForText(
    `${endpoint}/v1/search/public`,
    { query, max_results: limit },
    { 'x-keenable-title': KEENABLE_TITLE },
    signal,
    'Keenable',
  );
  const payload = parseJson(body, 'Keenable');
  const rows = requireRows(payload?.results, 'Keenable');
  return rows.map((row) => ({
    url: row?.url,
    canonicalUrl: row?.canonicalUrl ?? row?.canonical_url ?? row?.metadata?.canonicalUrl,
    structuredDoi: row?.doi ?? row?.metadata?.doi,
    matchText: row?.markdown ?? row?.text,
    sourceScore: row?.score ?? row?.relevance_score,
    title: row?.title,
    snippet: row?.snippet ?? row?.description,
    publishedAt: row?.published_at ?? row?.publishedAt,
  }));
}

function invalidResponse(vendor, reason) {
  return new VendorError(`${vendor}: ${reason}`, { vendor, code: 'INVALID_RESPONSE' });
}

function parseJson(text, vendor) {
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse(vendor, 'expected a JSON response');
  }
}

function requireRows(value, vendor) {
  if (!Array.isArray(value)) throw invalidResponse(vendor, 'missing result array');
  return value;
}

function register(label, url, request) {
  return Object.freeze({
    label,
    url,
    async search({ endpoint = url, query, limit, signal, objective = query, snippetQuery, retainEvidence, observeRetryAt }) {
      const rows = await request(endpoint, query, limit, signal, objective, observeRetryAt);
      const results = normalizeResults(rows, snippetQuery, retainEvidence);
      if (rows.length && !results.length) throw invalidResponse(label, 'no valid result URLs');
      return results;
    },
  });
}

export const SEARCH_VENDORS = Object.freeze({
  exa: register('Exa', EXA_MCP_URL, searchExa),
  parallel: register('Parallel', PARALLEL_MCP_URL, searchParallel),
  firecrawl: register('Firecrawl', FIRECRAWL_API_URL, searchFirecrawl),
  keenable: register('Keenable', KEENABLE_API_URL, searchKeenable),
});
export const CITATION_VENDOR = register('Citation registry', undefined, searchCitation);
export const VENDOR_ORDER = Object.freeze(Object.keys(SEARCH_VENDORS));
