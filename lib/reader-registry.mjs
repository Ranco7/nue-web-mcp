import { batchReuseUntil, BATCH_SECTION_TAPE } from './batch-documents.mjs';
import { firecrawlDocument } from './firecrawl.mjs';
import { hasExplicitHashRoute, normalizeUrl, readerIdentityHash, sectionFragment } from './page-url.mjs';
import { documentBase, htmlToText, htmlLinkTargets, crawlLinkLabelEvidence } from './html-extraction.mjs';
import { allowsStrictUtf8, decodeDocumentText } from './text-encoding.mjs';
import { DIRECT_LOSSY_SOURCE, directPartialStatus } from './direct-representation.mjs';
import { samePage, pageIdentity } from './result-identity.mjs';
import { parseMcpEnvelope } from './mcp-envelope.mjs';
import { SHELL_MARKERS, NATIVE_DETAILS_DOCUMENT, anubisChallengeReason, anubisChallengeError } from './reader-quality.mjs';
import {
  VendorError, postForText, getForText, oneLine, errorChain,
  throwIfAborted, httpErrorCode, readBoundedBytes,
} from './util.mjs';

/** Exa's public MCP endpoint. */
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp';
/** Parallel's public MCP endpoint. */
const PARALLEL_MCP_URL = 'https://search.parallel.ai/mcp';
/** Jina Reader prefix; append the fully-qualified target URL. */
const JINA_READER_URL = 'https://r.jina.ai/';
const HTML_ACCEPT = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5';
const htmlDocument = Symbol('publisher HTML rendering');
export const DIRECT_MAX_BYTES = 12 * 1024 * 1024;
// Only a complete, direct HTTP text/plain response can certify searchable
// source coordinates. Do not inherit a publisher's claimed provenance.
export const COMPLETE_PLAIN_SOURCE = Symbol('complete direct text source');
export const DIRECT_SECTION_HTML = Symbol('complete direct HTML section source');
export const DIRECT_PARTIAL_SOURCE = Symbol('direct observed HTTP body status');
export const DIRECT_COMPLETE_RESPONSE = Symbol('complete direct text response');
export const DIRECT_REDIRECT_FRAGMENT = Symbol('last explicit direct redirect fragment');
const MARKDOWN_ACCEPT = 'text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,text/plain;q=0.8,*/*;q=0.5';
// RFC 7303 / RFC 6838 data XML media types routed to verbatim literal text.
// XHTML stays on HTML rendering; SVG stays on the image path unless rawSvg.
const XML_SUFFIX_MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*\+xml$/u;

export function isDataXmlMediaType(mediaType) {
  return mediaType === 'text/xml' || mediaType === 'application/xml' ||
    (typeof mediaType === 'string' && mediaType.length <= 255 && mediaType.endsWith('+xml') &&
      mediaType !== 'application/xhtml+xml' && mediaType !== 'image/svg+xml' &&
      XML_SUFFIX_MEDIA_TYPE.test(mediaType));
}

const isAsciiWs = code => code === 32 || code === 9 || code === 10 || code === 13 || code === 12;

// Strictly bounded O(1) prolog/root check for whole HTML/XHTML documents
// mislabelled with a data XML media type. Skips leading BOM, whitespace,
// XML processing instructions, and comments, then checks only the first
// top-level construct (`<!DOCTYPE html ...>` without an internal DTD subset,
// or non-self-closing root `<html ...>` without a non-XHTML default `xmlns`).
function isWholeHtmlDocument(decoded) {
  const head = decoded.slice(0, 8192);
  const n = head.length;
  let i = head.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
    if (head.startsWith('<!--', i)) {
      const end = head.indexOf('-->', i + 4);
      if (end < 0) return false;
      i = end + 3;
      continue;
    }
    if (head.startsWith('<?', i)) {
      const end = head.indexOf('?>', i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    break;
  }
  if (i >= n || head.charCodeAt(i) !== 60) return false; // '<'
  if (head.slice(i, i + 9).toLowerCase() === '<!doctype' && isAsciiWs(head.charCodeAt(i + 9))) {
    i += 10;
    while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
    if (head.slice(i, i + 4).toLowerCase() !== 'html') return false;
    i += 4;
    const afterHtml = head.charCodeAt(i);
    if (afterHtml === 62) return true;
    if (!isAsciiWs(afterHtml)) return false;
    while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
    const next = head.charCodeAt(i);
    if (next === 62) return true;
    const kw = head.slice(i, i + 6).toLowerCase();
    const afterKw = head.charCodeAt(i + 6);
    if ((kw !== 'public' && kw !== 'system') ||
        (!isAsciiWs(afterKw) && afterKw !== 34 && afterKw !== 39)) return false;
    i += 6;
    while (i < n) {
      const ch = head.charCodeAt(i);
      if (ch === 34 || ch === 39) {
        const end = head.indexOf(ch === 34 ? '"' : "'", i + 1);
        if (end < 0) return false;
        i = end + 1;
        continue;
      }
      if (ch === 91) return false; // '[' internal DTD subset
      if (ch === 62) return true;
      i++;
    }
    return false;
  }
  if (head.slice(i, i + 5).toLowerCase() !== '<html') return false;
  i += 5;
  const afterRoot = head.charCodeAt(i);
  if (afterRoot !== 62 && !isAsciiWs(afterRoot)) return false;
  while (i < n) {
    while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
    if (i >= n) return false;
    const ch = head.charCodeAt(i);
    if (ch === 62) return true;
    if (ch === 47) {
      if (head.charCodeAt(i + 1) === 62) return false; // '/>' self-closing
      i++;
      continue;
    }
    const nameStart = i;
    while (i < n && !isAsciiWs(head.charCodeAt(i)) &&
        head.charCodeAt(i) !== 61 && head.charCodeAt(i) !== 62 && head.charCodeAt(i) !== 47) i++;
    const attrName = head.slice(nameStart, i).toLowerCase();
    while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
    let attrValue;
    if (head.charCodeAt(i) === 61) {
      i++;
      while (i < n && isAsciiWs(head.charCodeAt(i))) i++;
      const q = head.charCodeAt(i);
      if (q === 34 || q === 39) {
        const end = head.indexOf(q === 34 ? '"' : "'", i + 1);
        if (end < 0) return false;
        attrValue = head.slice(i + 1, end);
        i = end + 1;
      } else {
        const valStart = i;
        while (i < n && !isAsciiWs(head.charCodeAt(i)) && head.charCodeAt(i) !== 62) i++;
        attrValue = head.slice(valStart, i);
      }
    }
    if (attrName === 'xmlns' && (attrValue ?? '').trim() !== 'http://www.w3.org/1999/xhtml')
      return false;
  }
  return false;
}

export function isHttpEntityTag(value) {
  return typeof value === 'string' && value.length <= 1024 && /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/u.test(value);
}

export function isHttpLastModified(value) {
  return typeof value === 'string' && value.length === 29 && new Date(value).toUTCString() === value;
}

/**
 * Turn a vendor's Markdown-ish payload into the canonical fetch text.
 *
 * Exa and Jina return a header block (`Title:`, `URL Source:`, `Published
 * Time:`) followed by the body; both are kept, but the header is only used to
 * fill in a missing title.
 *
 * @param {string} raw
 * @returns {{ text: string, title: string }}
 */
function readReaderMarkdown(raw) {
  const titleMatch = /^Title:\s*(.+)$/imu.exec(raw);
  const title = titleMatch === null ? '' : oneLine(titleMatch[1]);
  return { text: raw.trim(), title };
}

/**
 * Extractor 1: direct fetch of the page itself.
 *
 * @returns {Promise<{ text: string, title: string, extractor: string }>}
 */
export async function fetchDirect(url, signal, publicOnly = false, raw = false, dispatcher, {
  inScope, maxBytes = DIRECT_MAX_BYTES, parseSitemap, parseMislabelledFeed, deferHtml = false, onResponse, onEmptyHtml,
  userAgent: requestUserAgent, parsePdf, verifyPdfCap = false, preferMarkdown = false, previousValidator, stripNavigationLandmarks, captureHtmlSource = false, includeLinkLabels, previewLimit,
  requestRevalidation = false, captureSectionHtml = false, encoding: requestedEncoding, rawSvg = false, rejectAnubis = false,
} = {}) {
  let conditionalHeaders, validationBasis;
  if (previousValidator) {
    if (isHttpEntityTag(previousValidator.etag)) {
      conditionalHeaders = { 'if-none-match': previousValidator.etag };
      validationBasis = 'http_etag';
    } else if (isHttpLastModified(previousValidator.lastModified)) {
      conditionalHeaders = { 'if-modified-since': previousValidator.lastModified };
      validationBasis = 'http_last_modified';
    } else {
      throw new VendorError('Expected a single HTTP entity tag or Last-Modified date', { code: 'BAD_REQUEST' });
    }
  }
  let response;
  let current = url;
  let requestUrl;
  let sentValidator;
  let redirectFragment, redirects = 0;
  let accept = preferMarkdown && !raw && !parsePdf ? MARKDOWN_ACCEPT : HTML_ACCEPT;
  try {
    for (;;) {
      requestUrl = String(current).split('#', 1)[0];
      sentValidator = previousValidator?.url === requestUrl && previousValidator.preferMarkdown === (accept === MARKDOWN_ACCEPT);
      response = await fetch(current, {
        ...(dispatcher ? {dispatcher} : {}),
        redirect: 'manual',
        headers: {
          accept,
          'accept-language': 'en,zh-CN;q=0.9,zh;q=0.8',
          ...(requestUserAgent ? { 'user-agent': requestUserAgent } : {}),
          ...(sentValidator ? conditionalHeaders : {}),
          ...(requestRevalidation || sentValidator ? { 'cache-control': 'no-cache' } : {}),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      onResponse?.(response);
      if (response.status === 406 && accept === MARKDOWN_ACCEPT) {
        await response.body?.cancel().catch(() => {});
        accept = HTML_ACCEPT;
        continue;
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || redirects >= 5) throw new VendorError('Too many or invalid redirects', {vendor:'direct', code:'HTTP_ERROR'});
      redirects++;
      const next = new URL(location, current);
      if (inScope && (!inScope(next) || next.username || next.password))
        throw new VendorError('Redirect left requested scope', { vendor: 'direct', code: 'OUT_OF_SCOPE' });
      // A Location with no fragment inherits the caller's effective
      // fragment. A trailing # is explicit and clears it. Keep only the
      // last explicit operation; the HTTP fetch URL still omits fragments.
      const hash = next.href.indexOf('#');
      if (hash >= 0) redirectFragment = next.href.slice(hash);
      next.hash = '';
      current = normalizeUrl(next.href, publicOnly);
    }
  } catch (error) {
    if (error instanceof VendorError) throw error;
    if (error.cause?.code === 'BLOCKED_TARGET' || error.code === 'BLOCKED_TARGET')
      throw new VendorError('DNS destination is outside the public network',{code:'BLOCKED_TARGET',failover:false});
    throw new VendorError(`direct fetch failed: ${errorChain(error)}`, {
      vendor: 'direct',
      code: 'NETWORK',
      cause: error,
    });
  }

  const etag = response.headers.get('etag');
  const lastModified = response.headers.get('last-modified');
  const check = isHttpEntityTag(etag) ? { etag } : isHttpLastModified(lastModified) ? { lastModified } : undefined;
  const validator = check ? { url: requestUrl, preferMarkdown: accept === MARKDOWN_ACCEPT, ...check } : undefined;
  if (response.status === 304 && sentValidator) {
    return { text: '', title: '', extractor: 'direct', finalUrl: current,
      notModified: validationBasis, validator: validator ?? previousValidator };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new VendorError(`direct fetch returned HTTP ${response.status}`, {
      vendor: 'direct', status: response.status,
      code: response.status === 404 ? 'NOT_FOUND' : httpErrorCode(response.status),
      failover: response.status !== 404,
    });
  }

  // The selected final response alone carries the representation status.
  const observedStatus = directPartialStatus(response.status, response.headers);
  const completeResponse = response.status === 200 && !observedStatus;
  const partial = observedStatus ? { [DIRECT_PARTIAL_SOURCE]: observedStatus } : undefined;
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const mediaType = contentType.split(';', 1)[0].trim() || undefined;
  const contentEncoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
  const unencoded = !contentEncoding || contentEncoding === 'identity';
  const rawLength = response.headers.get('content-length')?.trim() ?? '';
  const knownWithinCap = unencoded && /^\d+$/u.test(rawLength) && Number(rawLength) <= maxBytes;
  const isImage = !parseSitemap && !parsePdf &&
    !(raw && rawSvg && !deferHtml && mediaType === 'image/svg+xml') &&
    contentType.startsWith('image/');
  const pdfError = () => {
    const error = new VendorError('direct fetch got a PDF; a hosted reader is needed', {
      vendor: 'direct',
      code: 'UNSUPPORTED',
    });
    error[Symbol.for('nue.directPdf')] = current;
    if (redirectFragment !== undefined) error[DIRECT_REDIRECT_FRAGMENT] = redirectFragment;
    if (observedStatus) error[DIRECT_PARTIAL_SOURCE] = observedStatus;
    return error;
  };
  if (!parseSitemap && !parsePdf && !isImage) {
    // Reject unambiguous binary containers/media before reading only when
    // headers prove the body fits maxBytes; oversized, unknown, and generic or
    // compressed types retain the existing TOO_LARGE fallback contract.
    if (knownWithinCap && isExplicitBinaryType(contentType)) {
      await response.body?.cancel().catch(() => {});
      throwIfAborted(signal);
      throw new VendorError(
        `URL serves ${contentType}, which is not readable text (no reader can extract prose from it)`,
        { vendor: 'direct', code: 'BINARY', failover: false },
      );
    }
    // Reject non-parsed PDFs from headers; when a local pdfPages hint may be
    // shown, require knownWithinCap so unknown/compressed PDFs still check the
    // full maxBytes cap before suggesting a local retry.
    if (!isBinaryType(contentType) && contentType.includes('application/pdf') &&
        (verifyPdfCap ? knownWithinCap : !(Number(response.headers.get('content-length')) > maxBytes))) {
      await response.body?.cancel().catch(() => {});
      throwIfAborted(signal);
      throw pdfError();
    }
  }
  const bodyLimit = isImage && unencoded ? Math.min(maxBytes, MAX_IMAGE_BYTES) : maxBytes;
  let bytes;
  try {
    bytes = await readBoundedBytes(response, bodyLimit, 'Direct');
  } catch (error) {
    if (isImage && error instanceof VendorError && error.code === 'TOO_LARGE' && maxBytes >= MAX_IMAGE_BYTES) {
      throw new VendorError(`Direct image exceeds the ${MAX_IMAGE_BYTES}-byte inline limit`, {
        vendor: 'direct', code: 'TOO_LARGE',
      });
    }
    if (error instanceof VendorError) throw error;
    throw new VendorError(`direct response body could not be read: ${errorChain(error)}`, {
      vendor: 'direct', code: 'NETWORK', cause: error,
    });
  }
  const buffer = bytes.buffer;
  throwIfAborted(signal);

  if (parseSitemap) {
    if (rejectAnubis && (!mediaType || mediaType === 'text/html' || mediaType === 'application/xhtml+xml') &&
        !(bytes[0] === 0x1f && bytes[1] === 0x8b)) {
      const anubis = anubisChallengeReason(new TextDecoder().decode(bytes.subarray(0, 262144)), mediaType);
      if (anubis) throw anubisChallengeError(anubis);
    }
    return {
      finalUrl: current,
      sitemap: await parseSitemap(bytes, signal, { mediaType, completeResponse, redirected: redirects > 0 }),
    };
  }

  if (parsePdf) {
    const header = new TextDecoder().decode(bytes.subarray(0, 1024));
    if (!contentType.includes('application/pdf') && !header.startsWith('%PDF-'))
      throw new VendorError('Local PDF parsing requires a PDF response', { code: 'UNSUPPORTED' });
    const pdf = await parsePdf(bytes, signal);
    const text = pdf.pages.map(page => page.markdown ? '# Page ' + page.pageNumber + '\n\n' + page.markdown : '').filter(Boolean).join('\n\n');
    return { text, title: titleFromUrl(current), finalUrl: current, extractor: 'direct', mediaType, validator, pdf, ...partial };
  }

  // An image is not text. Keep its type for metadata-only consumers, but only
  // encode bytes that can be returned as a complete image.
  if (isImage) {
    return {
      text: '',
      title: titleFromUrl(url),
      extractor: 'direct',
      image: buildImageResult(buffer, mediaType, Boolean(observedStatus)), finalUrl: current, ...partial,
    };
  }
  if (isBinaryType(contentType)) {
    if (parseMislabelledFeed && completeResponse && mediaType === 'application/octet-stream' && allowsStrictUtf8(contentType)) {
      try {
        return { finalUrl: current, mediaType, feed: parseMislabelledFeed(bytes, current, signal) };
      } catch (error) {
        // Opaque bodies that are not valid feeds keep the normal binary error.
        if (!(error instanceof VendorError) || error.code !== 'INVALID_RESPONSE') throw error;
      }
    }
    throw new VendorError(
      `URL serves ${contentType}, which is not readable text (no reader can extract prose from it)`,
      { vendor: 'direct', code: 'BINARY', failover: false },
    );
  }

  if (contentType.includes('application/pdf')) throw pdfError();
  const { text: decoded, encoding, encodingWarning } = decodeDocumentText(bytes, contentType, mediaType, {
    encoding: requestedEncoding,
    partial: Boolean(observedStatus),
  });
  const lossyDecode = Boolean(encodingWarning);
  const completeTextResponse = completeResponse && !lossyDecode;
  const textPartial = observedStatus ? partial
    : lossyDecode ? { [DIRECT_PARTIAL_SOURCE]: DIRECT_LOSSY_SOURCE } : undefined;
  // Prefer the declared CSV type. A whole markup body (including any leading
  // comment) stays on the HTML path; a markup cell can itself end at a comma.
  const csv = mediaType === 'text/csv' && (!decoded.trimStart().startsWith('<') ||
    !decoded.trimEnd().endsWith('>') || /^[^",\r\n]*>,/u.test(decoded));
  const dataXml = isDataXmlMediaType(mediaType) && !isWholeHtmlDocument(decoded);
  const plain = csv || dataXml || contentType.includes('application/json') ||
      contentType.includes('+json') || contentType.startsWith('text/plain') ||
      mediaType === 'text/markdown' || mediaType === 'text/x-markdown';
  const completeHtml = (captureSectionHtml || deferHtml) && mediaType === 'text/html' && completeTextResponse;
  const representation = completeTextResponse ? { [DIRECT_COMPLETE_RESPONSE]: true } : textPartial ?? {};
  if (redirectFragment !== undefined) representation[DIRECT_REDIRECT_FRAGMENT] = redirectFragment;
  if (raw || plain) {
    if (raw && rejectAnubis && !deferHtml) {
      const anubis = anubisChallengeReason(decoded, mediaType);
      if (anubis) throw anubisChallengeError(anubis);
    }
    const completePlain = mediaType === 'text/plain' && completeTextResponse;
    return { text: decoded, title: '', extractor: 'direct', plain: true, finalUrl: current, mediaType, encoding,
      ...(encodingWarning && { encodingWarning }), validator, ...representation,
      ...(completePlain && { [COMPLETE_PLAIN_SOURCE]: requestUrl }),
      ...(deferHtml && !plain && { [htmlDocument]: true, ...(completeHtml && { [DIRECT_SECTION_HTML]: decoded }) }) };
  }
  const page = renderDirectHtml(decoded, current, mediaType, encoding, validator, inScope,
    { stripNavigationLandmarks, captureHtmlSource, includeLinkLabels, previewLimit, encodingWarning });
  if (completeHtml && captureSectionHtml) page[DIRECT_SECTION_HTML] = decoded;
  if (onEmptyHtml && completeTextResponse && mediaType === 'text/html' && !page.text.trim())
    onEmptyHtml(decoded, bytes.byteLength, response.headers);
  return Object.assign(page, representation);
}
function renderDirectHtml(decoded, current, mediaType, encoding, validator, inScope,
    { stripNavigationLandmarks, captureHtmlSource, includeLinkLabels, previewLimit, encodingWarning } = {}) {
  const anubis = anubisChallengeReason(decoded, mediaType);
  if (anubis) throw anubisChallengeError(anubis);
  const base = documentBase(decoded, current);
  const hasSemanticMarkup = /<(article|main|p|h[1-6])\b/i.test(decoded);
  const rendered = htmlToText(decoded, current, base, {
    stripNavigationLandmarks,
    previewLimit: mediaType === 'text/html' ? previewLimit : undefined,
    detectNativeDetails: !hasSemanticMarkup && (!mediaType || mediaType === 'text/html' || mediaType === 'application/xhtml+xml'),
  });
  const noShellMarker = !SHELL_MARKERS.some(marker => marker.test(rendered.text));
  const semantic = hasSemanticMarkup && noShellMarker;
  if (!noShellMarker) delete rendered[NATIVE_DETAILS_DOCUMENT];
  return { ...rendered, extractor: 'direct', finalUrl: current, semantic, mediaType, encoding,
    ...(encodingWarning && { encodingWarning }), validator,
    ...(captureHtmlSource && mediaType === 'text/html' ? { htmlSource: decoded } : {}),
    ...(inScope ? { links: htmlLinkTargets(decoded, base) } : {}),
    ...(includeLinkLabels ? { linkLabels: (targets, literal) => crawlLinkLabelEvidence(decoded, base, targets, literal) } : {}),
  };
}

/**
 * Content types that carry no extractable prose. Fetching one is a dead end:
 * chasing it through four extractors only wastes the time budget, and decoding
 * it as UTF-8 would inject mojibake into the model's context.
 *
 * @param {string} contentType - lower-cased `content-type` header value.
 * @returns {boolean}
 */
function isExplicitBinaryType(contentType) {
  return (
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/') ||
    contentType.startsWith('font/') ||
    contentType.includes('application/zip') ||
    contentType.includes('application/x-tar') ||
    contentType.includes('application/msword') ||
    contentType.includes('application/vnd.openxmlformats') ||
    contentType.includes('application/vnd.ms-')
  );
}

function isBinaryType(contentType) {
  if (contentType.length === 0) return false;
  return (
    isExplicitBinaryType(contentType) ||
    contentType.includes('application/octet-stream') ||
    contentType.includes('application/gzip')
  );
}

/** Largest image worth base64-ing into a tool result (10 MiB of source bytes). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function buildImageResult(buffer, mimeType, partial) {
  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new VendorError(`Direct image exceeds the ${MAX_IMAGE_BYTES}-byte inline limit`, {
      vendor: 'direct', code: 'TOO_LARGE',
    });
  }
  return {
    ...(partial ? {} : { data: toBase64(buffer) }),
    mimeType,
    byteLength: buffer.byteLength,
    truncated: partial,
  };
}

/** Largest slice pushed through `String.fromCharCode` at once in the fallback path. */
const BASE64_CHUNK = 0x8000;

const nativeToBase64 =
  typeof globalThis.Buffer?.from === 'function'
    ? (buffer) =>
        (ArrayBuffer.isView(buffer)
          ? globalThis.Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
          : globalThis.Buffer.from(buffer)
        ).toString('base64')
    : typeof Uint8Array.prototype.toBase64 === 'function'
      ? (buffer) =>
          (ArrayBuffer.isView(buffer)
            ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
            : new Uint8Array(buffer)
          ).toBase64()
      : null;

/**
 * Base64-encode binary data using native `Buffer` on Node (or `Uint8Array#toBase64`
 * when available), falling back to chunked `btoa` on runtimes without either.
 *
 * @param {ArrayBuffer | ArrayBufferView} buffer
 * @returns {string}
 */
function toBase64(buffer) {
  if (nativeToBase64) return nativeToBase64(buffer);
  const bytes = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  }
  return btoa(binary);
}

/**
 * Extractor 2: Exa's hosted `web_fetch_exa` reader.
 *
 * @returns {Promise<{ text: string, title: string, extractor: string }>}
 */
export async function fetchExa(url, maxChars, signal, skipThrottleBody = false) {
  const body = await postForText(
    EXA_MCP_URL,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_fetch_exa', arguments: { urls: [url], maxCharacters: maxChars } },
    },
    { accept: 'application/json, text/event-stream' },
    signal,
    'Exa reader',
    { skipThrottleBody },
  );
  const { text } = parseMcpEnvelope('Exa reader', body);
  if (/^no content found(?: for the provided URL\(s\))?\.?$/iu.test(text.trim()))
    throw new VendorError('Exa returned no page content', { code: 'EMPTY' });
  // A bare page can start with a heading followed by a URL in its prose.
  // Read Exa's relaxed, blank-line label only for an explicit app route.
  const headerPattern = hasExplicitHashRoute(url)
    ? /^(?:#\s+|Title:[ \t]*)([^\r\n]+)\r?\n(?:[ \t]*\r?\n)*URL(?: Source)?:[ \t]*(\S+)/u
    : /^(?:#\s+|Title:[ \t]*)([^\r\n]+)\r?\nURL(?: Source)?:[ \t]*(\S+)/u;
  const header = headerPattern.exec(text.trimStart());
  if (header && !matchesPage(url, header[2]))
    throw new VendorError('Exa returned content for a different URL', { code: 'INVALID_RESPONSE' });
  const title = header ? oneLine(header[1]) : readReaderMarkdown(text).title;
  return { text: text.trim(), title, extractor: 'exa' };
}

/**
 * Extractor 3: Parallel's hosted `web_fetch` reader.
 *
 * Parallel returns a JSON envelope with `results[].excerpts[]` rather than
 * plain Markdown, so the excerpts are joined into one document.
 *
 * @returns {Promise<{ text: string, title: string, extractor: string }>}
 */
async function fetchParallel(url, signal) {
  const body = await postForText(
    PARALLEL_MCP_URL,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_fetch', arguments: { urls: [url], objective: 'read the page content' } },
    },
    { accept: 'application/json, text/event-stream' },
    signal,
    'Parallel reader',
  );
  const { text, structured } = parseMcpEnvelope('Parallel reader', body);
  let payload;
  try {
    payload = Array.isArray(structured?.results) ? structured : JSON.parse(text);
  } catch {
    return { text: text.trim(), title: '', extractor: 'parallel' };
  }
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const first = results.find(row => row?.url && matchesPage(url, row.url))
    ?? (results.length === 1 && !results[0]?.url ? results[0] : undefined);
  if (results.length && !first)
    throw new VendorError('Parallel returned content for a different URL', { code: 'INVALID_RESPONSE' });
  const excerpts = Array.isArray(first?.excerpts) ? first.excerpts : [];
  const joined = excerpts
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .join('\n\n');

  // Parallel reports a failed extraction as a *successful* HTTP 200 whose JSON
  // body has `results: []` plus a populated `errors` array. Trusting the body
  // text in that case would hand the model an `extract_id` and an error list
  // dressed up as page content, so an empty extraction must advance the walk.
  if (joined.trim().length === 0) {
    const stated = Array.isArray(payload?.errors)
      ? payload.errors
          .map((entry) => `${entry?.error_type ?? 'error'}${entry?.http_status_code ? ` ${entry.http_status_code}` : ''}`)
          .join(', ')
      : 'no excerpts';
    throw new VendorError(`Parallel reader extracted no content (${stated})`, {
      vendor: 'parallel',
      code: 'EMPTY',
    });
  }

  return {
    text: joined.trim(),
    title: typeof first?.title === 'string' ? oneLine(first.title) : '',
    extractor: 'parallel',
  };
}

/**
 * Extractor 4: Jina Reader.
 *
 * @returns {Promise<{ text: string, title: string, extractor: string }>}
 */
async function fetchJina(url, signal) {
  const body = await getForText(
    `${JINA_READER_URL}${url}`,
    { accept: 'text/plain', 'x-respond-with': 'markdown' },
    signal,
    'Jina Reader',
  );
  // Only a leading native source header, never a link in ordinary prose.
  const label = /^Title:[^\r\n]*\r?\n(?:[ \t]*\r?\n)*URL Source:[ \t]*(\S+)/u.exec(body.trimStart())?.[1];
  if (label && (readerIdentityHash(url) || readerIdentityHash(label)) && !matchesPage(url, label))
    throw new VendorError('Jina returned content for a different URL', { code: 'INVALID_RESPONSE' });
  const { title } = readReaderMarkdown(body);
  return { text: body.trim(), title, extractor: 'jina' };
}

export function titleFromUrl(url) {
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last === undefined) return parsed.hostname;
    return decodeURIComponent(last).replace(/\.(?:html?|php|aspx?)$/iu, '') || parsed.hostname;
  } catch {
    return url;
  }
}

// Verify labeled results without allowing canonical hints from unrelated pages.
function matchesPage(target, reported) {
  if (typeof reported !== 'string' || !URL.canParse(reported, target)) return false;
  const actual = new URL(reported, target);
  const requested = new URL(target);
  if (!['http:', 'https:'].includes(actual.protocol) || actual.username || actual.password) return false;
  if (actual.protocol === 'https:' && requested.protocol === 'http:') requested.protocol = 'https:';
  const route = readerIdentityHash(requested.href);
  if (route !== readerIdentityHash(actual.href)) return false;
  for (const url of [actual, requested]) {
    url.pathname = url.pathname.replace(/\/$/, '');
    if (!route) url.hash = '';
  }
  return samePage(
    pageIdentity({ url: requested.href, title: '' }),
    pageIdentity({ url: actual.href, title: '' }),
  );
}

async function fetchFirecrawl({ target, options, config }, signal) {
  const { data } = await firecrawlDocument(target, { formats: ['markdown'] }, options, signal);
  const finalUrl = data.metadata?.url ? normalizeUrl(data.metadata.url, config.publicOnly) : undefined;
  if (data.metadata?.sourceURL && !matchesPage(target, data.metadata.sourceURL) ||
      finalUrl && readerIdentityHash(target) && !matchesPage(target, finalUrl))
    throw new VendorError('Firecrawl returned content for a different URL', { code: 'INVALID_RESPONSE' });
  return {
    extractor: 'firecrawl',
    text: data.markdown ?? '',
    title: data.metadata?.title ?? '',
    finalUrl,
    plain: true,
  };
}

// Share the decoded HTTP document, never fragment-specific rendering, on
// matching publisher reads within one batch. Redirects, body limits and
// target checks still go through fetchDirect. Other readers are unaffected.
async function directReader({ target, config, options }, signal) {
  const raw = config.format === 'raw';
  const focusSection = options.focusFragment === true && options.offset === undefined && sectionFragment(target);
  // Only the first scoped Fetch or a Read Pages evidence read keeps the
  // same complete decoded HTML around for the existing section witnesses.
  const captureSectionHtml = !raw && (options.captureEvidenceRegion === true || Boolean(focusSection));
  if (!options.batchDocument)
    return fetchDirect(target, signal, config.publicOnly, raw, options.dispatcher, {
      captureSectionHtml, previewLimit: options.previewLimit, encoding: config.encoding,
      rawSvg: raw && options.rawSvg !== false,
      rejectAnubis: raw && options.rejectAnubis === true,
    });
  const { document, from, reused } = await options.batchDocument(target, signal, async decline => {
    let until = Infinity;
    const onResponse = response => {
      const now = Date.now();
      until = Math.min(until,batchReuseUntil(response,now));
      if (until <= now) decline?.();
    };
    const document = await fetchDirect(target,signal,config.publicOnly,true,options.dispatcher,{deferHtml:true,onResponse});
    if (Number.isFinite(until)) document.batchReuseUntil = until;
    return document;
  });
  // fetchDirect retains the requested URL on a non-redirect, and clears its
  // fragment when following a redirect. Only non-empty fragments are grouped.
  const current = document.finalUrl === from ? target : document.finalUrl;
  const type = document.mediaType ?? '';
  let page;
  if (raw || !document[htmlDocument]) {
    page = { ...document, finalUrl: current,
      ...(type.startsWith('image/') && { title: titleFromUrl(target) }) };
  } else {
    // A fragment does not affect an ordinary relative link. An explicit HTML
    // <base>, however, can point at one of the requested fragments: in that
    // case the extractor's generated section permalinks are URL-specific.
    if (document.sharedHtml === undefined)
      document.sharedHtml = !/<base[\s/>]/iu.test(document.text);
    if (document.sharedHtml && document.rendered)
      page = { ...document.rendered, finalUrl: current };
    else {
      page = renderDirectHtml(document.text, current, document.mediaType, document.encoding, document.validator,
        undefined, { previewLimit: options.previewLimit, encodingWarning: document.encodingWarning });
      if (document.sharedHtml) document.rendered = page;
    }
    if (captureSectionHtml && document[DIRECT_SECTION_HTML]) {
      page = { ...page, [DIRECT_SECTION_HTML]: document[DIRECT_SECTION_HTML] };
      if (document[BATCH_SECTION_TAPE]) page[BATCH_SECTION_TAPE] = document[BATCH_SECTION_TAPE];
    }
  }
  if (document[DIRECT_PARTIAL_SOURCE]) page[DIRECT_PARTIAL_SOURCE] = document[DIRECT_PARTIAL_SOURCE];
  if (document[DIRECT_COMPLETE_RESPONSE]) page[DIRECT_COMPLETE_RESPONSE] = true;
  if (document[DIRECT_REDIRECT_FRAGMENT] !== undefined)
    page[DIRECT_REDIRECT_FRAGMENT] = document[DIRECT_REDIRECT_FRAGMENT];
  return reused ? { ...page, reusedDocument:true } : page;
}

export const READERS = Object.freeze({
  direct: directReader,
  exa: ({ target, config, offset, options }, signal) =>
    fetchExa(target, offset + config.maxChars + 1, signal, (options.reader ?? 'auto') === 'auto'),
  parallel: ({ target }, signal) => fetchParallel(target, signal),
  jina: ({ target }, signal) => fetchJina(target, signal),
  firecrawl: fetchFirecrawl,
});
export const READER_NAMES = Object.freeze(['auto', 'reddit', 'v2ex', ...Object.keys(READERS)]);
