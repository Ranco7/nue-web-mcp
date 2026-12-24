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
