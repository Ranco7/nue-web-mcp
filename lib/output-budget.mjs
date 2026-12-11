import { throwIfAborted, withDeadline } from './util.mjs';
import { researchPreview } from './research-output.mjs';
import { compactDirectObservation } from './direct-representation.mjs';
import { borrowedSnippetSource, savedSearchLocations, snippetOrigin, upstreamSearchUrls } from './search-excerpts.mjs';
import { sectionFragment, unscopedDocumentUrl } from './page-url.mjs';
import { queryTerms } from './query-terms.mjs';
import { DEVELOPER_NATIVE_INCOMPLETE, DEVELOPER_PASSAGE_QUERY } from './developer-search.mjs';
import { withReturnedCoverage } from './routing.mjs';
import { additionalPublicationReports, withPublicationReportFields } from './publication-dates.mjs';
import { OPTION_PREVIEW, DEFINITION_END, EXTRA_FACET, NEARBY_EVIDENCE, PAGE_EVIDENCE_QUERY, TABLE_EVIDENCE, searchableEvidence, findEvidencePassages } from './passages.mjs';

// Snapshots page the exact serialized tool result, including fields, links and evidence.
const snapshots = new Map();
const ttl = 10 * 60 * 1000,
  capacity = 8 * 1024 * 1024;
let storedChars = 0;
const encoder = new TextEncoder();
const inspectObservationKind = 'inspect-observation-v1';
const plainSourceKind = 'inspect-direct-text-v1';
const sourceDigestHeader = 'x-nue-snapshot-source-sha256';
const dateFilterFirst = Symbol('empty search date filter preview');
export const INSPECT_TEXT_COMPARISON_SKIPPED = Symbol('local inspection without a comparison body');
export const INSPECT_CAPTURE_UNAVAILABLE = Symbol('unissued explicit inspection capture');
export const INSPECT_PARTIAL_OBSERVATION = Symbol('local inspection of an observed HTTP fragment');
export const QUERY_PARTIAL_OBSERVATION = Symbol('observed fragment supplied instead of requested source evidence');
const compactSearchProviders = Symbol('providers of this compact search row');
const compactStringPassages = Symbol('string passages belonging to this compact row');
const snippetSourceArchiveBytes = 1024;
const observationSubject = notice => compactDirectObservation(notice) === 'HTTP 206'
  ? 'HTTP 206 fragment' : 'Content-Range observation';
function utf8Limit(args) {
  // maxTokens was always bytes. Keep the legacy limit, including when both are set.
  return Math.min(args.maxUtf8Bytes ?? Infinity, args.maxTokens ?? Infinity);
}
function characterLimit(args) {
  return args.maxOutputChars ?? 24000;
}
function serializedFits(raw, args) {
  const bytes = utf8Limit(args);
  return raw.length <= characterLimit(args) &&
    (bytes === Infinity || encoder.encode(raw).length <= bytes);
}

export function resultSize(value, args) {
  return serializedFits(JSON.stringify(value), args);
}

// Offsets remain UTF-16, but boundaries we pick must not bisect a surrogate pair.
function scalarBoundary(text, end) {
  const high = text.charCodeAt(end - 1);
  const low = text.charCodeAt(end);
  return high >= 0xd800 && high <= 0xdbff &&
    low >= 0xdc00 && low <= 0xdfff ? end - 1 : end;
}
export function utf16Prefix(text, limit) {
  return text.slice(0, scalarBoundary(text, Math.min(text.length, limit)));
}

// Pick a contiguous quote and report its actual UTF-16 span, not the parent
// passage's span. Rank only slices of already fetched text.
function previewPassage(passages, limit, terms, complement = false) {
  let best, bestScore = -Infinity;
  for (const p of passages.slice(0, 8)) {
    if (!p || typeof p.text !== 'string' || !p.text.length ||
        !Number.isSafeInteger(p.start) || p.start < 0 ||
        p.end !== p.start + p.text.length) continue;
    const last = Math.max(0, p.text.length - limit);
    const candidates = new Set([0, last]);
    for (let i = Math.max(12, Math.floor(limit / 4)); i < last; i += Math.max(12, Math.floor(limit / 4)))
      candidates.add(i);
    for (const m of p.text.matchAll(/(?:^|[。！？.!?]\s+|\n+)/gu)) {
      if (m.index + m[0].length <= last) candidates.add(m.index + m[0].length);
    }
    const definition = p[DEFINITION_END];
    if (definition !== undefined) candidates.add(Math.min(definition,last));
    for (let i of candidates) {
      if (scalarBoundary(p.text, i) !== i) i++;
      const text = utf16Prefix(p.text.slice(i), limit);
      if (!text.trim()) continue;
      const lower = text.toLowerCase();
      const score = terms.reduce((total, term) => total + (lower.includes(term) ? Math.min(7, term.length) : 0), 0);
      const facet = complement && score > 0 && p[EXTRA_FACET] ? 2.75 : 0;
      // Keep meaningful whole-lines when scores tie without removing any source text.
      const boundary = i === 0 || /[\n。！？.!?\s]/u.test(p.text[i - 1]) ? 0.1 : 0;
      const exact = definition !== undefined && i <= definition && i + text.length - definition >= 64 ? 12 : 0;
      if (score + boundary + facet + exact > bestScore) {
        bestScore = score + boundary + facet + exact;
        best = { start: p.start + i, end: p.start + i + text.length, text };
      }
    }
  }
  return best;
}

function extendQuote(quote, owner, limit) {
  if (limit <= quote.text.length || owner.text.length <= quote.text.length) return;
  const qStart = quote.start - owner.start;
  const qEnd = quote.end - owner.start;
  const extra = Math.min(limit, owner.text.length) - quote.text.length;
  let a = Math.max(0, qStart - Math.floor(extra / 2));
  let b = Math.min(owner.text.length, a + quote.text.length + extra);
  if (b === owner.text.length) a = Math.max(0, b - quote.text.length - extra);
  // Do not introduce a lone surrogate or lose any part of the seed.
  if (scalarBoundary(owner.text, a) !== a) a++;
  b = scalarBoundary(owner.text, b);
  if (a > qStart || b < qEnd || b - a <= quote.text.length) return;
  return { start: owner.start + a, end: owner.start + b, text: owner.text.slice(a, b) };
}

// A same-document input can be represented losslessly by its literal
// fragment, including the '#'. Never infer it after redirects or normalizing
// an input spelling. The field name preserves the reason as well as the URL.
function compactFragmentRequest(row) {
  if (!row.requestedUrl || !row.requestedUrl.startsWith(row.url + '#') ||
      !['unresolved', 'not_scoped'].includes(row.fragmentStatus)) return row;
  const { requestedUrl, fragmentStatus, ...rest } = row;
  const key = fragmentStatus === 'unresolved' ? 'unresolvedFragment' : 'unscopedFragment';
  return { ...rest, [key]: requestedUrl.slice(row.url.length) };
}

function compactResult(row, excerpt, keepTitle, terms = []) {
  if (!row || typeof row !== 'object' ||
      (typeof row.url !== 'string' && typeof row.id !== 'string')) return;
  const preview = {};
  if (row.discussion) preview.discussion = row.discussion;
  if (row.attempts) {
    preview.attempts = row.attempts.map(({ extractor, ok, code, skipped, reusedDocument }) => ({ extractor, ok, code, skipped, reusedDocument }));
    preview.responseTruncated = true;
  }
  for (const key of ['id', 'url', 'finalUrl', 'sourceUrl', 'status', 'reader', 'extractor', 'freshness', 'contentKind']) {
    const value = row[key];
    if (typeof value === 'string' || typeof value === 'number') preview[key] = value;
  }
  if (typeof row.depth === 'number') preview.depth = row.depth;
  // The search schema requires a title; retain the exact URL/ID even in a tiny preview.
  if (typeof row.title === 'string') preview.title = utf16Prefix(row.title, keepTitle ? 240 : 64);
  if (typeof row.error === 'string') preview.error = utf16Prefix(row.error, 180);
  if (typeof row.truncated === 'boolean') preview.truncated = row.truncated;
  if (row.partialSource) preview.partialSource = compactDirectObservation(row.partialSource);
  const bodyKey = typeof row.text === 'string' ? 'text' :
    typeof row.snippet === 'string' ? 'snippet' :
    typeof row.excerpt === 'string' ? 'excerpt' : undefined;
  if (bodyKey) {
    const body = row[bodyKey];
    preview[bodyKey] = utf16Prefix(body, excerpt);
    if (bodyKey === 'text' && preview[bodyKey].length < body.length) {
      if (row.attempts) preview.responseTruncated = true; // keep source truncation unchanged
      else preview.truncated = true;
    }
  }
  if (Array.isArray(row.passages)) {
    const quote = previewPassage(row.passages, excerpt, terms);
    preview.passages = quote ? [quote] : [];
    if (typeof row.passages[0] === 'string') preview[compactStringPassages] = {
      passages: row.passages, query: row[DEVELOPER_PASSAGE_QUERY],
    };
    if (row.passageScope) preview.passageScope = row.passageScope;
  }
  // Source status applies to plain text previews as well as query matches.
  if (row.fragmentStatus) {
    preview.fragmentStatus = row.fragmentStatus;
    preview.requestedUrl = row.requestedUrl;
    if (preview.finalUrl === preview.url) delete preview.finalUrl;
  }
  // Track the exact original row across later preview copies, without
  // serializing or reserving space for provider attribution during packing.
  if (row.providers?.length) preview[compactSearchProviders] = row.providers;
  if (row[snippetOrigin]) preview[snippetOrigin] = row[snippetOrigin];
  return row.fragmentStatus ? compactFragmentRequest(preview) : preview;
}

export function restoreCompactSearchProviders(view, args) {
  for (const row of view.results) {
    const providers = row[compactSearchProviders];
    if (!providers || Object.hasOwn(row, 'providers')) continue;
    row.providers = providers;
    if (!resultSize(view, args)) delete row.providers;
  }
}

export function restoreSnippetSources(view, args) {
  for (const row of view.results) {
    const source = borrowedSnippetSource(row);
    if (!source) continue;
    row.snippetSource = source;
    if (!resultSize(view, args)) delete row.snippetSource;
  }
}

function developerPreviewVisible(text) {
  const visible = searchableEvidence(text);
  // Only verify strings whose remaining markup has no ambiguous link/image
  // targets or raw HTML. Keep those original strings in the existing archive.
  if (/\]\s*(?:\(|\[)|^[ \t]*\[[^\r\n]*\][ \t]*:|<(?:[a-z!?/])|!\[/imu.test(visible)) return;
  return visible;
}

export function restoreDeveloperPreview(view, original, args) {
  const primary = restoreDeveloperPreviewPrimary(view, original, args);
  if (!original[DEVELOPER_NATIVE_INCOMPLETE] || !primary.searchStatus) return primary;
  // The original status, preview and snapshot are already settled.
  const annotated = { ...primary, searchStatus: { ...primary.searchStatus, githubNativeIncomplete: true } };
  return resultSize(annotated, args) ? annotated : primary;
}

function restoreDeveloperPreviewPrimary(view, original, args) {
  if (!view.continuation) return view;
  if (!original.results.length && !view.results.length && original.searchStatus && !view.searchStatus) {
    const annotated = { ...view, searchStatus: original.searchStatus };
    return resultSize(annotated, args) ? annotated : view;
  }
  for (const row of view.results) {
    const source = row[compactStringPassages];
    if (!source || row.passages.length) continue;
    const query = source.query ?? args.query;
    if (!query.trim()) continue;
    const supports = (text, visible) => findEvidencePassages(text, query, 0, visible).length > 0;
    const empty = row.passages;
    const tryString = text => {
      row.passages = [text];
      if (resultSize(view, args)) return true;
      row.passages = empty;
      return false;
    };
    const stored = [];
    for (const text of source.passages) {
      if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) continue;
      const visible = developerPreviewVisible(text);
      if (visible !== undefined && supports(text, visible)) stored.push({ text, visible });
    }
    if (stored.some(({ text }) => tryString(text))) continue;
    // Copy one existing slice; validate it against the same visible layer
    // and topic. Locally computed coordinates never appear in the result.
    excerpts: for (const { text, visible } of stored) {
      for (const { quote } of sentenceQuotes([{start:0,end:text.length,text}], query)) {
        if (!supports(quote.text, visible.slice(quote.start, quote.end))) continue;
        if (tryString(quote.text)) break excerpts;
      }
    }
  }
  return view;
}

function cacheKey(id) {
  return new Request('https://mcp-output.invalid/' + id);
}

// Older read_output implementations read any snapshot on the output origin,
// including unrecognized kinds. Keep receipt payloads on another cache origin.
function inspectObservationCacheKey(id) {
  return new Request('https://mcp-inspect-observation.invalid/' + id);
}
function checkSnapshotSize(size) {
  if (size > capacity) throw Error('OUTPUT_TOO_LARGE: narrow the request or select fewer pages');
}

function snapshotCacheResponse({ raw, kind, sourceDigest }) {
  return new Response(raw, { headers: { 'cache-control': 'max-age=600',
    ...(kind && { 'x-nue-snapshot-kind': kind }),
    ...(sourceDigest && { [sourceDigestHeader]: sourceDigest }) } });
}

async function cacheSnapshot(entry) {
  try {
    await globalThis.caches?.default?.put(cacheKey(entry.id), snapshotCacheResponse(entry));
  } catch {
    // The in-process ordinary snapshot is still readable.
  }
}

async function writeInspectObservation(entry, signal) {
  const cache = globalThis.caches?.default;
  if (!cache) return; // Explicitly an in-process-only runtime.
  await withDeadline(async inner => {
    try {
      await cache.put(inspectObservationCacheKey(entry.id), snapshotCacheResponse(entry));
    } catch {
      throwIfAborted(inner);
      throw inspectionObservationStoreUnavailable();
    }
  }, signal, inspectObservationCacheTimeoutMs, 'Inspect observation cache write', {
    hard: true, timeoutError: inspectionObservationStoreUnavailable,
  });
}

async function storeSnapshots(entries, signal) {
  const size = entries.reduce((total, entry) => total + entry.raw.length, 0);
  checkSnapshotSize(size);
  // In a cache-backed runtime do not issue a receipt whose backing write
  // failed or timed out. Old ordinary snapshots keep their own semantics.
  const receipt = entries.find(entry => entry.kind === inspectObservationKind);
  if (receipt) {
    await writeInspectObservation(receipt, signal);
    throwIfAborted(signal);
  }
  const now = Date.now(), expires = now + ttl;
  // Commit all reachable snapshots together before any backing-cache I/O.
  // Normal FIFO pressure can evict older results, but never this new group.
  for (const [key, item] of snapshots) {
    if (item.expires > now && storedChars + size <= capacity) break;
    snapshots.delete(key);
    storedChars -= item.raw.length;
  }
  for (const { id, raw, kind, sourceDigest } of entries) {
    snapshots.set(id, { raw, expires, kind, sourceDigest });
    storedChars += raw.length;
  }
  const ordinary = receipt ? entries.filter(entry => entry !== receipt) : entries;
  if (ordinary.length === 1) await cacheSnapshot(ordinary[0]);
  else if (ordinary.length > 1) await Promise.all(ordinary.map(cacheSnapshot));
}

const pendingSnapshots = new WeakMap();
// An opt-in Inspector observation and structured source archive are mutually
// exclusive at the Inspect boundary; both use the same atomic retention path.
const sourceArchiveId = value => value.extraction?.source?.id ?? value.observation?.id;

export function prepareOutputArchives(args, signal) {
  const pending = [];
  pendingSnapshots.set(args, pending);
  return {
    discard() {
      pendingSnapshots.delete(args);
      pending.length = 0;
    },
    commit(view, validate) {
      if (!pending.length) return;
      const wanted = new Set([view.continuation?.id, sourceArchiveId(view)]);
      // The JSON snapshot can carry an Inspect source cursor even when its
      // compact preview cannot. Every dependency was staged before its owner.
      for (let i = pending.length - 1; i >= 0; i--) {
        const { id, sourceId } = pending[i];
        if (sourceId && wanted.has(id)) wanted.add(sourceId);
      }
      const selected = pending.filter(entry => wanted.has(entry.id));
      if (selected.length === 0) return;
      validate();
      return storeSnapshots(selected, signal);
    },
  };
}

async function save(raw, kind, id = crypto.randomUUID(), sourceDigest, args, sourceId) {
  checkSnapshotSize(raw.length);
  const entry = { id, raw, kind, sourceDigest, sourceId };
  const pending = args && pendingSnapshots.get(args);
  if (pending) pending.push(entry);
  else await storeSnapshots([entry]);
  return id;
}
function jsonCursor(raw, id = crypto.randomUUID()) {
  return { tool: 'nue_mcp_read_output', id, offset: 0, format: 'json', totalChars: raw.length, expiresInSeconds: ttl / 1000 };
}
async function saveJsonSnapshot(raw, kind, args, sourceId) {
  return jsonCursor(raw, await save(raw, kind, undefined, undefined, args, sourceId));
}

// Search diagnostics can annotate an existing nonempty search snapshot only
// when its cursor still occupies exactly the same number of bytes.
function withSearchArchiveNote(raw, note) {
  if (!note) return raw;
  const annotated = raw.slice(0, -1) + ',' + JSON.stringify(note).slice(1);
  return annotated.length <= capacity && String(annotated.length).length === String(raw.length).length
    ? annotated : raw;
}

function searchSnapshotBody(value, raw, note, kind) {
  const primary = withSearchArchiveNote(raw, note);
  const dates = searchSnapshotWithDates(value, primary, primary !== raw ? note : undefined);
  const saved = kind === 'search_web' ? searchSnapshotWithSnippetSources(value, dates) : dates;
  return searchSnapshotWithCrossWindowDates(value, saved, primary.length);
}

function searchSnapshotWithSnippetSources(value, base) {
  const annotations = [];
  let growth = 0;
  for (const [i, row] of value.results.entries()) {
    const snippetSource = borrowedSnippetSource(row);
    if (!snippetSource) continue;
    // Appending to a nonempty row replaces the pair of braces around
    // the standalone field with a single comma.
    growth += encoder.encode(JSON.stringify({ snippetSource })).length - 1;
    if (growth > snippetSourceArchiveBytes) return base;
    annotations.push([i, snippetSource]);
  }
  if (!annotations.length) return base;
  const archive = JSON.parse(base);
  for (const [i, source] of annotations) archive.results[i].snippetSource = source;
  const annotated = JSON.stringify(archive);
  // Don't add a digit to the preview cursor or evict an existing
  // in-process snapshot just to include this extra attribution.
  return storedChars + annotated.length <= capacity && String(annotated.length).length === String(base.length).length
    ? annotated : base;
}

function searchSnapshotWithDates(value, base, note) {
  if (!Array.isArray(value.results) || !value.results.some(row => row?.[additionalPublicationReports]?.complete)) return base;
  const annotated = JSON.stringify({ ...value,
    results: value.results.map(row => row[additionalPublicationReports]?.complete ?
      withPublicationReportFields(row, row[additionalPublicationReports].complete) : row),
    ...note,
  });
  // Keep the old date evidence when it cannot evict another readable archive.
  return annotated.length <= archiveRoomFor(base.length) && String(annotated.length).length === String(base.length).length
    ? annotated : base;
}

function searchSnapshotWithCrossWindowDates(value, saved, primaryLength) {
  if (!Array.isArray(value.results) || !value.results.some(row => row?.[additionalPublicationReports]?.crossWindow)) return saved;
  // Prior reports and snippet attribution have already had their normal
  // allocation. Append only the new date witness to the same saved rows.
  const archive = JSON.parse(saved);
  for (const [i, row] of value.results.entries()) {
    const reports = row[additionalPublicationReports]?.crossWindow;
    if (reports) archive.results[i] = withPublicationReportFields(archive.results[i], reports);
  }
  const annotated = JSON.stringify(archive);
  return annotated.length <= archiveRoomFor(primaryLength) && String(annotated.length).length === String(saved.length).length
    ? annotated : saved;
}

export async function jsonSnapshot(value, kind, searchArchiveNote, args) {
  return saveJsonSnapshot(searchSnapshotBody(value, JSON.stringify(value), searchArchiveNote, kind),
    kind, args, sourceArchiveId(value));
}

// Retain the date exclusion report in an empty search preview. Reuse an
// existing snapshot exactly; otherwise save the full public response once.
export async function savedEmptyDatePreview(value, args, providerOutcomes, previous) {
  const { preview, ...cursor } = previous.continuation ?? {};
  const raw = cursor.id ? undefined : JSON.stringify({ ...value, ...(providerOutcomes && { providerOutcomes }) });
  if (raw?.length > capacity) return;
  const continuation = raw === undefined ? cursor : jsonCursor(raw);
  // A filtered empty batch is not an outage. Keep the failure count even
  // when the compact attempt prefix cannot show the failed provider itself.
  const keepOutcomes = providerOutcomes &&
    (providerOutcomes.failed > 0 || resultSize({ ...previous, providerOutcomes }, args));
  const view = await budgetOutput({
    ...value, [dateFilterFirst]: { providerOutcomes: keepOutcomes ? providerOutcomes : undefined },
    continuation, truncated: true, truncation: { ...value.truncation, responseBudget: true },
  }, args, continuation);
  if (raw !== undefined) await save(raw, undefined, continuation.id, undefined, args, sourceArchiveId(value));
  return view.dateFilter || raw !== undefined ? view : previous;
}

function canonicalPlainUrl(value) {
  if (typeof value !== 'string' || value.includes('#') || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.href === value && (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username && !url.password) return value;
}

async function plainSourceDigest(id, sourceUrl) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(id + '\n' + sourceUrl)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sourceSnapshot(text, plainSourceUrl, args) {
  if (text.length > capacity) return undefined;
  const sourceUrl = canonicalPlainUrl(plainSourceUrl);
  const id = crypto.randomUUID();
  // Bind to the inspected URL without retaining another copy of its query
  // string, or adding anything to the body or public source cursor.
  if (sourceUrl) await save(text, plainSourceKind, id, await plainSourceDigest(id, sourceUrl), args);
  else await save(text, undefined, id, undefined, args);
  return { tool: 'nue_mcp_read_output', id, format: 'text', totalChars: text.length, expiresInSeconds: ttl / 1000 };
}

async function inspectionDigest(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export async function inspectObservationIdentity(url, preferMarkdown) {
  return inspectionDigest([inspectObservationKind, url, Boolean(preferMarkdown)]);
}
export async function inspectObservationBody(identity, type, encoding, text) {
  // JSON quoting preserves UTF-16 lone surrogates (unlike bare UTF-8 encoding).
  return { identity, representation: await inspectionDigest([type, encoding]), digest: await inspectionDigest(text) };
}
export async function saveInspectObservation(receipt, args) {
  const id = await save(JSON.stringify({ ...receipt, expiresAt: Date.now() + ttl }),
    inspectObservationKind, undefined, undefined, args);
  return { id, expiresInSeconds: ttl / 1000 };
}
const inspectObservationReceiptBytes = 512;
const inspectObservationCacheTimeoutMs = 1000;
const inspectionObservationStoreUnavailable = () =>
  Error('OBSERVATION_STORE_UNAVAILABLE: inspection observation backing cache is unavailable');
const inspectObservationHash = value =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/u.test(value);

function parseInspectObservation(raw, now) {
  const receipt = JSON.parse(raw);
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
      Object.keys(receipt).length !== 4 || JSON.stringify(receipt) !== raw ||
      !inspectObservationHash(receipt.identity) || !inspectObservationHash(receipt.representation) ||
      !inspectObservationHash(receipt.digest) || !Number.isSafeInteger(receipt.expiresAt) ||
      receipt.expiresAt <= 0 || receipt.expiresAt > now + ttl) {
    throw Error('Malformed inspection observation');
  }
  if (receipt.expiresAt > now) return receipt;
}

async function readInspectObservationCacheBody(cached, signal) {
  const cap = inspectObservationReceiptBytes;
  if (Number(cached.headers.get('content-length')) > cap) {
    void cached.body?.cancel().catch(() => {});
    throw Error('Inspection observation exceeds cache envelope');
  }
  const reader = cached.body?.getReader();
  if (!reader) throw Error('Inspection observation cache body is missing');
  const bytes = new Uint8Array(cap);
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    throwIfAborted(signal);
    for (;;) {
      const { value, done } = await reader.read();
      throwIfAborted(signal);
      if (done) break;
      if (size + value.byteLength > cap) {
        // Cache responses may share a tee. Its other consumer might never
        // read, so do not wait for cancellation before reporting failure.
        cancel();
        throw Error('Inspection observation exceeds cache envelope');
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
}

export async function loadInspectObservation(id, signal) {
  throwIfAborted(signal);
  const item = snapshots.get(id);
  if (item) {
    const now = Date.now();
    if (item.kind !== inspectObservationKind || item.expires <= now) return;
    try { return parseInspectObservation(item.raw, now); }
    catch { throw inspectionObservationStoreUnavailable(); }
  }
  if (!globalThis.caches?.default) return;
  return withDeadline(async inner => {
    try {
      const key = inspectObservationCacheKey(id);
      const cached = await caches.default.match(key);
      // Cache.match has no abort parameter. If it resolves late, release
      // its body and do not start consuming it or rechecking the publisher.
      if (inner.aborted) {
        void cached?.body?.cancel().catch(() => {});
        throwIfAborted(inner);
      }
      if (cached === undefined) return;
      // A missing key is an unknown/expired ID; a present but invalid
      // record in this dedicated channel is a store failure.
      if (cached.status !== 200 || cached.redirected || (cached.url && cached.url !== key.url) ||
          cached.headers.get('x-nue-snapshot-kind') !== inspectObservationKind) {
        void cached.body?.cancel().catch(() => {});
        throw Error('Unexpected inspection observation cache record');
      }
      return parseInspectObservation(await readInspectObservationCacheBody(cached, inner), Date.now());
    } catch {
      throwIfAborted(inner);
      throw inspectionObservationStoreUnavailable();
    }
  }, signal, inspectObservationCacheTimeoutMs, 'Inspect observation cache', {
    hard: true, timeoutError: inspectionObservationStoreUnavailable,
  });
}

function findView(raw, args, adjustments) {
  const output = { id: args.id, offset: 0, text: '', totalChars: raw.length, matches: [], moreMatches: false,
    ...(adjustments?.length ? { adjustments } : {}) };
  if (!resultSize(output, args)) throw Error('BUDGET_TOO_SMALL: increase the output budget to find evidence');
  return output;
}

function findMatchIdentity({ url, fragmentStatus, requestedUrl }) {
  return { url, ...(fragmentStatus && { fragmentStatus, requestedUrl }) };
}

function findMatchWindow(identity, { p, hit, after }, distance) {
  const lo = scalarBoundary(p.text, Math.max(0, hit - distance));
  const hi = scalarBoundary(p.text, Math.min(p.text.length, after + distance));
  return { ...identity, start: p.start + lo, end: p.start + hi, text: p.text.slice(lo, hi),
    matchStart: p.start + hit, matchEnd: p.start + after };
}

function fitFindMatch(output, args, match, index = output.matches.length) {
  const full = findMatchIdentity(match);
  const compact = compactFragmentRequest(full);
  const previous = output.matches[index];
  for (const identity of compact === full ? [full] : [full, compact]) {
    for (const distance of [180, 95, 45, 15, 0]) {
      output.matches[index] = findMatchWindow(identity, match, distance);
      if (resultSize(output, args)) return true;
    }
  }
  if (previous) output.matches[index] = previous;
  else output.matches.pop();
  return false;
}

function fitFindSet(output, args, selected) {
  const exact = selected.map(match => findMatchWindow(findMatchIdentity(match), match, 0));
  const compact = exact.map(compactFragmentRequest);
  if (compact.every((match, i) => match === exact[i])) return false;
  // An earlier full address or context can crowd out another literal hit.
  // Reserve every selected hit first, and then spend any remaining budget on
  // full addresses and nearby text. Never mutate the accepted set on failure.
  const trial = { ...output, matches: exact };
  if (!resultSize(trial, args)) {
    trial.matches = compact;
    if (!resultSize(trial, args)) return false;
  }
  for (let i = 0; i < selected.length; i++) fitFindMatch(trial, args, selected[i], i);
  output.matches.splice(0, output.matches.length, ...trial.matches);
  return true;
}

function findInPlainSource(raw, sourceUrl, args, adjustments) {
  const literal = args.find.trim();
  if (literal.length < 2) throw Error('BAD_REQUEST: find must contain at least two visible characters');
  const output = findView(raw, args, adjustments);
  const p = { start: 0, text: raw };
  let from = 0, found = 0;
  for (;;) {
    const hit = raw.indexOf(literal, from);
    if (hit < 0) break;
    const after = hit + literal.length;
    from = after;
    // Do not report a query that matches only half of an astral character.
    if (scalarBoundary(raw, hit) !== hit || scalarBoundary(raw, after) !== after) continue;
    if (++found > 8) { output.moreMatches = true; break; }
    if (!fitFindMatch(output, args, { url: sourceUrl, p, hit, after })) output.moreMatches = true;
  }
  return output;
}

// Several inputs can fall back to the same document URL. Lookup and preview
// correlation must continue using the exact input, never another row's evidence.
const requestedReadUrl = row => row.requestedUrl ?? (row.unresolvedFragment ? row.url + row.unresolvedFragment : row.url);

// Only compare spellings of a supported section ID. In particular, do not
// canonicalize the document path, query, origin, browser directives, or routes.
const sectionSpelling = /^(?:[\p{L}\p{M}\p{N}_.:-]|%[\da-f]{2})+$/iu;
function archivedSectionSpelling(url) {
  const hash = url.indexOf('#');
  if (hash < 0 || !sectionSpelling.test(url.slice(hash + 1))) return;
  const id = sectionFragment(url);
  if (id === undefined) return;
  return { document: url.slice(0, hash), id };
}

function matchArchivedSectionSpelling(rows, sourceUrl) {
  const selected = archivedSectionSpelling(sourceUrl);
  if (!selected) return [];
  const candidates = rows.filter(row => {
    // An older compact row can represent its input as the same document
    // plus a literal unresolved/unscoped fragment. Count it for ambiguity,
    // but never give that unverified row new evidence lookup behavior.
    const recorded = row.requestedUrl ?? (row.unresolvedFragment || row.unscopedFragment
      ? row.url + (row.unresolvedFragment || row.unscopedFragment) : row.url);
    const other = archivedSectionSpelling(recorded);
    return other?.document === selected.document && other.id === selected.id;
  });
  // An absent/failed/unresolved row still makes the spelling ambiguous.
  if (candidates.length > 1)
    throw Error('BAD_REQUEST: this section spelling belongs to several saved inputs; pass one exact requestedUrl');
  const row = candidates[0];
  if (row?.reader === 'direct' && row.passageScope?.kind === 'fragment' &&
      !row.partialSource && !row.fragmentStatus && !row.unresolvedFragment && !row.unscopedFragment)
    return candidates;
  return [];
}

function findInReadSnapshot(raw, args, adjustments) {
  const value = JSON.parse(raw);
  let scoped = value.results;
  if (args.sourceUrl !== undefined) {
    scoped = value.results.filter(row => requestedReadUrl(row) === args.sourceUrl);
    if (!scoped.length) {
      // A displayed fallback URL is also unambiguous if only one input used
      // it. Never silently combine two independently read representations.
      scoped = value.results.filter(row => row.requestedUrl && row.url === args.sourceUrl);
      if (scoped.length > 1)
        throw Error('BAD_REQUEST: this document URL belongs to several saved inputs; pass one exact requestedUrl');
      if (!scoped.length) scoped = matchArchivedSectionSpelling(value.results, args.sourceUrl);
      if (!scoped.length)
        throw Error('BAD_REQUEST: sourceUrl must exactly match a requested URL in the saved result');
    }
  }
  const literal = args.find.trim();
  if (literal.length < 2) throw Error('BAD_REQUEST: find must contain at least two visible characters');
  const escaped = literal.split(/\s+/u)
    .map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s+');
  const occurrences = new RegExp(escaped,'giu');
  const literalMatch = new RegExp('^'+escaped+'$','iu');
  const output = findView(raw, args, adjustments);
  if (args.sourceUrl !== undefined && scoped.every(row => row.partialSource)) {
    const hint = scoped.some(row => row.text?.length)
      ? 'use findArchive to locate its saved text'
      : 'no fragment text was retained in this saved result';
    const subject = scoped.every(row => compactDirectObservation(row.partialSource) === 'HTTP 206')
      ? 'an HTTP 206 fragment' : 'the observed response';
    throw Error(`BAD_REQUEST: ${subject} has no verified source coordinates; ` + hint);
  }
  const { matches } = output, seen = new Set(), candidates = [];
  let moreMatches = false;
  for (const row of scoped) {
    if (row.partialSource) continue; // The observed body is not a publisher prefix.
    const rowHits=[];
    const requested = requestedReadUrl(row);
    // URL-only saved prefixes and older first-window snapshots were also
    // document reads. A find must not manufacture a section citation.
    const documentUrl = row.passageScope?.kind !== 'fragment' && unscopedDocumentUrl(requested, row.finalUrl, row.reader);
    const url = row.requestedUrl ? row.url : documentUrl || row.url;
    const fragmentStatus = row.fragmentStatus ?? (documentUrl
      ? row.passageScope?.kind === 'first_window' ? 'unresolved' : 'not_scoped' : undefined);
    // A URL-only batch stores the reader's prefix from offset 0 instead of passages.
    // Search only what was actually saved, never URLs, metadata or unread source text.
    const spans = row.passages ?? (typeof row.text === 'string'
      ? [{ start: 0, end: row.text.length, text: row.text }] : []);
    for (const p of spans) {
      if (typeof p.text!=='string' || !Number.isSafeInteger(p.start) || p.start<0 ||
          p.end-p.start!==p.text.length) continue;
      for (const m of searchableEvidence(p.text).matchAll(occurrences)) {
        const hit = m.index, after = hit+m[0].length;
        // A term in a Markdown destination or joined across it is not readable evidence.
        if (!literalMatch.test(p.text.slice(hit,after))) continue;
        const key = requested+'|'+(p.start+hit)+'|'+(p.start+after);
        if (seen.has(key)) continue;
        seen.add(key);
        rowHits.push({url,p,hit,after,fragmentStatus,requestedUrl:requested});
        if(rowHits.length>=9){moreMatches=true;break;}
      }
      if(rowHits.length>=9)break;
    }
    if(rowHits.length)candidates.push(rowHits);
  }
  // Give matching sources a turn before spending output on the same source.
  const selected = [];
  for (let i=0; i<9; i++)for (const list of candidates) {
    const m=list[i];
    if(!m)continue;
    if(matches.length>=8){moreMatches=true;continue;}
    if (fitFindMatch(output, args, m) || fitFindSet(output, args, [...selected, m])) selected.push(m);
    else moreMatches = true;
  }
  output.moreMatches=moreMatches;
  return output;
}

// Search the offset-readable payload, not source passages, rendered HTML, or
// a decoded/re-serialized copy. This deliberately never prepares a citation.
export const archiveLiteralLimit = 160;
function findInArchive(raw, args, adjustments) {
  const literal = args.findArchive;
  if (typeof literal !== 'string' || !literal.trim() || literal.length > archiveLiteralLimit || !literal.isWellFormed())
    throw Error('BAD_REQUEST: findArchive must be a nonblank literal up to 160 UTF-16 code units with complete Unicode characters');
  const page = (offset, end, archiveMatch) => ({
    id: args.id, offset, text: raw.slice(offset, end), totalChars: raw.length, archiveMatch,
    ...(adjustments?.length ? { adjustments } : {}),
  });
  const start = raw.indexOf(literal);
  if (start < 0) {
    const miss = page(0, 0, null);
    if (resultSize(miss, args)) return miss;
  } else {
    const end = start + literal.length;
    const archiveMatch = { start, end };
    for (const radius of [120, 64, 24, 0]) {
      const lo = scalarBoundary(raw, Math.max(0, start - radius));
      const hi = scalarBoundary(raw, Math.min(raw.length, end + radius));
      const view = page(lo, hi, archiveMatch);
      if (resultSize(view, args)) return view;
    }
  }
  throw Error('BUDGET_TOO_SMALL: increase the output budget to include the archive lookup');
}

export async function readOutput(args, adjustments) {
  const item = snapshots.get(args.id);
  let raw = item?.expires > Date.now() ? item.raw : undefined;
  let kind = raw === undefined ? undefined : item.kind;
  let sourceDigest = kind === plainSourceKind ? item.sourceDigest : undefined;
  if (raw === undefined && globalThis.caches?.default) {
    const cached = await caches.default.match(cacheKey(args.id));
    raw = await cached?.text();
    kind = cached?.headers.get('x-nue-snapshot-kind');
    if (kind === plainSourceKind) sourceDigest = cached.headers.get(sourceDigestHeader);
  }
  if (raw === undefined || kind === inspectObservationKind)
    throw Error('OUTPUT_EXPIRED: run the original tool again');
  if (args.findArchive !== undefined) {
    if (args.offset !== undefined || args.find !== undefined || args.sourceUrl !== undefined)
      throw Error('BAD_REQUEST: findArchive is a separate view; do not combine it with offset, find, or sourceUrl');
    return findInArchive(raw, args, adjustments);
  }
  if(args.find!==undefined){
    if(args.offset!==undefined)throw Error('BAD_REQUEST: find and offset are separate views');
    if (kind === 'read_pages') return findInReadSnapshot(raw, args, adjustments);
    if (kind === plainSourceKind && /^[0-9a-f]{64}$/u.test(sourceDigest)) {
      const sourceUrl = canonicalPlainUrl(args.sourceUrl);
      if (!sourceUrl || await plainSourceDigest(args.id, sourceUrl) !== sourceDigest)
        throw Error('BAD_REQUEST: sourceUrl must be the exact final URL from inspect_page, without its fragment');
      return findInPlainSource(raw, sourceUrl, args, adjustments);
    }
    throw Error('BAD_REQUEST: find applies to saved read_pages evidence or a confirmed direct text/plain inspection archive');
  }
  if(args.sourceUrl!==undefined)throw Error('BAD_REQUEST: sourceUrl requires find');
  const requested = args.offset ?? 0;
  const offset = Math.min(requested, raw.length);
  if (scalarBoundary(raw, offset) !== offset)
    throw Error('BAD_REQUEST: offset splits a Unicode character; use the returned nextOffset');
  if (requested > raw.length)
    adjustments = [...(adjustments ?? []), { parameter: 'offset', requested, applied: offset }];
  const page = (end) => ({
    id: args.id,
    offset,
    text: raw.slice(offset, end),
    totalChars: raw.length,
    ...(adjustments?.length ? { adjustments } : {}),
    ...(end < raw.length ? { nextOffset: end } : {}),
  });
  if (!resultSize(page(offset), args))
    throw Error('BUDGET_TOO_SMALL: increase the output budget to include the page cursor');
  let lo = offset;
  let hi = Math.max(offset, scalarBoundary(raw, Math.min(raw.length,
    offset + (args.maxOutputChars ?? 24000))));
  if (hi > offset && resultSize(page(hi), args)) return page(hi);
  if (hi > lo) hi--;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (resultSize(page(mid), args)) lo = mid;
    else hi = mid - 1;
  }
  const end = Math.max(offset, scalarBoundary(raw, lo));
  if (end === offset && offset < raw.length)
    throw Error('BUDGET_TOO_SMALL: increase the output budget to continue reading');
  return page(end);
}

function withNearbyEvidence(value) {
  if (!value?.results?.some?.(r=>(r?.[NEARBY_EVIDENCE]?.length||r?.[TABLE_EVIDENCE]?.length||r?.[OPTION_PREVIEW]?.length))) return value;
  return {...value, results:value.results.map(row=>{
    const more=[...(row?.[NEARBY_EVIDENCE]??[]),...(row?.[TABLE_EVIDENCE]??[]),...(row?.[OPTION_PREVIEW]??[])];
    if(!more.length) return row;
    const passages=[];
    for(const p of [...row.passages,...more].sort((a,b)=>a.start-b.start||b.end-a.end)){
      const last=passages.at(-1);
      if(last && p.start<last.end){
        if(p.end>last.end){
          last.text+=p.text.slice(last.end-p.start);
          last.end=p.end;
          if(last.queryMatch==='related') delete last.queryMatch;
        }
        // A merged source slice still contains its exact seed. Expansion
        // can introduce a new exact hit, so don't carry a related label over it.
        if(p.queryMatch==='exact') last.queryMatch='exact';
      } else passages.push({start:p.start,end:p.end,text:p.text,
        ...(p.queryMatch && {queryMatch:p.queryMatch})});
    }
    return {...row, passages};
  })};
}

const unlinked = s => s.replace(/\]\(https?:\/\/[^)\s]*\)/giu,m=>' '.repeat(m.length));
const queryNoise = /^(?:a|an|are|as|at|be|by|can|could|does|has|have|in|is|may|of|or|the|to|used|when|whether|which|with|would)$/i;
const stemForPreview = s => s.toLowerCase().replace(/(?:tion|ing|ed|s)$/u,m=>s.length-m.length>=4?'':m);
function sentenceQuotes(passages, query) {
  const terms=[...new Set(queryTerms(query.slice(0,600))
    .flatMap(t=>t.split(/[_.-]/u)).filter(t=>t.length>1&&!queryNoise.test(t)).map(stemForPreview))].slice(0,24);
  if(!terms.length)return [];
  const adjacency=(xs)=>xs.flatMap((t,i)=>i+1<xs.length?[t+' '+xs[i+1]]:[]);
  const phrases=new Set(adjacency(terms));
  const anchors=terms.slice(1,3);
  const options=new Map();
  for(const p of passages){
    const scan=unlinked(p.text);
    const edges=[0,...[...scan.matchAll(/[.!?。！？](?=\s|$)|\n\s*\n/gu)].map(m=>m.index+m[0].length),scan.length];
    for(let i=1;i<edges.length;i++)for(const count of [1,2]){
      if(i<count)continue;
      let a=edges[i-count]??0,b=edges[i];
      const raw=p.text.slice(a,b), text=raw.trim();
      a+=raw.length-raw.trimStart().length;
      if(text.length<28||text.length>450||!text.isWellFormed())continue;
      if(/^\s*(?:\x60{3}|#{2,}|[|]|>>>|\$ )/u.test(text))continue;
      const plain=scan.slice(a,a+text.length).replace(/\s+/gu,' ');
      const ws=[...plain.matchAll(/[\p{L}\p{N}]+/gu)].map(m=>stemForPreview(m[0]));
      const words=new Set(ws);
      const phraseCount=new Set(adjacency(ws.filter(x=>!queryNoise.test(x))).filter(x=>phrases.has(x))).size;
      const context=scan.slice(Math.max(0,a-180),a).toLowerCase();
      const immediate=new Set([...scan.slice(Math.max(0,a-56),a).matchAll(/[\p{L}\p{N}]+/gu)].map(m=>stemForPreview(m[0])));
      const anchorStrength=(anchors[0]&&(words.has(anchors[0])||immediate.has(anchors[0]))?1:0)
        +(anchors[1]&&(words.has(anchors[1])||immediate.has(anchors[1]))?0.45:0);
      const hits=terms.map(t=>words.has(t)||(/\p{Script=Han}/u.test(t)&&plain.includes(t)));
      if(!hits.some(Boolean))continue;
      const key=text.toLowerCase();
      if(!options.has(key))options.set(key,{hits,phraseCount,anchorStrength,context:terms.filter((t,i)=>!hits[i]&&context.includes(t)).length,complete:/[.!?。！？](?:\s|$)/u.test(plain),quote:{start:p.start+a,end:p.start+a+text.length,text}});
    }
  }
  const list=[...options.values()];
  const weights=terms.map((_,i)=>1+Math.log1p(list.length/(3+list.filter(x=>x.hits[i]).length)));
  return list.map(x=>({
    quote:x.quote,
    score:x.hits.reduce((n,hit,i)=>n+(hit?weights[i]:0),0)+Number(x.complete)*0.7+x.phraseCount*1.8+x.context*0.55+x.anchorStrength*3.2-Math.max(0,x.quote.text.length-130)/130
  })).sort((a,b)=>b.score-a.score||a.quote.text.length-b.quote.text.length||a.quote.start-b.quote.start);
}
function packTableCells(value, full, compact, args) {
  const row=value.results?.[0];
  const cells=row?.[TABLE_EVIDENCE];
  if(value.results?.length!==1||compact.results?.length!==1||!(cells?.length>=2))return false;
  const old=compact.results[0],frame=compactResult(row,24,false);
  if(frame.finalUrl===frame.url)delete frame.finalUrl;
  const pass=[...cells];
  compact.results[0]={...frame,passages:pass};
  if(!resultSize(compact,args)){compact.results[0]=old;return false;}
  // Preserve the original raw row when it grounds several selected cells.
  // This retains other visible neighboring values and keeps what was useful
  // in the unclipped row without consuming room for the exact associations.
  const wanted=cells.map(c=>c.text.slice(c.text.indexOf(': ')+2));
  for(const owner of full.results[0].passages){
    let kept=false;
    for(const m of owner.text.matchAll(/(?:^|\n)([^\n]{4,240}\|[ \t]*)(?=\n|$)/gu)){
      const raw=m[1].trim();
      const values=new Set(raw.split('|').map(v=>v.trim()));
      if(new Set(wanted.filter(v=>values.has(v))).size<2)continue;
      const start=owner.start+m.index+m[0].indexOf(raw);
      const q={start,end:start+raw.length,text:raw};
      if(cells.some(c=>q.start<c.end&&c.start<q.end))continue;
      pass.push(q);
      if(!resultSize(compact,args)){pass.pop();continue;}
      kept=true;
      break;
    }
    if(kept)break;
  }
  // Keep other useful literal context when it fits, rather than reserving
  // the entire response for the table rows.
  for(const p of old.passages??[]){
    if(pass.some(q=>p.start<q.end&&q.start<p.end))continue;
    pass.push(p);
    if(!resultSize(compact,args))pass.pop();
  }
  pass.sort((a,b)=>a.start-b.start);
  return true;
}

// Give every explicitly scoped page an opportunity before spending headroom
// on extra context. If one page cannot supply a useful sentence, keep legacy
// packing rather than returning a result that silently drops that page.
function balancedQuotes(value, full, compact, args) {
  const rows=value.results;
  if(!Array.isArray(rows)||rows.length<2||rows.length>4||
     Math.min(args.maxOutputChars??Infinity,utf8Limit(args))>2400||
     !rows.every(r=>r?.[PAGE_EVIDENCE_QUERY] && r.passages?.length &&
      !/\b(?:code (?:sample|example|snippet)|(?:show|give) (?:me )?(?:an? )?example)\b/iu.test(r[PAGE_EVIDENCE_QUERY])))return false;
  const byPage=rows.map((r,i)=>sentenceQuotes(full.results[i].passages,r[PAGE_EVIDENCE_QUERY]));
  const framed=rows.map(r=>{
    const a=compactResult(r,24,false);
    if(a.finalUrl===a.url)delete a.finalUrl;
    return a;
  });
  const original=compact.results;
  const previous=new Map(original.map(r=>[requestedReadUrl(r),r]));
  const keep=rows.map(r=>{
    const before=previous.get(requestedReadUrl(r))?.passages?.[0];
    if(!before)return;
    // Retain the prose immediately after an explicit CLI option in the old
    // preview rather than silently replacing its definition with an example.
    const flags=r[PAGE_EVIDENCE_QUERY].match(/(?:^|\s)--[a-z][a-z0-9-]*/gu)?.map(x=>x.trim())??[];
    const scan=unlinked(before.text);
    for(const m of scan.matchAll(/^\[?[ \t]*(--[a-z][a-z0-9-]*)[ \t]*$/gmu)){
      if(!flags.includes(m[1]))continue;
      const from=m.index+m[0].length;
      const gaps=/^\s*/u.exec(scan.slice(from))[0].length;
      const start=from+gaps;
      const prose=/^[\p{L}][\s\S]{24,190}?[.!?](?=\s|$)/u.exec(scan.slice(start));
      if(prose){
        const text=before.text.slice(start,start+prose[0].length);
        return {start:before.start+start,end:before.start+start+text.length,text};
      }
    }
    const cut=before.text.search(/\n\n(?:#{2,}[^\n]+\n\n)?\x60{3}/u);
    if(cut<42)return;
    const open=before.text.indexOf('\x60\x60\x60',cut);
    const close=before.text.indexOf('\x60\x60\x60',open+3);
    const after=close>=0?before.text.slice(close+3).trim():'';
    if(after.length>=24&&!/^#{2,6}[^\n]*$/u.test(after))return;
    const text=before.text.slice(0,cut).trim();
    const start=before.start+before.text.indexOf(text);
    if(text.length<38||text.length>200)return;
    return {start,end:start+text.length,text};
  });
  try{
    for(const max of [340,280,220,170,130,96]){
      const selected=byPage.map((xs,i)=>keep[i]?.text.length<=max?keep[i]:xs.find(x=>x.quote.text.length<=max)?.quote);
      if(selected.some(x=>!x))continue;
      compact.results=framed.map((r,i)=>({...r,passages:[selected[i]]}));
      if(!resultSize(compact,args))continue;
      // Once each source has a complete excerpt, consider at most one
      // additional disjoint quote per page, preserving earlier evidence.
      for(let i=0;i<rows.length;i++){
        const old=compact.results[i];
        for(const x of byPage[i].slice(0,14)){
          const q=x.quote,s=selected[i];
          if(s.start<q.end&&q.start<s.end)continue;
          compact.results[i]={...old,passages:[s,q].sort((a,b)=>a.start-b.start)};
          if(resultSize(compact,args))break;
          compact.results[i]=old;
        }
      }
      return true;
    }
  }catch(err){compact.results=original;throw err;}
  compact.results=original;
  return false;
}

// Optional dispatch and date detail is lower priority than all existing output.
// A clipped list of skipped providers gets only the corresponding reasons.
function fitSearchContext(view, full, args) {
  if (full.dateFilter && resultSize({ ...view, dateFilter: full.dateFilter }, args))
    view = { ...view, dateFilter: full.dateFilter };
  if (full.skipReasons && view.skipped?.length) {
    const skipReasons = Object.fromEntries(view.skipped.map(key => [key, full.skipReasons[key]]));
    if (resultSize({ ...view, skipReasons }, args)) view = { ...view, skipReasons };
  }
  return view;
}

// Date reasons lead this empty preview; the saved response still has the
// full statuses and coverage. Keep the existing batch summary when it fits.
function fitEmptyDateContext(view, dateFilter, providerOutcomes, args) {
  const report = { dateFilter };
  const primary = providerOutcomes ? { ...report, providerOutcomes } : report;
  for (const chunk of providerOutcomes ? [primary, report] : [primary]) {
    // At the minimum budget the real cursor and top-level truncated:true
    // already say the JSON view is clipped; omit redundant detail if needed.
    for (const truncation of [view.truncation, { responseBudget: true }, undefined]) {
      if (!resultSize({ ...view, ...chunk, truncation }, args)) continue;
      if (truncation) view.truncation = truncation;
      else delete view.truncation;
      return Object.assign(view, chunk);
    }
  }
}

// Optional search observations must not crowd out a source row or previously
// available coverage at the edge of a caller's byte/character allowance.
function fitSearchObservations(value, args) {
  if (value.skipReasons || value.dateFilter) {
    const { skipReasons, dateFilter, ...prior } = value;
    const lean = resultSize(prior, args) ? prior : fitSearchObservations(prior, args);
    if (lean) return fitSearchContext(lean, value, args);
    return;
  }
  if (!value.coverage?.answerAssessment) return;
  const { firstResultTermOverlap, urlScope, answerAssessment, ...coverage } = value.coverage;
  const lean = { ...value, coverage };
  if (!resultSize(lean, args)) return;
  for (const [key, observation] of Object.entries({ answerAssessment, urlScope, firstResultTermOverlap })) {
    if (observation === undefined) continue;
    coverage[key] = observation;
    if (!resultSize(lean, args)) delete coverage[key];
  }
  return lean;
}

// Attach optional discovery annotations only after admitting the same prefix
// of links (and warnings) the caller could see before provenance was added.
function restoreLinkSources(output, links, args) {
  for (const [i, row] of output.links.entries()) {
    const { firstSource } = links[i];
    if (!firstSource) continue;
    output.links[i] = { ...row, firstSource };
    if (!resultSize(output, args)) output.links[i] = row;
  }
  return output;
}

// Optional per-tool diagnostics yield to the primary links, sources or text.
function projectOptionalOutput(full, snapshotKind) {
  if (full.changes?.[INSPECT_TEXT_COMPARISON_SKIPPED]) {
    const { textCompared, ...changes } = full.changes;
    // Pack the existing validator status first. The optional comparison note
    // must not displace a previously fitting result or saved-output field.
    return { primary: { ...full, changes }, protectExistingArchives: true, annotate(view, args) {
      const enriched = { ...view, changes: full.changes };
      return resultSize(enriched, args) ? enriched : view;
    } };
  }
  if (snapshotKind === 'map_site' && full.links.some(row => row.firstSource)) {
    const links = full.links.map(({ firstSource, ...row }) => row);
    return { primary: { ...full, links }, annotate: (view, args) => restoreLinkSources(view, full.links, args) };
  }
  if (snapshotKind === 'research' && full.pageProgress) {
    const { pageProgress, ...primary } = full;
    return { primary, annotate(view, args) {
      const enriched = { ...view, pageProgress };
      return resultSize(enriched, args) ? enriched : view;
    } };
  }
  if (full.metadata?.extractor === 'exa' && full.metadata.observedChars !== undefined) {
    const { observedChars, ...metadata } = full.metadata;
    return { primary: { ...full, metadata }, needsPrimaryCursor(raw) {
      // The replacement key is longer than the legacy key for the same
      // number. Only a decimal boundary introduced by the rename can shrink
      // an old compact preview; otherwise keep the rich archive.
      const growth = 'observedChars'.length - 'totalChars'.length;
      return String(raw.length).length > String(raw.length - growth).length;
    } };
  }
}

// Follow the same UTF-16 capacity and FIFO/expiry order as save(). The
// optional portion may use slack after the required eviction, never cause
// another readable archive to be evicted by itself.
function archiveRoomFor(required) {
  let room = capacity - storedChars;
  const now = Date.now();
  for (const item of snapshots.values()) {
    if (item.expires > now && room >= required) break;
    room += item.raw.length;
  }
  return room;
}

function partialObservationProjection(full) {
  const observations = [];
  const results = full.results.map(row => {
    if (!row[QUERY_PARTIAL_OBSERVATION]) return row;
    const { observedChars, ...required } = row;
    const preview = { ...required, partialSource: compactDirectObservation(row.partialSource), text: '', responseTruncated: true };
    observations.push({ preview, text: row.text, notice: row.partialSource, observedChars });
    return preview;
  });
  return { view: { ...full, results, responseTruncated: true }, observations };
}

function fitPartialObservation({ view, observations }, fits) {
  // The measured length is useful when it fits, but it is not required to
  // identify a fragment and must not decide whether an earlier archive lives.
  for (const { preview, observedChars } of observations) {
    preview.observedChars = observedChars;
    if (!fits(view)) delete preview.observedChars;
  }
  let low = 0, high = Math.max(...observations.map(({ text }) => text.length));
  const fill = n => {
    for (const { preview, text } of observations) preview.text = utf16Prefix(text, n);
  };
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    fill(mid);
    if (fits(view)) low = mid;
    else high = mid - 1;
  }
  fill(low);
  for (const { preview, text } of observations)
    if (preview.text === text) delete preview.responseTruncated;
  // The short marker is mandatory. Explain it in more detail only if that
  // explanation fits after the retained observation and the primary rows.
  for (const { preview, notice } of observations) {
    preview.partialSource = notice;
    if (!fits(view)) preview.partialSource = compactDirectObservation(notice);
  }
  return view;
}

export function fitCaptureUnavailable(view, args, reason) {
  // Pack and save the original preview first. Only optional display metadata
  // may yield; the body bytes, changes, cursor and source URLs all stay intact.
  const candidate = { ...view, observationUnavailable: reason };
  if (resultSize(candidate,args)) return candidate;
  if (candidate.finalUrl === candidate.url) delete candidate.finalUrl;
  if (resultSize(candidate,args)) return candidate;
  delete candidate.title;
  return resultSize(candidate,args) ? candidate : view;
}

// Preserve every retained primary field and UTF-16 offset. An invisible
// diagnostic can use existing archive slack without allocating a new cursor.
function appendHiddenCaptureDiagnostic(view, args, source, raw) {
  const reason=source[INSPECT_CAPTURE_UNAVAILABLE];
  if (!reason || !view.continuation || !raw || fitCaptureUnavailable(view,args,reason).observationUnavailable) return;
  const tagged=raw.slice(0,-1)+',"observationUnavailable":'+JSON.stringify(reason)+'}';
  if (tagged.length>archiveRoomFor(raw.length)) return;
  const continuation={...view.continuation,totalChars:tagged.length};
  if (!resultSize({...view,continuation},args)) return;
  return {raw:tagged,continuation};
}

async function budgetPartialInspection(full, args, raw) {
  const preview = {
    url: full.url,
    ...(full.finalUrl !== full.url && { finalUrl: full.finalUrl }),
    text: '', partialSource: compactDirectObservation(full.partialSource), truncated: full.truncated, responseTruncated: true,
    ...(full.changes && { changes: full.changes }),
    ...(full.extraction && { extraction: full.extraction }),
    retrievedAt: full.retrievedAt, warnings: [],
  };
  // This observation is not a complete reading or comparison. Save it only
  // when its real cursor fits and it does not displace any readable archive.
  if (raw.length <= archiveRoomFor(0)) {
    const cursor = jsonCursor(raw);
    if (resultSize({ ...preview, continuation: cursor }, args)) preview.continuation = cursor;
  }
  if (!resultSize(preview, args))
    throw Error(`BUDGET_TOO_SMALL: cannot identify the ${observationSubject(full.partialSource)} within the output budget`);
  const view = fitPartialObservation({ view: preview, observations: [{
    preview, text: full.text, notice: full.partialSource, observedChars: full.observedChars,
  }] }, result => resultSize(result, args));
  for (const key of ['title', 'sourceMediaType', 'sourceEncoding', 'warnings']) {
    if (full[key] !== undefined && resultSize({ ...view, [key]: full[key] }, args)) view[key] = full[key];
  }
  const tagged=appendHiddenCaptureDiagnostic(view,args,full,raw);
  if(tagged){raw=tagged.raw;view.continuation=tagged.continuation;}
  if (view.continuation) await save(raw, undefined, view.continuation.id, undefined, args, sourceArchiveId(full));
  return view;
}

function withoutSourceArchive(value) {
  if (value.observation) {
    const { observation, ...primary } = value;
    return primary;
  }
  const { source, ...extraction } = value.extraction;
  return { ...value, extraction };
}

export async function budgetOutput(value, args, existingFullCursor, snapshotKind, searchArchiveNote) {
  let full = existingFullCursor ? value : withNearbyEvidence(value);
  // Only project raw search locations into an actual saved copy, never the citation preview.
  let raw = JSON.stringify(full);
  if (serializedFits(raw, args)) return full;
  const sourceId = !existingFullCursor && sourceArchiveId(full);
  const source = sourceId && pendingSnapshots.get(args)?.find(entry => entry.id === sourceId);
  if (source && source.raw.length + raw.length > capacity) {
    // The primary result is still useful when it cannot share the cache with
    // the optional Inspect source. Omit the reference before either budget
    // projection or storage; the surviving JSON keeps the real text offsets.
    const primary = withoutSourceArchive(full);
    value = value === full ? primary : withoutSourceArchive(value);
    full = primary;
    raw = JSON.stringify(full);
    if (serializedFits(raw, args)) return full;
  }
  if (snapshotKind === 'read_pages' && full.results.some(row => row.fragmentStatus)) {
    // Keep every quote, reader attempt, source coordinate and request when
    // shortening only duplicated URL prefixes makes the entire batch fit.
    const short = { ...full, results: full.results.map(compactFragmentRequest) };
    if (resultSize(short, args)) return short;
  }
  if (full[INSPECT_PARTIAL_OBSERVATION]) return budgetPartialInspection(full, args, raw);
  // Observed text cannot satisfy a request for source evidence. Do not evict a
  // readable archive solely to save more of this optional substitute.
  if (snapshotKind === 'read_pages' && !existingFullCursor && storedChars + raw.length > capacity &&
      full.results.some(row => row[QUERY_PARTIAL_OBSERVATION]) && raw.length > archiveRoomFor(0)) {
    const observation = partialObservationProjection(full);
    if (resultSize(observation.view, args))
      return fitPartialObservation(observation, view => resultSize(view, args));
    const room = archiveRoomFor(JSON.stringify(observation.view).length);
    if (raw.length > room) {
      const bounded = fitPartialObservation(observation, view => JSON.stringify(view).length <= room);
      // Use the same retained observation in the preview and its actual archive.
      value = full === value ? bounded : { ...value, responseTruncated: true,
        results: value.results.map((row, i) => row[QUERY_PARTIAL_OBSERVATION] ? bounded.results[i] : row) };
      full = bounded;
      raw = JSON.stringify(full);
    }
  }
  const datePriority = value[dateFilterFirst];
  const lean = !datePriority && fitSearchObservations(full, args);
  if (lean) return lean;
  const projection = projectOptionalOutput(full, snapshotKind);
  const primaryRaw = projection && JSON.stringify(projection.primary);
  if (projection && serializedFits(primaryRaw, args))
    return projection.annotate?.(projection.primary, args) ?? projection.primary;
  if (snapshotKind === 'research' && Array.isArray(full.sources) && !existingFullCursor) {
    const cursor = jsonCursor(raw);
    const preview = researchPreview(full, cursor, { maxChars: characterLimit(args), maxBytes: utf8Limit(args) });
    if (!resultSize(preview, args)) throw Error('BUDGET_TOO_SMALL: increase the output budget to include document identifiers');
    await save(raw, snapshotKind, cursor.id, undefined, args, sourceArchiveId(full));
    return preview;
  }
  const originals = !existingFullCursor && Array.isArray(full.results) && full.results.some(row => row?.[upstreamSearchUrls]);
  const archiveValue = originals ? { ...full, results: full.results.map(row =>
    row[upstreamSearchUrls] ? { ...row, ...savedSearchLocations(row) } : row) } : full;
  const saved = originals ? JSON.stringify(archiveValue) : raw;
  const planSnapshot = projection && !existingFullCursor && (projection.needsPrimaryCursor?.(saved) ?? true);
  let snapshot = existingFullCursor ? undefined : planSnapshot ? primaryRaw :
    searchSnapshotBody(archiveValue, saved, searchArchiveNote, snapshotKind);
  if (!existingFullCursor && !planSnapshot) checkSnapshotSize(snapshot.length);
  const cursor = existingFullCursor ?? jsonCursor(snapshot);
  async function finish(view) {
    if (planSnapshot) {
      // Pack with the primary snapshot's real cursor size first. An extra
      // digit in totalChars must not evict already fitting output. Select a payload
      // before persisting anything, then commit only the cursor we return.
      const richer = { ...view, continuation: { ...view.continuation, totalChars: saved.length } };
      // This optional Inspect note must not cause eviction of a still-readable archive.
      const retainedRoom = !projection.protectExistingArchives || storedChars + saved.length <= capacity;
      const keepFull = retainedRoom && saved.length <= capacity && resultSize(richer, args);
      if (keepFull) {
        snapshot = saved;
        view = richer;
      }
    }
    view = projection?.annotate?.(view, args) ?? view;
    if (!existingFullCursor) {
      const tagged=appendHiddenCaptureDiagnostic(view,args,full,snapshot);
      if(tagged){snapshot=tagged.raw;view.continuation=tagged.continuation;}
    }
    if (snapshot !== undefined) await save(snapshot, snapshotKind, cursor.id, undefined, args, sourceArchiveId(archiveValue));
    return view;
  }
  if(full!==value){
    const first={...value,continuation:cursor};
    if (snapshotKind === 'read_pages') {
      first.responseTruncated = true;
      first.results = value.results.map((row, i) =>
        full.results[i] === row ? row : { ...row, responseTruncated: true });
    }
    if(resultSize(first,args)&&!value.results?.some(r=>r?.[TABLE_EVIDENCE]?.length>=2))return finish(first);
  }
  const compact = {};
  for (const key of [
    'id',
    'title',
    'url',
    'finalUrl',
    'engine',
    'mode',
    'intent',
    'freshness',
    'remaining',
    'discoveryTruncated',
    'attempted',
    'stopReason',
    'robots',
    'pdfTotalPages',
    'sourceMediaType',
    'sourceEncoding',
    'observation',
    'manifestUrl',
    'threadId',
    'status',
    'phase',
    'offset',
    'adjustments',
    'resumable',
    'partial',
    'nextAction',
    'pendingRetries',
  ])
    if (value[key] !== undefined) compact[key] = value[key];
  for (const key of ['results', 'links', 'warnings', 'attempts', 'skipped'])
    if (Array.isArray(value[key])) compact[key] = [];
  if ('text' in value) compact.text = '';
  const partialSource = value.metadata?.partialSource;
  if ('metadata' in value)
    compact.metadata = { extractor: value.metadata.extractor, responseTruncated: true,
      ...(value.metadata.fragmentStatus && { fragmentStatus: value.metadata.fragmentStatus }) };
  if ('truncated' in value) compact.truncated = true;
  if ('retrievedAt' in value) compact.retrievedAt = value.retrievedAt;
  if (value.freshness === 'indexed' && value.changes?.status === 'unavailable')
    compact.changes = value.changes;
  if (value.changes?.httpStatus === 304) compact.changes = projection?.primary.changes ?? value.changes;
  if (args.previousObservationId && value.changes) compact.changes = value.changes;
  compact.continuation = { ...cursor };
  if (snapshotKind === 'read_pages') compact.responseTruncated = true;
  if(value.truncation){
    compact.truncation={...value.truncation,responseBudget:true};
    if(!resultSize(compact,args))delete compact.truncation;
  }
  if (partialSource) {
    compact.metadata.partialSource = compactDirectObservation(partialSource);
    // A real saved-output cursor already explains response clipping.
    if (!resultSize(compact, args)) delete compact.metadata.responseTruncated;
  }
  if (!resultSize(compact, args))
    throw Error(partialSource
      ? `BUDGET_TOO_SMALL: cannot identify the ${observationSubject(partialSource)} within the output budget`
      : 'BUDGET_TOO_SMALL: increase the output budget to include document identifiers');

  if (datePriority) fitEmptyDateContext(compact, value.dateFilter, datePriority.providerOutcomes, args);
  if (!datePriority && Array.isArray(value.results)) {
    const total = value.results.length;
    // Reserve enough space for the largest possible counts, then replace them.
    compact.continuation.preview = { returned: total, total, summarized: total };
    if (!resultSize(compact, args)) delete compact.continuation.preview;
  }
  // Reply acquisition and response clipping are independent. Keep the
  // discussion status on the compact result without implying all text is visible.
  if (value.metadata?.discussion && typeof value.metadata.discussion.coverage === 'string') {
    const before = compact.metadata;
    const { coverage, expected, returned, partialReason } = value.metadata.discussion;
    compact.metadata = { ...before, discussion: { coverage, expected, returned, partialReason }, responseTruncated: true };
    if (!resultSize(compact, args)) compact.metadata = before;
  }
  if (value.metadata?.replyCoverage) {
    const before = compact.metadata;
    const { kind, tweetId, tombstone, replyCoverage, replyCount, cursorExpired, partialReason } = value.metadata;
    compact.metadata = { ...before, kind, tweetId, tombstone, replyCoverage, replyCount, cursorExpired, partialReason, responseTruncated: true };
    if (!resultSize(compact, args)) compact.metadata = before;
  }
  if (value.extraction) {
    const {sections,...summary} = value.extraction;
    compact.extraction = summary;
    if (!resultSize(compact,args)) delete compact.extraction;
  }
  function optionalDiagnostics() {
    for (const key of ['validator','jsonLdSource','coverage','fields','fieldConflicts','evidence','unverifiedEvidence']) {
      if(value[key]===undefined)continue;
      if(key==='coverage'&&value.coverage?.selected&&Array.isArray(compact.results)){
        compact[key]=withReturnedCoverage(value.coverage,compact.results,args.query,args.limit);
      }else compact[key]=value[key];
      if (!resultSize(compact,args)) {
        const lean = !datePriority && key === 'coverage' && fitSearchObservations(compact,args);
        if (lean) compact.coverage = lean.coverage;
        else delete compact[key];
      }
    }
  }
  if (!Array.isArray(value.results)) optionalDiagnostics();
  let summarized = 0;
  const hasEvidence = row => Array.isArray(row?.passages) && row.passages.length > 0;
  const distribute = Array.isArray(value.results) && value.results.some(hasEvidence);
  const partialRows = snapshotKind === 'read_pages' ? value.results.filter(row => row.partialSource) : [];
  // Mixed batches pack verifiable evidence first, but display selected rows in
  // input order. A packed row's citation URL may no longer identify the input.
  const inputOrder = partialRows.length ? new Map(value.results.map((row, i) => [row, i])) : undefined;
  if (distribute) {
    // Establish a small citation per source before growing any one source.
    const termsOf = q => queryTerms(typeof q === 'string' ? q.slice(0,600) : '').slice(0,32);
    const commonTerms=termsOf(args.query);
    const forRow=row=>row?.[PAGE_EVIDENCE_QUERY] ? termsOf(row[PAGE_EVIDENCE_QUERY]) : commonTerms;
    const entries = [];
    const candidates = value.results.map((row, index) => ({ row, index }))
      .filter(({ row }) => !partialRows.length || !row.partialSource);
    candidates.sort((a, b) => Number(hasEvidence(b.row)) - Number(hasEvidence(a.row)));
    for (const entry of candidates) {
      const { row } = entry;
      for (const size of [96, 64, 32]) {
        const tiny = compactResult(row, size, false, forRow(row));
        if (!tiny) break;
        compact.results.push(tiny);
        if (resultSize(compact, args)) {
          entries.push({ ...entry, tiny });
          summarized++;
          break;
        }
        compact.results.pop();
      }
    }
    entries.sort((a, b) => a.index - b.index);
    compact.results = entries.map(entry => entry.tiny);
    for (let i = 0; i < entries.length; i++) {
      const { row } = entries[i];
      const before = compact.results[i];
      compact.results[i] = row;
      if (resultSize(compact, args)) {
        summarized--;
        continue;
      }
      compact.results[i] = before;
      for (const size of [320, 200, 128]) {
        const larger = compactResult(row, size, true, forRow(row));
        if (!larger) break;
        compact.results[i] = larger;
        if (resultSize(compact, args)) break;
        compact.results[i] = before;
      }
    }
    const owns = (p, q) => p && p.start <= q.start && p.end >= q.end &&
      typeof p.text === 'string' && p.end - p.start === p.text.length &&
      p.text.slice(q.start - p.start, q.end - p.start) === q.text;
    function tryQuotes(i, quotes) {
      const original = compact.results[i];
      compact.results[i] = { ...original, passages: quotes };
      if (resultSize(compact, args)) return true;
      compact.results[i] = original;
      return false;
    }
    // Once every source has a seed, use otherwise idle space for a second
    // non-overlapping quote before enlarging. Never replace earlier evidence.
    for (let i = 0; i < entries.length; i++) {
      const { row } = entries[i];
      const existing = compact.results[i].passages;
      if (!hasEvidence(row) || compact.results[i] === row || !existing?.length) continue;
      const other = row.passages.filter(p => p && existing.every(q => p.end <= q.start || q.end <= p.start));
      const seen = existing.map(p => p.text.toLowerCase()).join(' ');
      const terms=forRow(row);
      const newTerms = terms.filter(t => !seen.includes(t));
      for (const length of [160, 96, 48]) {
        const quote = previewPassage(other, length, newTerms.length ? newTerms : terms, true);
        if (!quote) break;
        if (tryQuotes(i, [...existing, quote].sort((a, b) => a.start - b.start))) break;
      }
    }
    // Fill remaining space in rounds across sources; grow literal spans around
    // their original core instead of picking a different, possibly worse quote.
    for (const length of [240, 420, 600, 760, 900]) {
      for (let i = 0; i < entries.length; i++) {
        const { row } = entries[i];
        if (!hasEvidence(row) || compact.results[i] === row) continue;
        const total = compact.results[i].passages?.length ?? 0;
        for (let k = 0; k < total; k++) {
          const quotes = compact.results[i].passages;
          const owner = row.passages.find(p => owns(p, quotes[k]));
          if (!owner) continue;
          const grown = extendQuote(quotes[k], owner, length);
          if (grown && quotes.every((q, j) => k === j || grown.end <= q.start || q.end <= grown.start))
            tryQuotes(i, quotes.map((q, j) => k === j ? grown : q));
        }
      }
    }

    // In a clipped read preview the requested URL is sufficient when no
    // redirect occurred; the full snapshot keeps both fields.
    for(let i=0;i<entries.length;i++){
      const {row}=entries[i];
      const compactRow=compact.results[i];
      if(!row?.[NEARBY_EVIDENCE]?.length||compactRow===row||compactRow?.finalUrl!==compactRow?.url)continue;
      delete compactRow.finalUrl;
    }
    // Use the rest of the budget to extend the existing exact quote into its
    // neighboring source paragraph instead of repeating its leading terms.
    for(let i=0;i<entries.length;i++){
      const {row,index}=entries[i];
      if(!row?.[NEARBY_EVIDENCE]?.length || compact.results[i]===row)continue;
      const stable=compact.results[i].passages;
      const revised=full.results?.[index]?.passages;
      if(!stable?.length||!revised?.length)continue;
      for(let k=0;k<stable.length;k++){
        const quotes=compact.results[i].passages;
        const seed=quotes[k],p=revised.find(h=>owns(h,seed));
        if(!p)continue;
        const lo=quotes[k-1]?.end??p.start,hi=quotes[k+1]?.start??p.end;
        const l=Math.max(lo,p.start),h=Math.min(hi,p.end);
        const owner={start:l,end:h,text:p.text.slice(l-p.start,h-p.start)};
        for(const extra of [160,120,92,64,40,20]){
          const grown=extendQuote(seed,owner,seed.text.length+extra);
          if(grown&&tryQuotes(i,quotes.map((q,j)=>j===k?grown:q)))break;
        }
      }
    }
    // Packing uses stepped quote sizes, so a useful complete short excerpt
    // can fit in slack even when none of the next growth steps fits.
    for(let i=0;i<entries.length;i++){
      const {row}=entries[i];
      if(!row?.[NEARBY_EVIDENCE]?.length || !hasEvidence(row) || compact.results[i]===row)continue;
      const quotes=compact.results[i].passages;
      if(!quotes?.length)continue;
      const other=[...row[NEARBY_EVIDENCE],...row.passages].filter(p=>quotes.every(q=>p.end<=q.start||q.end<=p.start));
      const seen=quotes.map(p=>p.text.toLowerCase()).join(' ');
      const novel=forRow(row).filter(t=>(t.length>=4||/\p{Script=Han}/u.test(t))&&!seen.includes(t));
      if(!novel.length)continue;
      for(const length of [145,120,96,72,56]){
        const q=previewPassage(other,length,novel,true);
        if(!q||!novel.some(t=>q.text.toLowerCase().includes(t)))continue;
        if(tryQuotes(i,[...quotes,q].sort((a,b)=>a.start-b.start)))break;
      }
    }
    const optionQuotes=value.results?.length===1&&!value.results[0]?.[TABLE_EVIDENCE]?.length
      && value.results[0]?.[OPTION_PREVIEW];
    if(optionQuotes?.length&&compact.results.length===1){
      const archived=full.results[0]?.passages??[];
      const current=compact.results[0];
      if(optionQuotes.every(option=>archived.some(p=>owns(p,option)))&&tryQuotes(0,optionQuotes)){
        const additional=current.passages?.filter(p=>optionQuotes.every(q=>p.end<=q.start||q.end<=p.start))??[];
        for(const quote of additional)tryQuotes(0,[...compact.results[0].passages,quote].sort((a,b)=>a.start-b.start));
      }
    }
    if(packTableCells(value,full,compact,args)||balancedQuotes(value,full,compact,args))summarized=compact.results.length;
    if (inputOrder) entries.forEach(({ index }, i) => inputOrder.set(compact.results[i], index));
  }
  for (const key of ['results', 'links', 'attempts', 'warnings', 'skipped']) {
    if (key === 'results' && distribute && !partialRows.length) continue;
    let items = projection?.primary[key] ?? value[key] ?? [];
    // An unpositioned fragment uses only room left after ordinary sources.
    if (key === 'results' && partialRows.length)
      items = distribute ? partialRows : [...value.results.filter(row => !row.partialSource), ...partialRows];
    for (const row of items) {
      compact[key].push(row);
      if (resultSize(compact, args)) continue;
      compact[key].pop();
      if (key !== 'results') break;
      for (const size of [320, 160, 64, 24]) {
        const preview = compactResult(row, size, size >= 160);
        if (!preview) break;
        compact.results.push(preview);
        if (resultSize(compact, args)) {
          inputOrder?.set(preview, inputOrder.get(row));
          summarized++;
          break;
        }
        compact.results.pop();
      }
      // A single oversized row must not hide smaller, usable later results.
    }
  }
  if (inputOrder) compact.results.sort((a, b) => inputOrder.get(a) - inputOrder.get(b));
  if (Array.isArray(value.results)) optionalDiagnostics();
  if (value.text) {
    let text = value.text;
    if (value.metadata?.fragmentStart !== undefined) {
      // Lite snapshots contain the whole source. Full pages already start at the section.
      const start = value.metadata.fragmentStart;
      compact.metadata.textStart = start;
      if (resultSize(compact, args)) text = text.slice(start - value.metadata.textStart);
      else delete compact.metadata.textStart;
    }
    let lo = 0,
      hi = Math.min(text.length, args.maxOutputChars ?? 24000);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      compact.text = text.slice(0, mid);
      if (resultSize(compact, args)) lo = mid;
      else hi = mid - 1;
    }
    compact.text = utf16Prefix(text, lo);
  }
  if (compact.continuation.preview) {
    compact.continuation.preview.returned = compact.results.length;
    compact.continuation.preview.summarized = summarized;
  }
  const view = fitSearchContext(compact, value, args);
  if (partialSource) {
    // Show the complete explanation and observed length only in genuine
    // slack, after the fragment preview and its saved-output cursor.
    for (const key of ['observedChars','partialSource']) {
      const previous = view.metadata;
      view.metadata = { ...previous, [key]: value.metadata[key] };
      if (!resultSize(view, args)) view.metadata = previous;
    }
  }
  return finish(view);
}
