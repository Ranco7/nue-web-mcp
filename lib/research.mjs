import { methodSignatureFragment, unscopedDocumentUrl } from './page-url.mjs';
import { batchDocuments } from './batch-documents.mjs';
import { INSPECT_CAPTURE_UNAVAILABLE, INSPECT_PARTIAL_OBSERVATION, INSPECT_TEXT_COMPARISON_SKIPPED, inspectObservationIdentity, inspectObservationBody, saveInspectObservation, loadInspectObservation, QUERY_PARTIAL_OBSERVATION, resultSize, utf16Prefix } from './output-budget.mjs';
import { DEFERRED_QUOTE_NEIGHBORS, quoteNeighbors, fitQuoteNeighbors } from './quote-context.mjs';
import { extractSections } from './section-extraction.mjs';
import { canReadReleaseHeading } from './local-release-heading.mjs';
import { publisherMarkdownAlternate, requirePublisherMarkdown } from './local-markdown-alternate.mjs';
import { OPTION_PREVIEW, NAMED_DEFINITION_EVIDENCE, namedDefinitionEvidence, optionDefinitionPreview, evidenceFragment, findEvidencePassages, quotedEvidenceQuery, nearbyEvidence, findPassages, NEARBY_EVIDENCE, PAGE_EVIDENCE_QUERY, TABLE_EVIDENCE, tableAssociationEvidence } from './passages.mjs';
export { findPassages };
import { visibleText, interstitialReason, anubisChallengeReason, anubisChallengeError } from './reader-quality.mjs';
import { htmlToText, normalizeCrawlLabel } from './html-extraction.mjs';
import { selectJsonLd } from './json-ld.mjs';
import { CLIPPED_LINK } from './preview-links.mjs';
import { sourceContinuation, fetchDirect, fetchExa, webFetch, normalizeUrl, SOURCE_EVIDENCE_REGION, DIRECT_DOCUMENT_CITATION, DIRECT_DOCUMENT_CITATION_STATUS } from './fetch.mjs';
import { DIRECT_LOSSY_SOURCE, directObservationLabel, directObservationNotice, isStructuredJsonMediaType } from './direct-representation.mjs';
import { canonicalEncoding } from './text-encoding.mjs';
import { COMPLETE_PLAIN_SOURCE, DIRECT_COMPLETE_RESPONSE, DIRECT_MAX_BYTES, DIRECT_PARTIAL_SOURCE, DIRECT_REDIRECT_FRAGMENT } from './reader-registry.mjs';
import { diffLines } from 'diff';
import { firecrawlDocument } from './firecrawl.mjs';
import { queryTerms } from './query-terms.mjs';
import { robotsPolicy } from './robots-policy.mjs';
import { VendorError, throwIfAborted, userAgent, withDeadline } from './util.mjs';

export const INSPECT_JSONLD_SELECTION_SKIPPED = Symbol('document-only HTTP validation');
export const DIRECT_INSPECT_TIMEOUT_MS = 12000;
const DIRECT_PDF_RESPONSE = Symbol.for('nue.directPdf');

function hasLaterPdfPageFragment(fragment) {
  return typeof fragment === 'string' && Number(/^#page=(\d+)$/u.exec(fragment)?.[1]) > 1;
}

function stripFragment(rawUrl) {
  const parsed = new URL(rawUrl);
  parsed.hash = '';
  return parsed.href;
}

function isSafeDisplayUrl(cleanUrl) {
  if (cleanUrl.length > 512) return false;
  const parsed = new URL(cleanUrl);
  return !parsed.search && !parsed.username && !parsed.password;
}

function localPdfHint(url, args, useObservation, error) {
  const observedStatus = error[DIRECT_PARTIAL_SOURCE];
  if (observedStatus)
    return `direct fetch got a PDF, but received ${directObservationLabel(observedStatus)} instead of a complete PDF response`;
  const inputLaterPage = hasLaterPdfPageFragment(new URL(url).hash);
  const laterPage = inputLaterPage || hasLaterPdfPageFragment(error[DIRECT_REDIRECT_FRAGMENT]);
  const cleanFinalUrl = stripFragment(error[DIRECT_PDF_RESPONSE]);
  const urlChanged = cleanFinalUrl !== stripFragment(url);
  const hasPriorOptions = Boolean(
    args.preferMarkdown || args.jsonLd || args.encoding || useObservation || args.changes ||
    args.previousText !== undefined || args.previousValidator || args.offset > 0,
  );
  if (!hasPriorOptions && !laterPage && !urlChanged)
    return 'direct fetch got a PDF. Try local inspection with pdfPages: 1 (starts at page 1).';
  const note = laterPage ? ' (starts at page 1; #page=N is not honored)' : ' (starts at page 1)';
  if (isSafeDisplayUrl(cleanFinalUrl))
    return `direct fetch got a PDF. Try a fresh call with only url: "${cleanFinalUrl}", engine: "local", pdfPages: 1${note}.`;
  if (urlChanged && args.preferMarkdown)
    return `direct fetch got a PDF after redirect, but the final URL cannot be safely echoed and preferMarkdown cannot be combined with pdfPages${note}.`;
  const target = urlChanged ? 'the original URL' : 'the same URL';
  const withoutFragment = inputLaterPage ? ' without #page=N' : '';
  const suffix = urlChanged ? ' after redirect (final URL omitted)' : '';
  return `direct fetch got a PDF${suffix}. Try a fresh call to ${target}${withoutFragment} using only engine: "local" and pdfPages: 1${note}.`;
}

export async function scrapePage(args, config, signal) {
  const url = normalizeUrl(args.url, true);
  const compareObservation = args.previousObservationId !== undefined;
  const useObservation = args.captureObservation === true || compareObservation;
  if (useObservation && (args.engine !== 'local' || args.pdfPages || args.jsonLd || args.schema || args.prompt ||
      url.includes('#') || args.previousText !== undefined || args.previousValidator)) {
    throw new VendorError('Observation receipts require local non-fragment text inspection and cannot be mixed with a validator, supplied text or structured extraction', { code: 'BAD_REQUEST' });
  }
  const encodingOverride = args.encoding !== undefined ? canonicalEncoding(args.encoding) : undefined;
  const observationIdentity = useObservation ? await inspectObservationIdentity(url, args.preferMarkdown, encodingOverride) : undefined;
  let previousObservation, fullObservation, captureUnavailable, observationResponses = 0;
  if (args.preferMarkdown && (args.engine !== 'local' || args.pdfPages))
    throw new VendorError('preferMarkdown requires local inspection without pdfPages', { code: 'BAD_REQUEST' });
  if (encodingOverride && (args.engine !== 'local' || args.pdfPages))
    throw new VendorError('encoding override requires local inspection without pdfPages', { code: 'BAD_REQUEST' });
  if (args.previousValidator && args.engine !== 'local')
    throw new VendorError('previousValidator requires local inspection', { code: 'BAD_REQUEST' });
  if (args.jsonLd && (args.engine !== 'local' || args.pdfPages || args.preferMarkdown))
    throw new VendorError('JSON-LD selection requires local HTML or JSON-LD inspection', { code: 'BAD_REQUEST' });
  const formats = ['markdown', 'links'];
  if (args.changes && args.previousText === undefined)
    formats.push({ type: 'changeTracking', modes: ['git-diff'] });
  const options = { url, formats };
  if (args.pdfPages)
    options.parsers = [{ type: 'pdf', maxPages: args.pdfPages, pages: true }];
  const requestRevalidation = args.fresh || args.changes || args.previousText !== undefined || compareObservation;
  if (requestRevalidation) options.maxAge = 0;
  if (args.includeTags) options.includeTags = args.includeTags;
  let source, releaseSource, plainSourceUrl, wholeJSON, plainSource = false, rateLimited = false, indexed = false;
  if (args.engine === 'local') {
    if (args.includeTags)
      throw new VendorError('Tag selectors require hosted inspection', { code: 'BAD_REQUEST' });
    if (args.changes && args.previousText === undefined && !args.previousValidator && !compareObservation)
      throw new VendorError('Local change checks require previousText or previousValidator', { code: 'BAD_REQUEST' });
    if (args.pdfPages && !config.readLocalPdf)
      throw new VendorError('Local PDF inspection is unavailable on this deployment', { code: 'UNSUPPORTED' });
    // A conditional response can bypass the PDF parser. Reject the known
    // unsupported selector at the local PDF entry, before any acquisition.
    if (args.pdfPages && hasLaterPdfPageFragment(new URL(url).hash))
      throw new VendorError('Local PDF inspection starts at page 1 and cannot honor this #page=N link. Remove the fragment and keep pdfPages to read the opening pages.', {
        code: 'UNSUPPORTED', failover: false,
      });
    const readReleaseHeading = !args.jsonLd && !args.pdfPages && canReadReleaseHeading(args.schema);
    const directOptions = {
      preferMarkdown: args.preferMarkdown,
      requestRevalidation,
      captureHtmlSource: readReleaseHeading,
      previousValidator: args.previousValidator,
      ...(useObservation && { onResponse() { observationResponses++; } }),
      ...(args.pdfPages ? { parsePdf: (bytes, signal) => config.readLocalPdf(bytes, args.pdfPages, signal) } : {}),
      ...(!args.pdfPages && config.readLocalPdf ? { verifyPdfCap: true } : {}),
      ...(encodingOverride && { encoding: encodingOverride }),
    };
    const dispatcher = config.crawlDispatcher ?? config.fetch?.dispatcher;
    // Only an initial opted-in read may switch representations. Do not
    // attach caller-supplied anchors, offsets or comparison state to it.
    const mayReadAlternate = args.preferMarkdown && !encodingOverride && url.startsWith('https:') && !/[?#]/u.test(url) &&
      !args.offset && !args.changes && args.previousText === undefined && !args.previousValidator && !useObservation;
    const page = await withDeadline(
      mayReadAlternate ? async inner => {
        let responses = 0, emptyHtml, consumed, headers;
        const first = await fetchDirect(url, inner, true, false, dispatcher, {
          ...directOptions,
          onResponse() { responses++; },
          onEmptyHtml(html, bytes, originalHeaders) { emptyHtml = html; consumed = bytes; headers = originalHeaders; },
        });
        if (responses !== 1 || first.finalUrl !== url || emptyHtml === undefined || interstitialReason(first.text, first.title))
          return first;
        const remaining = DIRECT_MAX_BYTES - consumed;
        if (remaining <= 0) return first;
        const alternate = publisherMarkdownAlternate(emptyHtml, url, headers);
        emptyHtml = undefined;
        if (!alternate) return first;
        // These two identities are mandatory even in a compact result.
        if (!resultSize({ url, finalUrl: alternate }, args))
          throw new VendorError('Increase the output budget to include the original and advertised URLs', { code: 'BUDGET_TOO_SMALL' });
        throwIfAborted(inner);
        const markdown = await fetchDirect(normalizeUrl(alternate, true), inner, true, false, dispatcher, {
          preferMarkdown: true, requestRevalidation, maxBytes: remaining, onResponse: requirePublisherMarkdown,
        });
        if (!visibleText(markdown.text).trim() || interstitialReason(markdown.text, markdown.title, { allowSoftServerError: false }))
          throw new VendorError('The publisher Markdown alternate contained no readable text', { code: 'EMPTY' });
        return markdown;
      } : async inner => {
        if (compareObservation) {
          // Receipt and publisher read share the existing Direct deadline.
          previousObservation = await loadInspectObservation(args.previousObservationId, inner);
          if (!previousObservation)
            throw new VendorError('Inspection observation is expired or unavailable; capture another full observation', { code: 'OBSERVATION_EXPIRED' });
          if (previousObservation.identity !== observationIdentity)
            throw new VendorError('Observation belongs to a different URL or representation request', { code: 'BAD_REQUEST' });
          throwIfAborted(inner);
        }
        return fetchDirect(url, inner, true, Boolean(args.jsonLd), dispatcher, directOptions);
      },
      signal, DIRECT_INSPECT_TIMEOUT_MS, 'Direct inspection', { hard: true },
    ).catch(error => {
      if (!args.pdfPages && config.readLocalPdf && error?.[DIRECT_PDF_RESPONSE]) {
        throw new VendorError(localPdfHint(url, args, useObservation, error), {
          vendor: error.vendor,
          code: error.code,
          ...(error.failover !== undefined ? { failover: error.failover } : {}),
        });
      }
      throw error;
    });
    if (page.notModified) return {
      url, finalUrl: page.finalUrl, text: '', validator: page.validator,
      changes: {
        status: 'same', basis: page.notModified, httpStatus: 304,
        // No response body means neither text nor entity selection ran.
        ...(args.jsonLd && { [INSPECT_JSONLD_SELECTION_SKIPPED]: true }),
        // An HTTP validator does not bind arbitrary caller-supplied text.
        ...(args.previousText !== undefined ? { textCompared: false, [INSPECT_TEXT_COMPARISON_SKIPPED]: true } : {}),
      },
      retrievedAt: new Date().toISOString(), warnings: [],
    };
    const observedStatus = page[DIRECT_PARTIAL_SOURCE];
    if (observedStatus) {
      // An unverified Direct body can supply observed text, but no document
      // coordinates, comparison, validator or claim of complete extraction.
      const isLossy = observedStatus === DIRECT_LOSSY_SOURCE;
      if (args.offset > 0) {
        const body = observedStatus === 206 ? 'a fragment' : 'the observed body';
        throw new VendorError(`Direct inspection received ${directObservationLabel(observedStatus)}; ${body} cannot verify the requested document offset`, {
          vendor: 'direct', code: 'PARTIAL_RESPONSE',
          ...(typeof observedStatus === 'number' && { status: observedStatus }), failover: false,
        });
      }
      if (args.jsonLd && page.mediaType !== 'application/ld+json') {
        const anubis = anubisChallengeReason(page.text, page.mediaType);
        if (anubis) throw anubisChallengeError(anubis);
      }
      const observed = args.jsonLd && page.mediaType !== 'application/ld+json'
        ? htmlToText(page.text, page.finalUrl) : page;
      const body = visibleText(observed.text);
      const blocked = interstitialReason(body, observed.title, { allowSoftServerError: false });
      if (blocked) throw new VendorError(blocked);
      if (!body.trim())
        throw new VendorError(page.pdf ? 'PDF contains no extracted text in the requested pages'
          : 'Direct inspection found no readable text', { code: 'EMPTY' });
      const text = utf16Prefix(body, args.maxChars ?? 20000);
      const compared = args.changes || args.previousText !== undefined || args.previousValidator || previousObservation;
      const reason = isLossy ? 'lossy_decode' : 'partial_response';
      return {
        [INSPECT_PARTIAL_OBSERVATION]: true,
        ...(args.captureObservation && { [INSPECT_CAPTURE_UNAVAILABLE]: 'incomplete_response' }),
        url, finalUrl: page.finalUrl, title: observed.title,
        sourceMediaType: page.mediaType, sourceEncoding: page.encoding,
        text, partialSource: directObservationNotice(observedStatus), observedChars: body.length,
        truncated: text.length < body.length,
        ...(compared && { changes: { status: 'unavailable', reason, ...(typeof observedStatus === 'number' && { httpStatus: observedStatus }) } }),
        ...((args.schema || args.prompt || args.jsonLd) && { extraction: { status: 'unavailable', reason } }),
        retrievedAt: new Date().toISOString(),
        warnings: isLossy
          ? [page.encodingWarning]
          : [
              observedStatus === 206 ? 'Direct inspection received only an HTTP 206 fragment.' :
                `Direct inspection cannot verify document coverage: ${directObservationLabel(observedStatus)}.`,
              ...(page.encodingWarning ? [page.encodingWarning] : []),
            ],
      };
    }
    if (readReleaseHeading) releaseSource = { mediaType: page.mediaType, html: page.htmlSource, url: page.finalUrl };
    let body = page.text, title = page.title, jsonLdSource;
    if (args.jsonLd) {
      if (page.mediaType !== 'application/ld+json') {
        const anubis = anubisChallengeReason(body, page.mediaType);
        if (anubis) throw anubisChallengeError(anubis);
        const visible = htmlToText(body, page.finalUrl);
        const blocked = interstitialReason(visible.text, visible.title);
        if (blocked) throw new VendorError(blocked);
        title = visible.title;
      }
      const selected = selectJsonLd(body, page.mediaType, args.jsonLd);
      body = selected.text;
      jsonLdSource = selected.source;
    } else plainSourceUrl = page[COMPLETE_PLAIN_SOURCE];
    if (args.schema && !args.jsonLd && !args.pdfPages && page[DIRECT_COMPLETE_RESPONSE] &&
        ((page.plain && isStructuredJsonMediaType(page.mediaType)) ||
          (page.mediaType === 'text/plain' && page.encoding === 'utf-8' && /^[ \t\r\n]*[{[]/u.test(body))) &&
        visibleText(body) === body)
      wholeJSON = true;
    if (!body.trim())
      throw new VendorError(page.pdf ? 'PDF contains no extracted text in the requested pages'
        : 'Direct inspection found no readable text', { code: 'EMPTY' });
    // The receipt identifies the whole representation, not the page or
    // byte-limited result returned to the caller. Exactly one observed
    // response excludes redirects (even same-URL loops) and Accept retries.
    if (useObservation && observationResponses === 1 && page[DIRECT_COMPLETE_RESPONSE] && page.finalUrl === url &&
        ['text/html','text/plain','text/markdown','text/x-markdown'].includes(page.mediaType)) {
      fullObservation = await inspectObservationBody(observationIdentity, page.mediaType, page.encoding, visibleText(body));
    } else if (args.captureObservation) {
      captureUnavailable = page.finalUrl !== url || page[DIRECT_REDIRECT_FRAGMENT] !== undefined ? 'redirect'
        : observationResponses !== 1 ? 'multiple_responses'
        : !page[DIRECT_COMPLETE_RESPONSE] ? 'incomplete_response'
        : 'unsupported_media_type';
    }
    plainSource = Boolean(page.plain);
    source = { data: {
      markdown: body, metadata: { title, url: page.finalUrl },
      jsonLdSource,
      sourceMediaType: page.mediaType,
      sourceEncoding: page.encoding,
      validator: page.validator,
      ...(args.previousValidator ? { changeTracking: { status: 'unavailable', reason: 'previous_text_required' } } : {}),
      ...(page.encodingWarning && { encodingWarning: page.encodingWarning }),
      ...(page.pdf ? {
        pages: page.pdf.pages,
        pdfTotalPages: page.pdf.totalPages,
        warning: page.pdf.truncated ? 'Local PDF extraction reached its text limit within the requested pages' : undefined,
      } : {}),
    } };
  } else try {
    source = await firecrawlDocument(url, options, config, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (error.code !== 'RATE_LIMIT' ||
        args.pdfPages || args.includeTags ||
        (args.changes && args.previousText === undefined)) throw error;
    let page;
    if (config.fetch?.publicOnly) {
      try {
        page = await withDeadline(
          s => fetchDirect(url, s, true, false, config.fetch.dispatcher, { requestRevalidation }),
          signal, 12000, 'Direct page',
        );
      } catch (readError) {
        throwIfAborted(signal);
        if (!(readError instanceof VendorError) || !readError.failover) throw readError;
      }
    }
    if (!page?.text || (!page.plain && !page.semantic) || interstitialReason(page.text, page.title, {
      allowSoftServerError: !page.plain && !page[DIRECT_PARTIAL_SOURCE],
    })) {
      if (args.fresh) throw new VendorError('Fresh page unavailable: Firecrawl was rate limited and direct reading failed', {
        vendor: 'Firecrawl', code: 'RATE_LIMIT', cause: error,
      });
      page = await withDeadline(s => fetchExa(url,1000000,s),signal,15000,'Indexed page');
      page.title ||= page.text.match(/^# +([^\n]+)/m)?.[1] ?? '';
      if (!page.text.trim() || interstitialReason(page.text,page.title)) throw error;
      indexed = true;
    }
    plainSource = Boolean(page.plain || page[DIRECT_PARTIAL_SOURCE]);
    rateLimited = true;
    source = {
      data: { markdown: page.text, metadata: { title: page.title, url: page.finalUrl } },
      warning: indexed
        ? 'Firecrawl rate limited the initial scrape. Exa index text may be stale or incomplete.'
        : 'Firecrawl rate limited the initial scrape. Source text supplied by direct reading.',
    };
  }
  const {data,warning} = source;
  const body = data.jsonLdSource ? data.markdown : visibleText(data.markdown ?? '');
  const allowSoftServerError = !data.jsonLdSource && !data.pages && !plainSource;
  const blocked = interstitialReason(body, data.metadata?.title, { allowSoftServerError });
  if (blocked) throw new VendorError(blocked);
  const offset = args.offset ?? 0;
  const end = offset + (args.maxChars ?? 20000);
  const warnings = [warning, data.warning, data.encodingWarning].filter(Boolean);
  if (args.changes && args.previousText === undefined && !data.changeTracking && !previousObservation)
    warnings.push('No comparison available');
  let changes = data.changeTracking;
  if (previousObservation) {
    if (!fullObservation) changes = { status: 'unavailable', reason: 'complete_same_url_required' };
    else if (fullObservation.representation !== previousObservation.representation)
      changes = { status: 'unavailable', reason: 'representation_mismatch' };
    else changes = { status: fullObservation.digest === previousObservation.digest ? 'same' : 'changed', basis: 'complete_source_observation' };
  } else if (args.previousText !== undefined && indexed) {
    changes = { status: 'unavailable', reason: 'indexed_snapshot' };
  } else if (args.previousText !== undefined) {
    const delta = diffLines(args.previousText, body, {
      maxEditLength: 1500,
      timeout: 150,
    });
    const modified = delta?.filter((line) => line.added || line.removed);
    changes = {
      status: body === args.previousText ? 'same' : 'changed',
      lines: modified?.slice(0, 80).map((line) => ({
        type: line.added ? 'added' : 'removed',
        text: line.value.slice(0, 1200),
      })),
      truncated:
        !modified ||
        modified.length > 80 ||
        modified.some((line) => line.value.length > 1200),
    };
  }
  const extracted = args.schema || args.prompt
    ? await extractSections(body, args, config, signal, { rateLimited, releaseSource, plainSourceUrl, wholeJSON }) : undefined;
  const {fields,evidence,unverifiedEvidence,fieldConflicts,extraction} = extracted ?? {};
  if (extracted) warnings.push(...extracted.warnings);
  const candidates = [];
  function locate(value, path) {
    if (
      candidates.length >= 32 ||
      value == null ||
      evidence?.some((row) => row.path === path)
    )
      return;
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value))
        locate(v, path + '/' + k.replace(/~/g, '~0').replace(/\//g, '~1'));
      return;
    }
    const forms =
      typeof value === 'number'
        ? [String(value), value.toLocaleString('en-US')]
        : [String(value)];
    for (const form of forms.filter((s) => s.length >= 4)) {
      const pos = body.indexOf(form);
      if (pos < 0) continue;
      const start = Math.max(0, pos - 140);
      const end = Math.min(body.length, pos + form.length + 140);
      candidates.push({ path, start, end, text: body.slice(start, end) });
      break;
    }
  }
  if (args.schema) locate(fields, '');
  if (extraction?.status === 'partial' && args.prompt) {
    const missing = extraction.sections.filter(section => section.error || section.warning || section.extractor === 'local');
    for (const section of missing.slice(0, 16)) {
      const hits = findPassages(body.slice(section.start,section.end),args.prompt);
      if (!hits.length) continue;
      const hit = hits.at(-1);
      candidates.push({kind:'unprocessed_section_match',start:section.start+hit.start,end:section.start+hit.end,text:hit.text});
    }
  }
  if (args.schema && (!evidence?.length))
    warnings.push(
      'No supplied quotation could be matched to its field value. Candidate passages locate literal values only.',
    );
  const pages = data.pages?.map((p) => ({
    pageNumber: p.pageNumber,
    preview: p.markdown.slice(0, 1200),
    truncated: p.truncated === true || p.markdown.length > 1200,
  }));
  if (args.pdfPages && !pages)
    warnings.push('Provider did not return page-level text');
  return {
    url,
    finalUrl: data.metadata?.url,
    title: data.metadata?.title,
    sourceMediaType: data.sourceMediaType,
    sourceEncoding: data.sourceEncoding,
    jsonLdSource: data.jsonLdSource,
    validator: data.validator,
    ...(captureUnavailable && { [INSPECT_CAPTURE_UNAVAILABLE]: captureUnavailable }),
    observation: args.captureObservation && fullObservation ? await saveInspectObservation(fullObservation, args) : undefined,
    text: body.slice(offset, end),
    nextOffset: body.length > end ? end : undefined,
    links: data.links?.slice(0, 100),
    fields,
    evidence,
    unverifiedEvidence,
    fieldConflicts,
    extraction,
    candidatePassages: candidates.length ? candidates : undefined,
    changes,
    pages,
    pdfTotalPages: data.pdfTotalPages,
    cacheState: data.metadata?.cacheState,
    cachedAt: data.metadata?.cachedAt,
    ...(indexed ? { freshness: 'indexed' } : {}),
    retrievedAt: new Date().toISOString(),
    warnings,
  };
}

export { developerSearch } from './developer-search.mjs';

export async function readPages(args, config, signal, adjustments = []) {
  const urls = [...new Set(args.urls)];
  const requested = new Set(urls);
  const scopedQueries = new Map();
  for(const {url, query} of args.sourceQueries ?? []){
    if(!requested.has(url) || scopedQueries.has(url))
      throw new Error('BAD_REQUEST: sourceQueries URLs must be unique exact entries in urls');
    scopedQueries.set(url,query);
  }
  const sectionConsumers = new Set();
  const reads = urls.map(url => {
    const query = scopedQueries.get(url) ?? args.query;
    const anchored = Boolean(query && evidenceFragment(url));
    const signature = Boolean(methodSignatureFragment(url));
    if (anchored) sectionConsumers.add(url);
    return { url, query, anchored, signature };
  });
  const documents = batchDocuments(urls, sectionConsumers);
  const observationLimit = args.maxChars ?? 5000;
  // A query and a plain preview may share one render, in either order.
  const previewLimit = reads.some(r => !r.query) ? observationLimit : undefined;
  const results = new Array(urls.length);
  const neighborsByIndex = new Array(urls.length);
  const deadline = Date.now() + 35000;
  const hostKeys = urls.map(u => {
    try { return new URL(u).hostname; } catch { return ''; }
  });
  const pendingIndices = urls.map((_, idx) => idx);
  const activePerHost = new Map();
  const waiters = [];
  function wakeAll() {
    while (waiters.length) waiters.pop()();
  }
  const onAbort = () => wakeAll();
  signal?.addEventListener('abort', onAbort, { once: true });
  async function claimNext() {
    for (;;) {
      throwIfAborted(signal);
      if (!pendingIndices.length) return -1;
      for (let p = 0; p < pendingIndices.length; p++) {
        const idx = pendingIndices[p];
        const host = hostKeys[idx];
        const cur = activePerHost.get(host) ?? 0;
        if (cur < 3) {
          pendingIndices.splice(p, 1);
          activePerHost.set(host, cur + 1);
          return idx;
        }
      }
      await new Promise(resolve => { waiters.push(resolve); });
    }
  }
  function releaseHost(idx) {
    const host = hostKeys[idx];
    const next = (activePerHost.get(host) ?? 1) - 1;
    if (next <= 0) activePerHost.delete(host);
    else activePerHost.set(host, next);
    wakeAll();
  }
  async function readNext() {
    for (;;) {
      throwIfAborted(signal);
      const i = await claimNext();
      if (i < 0) return;
      const { url, query, anchored, signature } = reads[i];
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw new VendorError('Batch deadline reached', { code: 'TIMEOUT' });
        const page = await withDeadline(
          (pageSignal) =>
            webFetch(
              url,
              {
                ...config.fetch,
                batchDocument: documents.get(url),
                reader: args.reader,
                replies: args.replies,
                reportDirectPartial: true, previewLimit,
                maxChars: query ? 200000 : observationLimit,
                maxPartialChars: observationLimit,
                ...(anchored ? { captureSource: true, captureEvidenceRegion: true,
                  captureSiblingNamedHeading: args.reader === 'direct' } : {}),
              },
              pageSignal,
            ),
          signal,
          remaining,
          'Page batch',
        );
        const partialSource = !page.image && page[DIRECT_PARTIAL_SOURCE];
        const documentCitation = page[DIRECT_DOCUMENT_CITATION];
        const documentCitationStatus = page[DIRECT_DOCUMENT_CITATION_STATUS];
        const entry = {
          url,
          finalUrl: page.finalUrl,
          title: page.title,
          reader: page.extractor,
          attempts: page.attempts,
          discussion: page.discussion ?? (page.tweet ? {
            coverage: page.tweet.replyCoverage === 'not_requested' ? 'post_only' : page.tweet.replyCoverage,
            returned: page.tweet.replyCount, partialReason: page.tweet.partialReason,
            ...(page.tweet.nextPageUrl && { nextPageUrl: page.tweet.nextPageUrl }),
          } : { coverage: args.replies ? 'unknown' : 'not_requested' }),
          sourceContinuation: sourceContinuation(page, args),
          truncated: page.truncated,
          nextOffset: page.nextOffset,
          ...(partialSource && { partialSource: directObservationNotice(partialSource), observedChars: page.observedChars }),
          contentKind: page.image
            ? 'image'
            : page.extractor === 'parallel'
              ? 'excerpts'
              : 'text',
        };
        if (page.image) entry.mimeType = page.image.mimeType;
        else if (query && !partialSource) {
          if(scopedQueries.has(url))Object.defineProperty(entry,PAGE_EVIDENCE_QUERY,{value:query});
          if (anchored || signature && page.extractor==='direct') {
            const region=anchored ? page[SOURCE_EVIDENCE_REGION] :
              {kind:'first_window',start:0,end:page.text.length,text:page.text};
            entry.passages=findEvidencePassages(region.text,query,region.start);
            if(urls.length===1&&page.extractor==='direct')Object.defineProperty(entry,NAMED_DEFINITION_EVIDENCE,{value:namedDefinitionEvidence(region.text,query,region.start)});
            if (quotedEvidenceQuery(query) !== undefined) neighborsByIndex[i] = quoteNeighbors(region.text, entry.passages, region.start);
            if(page.extractor==='direct')Object.defineProperty(entry,TABLE_EVIDENCE,{value:tableAssociationEvidence(region.text,query,region.start)});
            Object.defineProperty(entry, NEARBY_EVIDENCE, {value:nearbyEvidence(region.text, entry.passages, region.start, query)});
            entry.passageScope={kind:region.kind,start:region.start,end:region.end};
            entry.truncated=page.truncated||region.text.length<page.text.length;
            if (region.kind !== 'fragment') {
              // Keep already-read evidence, but never attach it to an
              // unverified section. The original input still selects the row.
              entry.url = unscopedDocumentUrl(page.url, page.finalUrl, page.extractor);
              entry.finalUrl = page.extractor === 'direct' ? entry.url : undefined;
              entry.fragmentStatus = 'unresolved';
              entry.requestedUrl = url;
            }
          } else {
            entry.passages=findEvidencePassages(page.text,query);
            if(urls.length===1&&page.extractor==='direct')Object.defineProperty(entry,NAMED_DEFINITION_EVIDENCE,{value:namedDefinitionEvidence(page.text,query)});
            if (quotedEvidenceQuery(query) !== undefined) neighborsByIndex[i] = quoteNeighbors(page.text, entry.passages);
            if(urls.length===1&&page.extractor==='direct'){
              const options=optionDefinitionPreview(page.text,page.finalUrl??url,query);
              if(options.length)Object.defineProperty(entry,OPTION_PREVIEW,{value:options});
            }
            if(page.extractor==='direct')Object.defineProperty(entry,TABLE_EVIDENCE,{value:tableAssociationEvidence(page.text,query)});
            Object.defineProperty(entry, NEARBY_EVIDENCE, {value:nearbyEvidence(page.text, entry.passages, 0, query)});
          }
        } else {
          entry.text = page.text;
          if (page[CLIPPED_LINK] !== undefined) entry[CLIPPED_LINK] = page[CLIPPED_LINK];
          if (signature && page.extractor==='direct' && !partialSource) {
            entry.url = unscopedDocumentUrl(page.url, page.finalUrl, page.extractor);
            entry.finalUrl = entry.url;
            entry.requestedUrl = url;
            entry.fragmentStatus = 'not_scoped';
          }
          if (partialSource && query) entry[QUERY_PARTIAL_OBSERVATION] = true;
        }
        // Citation provenance is not a scope selector. A previously
        // unscoped read must keep its original evidence and budget path.
        if (documentCitation && !entry.fragmentStatus) {
          entry.url = documentCitation;
          entry.finalUrl = documentCitation;
          entry.requestedUrl = url;
          entry.fragmentStatus = documentCitationStatus ?? (query ? 'unresolved' : 'not_scoped');
        }
        if (page.tweet?.partialReason) entry.warning = page.tweet.partialReason;
        if (page.encodingWarning)
          entry.warning = entry.warning ? `${entry.warning}; ${page.encodingWarning}` : page.encodingWarning;
        results[i] = entry;
      } catch (error) {
        throwIfAborted(signal);
        results[i] = { url, error: error.message, discussion: { coverage: args.replies ? 'unknown' : 'not_requested' }, attempts: error.attempts ?? [] };
      } finally {
        releaseHost(i);
      }
    }
  }
  const uniqueHosts = new Set(hostKeys).size;
  const workers = Math.min(urls.length, Math.min(8, Math.max(3, uniqueHosts * 3)));
  try {
    await Promise.all(Array.from({ length: workers }, readNext));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  const neighbors = [];
  for (let i = 0; i < neighborsByIndex.length; i++) {
    if (neighborsByIndex[i]) neighbors.push(...neighborsByIndex[i]);
  }
  const value = { results };
  if (neighbors.length) {
    // Resolve existing optimizer evidence and archive eligibility before
    // spending any room on incidental literal context in a mixed batch.
    if (results.some(r => r[NEARBY_EVIDENCE]?.length || r[TABLE_EVIDENCE]?.length || r[OPTION_PREVIEW]?.length))
      value[DEFERRED_QUOTE_NEIGHBORS] = neighbors;
    else fitQuoteNeighbors(value, neighbors, args, adjustments);
  }
  return value;
}

export { mapSite } from './discovery.mjs';

/** Explore ordinary hyperlinks breadth-first, bounded to the requested origin and path. */
export async function crawlSite(args, config, signal) {
  const seed = new URL(normalizeUrl(args.url, true));
  const prefix = args.pathPrefix ?? '/';
  const subtree = prefix.endsWith('/') ? prefix : prefix + '/';
  const rootPath = subtree.slice(0, -1) || '/';
  const isInScope = (url) => url.origin === seed.origin &&
    (url.pathname === rootPath || url.pathname.startsWith(subtree));
  const engine = args.engine ?? (config.apiKey && !args.respectRobots ? 'firecrawl' : 'local');
  if (args.respectRobots && engine !== 'local')
    throw new VendorError('respectRobots requires the local crawl engine', { code: 'BAD_REQUEST' });
  if (!isInScope(seed))
    throw new Error('BAD_REQUEST: start URL must be inside pathPrefix');
  seed.hash = '';
  const queue = [{ url: seed.href, depth: 0 }];
  const seen = new Set([seed.href]);
  const visited = new Set();
  const results = [];
  const limit = args.limit ?? 6;
  const maxDepth = args.depth ?? 1;
  const deadline = Date.now() + 30000;
  const excluded = new Set();
  let robots, allow;
  if (args.respectRobots) {
    try {
      const response = await withDeadline(inner => fetchDirect(seed.origin + '/robots.txt', inner,
        true, true, config.crawlDispatcher, {
          inScope: url => url.origin === seed.origin, maxBytes: 512 * 1024, userAgent: userAgent(),
        }), signal, 5000, 'robots.txt', { hard: true });
      if (response.image || /^\s*(?:<|\{|\[)/u.test(response.text))
        throw new VendorError('robots.txt did not return a text policy');
      robots = { status: 'applied' };
      allow = robotsPolicy(response.text, userAgent().split('/')[0]);
    } catch (error) {
      throwIfAborted(signal);
      if ([404, 410].includes(error.status)) robots = { status: 'missing' };
      else return { engine, results, attempted: 0, remaining: 0, stopReason: 'robots_unavailable',
        robots: { status: 'unavailable', disallowed: 0, reason: error.message.slice(0, 200) } };
    }
    if (allow && !allow(seed))
      return { engine, results, attempted: 0, remaining: 0, stopReason: 'robots_denied',
        robots: { ...robots, disallowed: 1 } };
  }
  const permitted = url => {
    if (!allow || allow(url)) return true;
    excluded.add(url.href);
    return false;
  };
  const followRedirect = url => {
    if (!isInScope(url)) return false;
    if (!permitted(url))
      throw new VendorError('Redirect disallowed by robots.txt', { code: 'ROBOTS_DENIED' });
    return true;
  };
  const terms = queryTerms(args.query ?? '').filter(term => term.length >= 2).slice(0, 24);
  const literal = engine === 'local' && terms.length
    ? normalizeCrawlLabel(quotedEvidenceQuery(args.query) ?? args.query) : '';
  const labelHints = literal ? new Map() : undefined;
  const pathPriority = (candidate, allowLabels) => {
    const { pathname } = new URL(candidate);
    let path = pathname;
    try { path = decodeURI(pathname); } catch { /* use the encoded path */ }
    path = path.toLowerCase();
    const wholeSegment = allowLabels && path.split('/').some(segment =>
      normalizeCrawlLabel(segment) === literal || normalizeCrawlLabel(segment.replace(/[-_]+/gu, ' ')) === literal);
    const exactLabel = allowLabels && labelHints.get(candidate)?.exact === true;
    return { tier: wholeSegment ? 2 : exactLabel ? 1 : 0, matches: terms.filter(term => path.includes(term)).length };
  };
  let prioritizedDepth = 0;
  let attempts = 0;
  let discoveryTruncated = false;
  while (queue.length && attempts < limit && Date.now() < deadline) {
    throwIfAborted(signal);
    const batchDepth = queue[0].depth;
    if (terms.length && batchDepth > prioritizedDepth) {
      // Before visiting a depth, all links from the previous one are known.
      // Stable sort preserves document order for equal scores.
      // Only change the priority tiers when there is a reliable whole-link
      // match to compare with complete path segments and loose path terms.
      const allowLabels = !discoveryTruncated && labelHints &&
        queue.some(row => row.depth === batchDepth && labelHints.get(row.url)?.exact === true);
      const priorities = new Map(queue.map(row => [row.url, pathPriority(row.url, allowLabels)]));
      queue.sort((a, b) => {
        const x = priorities.get(a.url), y = priorities.get(b.url);
        // Loose path fragments cannot disambiguate two equally exact labels.
        return a.depth - b.depth || y.tier - x.tier || (x.tier === 1 ? 0 : y.matches - x.matches);
      });
      prioritizedDepth = batchDepth;
    }
    const group = [];
    while (group.length < Math.min(3, limit - attempts) && queue[0]?.depth === batchDepth) {
      const entry = queue.shift();
      if (!visited.has(entry.url)) group.push(entry);
    }
    attempts += group.length;
    const batch = await Promise.all(
      group.map(async (entry) => {
        try {
          const page = await withDeadline(async (s) => {
            if (engine === 'local') {
              const direct = await fetchDirect(entry.url, s, true, false, config.crawlDispatcher, {
                inScope: followRedirect, stripNavigationLandmarks: true,
                includeLinkLabels: Boolean(labelHints) && !discoveryTruncated && entry.depth < maxDepth,
                ...(args.respectRobots ? { userAgent: userAgent() } : {}),
              });
              const blocked = interstitialReason(direct.text, direct.title, {
                allowSoftServerError: !direct.plain && !direct[DIRECT_PARTIAL_SOURCE],
              });
              if (blocked) throw new VendorError(blocked);
              if (!direct.text.trim() && !direct.links)
                throw new VendorError('Page did not return readable text');
              return direct;
            }
            const { data } = await firecrawlDocument(
              entry.url, { formats: ['markdown', 'links'], onlyMainContent: false }, config, s,
            );
            return {
              finalUrl: data.metadata?.url ?? entry.url,
              title: data.metadata?.title,
              text: data.markdown ?? '',
              links: data.links,
            };
          }, signal, Math.min(engine === 'local' ? 10000 : 30000, deadline - Date.now()), 'Site crawl');
          const final = new URL(page.finalUrl);
          if (!isInScope(final) || final.username || final.password)
            return { ...entry, error: 'Redirect left requested scope' };
          final.hash = '';
          let end = args.maxChars ?? 3000;
          if (/[\uD800-\uDBFF]/u.test(page.text[end - 1] ?? '') &&
              /[\uDC00-\uDFFF]/u.test(page.text[end] ?? '')) end--;
          return {
            ...entry,
            finalUrl: final.href,
            title: page.title,
            text: page.text.slice(0, end),
            truncated: page.text.length > end,
            links: page.links, linkLabels: page.linkLabels,
          };
        } catch (error) {
          throwIfAborted(signal);
          return { ...entry, error: error.message };
        }
      }),
    );
    for (const { links, linkLabels, ...entry } of batch) {
      if (entry.finalUrl) {
        seen.add(entry.finalUrl);
        if (visited.has(entry.finalUrl)) continue;
        visited.add(entry.finalUrl);
      }
      results.push(entry);
      if (entry.depth >= maxDepth) continue;
      const depth = entry.depth + 1;
      const targets = linkLabels ? new Set() : undefined;
      for (const href of links ?? []) {
        if (!URL.canParse(href, entry.finalUrl)) continue;
        const url = new URL(href, entry.finalUrl);
        url.hash = '';
        if (!isInScope(url) || url.username || url.password) continue;
        if (seen.has(url.href)) {
          if (targets && labelHints.get(url.href)?.depth === depth) targets.add(url.href);
          continue;
        }
        if (!permitted(url)) continue;
        if (queue.length >= 2048) {
          discoveryTruncated = true;
          break;
        }
        seen.add(url.href);
        queue.push({ url: url.href, depth });
        labelHints?.set(url.href, { depth });
        targets?.add(url.href);
      }
      if (!discoveryTruncated && targets?.size && Date.now() < deadline) {
        throwIfAborted(signal);
        for (const [href, exact] of linkLabels(targets, literal)) {
          const hint = labelHints.get(href);
          hint.exact = exact && hint.exact !== false;
        }
      }
    }
  }
  throwIfAborted(signal);
  const remaining = queue.filter(entry => !visited.has(entry.url)).length;
  return {
    engine,
    results,
    attempted: attempts,
    remaining,
    stopReason: !remaining ? 'frontier_exhausted' : attempts >= limit ? 'page_limit' : 'deadline',
    ...(robots ? { robots: { ...robots, disallowed: excluded.size } } : {}),
    ...(discoveryTruncated ? { discoveryTruncated } : {}),
  };
}
