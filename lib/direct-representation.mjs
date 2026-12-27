// Actual 206 is partial regardless of missing, invalid or multipart headers.
// Other successful bodies have no standard Content-Range semantics. Do not
// use a contradictory header either to reconstruct or to certify those bytes.
export function directPartialStatus(status, headers) {
  if (status === 206 || (status >= 200 && status < 300 && status !== 204 &&
      status !== 205 && headers.has('content-range'))) return status;
}

export const DIRECT_PARTIAL_NOTICE = 'HTTP 206: observedChars counts only this fragment. No source continuation.';
export const DIRECT_LOSSY_SOURCE = 'lossy_decode';
export const DIRECT_LOSSY_NOTICE =
  'Lossy decoding (U+FFFD): source text unverified; observed body only. Retry with an explicit encoding.';

export const directObservationLabel = status =>
  status === 206 ? 'HTTP 206'
  : status === DIRECT_LOSSY_SOURCE ? 'lossy character decoding'
  : `HTTP ${status} with Content-Range`;
export const directObservationNotice = status =>
  status === 206 ? DIRECT_PARTIAL_NOTICE
  : status === DIRECT_LOSSY_SOURCE ? DIRECT_LOSSY_NOTICE
  : `${directObservationLabel(status)}: document coverage unverified; observed body only. No source continuation.`;

// The archived/public fields are strings, including the old budget short
// form. Never let compaction turn an unexpected header into a 206 status.
export const compactDirectObservation = notice =>
  notice === DIRECT_PARTIAL_NOTICE || notice === 'HTTP 206' ? 'HTTP 206'
  : notice === DIRECT_LOSSY_NOTICE || notice === 'Lossy decoding' ? 'Lossy decoding'
  : 'Content-Range';

// RFC 6838 §4.2.1 restricted-name syntax (max 127 chars per type/subtype, 255 total).
const RFC_TEXT_MEDIA_TYPE = /^text\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;
const XML_SUFFIX_MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,122}\+xml$/u;
const JSON_SUFFIX_MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,121}\+json$/u;

// RFC 7303 / RFC 6838 data XML media types routed to verbatim literal text.
// XHTML stays on HTML rendering; SVG stays on the image path unless rawSvg.
export function isDataXmlMediaType(mediaType) {
  return mediaType === 'text/xml' || mediaType === 'application/xml' ||
    (typeof mediaType === 'string' && mediaType.length <= 255 && mediaType.endsWith('+xml') &&
      mediaType !== 'application/xhtml+xml' && mediaType !== 'image/svg+xml' &&
      XML_SUFFIX_MEDIA_TYPE.test(mediaType));
}

// RFC 8259 / RFC 6839 structured JSON media types (application/json and *+json).
export function isStructuredJsonMediaType(mediaType) {
  return mediaType === 'application/json' ||
    (typeof mediaType === 'string' && mediaType.length <= 255 && mediaType.endsWith('+json') &&
      JSON_SUFFIX_MEDIA_TYPE.test(mediaType));
}

// RFC 2046 §4.1.4 non-HTML text/* media types (excluding text/html, text/xml,
// text/csv, text/plain, and Markdown which have explicit representation rules).
export function isOtherTextMediaType(mediaType) {
  return typeof mediaType === 'string' && mediaType.length <= 132 &&
    mediaType.startsWith('text/') &&
    mediaType !== 'text/html' && mediaType !== 'text/xml' && mediaType !== 'text/csv' &&
    mediaType !== 'text/plain' && mediaType !== 'text/markdown' && mediaType !== 'text/x-markdown' &&
    RFC_TEXT_MEDIA_TYPE.test(mediaType);
}
