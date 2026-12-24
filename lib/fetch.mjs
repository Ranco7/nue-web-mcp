import { PREVIEW_LINKS, CLIPPED_LINK } from './preview-links.mjs';
import { visibleText } from './reader-quality.mjs';
import { RENDERED_LEGACY_CODE } from './html-extraction.mjs';
import { evidenceFragment, evidenceRegion } from './passages.mjs';
import { adjacentRfcHeadings } from './rfc-headings.mjs';
import { authorContainerSection, authorDefinitionTerm, authorHeadingDefinitionReference, authorNamedHeadingSection,
  authorSectionAlias, authorSiblingNamedHeading } from './html-section-alias.mjs';
import { BATCH_SECTION_TAPE } from './batch-documents.mjs';
import { normalizeUrl, sectionRequestUrl, needsEscapedDocumentCitation, equalsAnchorFragment, isEqualsAnchorId } from './page-url.mjs';
import {
  COMPLETE_PLAIN_SOURCE, DIRECT_COMPLETE_RESPONSE, DIRECT_PARTIAL_SOURCE, DIRECT_REDIRECT_FRAGMENT, DIRECT_SECTION_HTML, titleFromUrl,
} from './reader-registry.mjs';
import { readWithPolicy } from './reader-policy.mjs';
import { directObservationLabel } from './direct-representation.mjs';
import { canonicalEncoding } from './text-encoding.mjs';
import { throwIfAborted, VendorError } from './util.mjs';

export { htmlToText } from './html-extraction.mjs';
export { shellReason } from './reader-quality.mjs';
export { normalizeUrl } from './page-url.mjs';
export { fetchDirect, fetchExa, READER_NAMES } from './reader-registry.mjs';

// Internal evidence provenance; never serialized as part of the Fetch result.
export const SOURCE_TEXT_FORMAT = Symbol('reader text format');
// Separate the requested locator from the static document observed by Direct.
export const DIRECT_DOCUMENT_CITATION = Symbol('direct static document citation');
export const DIRECT_DOCUMENT_CITATION_STATUS = Symbol('direct static document citation status');
export const SOURCE_EVIDENCE_REGION = Symbol('reader fragment evidence region');
export const DIRECT_FULL_TEXT = Symbol('complete direct normalized text');
export { DIRECT_PARTIAL_NOTICE } from './direct-representation.mjs';

/** Defaults merged under the caller's options. */
export const FETCH_DEFAULTS = Object.freeze({
  maxChars: 12000,
  timeoutMs: 25000,
  /** Per-extractor deadline; the total may reach `timeoutMs` across all of them. */
  perExtractorMs: 20000,
  /** `auto` renders tweets as text and leaves everything else alone. */
  format: 'auto',
  /**
   * Pages to request from paginated tweet endpoints (conversation/thread).
   * One by default: most callers want the first page, and the response carries
   * the cursor needed to continue, so pagination is opt-in rather than eager.
   */
  pages: 1,
});

/** Allowed values for the `format` option. */
export const FETCH_FORMATS = Object.freeze(['auto', 'text', 'raw']);

const normalizeReaderSpace = text => {
  let out = visibleText(text);
  if (out.includes('\r')) out = out.replace(/\r\n?/g, '\n');
  if (out.includes('\n\n\n\n')) out = out.replace(/\n{4,}/g, '\n\n\n');
  return out;
};
const normalizeReaderText = (text, ranges) =>
  ranges?.length ? normalizeRenderedCode(text, ranges).text : normalizeReaderSpace(text).trim();

function normalizeRenderedCode(text, ranges) {
  const parts = [], code = [];
  let cursor = 0, length = 0;
  for (const [start, end] of ranges) {
    // These renderer-owned ranges begin and end on visible backtick fences.
    // Whitespace runs cannot span the cut, so only the prefix shifts offsets.
    const before = normalizeReaderSpace(text.slice(cursor, start));
    const prose = cursor === 0 ? before.trimStart() : before;
    // Source code is not prose: multiple LF and indentation can be literal
    // data. The renderer already verified that visibility filtering is a no-op.
    const block = text.slice(start, end);
    const at = length + prose.length;
    parts.push(prose, block);
    length = at + block.length;
    code.push([at, length]);
    cursor = end;
  }
  parts.push(normalizeReaderSpace(text.slice(cursor)).trimEnd());
  return { text: parts.join(''), code };
}

function readerEvidenceRegion(page, text, url, code, focusOnly = false, siblingNamedHeading = false) {
  const address = page.finalUrl ?? url;
  const html = page[DIRECT_SECTION_HTML];
  // Only the already-proven definition shape is newly enabled for Fetch.
  // Read Pages keeps its existing range policy and its additional witnesses.
  const alias = !focusOnly && html ? (id, head, right) =>
    authorSectionAlias(html, text, url, address, id, head, right, normalizeReaderText, page[BATCH_SECTION_TAPE]) : undefined;
  const term = html ? id => authorDefinitionTerm(html, text, url, address, id, normalizeReaderText, focusOnly) : undefined;
  const directBoundaries = siblingNamedHeading && alias && page.extractor === 'direct' &&
    page[DIRECT_COMPLETE_RESPONSE] && page[DIRECT_REDIRECT_FRAGMENT] === undefined;
  const named = !focusOnly && html ? id =>
    authorNamedHeadingSection(html, text, url, address, id, normalizeReaderText) ??
    (directBoundaries ? authorContainerSection(html, text, url, address, id, normalizeReaderText) : undefined) : undefined;
  const requested = sectionRequestUrl(url, address, page.extractor, page[DIRECT_REDIRECT_FRAGMENT]);
  const sibling = directBoundaries ?
    (id, start, head, right) => authorSiblingNamedHeading(html, text, url, address,
      id, start, head, right, normalizeReaderText) : undefined;
  const headingReference = html && page[DIRECT_REDIRECT_FRAGMENT] === undefined ?
    (id, line) => authorHeadingDefinitionReference(html, requested, address, id, line, page[BATCH_SECTION_TAPE]) : undefined;
  return evidenceRegion(text, requested, address, alias, term, named, code, sibling, {
    witnessHeadingReference: headingReference,
    witnessRfcHeadings: html ? number => adjacentRfcHeadings(html, text, number) : undefined,
  });
}

/** Normalize and bound the text we hand back to the model. */
async function finalize(page, url, maxChars, offset, {
  raw, focusFragment, captureSource, captureFullText, sourceVersion, partialSource,
}) {
  const { text, title, extractor, [RENDERED_LEGACY_CODE]: ranges } = page;
  const { text: collapsed, code } = raw ? { text } :
    ranges ? normalizeRenderedCode(text, ranges) : { text: normalizeReaderText(text) };
  // Bind offsets to the representation they were measured in. Exa grows a
  // requested prefix on each read, so only its previously delivered prefix
  // is comparable; full-page readers can verify the whole normalized body.
  const versionAt = async end => {
    const comparable = extractor === 'exa' ? collapsed.slice(0, end) : collapsed;
    const bytes = new TextEncoder().encode(comparable);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return extractor + ':' + Array.from(hash, x => x.toString(16).padStart(2, '0')).join('');
  };
  if (sourceVersion && sourceVersion !== await versionAt(offset))
    throw new Error('SOURCE_CHANGED: the reader representation has changed; read the URL again from the beginning');
  const splitsPair = (i) => {
    const left = collapsed.charCodeAt(i - 1);
    const right = collapsed.charCodeAt(i);
    return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
  };
  let fragmentStart;
  if (!partialSource && focusFragment && !raw && evidenceFragment(url)) {
    // Focus chooses only the first offset; the continuation still owns the
    // full normalized document, not an isolated section buffer.
    const region = readerEvidenceRegion(page, collapsed, url, code, true);
    if (region.kind === 'fragment') fragmentStart = region.start;
  }
  if (!captureSource && collapsed.length > maxChars && fragmentStart !== undefined) offset = fragmentStart;
  if (splitsPair(offset))
    throw new Error('BAD_REQUEST: offset splits a Unicode character; use the returned nextOffset');
  let end = Math.min(collapsed.length, captureSource ? Infinity : offset + maxChars);
  if (splitsPair(end)) end--;
  const truncated = collapsed.length > end;
  const result = {
    text: collapsed.slice(offset, end),
    // Exa receives an offset-dependent acquisition budget; it supplies no
    // complete-length guarantee, even when normalization or markup makes
    // its returned prefix shorter (or longer) than the requested limit.
    ...(extractor === 'exa' || partialSource ? { observedChars: collapsed.length } : { totalChars: collapsed.length }),
    ...(fragmentStart !== undefined && { fragmentStart, textStart: offset }),
    ...(truncated && !partialSource ? { nextOffset: end, sourceVersion:
      sourceVersion && extractor !== 'exa' ? sourceVersion : await versionAt(end) } : {}),
    title: title.length > 0 ? title : titleFromUrl(url),
    truncated,
  };
  if (truncated && !partialSource && !offset && page[PREVIEW_LINKS]) {
    const start = page[PREVIEW_LINKS].clippedStart(result.text);
    if (start !== undefined) result[CLIPPED_LINK] = start;
  }
  // Only the full, absolute representation can supply code-role intervals.
  if (code && offset === 0 && end === collapsed.length)
    Object.defineProperty(result, RENDERED_LEGACY_CODE, { value: code });
  if (captureFullText && collapsed.length > 0)
    Object.defineProperty(result, DIRECT_FULL_TEXT, { value: collapsed });
  return result;
}

/**
 * Merge user options with defaults and clamp them to safe ranges.
 *
 * @param {Record<string, unknown>} [options]
 */
export function resolveFetchOptions(options = {}) {
  const maxChars = Number(options.maxChars ?? FETCH_DEFAULTS.maxChars);
  const timeoutMs = Number(options.timeoutMs ?? FETCH_DEFAULTS.timeoutMs);
  const perExtractorMs = Number(options.perExtractorMs ?? FETCH_DEFAULTS.perExtractorMs);
  const format =
    typeof options.format === 'string' && FETCH_FORMATS.includes(options.format)
      ? options.format
      : FETCH_DEFAULTS.format;
  const pages = Number(options.pages ?? FETCH_DEFAULTS.pages);
  const clamp = (value, fallback, min, max) =>
    Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), min), max) : fallback;
  return {
    maxChars: clamp(maxChars, FETCH_DEFAULTS.maxChars, 1000, 500000),
    timeoutMs: clamp(timeoutMs, FETCH_DEFAULTS.timeoutMs, 3000, 120000),
    perExtractorMs: clamp(perExtractorMs, FETCH_DEFAULTS.perExtractorMs, 2000, 60000),
    format,
    pages: clamp(pages, FETCH_DEFAULTS.pages, 1, 10),
    publicOnly: options.publicOnly === true,
    ...(options.encoding !== undefined && { encoding: canonicalEncoding(options.encoding) }),
  };
}

export function sourceContinuation(page, args) {
  if (page.nextOffset === undefined) return;
  return {
    tool: 'nue_mcp_fetch',
    arguments: {
      url: page.url, reader: page.extractor === 'fxtwitter' ? 'auto' : page.extractor,
      offset: page.nextOffset, sourceVersion: page.sourceVersion,
      ...(args.replies && { replies: true }), ...(args.pages && { pages: args.pages }),
      ...(args.format && { format: args.format }),
      ...(args.encoding && { encoding: canonicalEncoding(args.encoding) }),
    },
  };
}

// Reuse the already-rendered document text: recognize only an explicit
// same-document [¶] permalink line whose label corroborates the requested '='
// directive ID (outside fenced code blocks). Never claims arbitrary DOM IDs.
function hasRenderedEqualsPermalink(text, docUrl, target) {
  const candidate = equalsAnchorFragment(target);
  if (!candidate || !text.includes('[¶](')) return false;
  let fence = '';
  for (const rawLine of text.split('\n')) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/u.exec(rawLine);
    if (fenceMatch) {
      const [, mark, info] = fenceMatch;
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && !info.trim()) fence = '';
      continue;
    }
    if (fence) continue;
    const line = rawLine.trim();
    if (line.length > 800 || !line.endsWith(')')) continue;
    const marker = line.lastIndexOf('[¶](');
    if (marker <= 0) continue;
    const href = line.slice(marker + 4, -1);
    const hashAt = href.indexOf('#');
    if (hashAt < 0 || href.includes(')') || href.slice(0, hashAt) !== docUrl) continue;
    const linkFrag = equalsAnchorFragment(href);
    if (!linkFrag || linkFrag.id !== candidate.id) continue;
    const prefix = line.slice(0, marker).trim();
    if (!prefix || prefix.includes('](')) continue;
    const label = /^#{1,6}[ \t]+(.+)$/u.exec(prefix)?.[1] ?? prefix;
    if (label === candidate.id ||
        (label.startsWith(candidate.id + ',') && label.split(/,[ \t]*/u).every(isEqualsAnchorId)))
      return true;
  }
  return false;
}

/** Fetch a page through the shared reader policy, then paginate the selected text. */
export async function webFetch(url, options = {}, signal) {
  throwIfAborted(signal);
  const config = resolveFetchOptions(options);
  const offset = options.offset ?? 0;
  const target = normalizeUrl(url, config.publicOnly);
  const page = await readWithPolicy({ target, options, config, offset }, signal);
  const observedFragment = page[DIRECT_PARTIAL_SOURCE];
  const partialSource = (options.reportDirectPartial || options.captureEvidenceRegion) && observedFragment;
  if (partialSource && (offset !== 0 || options.sourceVersion)) {
    const body = partialSource === 206 ? 'a fragment' : 'the observed body';
    throw new VendorError(`Direct reader received ${directObservationLabel(partialSource)}; ${body} cannot verify the requested document offset or version`, {
      vendor: 'direct', code: 'PARTIAL_RESPONSE',
      ...(typeof partialSource === 'number' && { status: partialSource }), failover: false,
    });
  }
  // Read Pages applies its ordinary observation limit if no complete source exists.
  const partialLimit = partialSource ? options.maxPartialChars : undefined;
  const rendered = await finalize(page, target, partialLimit ?? config.maxChars, offset, {
    raw: config.format === 'raw',
    focusFragment: options.focusFragment === true && options.offset === undefined,
    captureSource: partialLimit === undefined && options.captureSource,
    captureFullText: options.captureFullText === true && page.extractor === 'direct' &&
      Boolean(page[DIRECT_COMPLETE_RESPONSE]) && !partialSource && !page.image,
    sourceVersion: options.sourceVersion,
    partialSource,
  });
  const { finalUrl, extractor, attempts, image, tweet, discussion } = page;
  // Direct HTML rendering supplies the semantic flag regardless of whether
  // the source had semantic content. A plain reader alone does not imply Markdown.
  const markdown = extractor === 'firecrawl' || (extractor === 'direct' &&
    (page.mediaType === 'text/markdown' || page.mediaType === 'text/x-markdown' || typeof page.semantic === 'boolean'));
  const format = config.format === 'raw' ? 'literal'
    : markdown ? 'markdown' : extractor === 'direct' && page.plain ? 'literal' : undefined;
  const result = {
    url: target, finalUrl, ...rendered, extractor, attempts,
    ...(page.encoding !== undefined && { sourceEncoding: page.encoding }),
    ...(page.encodingWarning && { encodingWarning: page.encodingWarning }),
    ...(image ? { image } : {}),
    ...(tweet ? { tweet } : {}),
    discussion: discussion ?? (options.replies && !tweet && !image ? { coverage: 'unknown' } : undefined),
  };
  if (config.format !== 'raw' && extractor === 'direct' && page.mediaType === 'text/html' &&
      page[DIRECT_COMPLETE_RESPONSE] && page[DIRECT_REDIRECT_FRAGMENT] === undefined) {
    const docUrl = (finalUrl ?? target).split('#', 1)[0];
    if (needsEscapedDocumentCitation(target)) {
      Object.defineProperty(result, DIRECT_DOCUMENT_CITATION, { value: docUrl });
    } else if (hasRenderedEqualsPermalink(page.text, docUrl, target)) {
      Object.defineProperty(result, DIRECT_DOCUMENT_CITATION, { value: docUrl });
      Object.defineProperty(result, DIRECT_DOCUMENT_CITATION_STATUS, { value: 'not_scoped' });
    }
  }
  if (format) Object.defineProperty(result, SOURCE_TEXT_FORMAT, { value: format });
  if (config.format === 'raw' && page[COMPLETE_PLAIN_SOURCE] && !rendered.truncated)
    Object.defineProperty(result, COMPLETE_PLAIN_SOURCE, { value: page[COMPLETE_PLAIN_SOURCE] });
  if (observedFragment) Object.defineProperty(result, DIRECT_PARTIAL_SOURCE, { value: observedFragment });
  if (rendered[DIRECT_FULL_TEXT]) Object.defineProperty(result, DIRECT_FULL_TEXT, { value: rendered[DIRECT_FULL_TEXT] });
  if (options.captureEvidenceRegion && !observedFragment) {
    if (page[DIRECT_COMPLETE_RESPONSE]) Object.defineProperty(result, DIRECT_COMPLETE_RESPONSE, { value: true });
    Object.defineProperty(result, SOURCE_EVIDENCE_REGION, {
      value: readerEvidenceRegion(page, rendered.text, target, rendered[RENDERED_LEGACY_CODE],
        false, options.captureSiblingNamedHeading === true),
    });
  }
  return result;
}
